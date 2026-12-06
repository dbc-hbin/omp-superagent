mod commands;
mod exit_receipt;
mod inventory;
#[path = "../../native-journal/format.rs"]
mod journal_format;
#[path = "../../native-journal/scan.rs"]
mod journal_scan;
mod model_journal;
mod owner;
mod projection;
mod recovery_journal;
mod rpc_chunk;
mod transport;
mod wire;
mod worker_attach;
mod worker_attachments;
mod worker_checkout;
mod worker_reaped;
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
    if path.as_os_str() == owner::native_exec::MODE {
        return finish_owner(owner::native_exec::run(args), true).await;
    }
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

    finish_owner(
        owner::run(path).await,
        env::var_os("OMP_SUPERAGENT_WORKER_ATTEMPT").is_some(),
    )
    .await
}

async fn finish_owner(outcome: anyhow::Result<owner::Termination>, worker: bool) -> ExitCode {
    match outcome {
        Ok(owner::Termination::Return(code)) => code,
        Ok(owner::Termination::WorkerCleanupTimedOut) => {
            // The child has been reaped and run has dropped the listener.
            // Dropping Tokio instead would wait indefinitely for any blocking
            // filesystem task that held up the proof or socket cleanup.
            exit_worker_without_io();
        }
        Err(error) => {
            // The top-level context is fixed; inputs, paths and helper errors are private.
            if worker {
                if owner::report_worker_failure(format!("Host owner: {error}"))
                    .await
                    .is_err()
                {
                    exit_worker_without_io();
                }
            } else {
                eprintln!("Host owner: {error}");
            }
            ExitCode::FAILURE
        }
    }
}

fn exit_worker_without_io() -> ! {
    unsafe extern "C" {
        fn _exit(status: std::ffi::c_int) -> !;
    }
    // SAFETY: POSIX _exit terminates the process without Rust destructors,
    // stdio flushing or libc exit handlers. The owner has already returned.
    unsafe { _exit(rustix::process::EXIT_FAILURE) }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[tokio::test]
    async fn timed_out_remote_owner_exits_with_a_started_blocking_cleanup() {
        const CHILD: &str = "OMP_SUPERAGENT_TEST_BLOCKED_OWNER_EXIT";
        if env::var_os(CHILD).is_some() {
            let (started, observed) = tokio::sync::oneshot::channel();
            let blocked = tokio::task::spawn_blocking(move || {
                // Simulate a stuck worker log write holding the real stderr lock.
                let _stderr = std::io::stderr().lock();
                started.send(()).unwrap();
                loop {
                    std::thread::park();
                }
            });
            observed.await.unwrap();
            let timed_out = owner::bound_worker_cleanup(blocked, Duration::from_millis(20))
                .await
                .unwrap_err();
            let _ = finish_owner(Ok(timed_out), true).await;
            panic!("the timed-out remote owner must exit before runtime shutdown");
        }

        let mut child = tokio::process::Command::new(env::current_exe().unwrap());
        child
            .args([
                "--exact",
                "tests::timed_out_remote_owner_exits_with_a_started_blocking_cleanup",
                "--nocapture",
            ])
            .env(CHILD, "1")
            .kill_on_drop(true);
        let status = tokio::time::timeout(Duration::from_secs(5), child.status())
            .await
            .expect("the remote owner still waited for a timed-out cleanup task")
            .unwrap();
        assert_eq!(status.code(), Some(1));
    }
}
