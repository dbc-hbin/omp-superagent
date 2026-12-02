use std::{
    os::unix::fs::MetadataExt,
    path::{Path, PathBuf},
};

use anyhow::{Result, ensure};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::fs;

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CheckoutProof {
    pub(crate) checkout_identity: String,
    pub(crate) revision: String,
}

impl CheckoutProof {
    pub(crate) fn matches(&self, proof: &Value) -> bool {
        proof["checkoutIdentity"].as_str() == Some(&self.checkout_identity)
            && proof["revision"].as_str() == Some(&self.revision)
    }
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CheckoutPin {
    pub(crate) repo_root: PathBuf,
    git_dir: PathBuf,
    pub(crate) subdir: String,
    pub(crate) repo_id: String,
    #[serde(flatten)]
    pub(crate) proof: CheckoutProof,
}

impl CheckoutPin {
    pub(crate) fn cwd(&self) -> PathBuf {
        self.repo_root.join(&self.subdir)
    }

    pub(crate) async fn verify_directories(&self, cwd: &Path) -> Result<()> {
        ensure!(
            self.repo_root.is_absolute()
                && self.git_dir == self.repo_root.join(".git")
                && self.cwd() == cwd
                && (self.subdir.is_empty() || self.subdir.split('/').all(|part| {
                    !part.is_empty() && part != "." && part != ".." && !part.eq_ignore_ascii_case(".git")
                })),
            "Invalid worker-current checkout layout"
        );
        let uid = rustix::process::getuid().as_raw();
        let mut observed = Vec::with_capacity(3);
        for path in [self.repo_root.as_path(), self.git_dir.as_path(), cwd] {
            let stat = fs::symlink_metadata(path).await?;
            ensure!(
                stat.is_dir() && stat.uid() == uid && stat.mode() & 0o022 == 0
                    && fs::canonicalize(path).await? == path,
                "Worker-current checkout directory is not canonical and owned"
            );
            observed.push(format!("{}:{}", stat.dev(), stat.ino()));
        }
        ensure!(
            observed.join("/") == self.proof.checkout_identity,
            "Worker-current checkout directories changed"
        );
        Ok(())
    }
}
