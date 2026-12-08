use anyhow::{Context, Result, ensure};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    env, fs,
    os::unix::fs::MetadataExt,
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};
use tokio::process::Command;

use super::{
    LifecycleConfig,
    fs::{metadata, read_json},
};

const FIXTURE_PACKAGE: &str = "OMP_SUPERAGENT_TEST_MANAGED_ULW_PATH";
const FIXTURE_ROOT: &str = "OMP_SUPERAGENT_TEST_MANAGED_ULW_ROOT";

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

pub(super) struct Ulw {
    root: PathBuf,
    package_fixture: Option<PathBuf>,
    root_fixture: bool,
    pub interval: Duration,
}

impl Ulw {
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
            "Invalid managed ULW manifest"
        );
        let root_fixture = env::var_os(FIXTURE_ROOT)
            .filter(|path| !path.is_empty())
            .map(PathBuf::from);
        let release_root = env::var_os(crate::release::ULW_ROOT_ENV).map(PathBuf::from);
        ensure!(
            release_root.as_ref().is_none_or(|path| path.is_absolute()),
            "Managed release ULW root must be absolute"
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

    pub fn can_update(&self) -> bool {
        self.package_fixture.is_none()
    }

    pub fn release_root(&self) -> Option<&Path> {
        (!self.fixture()).then_some(&self.root)
    }

    fn active(&self) -> Result<(Revision, PathBuf)> {
        let owner = fs::symlink_metadata(&self.root)
            .context("Mandatory managed ULW is not installed; run bun run prepare:ulw")?;
        ensure!(
            owner.is_dir()
                && owner.uid() == nix::unistd::getuid().as_raw()
                && owner.mode() & 0o077 == 0,
            "Managed ULW installation is not a private owned directory"
        );
        ensure!(
            fs::read(self.root.join("owner.json"))?
                == br#"{"owner":"omp-superagent-managed-ulw-v1"}"#,
            "Managed ULW installation has no ownership record"
        );
        let active: Revision = read_json(&self.root.join("active.json"))
            .context("Mandatory managed ULW is not installed; run bun run prepare:ulw")?;
        ensure!(
            (40..=64).contains(&active.revision.len())
                && is_hex(&active.revision)
                && !active.repository.is_empty(),
            "Invalid managed ULW active pointer"
        );
        let directory = match &active.release {
            Some(release) => {
                ensure!(
                    !release.tag.is_empty()
                        && release.sha256.len() == 64
                        && is_hex(&release.sha256),
                    "Invalid managed ULW active release pointer"
                );
                self.root.join("releases").join(&release.sha256)
            }
            None => {
                ensure!(
                    active
                        .branch
                        .as_ref()
                        .is_some_and(|branch| !branch.is_empty()),
                    "Invalid managed ULW active pointer"
                );
                self.root.join("revisions").join(&active.revision)
            }
        };
        let provenance: Revision = read_json(&directory.join("provenance.json"))?;
        ensure!(
            provenance.revision == active.revision
                && provenance.repository == active.repository
                && provenance.release == active.release,
            "Managed ULW provenance does not match its active pointer"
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

    pub async fn update(&self, config: &LifecycleConfig) -> Result<()> {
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
        if self.root_fixture || env::var_os(crate::release::ULW_ROOT_ENV).is_some() {
            command.arg("--root").arg(&self.root);
        }
        ensure!(
            command.status().await?.success(),
            "Managed ULW update failed"
        );
        Ok(())
    }
}

fn validate_package(path: &Path) -> Result<PathBuf> {
    ensure!(
        path.is_absolute(),
        "Managed ULW package must have an absolute path"
    );
    let canonical = fs::canonicalize(path)?;
    let package: Value = read_json(&canonical.join("package.json"))?;
    ensure!(
        matches!(package["name"].as_str(), Some("omp-superkit" | "omp-ulw")),
        "Managed ULW package has no native extension manifest"
    );
    let entries = package["omp"]["extensions"]
        .as_array()
        .filter(|items| !items.is_empty())
        .context("Managed ULW package has no native extension manifest")?;
    for entry in entries {
        let entry = Path::new(
            entry
                .as_str()
                .filter(|value| !value.is_empty())
                .context("Invalid managed ULW extension entry")?,
        );
        ensure!(!entry.is_absolute(), "Invalid managed ULW extension entry");
        let resolved = fs::canonicalize(canonical.join(entry))?;
        ensure!(
            resolved.starts_with(&canonical) && resolved.is_file(),
            "Managed ULW extension leaves its package"
        );
    }
    Ok(canonical)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    #[test]
    fn loads_legacy_and_extension_only_release_packages_and_reports_tags() -> Result<()> {
        let fixture = tempfile::tempdir()?;
        let root = fixture.path().canonicalize()?;
        fs::set_permissions(&root, fs::Permissions::from_mode(0o700))?;
        fs::write(
            root.join("owner.json"),
            br#"{"owner":"omp-superagent-managed-ulw-v1"}"#,
        )?;
        let ulw = Ulw {
            root: root.clone(),
            package_fixture: None,
            root_fixture: false,
            interval: Duration::from_secs(3600),
        };
        let revision = "a".repeat(40);
        let digest = "b".repeat(64);
        let legacy = root.join("revisions").join(&revision);
        let released = root.join("releases").join(&digest);
        fs::write(
            root.join("status.json"),
            br#"{"upstreamReleaseTag":"v1.2.4"}"#,
        )?;
        for (directory, metadata, tag) in [
            (legacy, json!({"branch": "refs/heads/main"}), Value::Null),
            (
                released,
                json!({"release": {"tag": "v1.2.3", "sha256": digest}}),
                json!("v1.2.3"),
            ),
        ] {
            let package = directory.join("package");
            if tag.is_null() {
                fs::create_dir_all(package.join("skills"))?;
            } else {
                fs::create_dir_all(&package)?;
            }
            fs::write(package.join("index.ts"), "")?;
            fs::write(
                package.join("package.json"),
                br#"{"name":"omp-superkit","omp":{"extensions":["./index.ts"]}}"#,
            )?;
            let mut pointer = metadata;
            pointer["revision"] = json!(revision);
            pointer["repository"] = json!("https://github.com/dbc-hbin/omp-superkit.git");
            let bytes = serde_json::to_vec(&pointer)?;
            fs::write(directory.join("provenance.json"), &bytes)?;
            fs::write(root.join("active.json"), &bytes)?;
            assert_eq!(ulw.package()?, package);
            let status = ulw.status()?;
            assert_eq!(status["packagePath"], json!(package));
            assert_eq!(status["releaseTag"], tag);
            assert_eq!(status["upstreamReleaseTag"], "v1.2.4");
        }
        Ok(())
    }
}
