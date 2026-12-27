use std::{
    fs::{self, OpenOptions},
    future::Future,
    io::{self, Write},
    os::unix::fs::OpenOptionsExt,
    path::{Path, PathBuf},
    time::{Duration, Instant},
};

use anyhow::Context as _;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use uuid::Uuid;

const VERIFICATION_TIMEOUT: Duration = Duration::from_secs(60);

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ExitVerification {
    #[serde(flatten)]
    pub(crate) host: ExitingHost,
    pub(crate) native_activation_id: String,
    pub(crate) journal_checkpoint: Option<NativeCheckpoint>,
    pub(crate) native_drain_complete: bool,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct NativeCheckpoint {
    pub(crate) activation_id: String,
    pub(crate) leaf_id: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ExitingHost {
    pub(crate) pid: u32,
    pub(crate) owner_pid: u32,
    pub(crate) session_id: String,
    pub(crate) session_file: String,
    pub(crate) code: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) worker_attempt: Option<String>,
    pub(crate) signal: Option<String>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Verification {
    persisted: bool,
    observations_flushed: bool,
}

#[derive(Serialize)]
struct Receipt {
    #[serde(flatten)]
    host: ExitingHost,
    #[serde(flatten)]
    verification: Verification,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum ExitProof {
    Verified,
    Reaped,
    /// The journal is verified, but native events were lost before EOF.
    Undrained,
    Unconfirmed(&'static str),
    TimedOut(&'static str),
}

impl ExitVerification {
    pub(crate) async fn verify_and_publish<F>(
        self, socket_path: &Path, verify: impl FnOnce(Value) -> F,
    ) -> anyhow::Result<ExitProof>
    where F: Future<Output = anyhow::Result<Value>> {
        let deadline = Instant::now() + VERIFICATION_TIMEOUT;
        let input = serde_json::to_value(&self)?;
        let Ok(result) = tokio::time::timeout_at(deadline.into(), verify(input)).await else {
            return Ok(ExitProof::TimedOut("journal verification timed out"));
        };
        let verification: Verification = serde_json::from_value(
            result.context("journal could not be read or verified")?,
        ).context("journal verification did not return its result")?;
        let proof = if !verification.persisted {
            ExitProof::Unconfirmed("native activation unconfirmed")
        } else if !self.native_drain_complete {
            ExitProof::Undrained
        } else if verification.observations_flushed {
            ExitProof::Verified
        } else {
            ExitProof::Reaped
        };
        let receipt = Receipt { host: self.host, verification };
        let socket_path = socket_path.to_owned();
        let Ok(published) = tokio::time::timeout_at(
            deadline.into(),
            tokio::task::spawn_blocking(move || receipt.publish(&socket_path, deadline)),
        ).await else {
            return Ok(ExitProof::TimedOut("exit receipt publication timed out"));
        };
        published.context("exit receipt publication task failed")?
            .context("exit receipt could not be published")?;
        Ok(proof)
    }
}

fn before_deadline(deadline: Instant) -> io::Result<()> {
    if Instant::now() >= deadline {
        return Err(io::Error::new(io::ErrorKind::TimedOut, "Native exit persistence verification timed out"));
    }
    Ok(())
}

impl Receipt {
    fn publish(self, socket_path: &Path, deadline: Instant) -> anyhow::Result<()> {
        let mut receipt = socket_path.as_os_str().to_os_string();
        receipt.push(".exit.json");
        let mut staging = receipt.clone();
        staging.push(format!(".{}", Uuid::new_v4()));
        let (receipt, staging) = (PathBuf::from(receipt), PathBuf::from(staging));
        let bytes = serde_json::to_vec(&self)?;
        before_deadline(deadline)?;
        let mut file = OpenOptions::new().write(true).create_new(true).mode(0o600)
            .open(&staging).context("Could not stage private native exit receipt")?;
        let written = file.write_all(&bytes);
        drop(file);
        if let Err(error) = written
            .and_then(|()| before_deadline(deadline))
            .and_then(|()| fs::rename(&staging, receipt))
        {
            if fs::remove_file(&staging).is_err() {
                eprintln!("Could not remove staged native exit receipt");
            }
            return Err(error).context("Could not publish private native exit receipt");
        }
        Ok(())
    }
}
