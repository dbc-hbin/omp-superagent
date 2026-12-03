use std::{
    fs::{File, Metadata},
    io::ErrorKind,
    os::unix::fs::MetadataExt,
    path::{Path, PathBuf},
};

use anyhow::{Context, Result, bail, ensure};
use rustix::fs::{Mode, OFlags, open};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::{fs, io::AsyncReadExt};

const GIT_LAYOUT_FILE_LIMIT: u64 = 1024 * 1024;

#[derive(Serialize)]
#[serde(untagged)]
pub(crate) enum CheckoutProof {
    Git(GitCheckoutProof),
    Directory {
        #[serde(rename = "directoryIdentity")]
        directory_identity: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        git: Option<DirectoryGitProof>,
    },
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DirectoryGitProof {
    pub(crate) checkout_identity: String,
    pub(crate) git_metadata_identity: String,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GitCheckoutProof {
    pub(crate) checkout_identity: String,
    pub(crate) revision: String,
}

impl CheckoutProof {
    pub(crate) fn matches(&self, proof: &Value) -> bool {
        match self {
            Self::Git(pin) => pin.matches(proof),
            Self::Directory { directory_identity, git } => {
                proof["directoryIdentity"].as_str() == Some(directory_identity.as_str())
                    && git.as_ref().map_or_else(
                        || proof.get("git").is_none(),
                        |git| proof["git"]["checkoutIdentity"].as_str() == Some(git.checkout_identity.as_str())
                            && proof["git"]["gitMetadataIdentity"].as_str() == Some(git.git_metadata_identity.as_str()),
                    )
            }
        }
    }
}

#[derive(Deserialize, Serialize)]
#[serde(untagged, deny_unknown_fields)]
pub(crate) enum CheckoutPin {
    Directory { directory: DirectoryPin },
    Git(GitCheckoutPin),
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct DirectoryPin {
    cwd: PathBuf,
    identity: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    git: Option<DirectoryGitPin>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DirectoryGitPin {
    repo_root: PathBuf,
    git_dir: PathBuf,
    checkout_identity: String,
    git_metadata: DirectoryMetadata,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct DirectoryMetadata {
    path: PathBuf,
    identity: String,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GitCheckoutPin {
    repo_root: PathBuf,
    git_dir: PathBuf,
    subdir: String,
    repo_id: String,
    #[serde(flatten)]
    proof: GitCheckoutProof,
}

impl CheckoutPin {
    pub(crate) fn proof(&self) -> CheckoutProof {
        match self {
            Self::Git(pin) => CheckoutProof::Git(pin.proof.clone()),
            Self::Directory { directory } => CheckoutProof::Directory {
                directory_identity: directory.identity.clone(),
                git: directory.git.as_ref().map(|git| DirectoryGitProof {
                    checkout_identity: git.checkout_identity.clone(),
                    git_metadata_identity: git.git_metadata.identity.clone(),
                }),
            },
        }
    }

    pub(crate) fn matches_binding(&self, binding: &Value) -> bool {
        match self {
            Self::Git(pin) => {
                binding.get("directory").is_none()
                    && binding["workerCheckout"].as_str() == Some(pin.proof.checkout_identity.as_str())
                    && binding["revision"].as_str() == Some(pin.proof.revision.as_str())
                    && binding["repoId"].as_str() == Some(pin.repo_id.as_str())
                    && binding["subdir"].as_str() == Some(pin.subdir.as_str())
            }
            Self::Directory { directory } => {
                // The admission helper matched `requested` against the durable receipt
                // using these exact header bytes. The native pin binds the physical cwd.
                let binding = &binding["directory"];
                binding["requested"].is_string()
                    && binding["cwd"].as_str().is_some_and(|cwd| Some(cwd) == directory.cwd.to_str())
                    && binding["identity"].as_str() == Some(directory.identity.as_str())
            }
        }
    }

    pub(crate) async fn verify_directories(&self, launch_cwd: Option<&Path>, attempt: Option<&str>) -> Result<()> {
        match self {
            Self::Git(pin) => pin.verify_directories(launch_cwd).await,
            Self::Directory { directory } => directory.verify(launch_cwd, attempt).await,
        }
    }
}

impl GitCheckoutProof {
    fn matches(&self, proof: &Value) -> bool {
        proof["checkoutIdentity"].as_str() == Some(self.checkout_identity.as_str())
            && proof["revision"].as_str() == Some(self.revision.as_str())
    }
}

impl DirectoryPin {
    fn verify_layout(&self, launch_cwd: Option<&Path>) -> Result<()> {
        ensure!(
            self.cwd.is_absolute() && launch_cwd.is_none_or(|cwd| self.cwd.as_os_str() == cwd.as_os_str()),
            "Invalid worker directory layout"
        );
        Ok(())
    }

    pub(crate) fn open_for_exec(&self, launch_cwd: &Path) -> Result<File> {
        self.verify_layout(Some(launch_cwd))?;
        let directory = File::from(
            open(
                &self.cwd,
                OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC,
                Mode::empty(),
            )
            .context("Could not open the admitted worker directory")?,
        );
        let stat = directory
            .metadata()
            .context("Could not identify the opened worker directory")?;
        let observed =
            directory_identity(&stat).context("Opened worker directory is not safely owned")?;
        ensure!(observed == self.identity, "Worker directory changed");
        Ok(directory)
    }

    async fn verify(&self, launch_cwd: Option<&Path>, attempt: Option<&str>) -> Result<()> {
        self.verify_layout(launch_cwd)?;
        let observed = owned_directory_identity(&self.cwd, "Worker directory is not canonical and owned").await?;
        ensure!(observed == self.identity, "Worker directory changed");
        // Recheck after the admission helper hands over the permit. Check the
        // nearest marker, not just the pathname of the old lease directory.
        for root in self.cwd.ancestors() {
            let marker = root.join(".git");
            if let Some(git) = self.git.as_ref().filter(|git| git.repo_root == root) {
                let attempt = attempt.context("Worker Git lease has no launch attempt")?;
                return git.verify(&marker, &observed, attempt).await;
            }
            require_missing(&marker).await?;
        }
        ensure!(self.git.is_none(), "Worker directory Git root changed");
        Ok(())
    }
}

impl DirectoryGitPin {
    async fn verify(&self, marker: &Path, cwd_identity: &str, attempt: &str) -> Result<()> {
        let common = owned_directory_identity(&self.git_dir, "Worker Git lease directory is not canonical and owned").await?;
        let root = owned_directory_identity(&self.repo_root, "Worker Git root is not canonical and owned").await?;
        let metadata = &self.git_metadata.path;
        let observed = owned_directory_identity(metadata, "Worker Git metadata is not canonical and owned").await?;
        ensure!(
            format!("{root}/{common}/{cwd_identity}") == self.checkout_identity && observed == self.git_metadata.identity,
            "Worker directory Git binding changed"
        );
        require_missing(&self.git_dir.join("commondir")).await?;
        if metadata == marker {
            ensure!(self.git_dir == marker, "Worker directory Git lease changed");
        } else {
            require_missing(&metadata.join("config.worktree")).await?;
            let gitfile = read_owned_file(marker, 0o644, GIT_LAYOUT_FILE_LIMIT).await?;
            let location = gitfile.strip_prefix("gitdir: ")
                .map(|path| path.strip_suffix('\n').unwrap_or(path))
                .map(|path| path.strip_suffix('\r').unwrap_or(path))
                .filter(|path| !path.is_empty() && !path.contains(['\r', '\n', '\0']))
                .context("Worker directory Git marker changed")?;
            let worktrees = self.git_dir.join("worktrees");
            let common_path = read_owned_file(&metadata.join("commondir"), 0o644, GIT_LAYOUT_FILE_LIMIT).await?;
            let backlink = read_owned_file(&metadata.join("gitdir"), 0o644, GIT_LAYOUT_FILE_LIMIT).await?;
            ensure!(
                metadata.parent() == Some(worktrees.as_path())
                    && fs::canonicalize(self.repo_root.join(location)).await? == *metadata
                    && common_path.trim_end_matches(['\r', '\n']) == "../.."
                    && Some(backlink.trim_end_matches([' ', '\t', '\r', '\n', '\x0b', '\x0c'])) == marker.to_str(),
                "Worker directory linked Git metadata changed"
            );
        }
        ensure!(
            read_owned_file(&self.git_dir.join("omp-sa-checkout.lock"), 0o600, 128).await? == attempt,
            "Worker directory no longer owns its Git lease"
        );
        Ok(())
    }
}

async fn require_missing(path: &Path) -> Result<()> {
    match fs::symlink_metadata(path).await {
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error.into()),
        Ok(_) => bail!("Worker directory Git layout changed"),
    }
}

async fn read_owned_file(path: &Path, mode: u32, limit: u64) -> Result<String> {
    let flags = i32::try_from((OFlags::NOFOLLOW | OFlags::NONBLOCK).bits())?;
    let file = fs::OpenOptions::new().read(true).custom_flags(flags).open(path).await?;
    let stat = file.metadata().await?;
    ensure!(
        stat.is_file() && stat.uid() == rustix::process::getuid().as_raw()
            && stat.mode() & 0o7777 & !mode == 0 && stat.nlink() == 1 && stat.len() <= limit,
        "Worker Git metadata or lease file is not safely owned"
    );
    let mut contents = String::new();
    file.take(limit + 1).read_to_string(&mut contents).await?;
    ensure!(u64::try_from(contents.len())? <= limit, "Worker Git metadata or lease file is too large");
    Ok(contents)
}

impl GitCheckoutPin {
    async fn verify_directories(&self, launch_cwd: Option<&Path>) -> Result<()> {
        let pinned_cwd = self.repo_root.join(&self.subdir);
        let cwd = launch_cwd.unwrap_or(&pinned_cwd);
        ensure!(
            self.repo_root.is_absolute()
                && self.git_dir == self.repo_root.join(".git")
                && pinned_cwd == cwd
                && (self.subdir.is_empty() || self.subdir.split('/').all(|part| {
                    !part.is_empty() && part != "." && part != ".." && !part.eq_ignore_ascii_case(".git")
                })),
            "Invalid worker-current checkout layout"
        );
        let mut observed = Vec::with_capacity(3);
        for path in [self.repo_root.as_path(), self.git_dir.as_path(), cwd] {
            observed.push(
                owned_directory_identity(path, "Worker-current checkout directory is not canonical and owned").await?,
            );
        }
        ensure!(
            observed.join("/") == self.proof.checkout_identity,
            "Worker-current checkout directories changed"
        );
        Ok(())
    }
}

async fn owned_directory_identity(path: &Path, error: &'static str) -> Result<String> {
    let identity = directory_identity(&fs::symlink_metadata(path).await?).context(error)?;
    ensure!(fs::canonicalize(path).await? == path, "{error}");
    Ok(identity)
}

fn directory_identity(stat: &Metadata) -> Option<String> {
    (stat.is_dir() && stat.uid() == rustix::process::getuid().as_raw() && stat.mode() & 0o022 == 0)
        .then(|| format!("{}:{}", stat.dev(), stat.ino()))
}
