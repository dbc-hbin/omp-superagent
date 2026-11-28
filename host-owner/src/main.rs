mod commands;
mod exit_receipt;
mod inventory;
#[path = "../../native-journal/format.rs"]
mod journal_format;
#[path = "../../native-journal/scan.rs"]
mod journal_scan;
mod owner;
mod projection;
mod rpc_chunk;
mod transport;
mod wire;
mod worker_attach;
mod worker_rpc;
mod worker_serve;

use std::{env, path::PathBuf, process::ExitCode};

#[tokio::main(flavor = "current_thread")]
async fn main() -> ExitCode {
    let mut args = env::args_os().skip(1);
    let Some(path) = args.next().map(PathBuf::from) else {
        eprintln!("Usage: omp-host-owner <absolute owner.json>");
        return ExitCode::FAILURE;
    };
    if path.as_os_str() == "--worker-serve" {
        return match worker_serve::run(args).await {
            Ok(()) => ExitCode::SUCCESS,
            Err(error) => {
                eprintln!("Worker transport: {error}");
                ExitCode::FAILURE
            }
        };
    }
    if !path.is_absolute() || args.next().is_some() {
        eprintln!("Usage: omp-host-owner <absolute owner.json>");
        return ExitCode::FAILURE;
    }

    finish_owner(owner::run(path).await)
}

fn finish_owner(outcome: anyhow::Result<owner::Termination>) -> ExitCode {
    match outcome {
        Ok(owner::Termination::Return(code)) => code,
        Ok(owner::Termination::UnverifiedWorkerTimeout) => {
            // The child has been reaped and run has already dropped the listener
            // and its socket guard. Dropping Tokio instead would wait indefinitely
            // for a verifier blocked in filesystem I/O after our deadline.
            std::process::exit(1);
        }
        Err(error) => {
            // The top-level context is fixed; inputs, paths and helper errors are private.
            eprintln!("Host owner: {error}");
            ExitCode::FAILURE
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[tokio::test]
    async fn timed_out_remote_owner_exits_with_a_started_blocking_verifier() {
        const CHILD: &str = "OMP_SUPERAGENT_TEST_BLOCKED_OWNER_EXIT";
        if env::var_os(CHILD).is_some() {
            let (started, observed) = tokio::sync::oneshot::channel();
            tokio::task::spawn_blocking(move || {
                started.send(()).unwrap();
                loop {
                    std::thread::park();
                }
            });
            observed.await.unwrap();
            let _ = finish_owner(Ok(owner::Termination::UnverifiedWorkerTimeout));
            panic!("the timed-out remote owner must exit before runtime shutdown");
        }

        let mut child = tokio::process::Command::new(env::current_exe().unwrap());
        child.args([
            "--exact",
            "tests::timed_out_remote_owner_exits_with_a_started_blocking_verifier",
        ])
        .env(CHILD, "1")
        .kill_on_drop(true);
        let status = tokio::time::timeout(Duration::from_secs(5), child.status())
            .await
            .expect("the remote owner still waited for a timed-out blocking task")
            .unwrap();
        assert_eq!(status.code(), Some(1));
    }
}
