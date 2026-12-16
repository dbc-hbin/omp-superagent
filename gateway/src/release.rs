use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

pub(crate) const COMMAND: &str = "/restart superagent-release";
pub(crate) const TARGET_ENV: &str = "OMP_SUPERAGENT_RELEASE_TARGET";
pub(crate) const SUPERKIT_ROOT_ENV: &str = "OMP_SUPERAGENT_RELEASE_SUPERKIT_ROOT";
pub(crate) const ACTIVE_RELEASE: &str = "gateway:active-release";

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Target {
    pub version: String,
    pub sha256: String,
}

pub(crate) fn version(value: &str) -> Option<[u32; 3]> {
    let mut parts = value.split('.');
    let mut version = [0; 3];
    for item in &mut version {
        let part = parts.next()?;
        if part.is_empty() || (part.len() > 1 && part.starts_with('0'))
            || !part.bytes().all(|byte| byte.is_ascii_digit()) {
            return None;
        }
        *item = part.parse().ok()?;
    }
    parts.next().is_none().then_some(version)
}

impl Target {
    pub fn is_newer(&self, installed: &str) -> bool {
        version(&self.version).zip(version(installed)).is_some_and(|(next, old)| next > old)
            && self.sha256.len() == 64
            && self.sha256.bytes().all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
    }

    pub fn root(&self, state: &Path) -> PathBuf {
        state.join("releases").join(format!("{}-{}", self.version, self.sha256))
            .join("node_modules/omp-superagent")
    }
}
