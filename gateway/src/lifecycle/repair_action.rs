//! The Gateway, not model prose or a shell, owns this one corrective operation.

use anyhow::{Context, Result, ensure};
use nix::{
    errno::Errno,
    fcntl::{AtFlags, OFlag, openat},
    sys::stat::{FileStat, Mode, SFlag, fstat, fstatat, mkdirat},
    unistd::geteuid,
};
use serde_json::{Value, json};
use std::{
    ffi::OsStr,
    fs::File,
    io::Read,
    os::fd::{AsRawFd, OwnedFd},
    path::{Path, PathBuf},
    sync::Arc,
};
use uuid::Uuid;

use crate::server::transport::private_paths::{open_directory, PRIVATE_DIRECTORY_MODE};

const LOGS: &str = "logs";
const STAGED_LOGS: &str = ".repair-new-logs";
const READ_ENTRY: OFlag = OFlag::O_RDONLY.union(OFlag::O_NOFOLLOW)
    .union(OFlag::O_CLOEXEC).union(OFlag::O_NONBLOCK);
const GUIDE: &str = include_str!("../../../docs/OPERATIONS.en.md");
const GUIDE_MAX_BYTES: u64 = 256 * 1024;

/// Retained from the running Gateway's ownership initialization, never adopted
/// opportunistically from a replacement stateDir at diagnosis or recovery.
#[derive(Clone)]
pub(crate) struct RepairRoot {
    path: PathBuf,
    fd: Arc<OwnedFd>,
    identity: Identity,
}

#[derive(Clone, Copy, Eq, PartialEq)]
struct Identity {
    dev: u64,
    ino: u64,
    uid: u32,
    mode: u32,
}

impl Identity {
    fn private(fd: &OwnedFd) -> Result<Self> {
        Self::private_stat(fstat(fd)?)
    }

    fn private_stat(info: FileStat) -> Result<Self> {
        let identity = Self {
            dev: info.st_dev as u64, ino: info.st_ino as u64, uid: info.st_uid,
            mode: u32::from(info.st_mode) & 0o7777,
        };
        ensure!(SFlag::from_bits_truncate(info.st_mode).contains(SFlag::S_IFDIR)
            && info.st_nlink > 0 && identity.uid == geteuid().as_raw() && identity.mode == 0o700,
            "Directory is not private and owned");
        Ok(identity)
    }

    fn evidence(self) -> String {
        format!("dev={}, inode={}, uid={}, mode={:04o}", self.dev, self.ino, self.uid, self.mode)
    }
}

impl RepairRoot {
    pub(crate) fn capture(path: &Path) -> Result<Self> {
        let fd = open_directory(path)?;
        let identity = Identity::private(&fd)?;
        Ok(Self { path: path.to_owned(), fd: Arc::new(fd), identity })
    }

    pub(super) fn recheck(&self) -> Result<()> {
        ensure!(Identity::private(&self.fd)? == self.identity
            && Identity::private(&open_directory(&self.path)?)? == self.identity,
            "The diagnosed directory no longer names the same instance");
        Ok(())
    }

    pub(super) fn path(&self) -> &Path { &self.path }

    pub(super) fn new_session(&self) -> Result<Self> {
        self.recheck()?;
        let sessions = private_child(&self.fd, "sessions")?;
        match mkdirat(&sessions, "repair", PRIVATE_DIRECTORY_MODE) {
            Ok(()) | Err(Errno::EEXIST) => (),
            Err(error) => return Err(error.into()),
        }
        let repair = private_child(&sessions, "repair")?;
        let name = format!("session-{}", Uuid::new_v4());
        mkdirat(&repair, name.as_str(), PRIVATE_DIRECTORY_MODE)?;
        let fd = openat(&repair, name.as_str(), READ_ENTRY | OFlag::O_DIRECTORY, Mode::empty())?;
        let run = Self {
            path: self.path.join("sessions/repair").join(name),
            identity: Identity::private(&fd)?,
            fd: Arc::new(fd),
        };
        self.recheck()?;
        run.recheck()?;
        Ok(run)
    }

    fn absent(&self) -> Result<bool> {
        match fstatat(&*self.fd, LOGS, AtFlags::AT_SYMLINK_NOFOLLOW) {
            Err(Errno::ENOENT) => Ok(true),
            Ok(_) => Ok(false),
            Err(error) => Err(error.into()),
        }
    }

    fn logs_identity(&self) -> Result<Identity> {
        let file = openat(&*self.fd, LOGS, READ_ENTRY | OFlag::O_DIRECTORY, Mode::empty())?;
        Identity::private(&file)
    }

    fn verify_logs_name(&self) -> Result<Identity> {
        let opened = self.logs_identity()?;
        self.recheck()?;
        let named = Identity::private_stat(fstatat(&*self.fd, LOGS, AtFlags::AT_SYMLINK_NOFOLLOW)?)?;
        ensure!(named == opened, "The named runtime directory changed during readback");
        Ok(named)
    }

    pub(super) fn observe_logs(&self) -> (Value, Option<RepairAction>) {
        let Ok(state) = self.recheck().and_then(|_| self.absent()) else {
            return (json!("instance identity unavailable"), None);
        };
        if !state {
            let status = if self.logs_identity().is_ok() { "present and private" } else { "existing object is not a verified private directory" };
            return (json!(status), None);
        }
        (json!("missing"), Some(RepairAction { id: Uuid::new_v4().to_string(), root: self.clone() }))
    }
}

fn private_child(parent: &OwnedFd, name: &str) -> Result<OwnedFd> {
    let directory = openat(parent, name, READ_ENTRY | OFlag::O_DIRECTORY, Mode::empty())?;
    Identity::private(&directory)?;
    Ok(directory)
}

pub(super) struct RepairAction {
    id: String,
    root: RepairRoot,
}

impl RepairAction {
    pub(super) fn id(&self) -> &str { &self.id }
    pub(super) fn target(&self) -> PathBuf { self.root.path.join(LOGS) }

    pub(super) fn binding(&self) -> Value {
        json!({
            "id": self.id,
            "action": "createMissingPrivateLogsDirectory",
            "target": self.target(),
            "precondition": "logs is absent in the original private state directory",
            "parent": self.root.identity.evidence(),
            "verify": "Gateway opens the named target independently and checks exact created inode, owner and mode 0700",
        })
    }

    pub(super) fn report(&self, staging: &RepairRoot) -> String {
        let outcome = match self.apply(staging) {
            Ok(ActionOutcome::Created(info)) => format!("검증 완료: 누락된 비공개 런타임 디렉터리를 만들었습니다. Gateway readback: {}. 이 디렉터리만 확인했으며 HEAD 또는 대기 작업의 복구를 뜻하지 않습니다.", info.evidence()),
            Ok(ActionOutcome::AlreadyPresent(info)) => format!("변경 없음: 원래의 누락 상태가 이미 해소되었습니다. Gateway readback: {}.", info.evidence()),
            Err(ActionError::Blocked) => "중단: 진단된 전제 조건이나 대상 경로를 확인할 수 없어 대상은 변경하지 않았습니다.".into(),
            Err(ActionError::Unverified) => "확인되지 않음: Gateway가 작업을 시도했지만 정확한 결과를 검증하지 못했습니다. 다시 시도하지 않았습니다.".into(),
        };
        format!("{outcome}\n\nGateway action binding: {}", self.binding())
    }

    fn apply(&self, staging: &RepairRoot) -> Result<ActionOutcome, ActionError> {
        let root = &self.root;
        root.recheck().map_err(|_| ActionError::Blocked)?;
        if !root.absent().map_err(|_| ActionError::Blocked)? {
            return root.verify_logs_name().map(ActionOutcome::AlreadyPresent).map_err(|_| ActionError::Blocked);
        }

        // Capture the staged inode before publishing it. A bare mkdirat at the
        // final name cannot prove its first readback inode was created by us.
        // Staging is inside this attempt's fresh private session directory.
        staging.recheck().map_err(|_| ActionError::Blocked)?;
        if staging.identity.dev != root.identity.dev || !staging.path.starts_with(&root.path) {
            return Err(ActionError::Blocked);
        }
        mkdirat(&*staging.fd, STAGED_LOGS, PRIVATE_DIRECTORY_MODE).map_err(|_| ActionError::Blocked)?;
        let stage = openat(&*staging.fd, STAGED_LOGS, READ_ENTRY | OFlag::O_DIRECTORY, Mode::empty())
            .map_err(|_| ActionError::Blocked)?;
        let created = Identity::private(&stage).map_err(|_| ActionError::Blocked)?;
        staging.recheck().and_then(|_| root.recheck()).map_err(|_| ActionError::Blocked)?;
        match publish_logs(&staging.fd, &root.fd) {
            Ok(()) => (),
            Err(error) if error == Errno::EEXIST => {
                return root.verify_logs_name().map(ActionOutcome::AlreadyPresent).map_err(|_| ActionError::Blocked);
            }
            Err(error) if matches!(error, Errno::EXDEV | Errno::ENOTSUP | Errno::ENOSYS) => return Err(ActionError::Blocked),
            Err(_) => return Err(ActionError::Unverified),
        }
        let verified = root.verify_logs_name().and_then(|named| {
            ensure!(named == created && Identity::private(&stage)? == created, "Published inode changed");
            Ok(named)
        }).map_err(|_| ActionError::Unverified)?;
        Ok(ActionOutcome::Created(verified))
    }
}

enum ActionOutcome { Created(Identity), AlreadyPresent(Identity) }
enum ActionError { Blocked, Unverified }

fn publish_logs(staging: &OwnedFd, target: &OwnedFd) -> nix::Result<()> {
    // SAFETY: descriptor owners are retained for the call; C paths are fixed
    // basenames. Both platform flags atomically refuse any existing target.
    #[cfg(target_os = "macos")]
    let result = unsafe { nix::libc::renameatx_np(staging.as_raw_fd(), c".repair-new-logs".as_ptr(), target.as_raw_fd(), c"logs".as_ptr(), nix::libc::RENAME_EXCL) };
    #[cfg(target_os = "linux")]
    let result = unsafe { nix::libc::renameat2(staging.as_raw_fd(), c".repair-new-logs".as_ptr(), target.as_raw_fd(), c"logs".as_ptr(), nix::libc::RENAME_NOREPLACE) };
    Errno::result(result).map(|_| ())
}

/// The extension only serves these already verified bytes; no user/model path
/// reaches this file reader. Arbitrary local text and logs may embed secrets.
pub(super) fn guide_excerpt(path: &Path) -> Result<String> {
    ensure!(path.file_name() == Some(OsStr::new("OPERATIONS.en.md")), "Guide name changed");
    let parent = open_directory(path.parent().context("Guide directory is missing")?)?;
    let mut file = File::from(openat(&parent, "OPERATIONS.en.md", READ_ENTRY, Mode::empty())?);
    let metadata = file.metadata()?;
    ensure!(metadata.is_file() && metadata.len() <= GUIDE_MAX_BYTES, "Guide is not bounded text");
    // The known packaged bytes, not a path suffix or a redaction heuristic,
    // establish that this file cannot contain private checkout data.
    let mut bytes = Vec::new();
    (&mut file).take(GUIDE_MAX_BYTES + 1).read_to_end(&mut bytes)?;
    ensure!(bytes == GUIDE.as_bytes(), "Guide differs from packaged content");
    let start = GUIDE.find("**Automatic recovery:**").context("Guide has no recovery section")?;
    let end = GUIDE[start..].find("\n\nIf a HEAD request").context("Guide has no recovery section end")?;
    let excerpt = &GUIDE[start..start + end];
    ensure!(excerpt.len() <= 8192, "Guide excerpt is too long");
    Ok(excerpt.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{fs, os::unix::fs::{PermissionsExt, symlink}};

    fn fixture() -> Result<(tempfile::TempDir, RepairRoot, RepairRoot)> {
        let base = tempfile::tempdir()?;
        let state = base.path().canonicalize()?.join("state");
        let run = state.join("run");
        fs::create_dir_all(&run)?;
        for path in [&state, &run] { fs::set_permissions(path, fs::Permissions::from_mode(0o700))?; }
        Ok((base, RepairRoot::capture(&state)?, RepairRoot::capture(&run)?))
    }

    #[test]
    fn logs_publication_is_verified_and_a_second_observation_needs_no_action() -> Result<()> {
        let (_base, root, run) = fixture()?;
        let action = root.observe_logs().1.context("missing logs were not offered")?;
        assert!(action.report(&run).contains("검증 완료"));
        let stat = fs::symlink_metadata(action.target())?;
        assert!(stat.is_dir());
        assert_eq!(stat.permissions().mode() & 0o7777, 0o700);
        assert!(root.observe_logs().1.is_none());
        assert!(action.report(&run).contains("변경 없음"));
        Ok(())
    }

    #[test]
    fn late_conflict_and_replaced_parent_are_not_touched() -> Result<()> {
        let (base, root, run) = fixture()?;
        let action = root.observe_logs().1.context("missing logs were not offered")?;
        let external = base.path().join("external");
        fs::create_dir(&external)?;
        symlink(&external, action.target())?;
        assert!(action.report(&run).contains("중단"));
        assert_eq!(fs::read_link(action.target())?, external);
        assert_eq!(fs::read_dir(&external)?.count(), 0);

        let moved = root.path.with_extension("old");
        fs::remove_file(action.target())?;
        fs::rename(&root.path, &moved)?;
        fs::create_dir(&root.path)?;
        fs::set_permissions(&root.path, fs::Permissions::from_mode(0o700))?;
        assert!(action.report(&run).contains("중단"));
        assert!(!action.target().exists());
        assert!(!moved.join(LOGS).exists());
        Ok(())
    }

    #[test]
    fn the_guide_requires_packaged_bytes_and_a_nofollow_path() -> Result<()> {
        let base = tempfile::tempdir()?;
        let docs = base.path().canonicalize()?.join("docs");
        fs::create_dir(&docs)?;
        let guide = docs.join("OPERATIONS.en.md");
        fs::write(&guide, GUIDE)?;
        assert!(guide_excerpt(&guide)?.starts_with("**Automatic recovery:**"));
        let alias = docs.with_extension("alias");
        symlink(&docs, &alias)?;
        assert!(guide_excerpt(&alias.join("OPERATIONS.en.md")).is_err());
        fs::write(&guide, "Unrelated private checkout text")?;
        assert!(guide_excerpt(&guide).is_err());
        Ok(())
    }
}
