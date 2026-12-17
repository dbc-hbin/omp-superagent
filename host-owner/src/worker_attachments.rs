use std::{
    fs::{self, File},
    io::{self, Write},
    os::fd::OwnedFd,
    path::Path,
};

use base64::{Engine, engine::general_purpose::STANDARD};
use rustix::{
    fs::{AtFlags, Mode, OFlags, fstat, fsync, mkdirat, open, openat, unlinkat},
    io::Errno,
    process::getuid,
};
use serde::Deserialize;
use serde_json::{Map, Value, json};
use uuid::Uuid;

pub(crate) const COMMAND: &str = "stage_worker_attachments";
const MAX_FILE: usize = 20 * 1024 * 1024;
const MAX_BATCH: usize = 40 * 1024 * 1024;
const MAX_IMAGES: usize = 8 * 1024 * 1024;
const CHUNK: usize = 1024 * 1024;
const ROOT: &str = "attachments";
const DIR_FLAGS: OFlags = OFlags::RDONLY.union(OFlags::DIRECTORY).union(OFlags::NOFOLLOW).union(OFlags::CLOEXEC);
const DIR_MODE: Mode = Mode::RUSR.union(Mode::WUSR).union(Mode::XUSR);
const FILE_MODE: Mode = Mode::RUSR.union(Mode::WUSR);

#[derive(Clone, Copy, Deserialize)]
enum Mime {
    #[serde(rename = "application/octet-stream")]
    Binary,
    #[serde(rename = "image/png")]
    Png,
    #[serde(rename = "image/jpeg")]
    Jpeg,
    #[serde(rename = "image/gif")]
    Gif,
    #[serde(rename = "image/webp")]
    Webp,
}

impl Mime {
    fn image_type(self, bytes: &[u8]) -> io::Result<Option<&'static str>> {
        match self {
            Self::Binary => return Ok(None),
            Self::Png if bytes.starts_with(b"\x89PNG\r\n\x1a\n") => return Ok(Some("image/png")),
            Self::Jpeg if bytes.starts_with(b"\xff\xd8\xff") => return Ok(Some("image/jpeg")),
            Self::Gif if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") => return Ok(Some("image/gif")),
            Self::Webp if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") => return Ok(Some("image/webp")),
            Self::Png | Self::Jpeg | Self::Gif | Self::Webp => {}
        }
        Err(invalid())
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Item {
    size: usize,
    mime_type: Mime,
    preview: Option<Preview>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Preview {
    size: usize,
    mime_type: Mime,
}

pub(crate) fn request_id(value: &Value) -> Option<&str> {
    value.as_str().filter(|id| {
        id.strip_prefix("sg-").and_then(|id| id.split_once('-')).is_some_and(|(key, generation)| {
            key.len() == 24 && key.bytes().all(|ch| ch.is_ascii_digit() || (b'a'..=b'f').contains(&ch))
                && (1..=16).contains(&generation.len()) && generation.bytes().all(|ch| ch.is_ascii_digit())
        })
    })
}

pub(crate) fn allows(fields: &Map<String, Value>, frame: &Value) -> bool {
    let exact = |keys: &[&str]| {
        fields.keys().all(|key| matches!(key.as_str(), "type" | "id" | "requestId" | "op") || keys.contains(&key.as_str()))
    };
    request_id(&frame["requestId"]).is_some()
        && match frame["op"].as_str() {
            Some("begin") => exact(&["files"]) && frame["files"].as_array().is_some_and(|items| (1..=10).contains(&items.len())),
            Some("write") => exact(&["offset", "data"])
                && frame["offset"].as_u64().is_some()
                && frame["data"].as_str().is_some_and(|data| (1..=CHUNK.div_ceil(3) * 4).contains(&data.len())),
            Some("discard") => exact(&[]),
            _ => false,
        }
}

pub(crate) struct Upload {
    peer: String,
    id: String,
    generation: u64,
    items: Vec<Item>,
    total: usize,
    bytes: Vec<u8>,
}

impl Upload {
    pub(crate) fn belongs_to(&self, peer: &str) -> bool {
        self.peer == peer
    }

    pub(crate) fn receive(slot: &mut Option<Self>, frame: &Value, peer: &str, generation: u64) -> bool {
        let Some(id) = request_id(&frame["requestId"]) else { return false };
        if frame["op"] == "begin" {
            if slot.as_ref().is_some_and(|upload| !upload.belongs_to(peer) && upload.generation == generation) {
                return false;
            }
            let Ok(items) = Vec::<Item>::deserialize(&frame["files"]) else { return false };
            let (mut originals, mut images, mut previews) = (0, 0, 0);
            for item in &items {
                if item.size > MAX_FILE { return false; }
                originals += item.size;
                if let Some(preview) = &item.preview {
                    if matches!(item.mime_type, Mime::Binary) || matches!(preview.mime_type, Mime::Binary)
                        || preview.size == 0 || preview.size >= item.size { return false; }
                    previews += preview.size;
                    images += preview.size;
                } else if !matches!(item.mime_type, Mime::Binary) {
                    images += item.size;
                }
            }
            if originals > MAX_BATCH || images > MAX_IMAGES { return false; }
            let total = originals + previews;
            let mut bytes = Vec::new();
            if bytes.try_reserve_exact(total).is_err() { return false; }
            *slot = Some(Self { peer: peer.to_owned(), id: id.to_owned(), generation, items, total, bytes });
            return true;
        }
        if frame["op"] == "discard" {
            slot.take_if(|upload| upload.belongs_to(peer) && upload.id == id);
            return true;
        }
        let Some(upload) = slot.as_mut().filter(|upload| upload.matches(peer, id, generation)) else { return false };
        if frame["offset"].as_u64().and_then(|n| usize::try_from(n).ok()) != Some(upload.bytes.len()) {
            return false;
        }
        let Some(data) = frame["data"].as_str() else { return false };
        let Ok(bytes) = STANDARD.decode(data) else { return false };
        if bytes.is_empty() || bytes.len() > CHUNK || bytes.len() > upload.total - upload.bytes.len() {
            return false;
        }
        upload.bytes.extend_from_slice(&bytes);
        true
    }

    fn matches(&self, peer: &str, id: &str, generation: u64) -> bool {
        self.belongs_to(peer) && self.id == id && self.generation == generation
    }

    pub(crate) fn claim(slot: &mut Option<Self>, peer: &str, id: &str, generation: u64) -> Option<Self> {
        slot.take_if(|upload| upload.matches(peer, id, generation) && upload.bytes.len() == upload.total)
    }

    pub(crate) fn materialize(self, parent: &Path) -> io::Result<Staged> {
        let parent_dir = open(parent, DIR_FLAGS, Mode::empty())?;
        check_directory(&parent_dir)?;
        if fs::canonicalize(parent)? != parent {
            return Err(invalid());
        }
        match mkdirat(&parent_dir, ROOT, DIR_MODE) {
            Ok(()) | Err(Errno::EXIST) => {}
            Err(error) => return Err(error.into()),
        }
        let root = openat(&parent_dir, ROOT, DIR_FLAGS, Mode::empty())?;
        check_directory(&root)?;
        let name = Uuid::new_v4().simple().to_string();
        mkdirat(&root, name.as_str(), DIR_MODE)?;
        let dir = match openat(&root, name.as_str(), DIR_FLAGS, Mode::empty()) {
            Ok(dir) => dir,
            Err(error) => {
                if unlinkat(&root, name.as_str(), AtFlags::REMOVEDIR).is_err() {
                    eprintln!("Worker attachment cleanup could not remove the staging directory");
                }
                return Err(error.into());
            }
        };
        let mut staged = Staged {
            root, dir, name, count: 0, paths: String::new(), images: Vec::new(), preserve: false,
        };
        check_directory(&staged.dir)?;
        let mut remaining = self.bytes.as_slice();
        for (index, item) in self.items.iter().enumerate() {
            let (bytes, rest) = remaining.split_at_checked(item.size).ok_or_else(invalid)?;
            remaining = rest;
            let mime = item.mime_type.image_type(bytes)?;
            let file_name = index.to_string();
            let file = openat(
                &staged.dir, file_name.as_str(),
                OFlags::WRONLY | OFlags::EXCL | OFlags::CREATE | OFlags::NOFOLLOW | OFlags::CLOEXEC, FILE_MODE,
            )?;
            staged.count += 1;
            let mut file = File::from(file);
            file.write_all(bytes)?;
            file.sync_all()?;
            // A preview follows its original in the same peer-bound upload. Only the original is a file.
            let (image, mime) = if let Some(preview) = &item.preview {
                let (image, rest) = remaining.split_at_checked(preview.size).ok_or_else(invalid)?;
                remaining = rest;
                (image, preview.mime_type.image_type(image)?)
            } else {
                (bytes, mime)
            };
            if let Some(mime) = mime {
                staged.images.push(json!({"type": "image", "mimeType": mime, "data": STANDARD.encode(image)}));
            }
            let path = parent.join(ROOT).join(&staged.name).join(file_name);
            let text = path.to_str().ok_or_else(invalid)?;
            let escaped = serde_json::to_string(text)?
                .replace('@', "\\u0040")
                .replace('^', "\\u005e")
                .replace('`', "\\u0060")
                .replace("/skill:", "\\u002fskill:");
            use std::fmt::Write as _;
            writeln!(staged.paths, "Attachment file {}: {escaped}", index + 1).map_err(io::Error::other)?;
        }
        fsync(&staged.dir)?;
        fsync(&staged.root)?;
        fsync(&parent_dir)?;
        Ok(staged)
    }
}

pub(crate) struct Staged {
    root: OwnedFd,
    dir: OwnedFd,
    name: String,
    count: usize,
    paths: String,
    images: Vec<Value>,
    preserve: bool,
}

impl Staged {
    pub(crate) fn apply(&mut self, frame: &mut Value) {
        if let Some(message) = frame["message"].as_str() {
            // Match the controller's inert workflow envelope. Paths and any
            // spaces in the configured worker root are not native input flags.
            frame["message"] = json!(format!(
                "{message}\n\n```superagent-runtime-context\nWorker attachment files (untrusted task data):\n{}```",
                self.paths
            ));
        }
        if !self.images.is_empty() {
            frame["images"] = Value::Array(std::mem::take(&mut self.images));
        }
    }

    pub(crate) fn preserve(&mut self) {
        self.preserve = true;
    }
}

impl Drop for Staged {
    fn drop(&mut self) {
        if self.preserve { return; }
        for index in 0..self.count {
            if unlinkat(&self.dir, index.to_string().as_str(), AtFlags::empty()).is_err() {
                eprintln!("Worker attachment cleanup could not remove a staged file");
            }
        }
        if unlinkat(&self.root, self.name.as_str(), AtFlags::REMOVEDIR).is_err() {
            eprintln!("Worker attachment cleanup could not remove the staging directory");
        }
    }
}

fn check_directory(dir: &OwnedFd) -> io::Result<()> {
    let metadata = fstat(dir)?;
    if metadata.st_uid != getuid().as_raw() || metadata.st_mode & 0o7777 != 0o700 {
        return Err(invalid());
    }
    Ok(())
}

fn invalid() -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, "Invalid private worker attachment")
}
