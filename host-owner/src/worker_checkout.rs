use std::{
    os::unix::fs::MetadataExt,
    path::{Path, PathBuf},
};

use anyhow::{Result, ensure};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::fs;

#[derive(Serialize)]
#[serde(untagged)]
pub(crate) enum CheckoutProof {
    Git(GitCheckoutProof),
    Directory {
        #[serde(rename = "directoryIdentity")]
        directory_identity: String,
    },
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
            Self::Directory { directory_identity } => {
                proof["directoryIdentity"].as_str() == Some(directory_identity.as_str())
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
            },
        }
    }

    pub(crate) fn matches_proof(&self, proof: &Value) -> bool {
        match self {
            Self::Git(pin) => pin.proof.matches(proof),
            Self::Directory { directory } => {
                proof["directoryIdentity"].as_str() == Some(directory.identity.as_str())
            }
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

    pub(crate) async fn verify_directories(&self, launch_cwd: Option<&Path>) -> Result<()> {
        match self {
            Self::Git(pin) => pin.verify_directories(launch_cwd).await,
            Self::Directory { directory } => directory.verify(launch_cwd).await,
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
    async fn verify(&self, launch_cwd: Option<&Path>) -> Result<()> {
        ensure!(
            self.cwd.is_absolute() && launch_cwd.is_none_or(|cwd| self.cwd.as_os_str() == cwd.as_os_str()),
            "Invalid worker directory layout"
        );
        let observed = owned_directory_identity(&self.cwd, "Worker directory is not canonical and owned").await?;
        ensure!(observed == self.identity, "Worker directory changed");
        Ok(())
    }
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
    let stat = fs::symlink_metadata(path).await?;
    ensure!(
        stat.is_dir() && stat.uid() == rustix::process::getuid().as_raw() && stat.mode() & 0o022 == 0
            && fs::canonicalize(path).await? == path,
        "{error}"
    );
    Ok(format!("{}:{}", stat.dev(), stat.ino()))
}
