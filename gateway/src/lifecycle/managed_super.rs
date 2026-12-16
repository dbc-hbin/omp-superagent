use anyhow::{Context, Result, ensure};
use nix::{errno::Errno, sys::signal::{Signal, killpg}, unistd::Pid};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    env, fs,
    os::unix::fs::MetadataExt,
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};
use tokio::{process::Command, time::timeout};

use super::{
    LifecycleConfig,
    fs::{metadata, read_json},
};

const FIXTURE_PACKAGE: &str = "OMP_SUPERAGENT_TEST_MANAGED_SUPERKIT_PATH";
pub(super) const FIXTURE_ROOT: &str = "OMP_SUPERAGENT_TEST_MANAGED_SUPERKIT_ROOT";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Manifest {
    repository: String,
    release_api: String,
    directory: PathBuf,
    check_interval_ms: u64,
    command_timeout_ms: u64,
    probe_timeout_ms: u64,
}

#[derive(Deserialize, PartialEq, Eq)]
struct ReleaseIdentity {
    tag: String,
    sha256: String,
}

fn is_hex(value: &str) -> bool {
    value
        .bytes()
        .all(|ch| ch.is_ascii_digit() || (b'a'..=b'f').contains(&ch))
}

#[derive(Deserialize)]
struct Revision {
    revision: String,
    repository: String,
    branch: Option<String>,
    release: Option<ReleaseIdentity>,
}

pub(super) struct Superkit {
    root: PathBuf,
    package_fixture: Option<PathBuf>,
    root_fixture: bool,
    pub interval: Duration,
}

impl Superkit {
    pub fn load(config: &LifecycleConfig) -> Result<Self> {
        let fixture = env::var_os(FIXTURE_PACKAGE)
            .filter(|path| !path.is_empty())
            .map(PathBuf::from);
        if let Some(path) = fixture {
            return Ok(Self {
                root: PathBuf::new(),
                package_fixture: Some(validate_package(&path)?),
                root_fixture: false,
                interval: Duration::from_secs(3600),
            });
        }
        let manifest: Manifest = read_json(&config.root.join("upstream/super.json"))?;
        ensure!(
            !manifest.repository.is_empty()
                && (manifest.release_api.starts_with("https://")
                    || manifest.release_api.starts_with("http://"))
                && !manifest.directory.as_os_str().is_empty()
                && manifest.check_interval_ms >= 60_000
                && manifest.command_timeout_ms >= 1_000
                && manifest.probe_timeout_ms >= 1_000,
            "Invalid managed Superkit manifest"
        );
        let root_fixture = env::var_os(FIXTURE_ROOT)
            .filter(|path| !path.is_empty())
            .map(PathBuf::from);
        let release_root = env::var_os(crate::release::SUPERKIT_ROOT_ENV).map(PathBuf::from);
        ensure!(
            release_root.as_ref().is_none_or(|path| path.is_absolute()),
            "Managed release Superkit root must be absolute"
        );
        let root = match &root_fixture {
            Some(path) if path.is_absolute() => path.clone(),
            Some(path) => env::current_dir()?.join(path),
            None => release_root.unwrap_or_else(|| config.root.join(manifest.directory)),
        };
        Ok(Self {
            root,
            package_fixture: None,
            root_fixture: root_fixture.is_some(),
            interval: Duration::from_millis(manifest.check_interval_ms),
        })
    }

    pub fn fixture(&self) -> bool {
        self.package_fixture.is_some() || self.root_fixture
    }

    pub(super) fn fixture_root(&self) -> Option<&Path> {
        self.root_fixture.then_some(&self.root)
    }

    pub fn can_update(&self) -> bool {
        self.package_fixture.is_none()
    }

    pub fn release_root(&self) -> Option<&Path> {
        (!self.fixture()).then_some(&self.root)
    }

    fn active(&self) -> Result<(Revision, PathBuf)> {
        let owner = fs::symlink_metadata(&self.root)
            .context("Mandatory managed Superkit is not installed; run bun run prepare:superkit")?;
        ensure!(
            owner.is_dir()
                && owner.uid() == nix::unistd::getuid().as_raw()
                && owner.mode() & 0o077 == 0,
            "Managed Superkit installation is not a private owned directory"
        );
        ensure!(
            fs::read(self.root.join("owner.json"))?
                == br#"{"owner":"omp-superagent-managed-superkit-v1"}"#,
            "Managed Superkit installation has no ownership record"
        );
        let active: Revision = read_json(&self.root.join("active.json"))
            .context("Mandatory managed Superkit is not installed; run bun run prepare:superkit")?;
        ensure!(
            (40..=64).contains(&active.revision.len())
                && is_hex(&active.revision)
                && !active.repository.is_empty(),
            "Invalid managed Superkit active pointer"
        );
        let directory = match &active.release {
            Some(release) => {
                ensure!(
                    !release.tag.is_empty()
                        && release.sha256.len() == 64
                        && is_hex(&release.sha256),
                    "Invalid managed Superkit active release pointer"
                );
                self.root.join("releases").join(&release.sha256)
            }
            None => {
                ensure!(
                    active
                        .branch
                        .as_ref()
                        .is_some_and(|branch| !branch.is_empty()),
                    "Invalid managed Superkit active pointer"
                );
                self.root.join("revisions").join(&active.revision)
            }
        };
        let provenance: Revision = read_json(&directory.join("provenance.json"))?;
        ensure!(
            provenance.revision == active.revision
                && provenance.repository == active.repository
                && provenance.release == active.release,
            "Managed Superkit provenance does not match its active pointer"
        );
        Ok((active, directory.join("package")))
    }

    pub fn package(&self) -> Result<PathBuf> {
        if let Some(path) = &self.package_fixture {
            return Ok(path.clone());
        }
        validate_package(&self.active()?.1)
    }

    pub fn status(&self) -> Result<Value> {
        if let Some(path) = &self.package_fixture {
            return Ok(
                json!({"revision": null, "releaseTag": null, "packagePath": path,
                "upstreamRevision": null, "upstreamReleaseTag": null,
                "checkedAt": null, "error": null, "updating": false, "injected": true}),
            );
        }
        let (active, package) = self.active()?;
        let status = self.root.join("status.json");
        let saved: Value = if metadata(&status)?.is_some() {
            read_json(&status)?
        } else {
            Value::Null
        };
        let release_tag = active.release.as_ref().map(|release| &release.tag);
        Ok(
            json!({"revision": active.revision, "releaseTag": release_tag, "packagePath": package,
            "upstreamRevision": saved["upstreamRevision"], "upstreamReleaseTag": saved["upstreamReleaseTag"],
            "checkedAt": saved["checkedAt"], "error": saved["error"], "updating": saved["updating"] == true}),
        )
    }

    pub async fn update(&self, config: &LifecycleConfig, shutdown: impl Future<Output = ()>) -> Result<()> {
        // The existing installer is a one-shot source maintenance job. It
        // owns the immutable-revision transaction, never a Gateway or HEAD.
        let mut command = Command::new(&config.bun);
        command
            .arg("--no-env-file")
            .arg(config.root.join("scripts/prepare-super.ts"))
            .arg("--latest")
            .current_dir(&config.root)
            .env_clear()
            .envs(config.head_environment())
            .kill_on_drop(true)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        if self.root_fixture || env::var_os(crate::release::SUPERKIT_ROOT_ENV).is_some() {
            command.arg("--root").arg(&self.root);
        }
        run_update(&mut command, shutdown).await
    }
}

// Maintenance owns no HEAD work. Never let its network or lock deadlines
// consume the successor's predecessor-exit window. Signal only our own group.
async fn run_update(command: &mut Command, shutdown: impl Future<Output = ()>) -> Result<()> {
    let mut child = command.process_group(0).spawn()?;
    let group = Pid::from_raw(i32::try_from(child.id().context("Missing installer PID")?)?);
    tokio::select! {
        status = child.wait() => ensure!(status?.success(), "Managed Superkit update failed"),
        () = shutdown => {
            for signal in [Signal::SIGTERM, Signal::SIGKILL] {
                match killpg(group, signal) {
                    Ok(()) | Err(Errno::ESRCH) => {}
                    Err(error) => return Err(error.into()),
                }
                if let Ok(status) = timeout(Duration::from_secs(3), child.wait()).await {
                    status?;
                    return Ok(());
                }
            }
            anyhow::bail!("Managed Superkit installer exit was not confirmed");
        }
    }
    Ok(())
}

fn validate_package(path: &Path) -> Result<PathBuf> {
    ensure!(
        path.is_absolute(),
        "Managed Superkit package must have an absolute path"
    );
    let canonical = fs::canonicalize(path)?;
    let package: Value = read_json(&canonical.join("package.json"))?;
    ensure!(
        package["name"] == "omp-superkit",
        "Managed Superkit package must be named omp-superkit"
    );
    let entries = package["omp"]["extensions"]
        .as_array()
        .filter(|items| !items.is_empty())
        .context("Managed Superkit package has no native extension manifest")?;
    for entry in entries {
        let entry = Path::new(
            entry
                .as_str()
                .filter(|value| !value.is_empty())
                .context("Invalid managed Superkit extension entry")?,
        );
        ensure!(!entry.is_absolute(), "Invalid managed Superkit extension entry");
        let resolved = fs::canonicalize(canonical.join(entry))?;
        ensure!(
            resolved.starts_with(&canonical) && resolved.is_file(),
            "Managed Superkit extension leaves its package"
        );
    }
    Ok(canonical)
}
