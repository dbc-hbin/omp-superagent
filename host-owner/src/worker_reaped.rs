use std::{path::Path, process};

use anyhow::Context as _;
use serde::Serialize;
use tokio::{fs, io::AsyncWriteExt as _};
use uuid::Uuid;

/// Independent from session verification. Only the process that waited for its
/// own stock child can issue this record; the worker also checks the owner died.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ReapedChild<'a> {
    worker_attempt: &'a str,
    session_file: &'a str,
    pid: u32,
    owner_pid: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    settled_session_id: Option<&'a str>,
}

pub(crate) async fn publish(
    socket: &Path,
    attempt: &str,
    session_file: &str,
    pid: u32,
    settled_session_id: Option<&str>,
) -> anyhow::Result<()> {
    let record = ReapedChild {
        worker_attempt: attempt,
        session_file,
        pid,
        owner_pid: process::id(),
        settled_session_id,
    };
    let bytes = serde_json::to_vec(&record)?;
    let path = socket.with_added_extension("reaped.json");
    let staging = path.with_extension(format!("json.{}", Uuid::new_v4()));
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&staging)
        .await
        .context("Could not stage a worker child exit record")?;
    let written = async {
        file.write_all(&bytes).await?;
        file.sync_all().await
    }
    .await;
    drop(file);
    let published = match written {
        Ok(()) => fs::rename(&staging, &path).await,
        Err(error) => Err(error),
    };
    if let Err(error) = published {
        if fs::remove_file(&staging).await.is_err() {
            eprintln!("Could not remove a staged worker child exit record");
        }
        return Err(error).context("Could not publish a worker child exit record");
    }
    Ok(())
}
