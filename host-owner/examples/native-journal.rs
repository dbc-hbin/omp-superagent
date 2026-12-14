//! Test the SDK journal bridge and the owner's actual receipt publisher.
//! This is a Cargo example, not a packaged command.
#[path = "../src/exit_receipt.rs"]
mod exit_receipt;

use std::{env, io, path::PathBuf, process::{ExitCode, Stdio}};

use anyhow::{Context as _, bail};
use exit_receipt::{ExitProof, ExitVerification, ExitingHost, NativeCheckpoint};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::{io::AsyncWriteExt, process::Command};

async fn sdk(operation: &str, input: &impl Serialize) -> anyhow::Result<Value> {
    let mut child = Command::new(env::var_os("OMP_TEST_BUN").context("Missing fixture Bun")?)
        .arg("--no-env-file").arg("--no-install")
        .arg(env::var_os("OMP_TEST_JOURNAL_HELPER").context("Missing fixture SDK helper")?).arg(operation)
        .current_dir("/").stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null())
        .kill_on_drop(true).spawn()?;
    let mut stdin = child.stdin.take().context("Missing fixture stdin")?;
    stdin.write_all(&serde_json::to_vec(input)?).await?;
    drop(stdin);
    let output = child.wait_with_output().await?;
    anyhow::ensure!(output.status.success(), "SDK journal operation failed");
    Ok(serde_json::from_slice(&output.stdout)?)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ExitInput {
    pid: u32,
    owner_pid: u32,
    session_id: String,
    native_activation_id: String,
    code: Option<i32>,
    signal: Option<String>,
    worker_attempt: Option<String>,
    journal_checkpoint: Option<NativeCheckpoint>,
    native_drain_complete: bool,
}

async fn run() -> anyhow::Result<bool> {
    let mut args = env::args().skip(1);
    let operation = args.next().context("Missing fixture operation")?;
    let session_file = args.next().context("Missing fixture journal path")?;
    match operation.as_str() {
        "session-id" => {
            let id = sdk("journal", &serde_json::json!({ "path": session_file })).await?;
            println!("{}", serde_json::to_string(&id)?);
            Ok(true)
        }
        "exit" => {
            let socket_path = PathBuf::from(args.next().context("Missing fixture socket path")?);
            let input: ExitInput = serde_json::from_reader(io::stdin().lock())?;
            let exit = ExitVerification {
                host: ExitingHost {
                    pid: input.pid,
                    owner_pid: input.owner_pid,
                    session_id: input.session_id,
                    session_file,
                    code: input.code,
                    worker_attempt: input.worker_attempt,
                    signal: input.signal,
                },
                native_activation_id: input.native_activation_id,
                journal_checkpoint: input.journal_checkpoint,
                native_drain_complete: input.native_drain_complete,
            };
            Ok(matches!(exit.verify_and_publish(&socket_path, |input| async move {
                sdk("verify-exit", &input).await
            }).await?, ExitProof::Verified | ExitProof::Reaped))
        }
        _ => bail!("Unknown fixture operation"),
    }
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> ExitCode {
    match run().await {
        Ok(true) => ExitCode::SUCCESS,
        Ok(false) | Err(_) => {
            eprintln!("Native journal operation did not confirm its result");
            ExitCode::FAILURE
        }
    }
}
