use anyhow::{Context, Result, ensure};
use std::{
    collections::BTreeMap,
    env,
    ffi::{OsStr, OsString},
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt, BufReader},
    process::{Child, ChildStdin, ChildStdout, Command},
    sync::{Semaphore, oneshot},
    time::{Instant, error::Elapsed, timeout, timeout_at},
};

use super::LifecycleConfig;

const OPERATION_TIMEOUT: Duration = Duration::from_secs(30);
pub(super) const OUTPUT_LIMIT: u64 = 16 * 1024 * 1024;

impl LifecycleConfig {
    /// Refuse unsupported profiles without changing native settings or creating state.
    pub(super) async fn preflight_memory(&self) -> Result<()> {
        let result = async {
            ensure!(
                self.check_memory("preflight").await?,
                "Native OMP memory profile cannot be prepared"
            );
            Ok(())
        }
        .await;
        if result.is_err() {
            eprintln!(
                "Managed sessions require an enabled native OMP memory backend. \
                 Run omp-sa doctor with the same configuration and native profile."
            );
        }
        result
    }

    /// Read back enabled memory without granting permission to repair it.
    pub(super) async fn memory_enabled(&self) -> Result<bool> {
        self.check_memory("enabled").await
    }

    async fn check_memory(&self, operation: &str) -> Result<bool> {
        let (_, args) = self
            .command
            .split_first()
            .context("No OMP executable provided")?;
        let mut check = bun(self, &self.head_environment());
        check
            .arg(self.root.join("src/managed-memory-helper.ts"))
            .arg(operation)
            .args(args);
        tagged_output(
            &capture(check, None, OPERATION_TIMEOUT).await?,
            "MANAGED_MEMORY ",
        )
    }
}

pub(super) async fn inspect_omp(
    config: &LifecycleConfig,
    environment: &BTreeMap<OsString, OsString>,
) -> Result<(Vec<String>, &'static str)> {
    use nix::unistd::{AccessFlags, access};
    let (program, tail) = config
        .command
        .split_first()
        .context("No OMP executable provided")?;
    let path = if Path::new(program).is_absolute() {
        PathBuf::from(program)
    } else {
        let search = environment
            .get(OsStr::new("PATH"))
            .context("Cannot resolve OMP executable without PATH")?;
        env::split_paths(search)
            .filter(|path| !path.as_os_str().is_empty())
            .map(|dir| dir.join(program))
            .find(|path| path.is_file() && access(path, AccessFlags::X_OK).is_ok())
            .context("Cannot find configured stock OMP executable on PATH")?
    };
    let version = omp_probe(&path, environment, &["--version"], Duration::from_secs(10)).await?;
    let identification = version
        .trim()
        .strip_prefix("omp/")
        .filter(|id| !id.is_empty() && !id.contains(char::is_whitespace));
    ensure!(
        identification.is_some(),
        "Configured executable did not identify as stock OMP"
    );
    let help = omp_probe(&path, environment, &["--help"], OPERATION_TIMEOUT).await?;
    ensure!(
        ["--mode", "--resume", "--extension", "--model"]
            .into_iter()
            .all(|flag| has_flag(&help, flag))
            && help
                .split(|ch: char| !ch.is_ascii_alphanumeric() && ch != '_' && ch != '-')
                .any(|word| word == "rpc-ui"),
        "Installed stock OMP is missing RPC, session, extension, or model capabilities"
    );
    let process_help = omp_probe(&path, environment, &["ps", "--help"], OPERATION_TIMEOUT).await?;
    let backend = match (
        has_flag(&process_help, "--global"),
        has_flag(&process_help, "--signal"),
    ) {
        (true, false) => "broker",
        (false, true) => "daemon",
        (true, true) | (false, false) => {
            anyhow::bail!("Installed stock OMP process ownership interface is unrecognized")
        }
    };
    let path = if path.is_absolute() {
        path
    } else {
        env::current_dir()?.join(path)
    };
    let path = path
        .into_os_string()
        .into_string()
        .map_err(|_| anyhow::anyhow!("OMP executable path is not UTF-8"))?;
    let command = std::iter::once(path).chain(tail.iter().cloned()).collect();
    Ok((command, backend))
}

fn has_flag(help: &str, flag: &str) -> bool {
    help.match_indices(flag).any(|(offset, matched)| {
        help[offset + matched.len()..]
            .starts_with(|ch: char| ch.is_whitespace() || ch == ',' || ch == '=')
    })
}

async fn omp_probe(
    path: &Path,
    environment: &BTreeMap<OsString, OsString>,
    args: &[&str],
    limit: Duration,
) -> Result<String> {
    let mut command = Command::new(path);
    command.args(args).env_clear().envs(environment);
    Ok(String::from_utf8(capture(command, None, limit).await?)?)
}

pub(super) fn bun(config: &LifecycleConfig, environment: &BTreeMap<OsString, OsString>) -> Command {
    let mut command = Command::new(&config.bun);
    command
        .args(["--no-env-file", "--no-install"])
        .env_clear()
        .envs(environment)
        .current_dir(&config.cwd);
    command
}

pub(super) async fn session_id(path: &Path) -> Result<Option<String>> {
    let path = path.to_owned();
    await_journal_read(move || crate::journal_header::read_session_id(&path)).await
}

pub(super) async fn verify_session_journal(path: &Path, expected_id: &str) -> Result<bool> {
    let path = path.to_owned();
    let id = expected_id.to_owned();
    let deadline = std::time::Instant::now() + OPERATION_TIMEOUT;
    await_journal_read(move || crate::journal_scan::scan(&path, &id, deadline, |_| {})).await
}

async fn await_journal_read<T: Send + 'static>(
    read: impl FnOnce() -> std::io::Result<T> + Send + 'static,
) -> Result<T> {
    // One Gateway owns one HEAD. A filesystem read already in the kernel
    // cannot be cancelled by dropping its future. Keep the slot until the
    // read itself finishes, without making Tokio join a stalled thread on exit.
    static SLOT: Semaphore = Semaphore::const_new(1);
    timeout(OPERATION_TIMEOUT, async {
        let permit = SLOT.acquire().await?;
        let (sender, receiver) = oneshot::channel();
        std::thread::Builder::new()
            .name("head-journal".into())
            .spawn(move || {
                let _permit = permit;
                // A caller that timed out must not consume this stale result.
                let _ = sender.send(read());
            })
            .context("Could not start native session journal read")?;
        receiver.await.context("Native session journal reader stopped")?
            .context("Gateway Host session journal is unavailable")
    }).await.context("Native session journal read timed out")?
}

pub(super) fn tagged_output<T: serde::de::DeserializeOwned>(
    bytes: &[u8],
    prefix: &str,
) -> Result<T> {
    let output = std::str::from_utf8(bytes)?;
    let data = output
        .lines()
        .rev()
        .find_map(|line| line.strip_prefix(prefix))
        .context("Required stock OMP operation did not report a result")?;
    Ok(serde_json::from_str(data)?)
}

pub(super) async fn capture(
    command: Command,
    data: Option<&[u8]>,
    limit: Duration,
) -> Result<Vec<u8>> {
    capture_bounded(command, data, limit, OUTPUT_LIMIT).await
}

pub(crate) async fn capture_bounded(
    command: Command,
    data: Option<&[u8]>,
    limit: Duration,
    output_limit: u64,
) -> Result<Vec<u8>> {
    HelperProcess::spawn(command, data.is_some())?
        .finish(data, Instant::now() + limit, output_limit, "Stock OMP operation timed out")
        .await
}

/// Own the helper and both pipes across discovery and preparation. Buffered
/// bytes belong to the process, so crossing a phase cannot discard early output.
pub(super) struct HelperProcess {
    child: Child,
    input: Option<ChildStdin>,
    pub output: BufReader<ChildStdout>,
}

impl HelperProcess {
    pub fn spawn(mut command: Command, input: bool) -> Result<Self> {
        let mut child = command
            .stdin(if input { Stdio::piped() } else { Stdio::null() })
            .stdout(Stdio::piped()).stderr(Stdio::null()).kill_on_drop(true)
            .spawn().context("Could not start stock OMP operation")?;
        let input = child.stdin.take();
        let output = BufReader::with_capacity(4096,
            child.stdout.take().context("Stock OMP output was not piped")?);
        Ok(Self { child, input, output })
    }

    pub async fn write(&mut self, bytes: &[u8]) -> Result<()> {
        let input = self.input.as_mut().context("Stock OMP input was not piped")?;
        input.write_all(bytes).await?;
        input.flush().await?;
        Ok(())
    }

    pub async fn settle<T>(
        &mut self, outcome: std::result::Result<Result<T>, Elapsed>,
        deadline: Instant, timed_out: &'static str,
    ) -> Result<T> {
        let result = outcome.context(timed_out).and_then(|result| result);
        if result.is_err() {
            self.input.take();
            let _ = self.child.start_kill();
            // Cleanup shares the phase deadline; inherited pipes cannot extend it.
            let _ = timeout_at(deadline, self.child.wait()).await;
        }
        result
    }

    async fn exited(&mut self) -> Result<()> {
        ensure!(self.child.wait().await?.success(),
            "Stock OMP operation failed; private diagnostics suppressed");
        Ok(())
    }

    pub async fn wait(mut self, deadline: Instant, timed_out: &'static str) -> Result<()> {
        self.input.take();
        let outcome = timeout_at(deadline, self.exited()).await;
        self.settle(outcome, deadline, timed_out).await
    }

    pub async fn finish(mut self, data: Option<&[u8]>, deadline: Instant,
        output_limit: u64, timed_out: &'static str) -> Result<Vec<u8>> {
        let outcome = timeout_at(deadline, async {
            let input = self.input.take();
            let write = async {
                if let Some(data) = data {
                    input.context("Stock OMP input was not piped")?.write_all(data).await?;
                }
                Ok::<_, anyhow::Error>(())
            };
            let mut buffer = Vec::new();
            let read = async {
                (&mut self.output).take(output_limit + 1).read_to_end(&mut buffer).await?;
                ensure!(u64::try_from(buffer.len())? <= output_limit,
                    "Stock OMP output exceeded its bound");
                Ok::<_, anyhow::Error>(())
            };
            tokio::try_join!(write, read)?;
            self.exited().await?;
            Ok(buffer)
        }).await;
        self.settle(outcome, deadline, timed_out).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn bounded_children_exit_and_are_reaped_after_cancel_timeout_or_overflow() -> Result<()> {
        use nix::{errno::Errno, sys::signal::kill, unistd::Pid};
        for mode in ["cancel", "timeout", "overflow"] {
            let root = tempfile::tempdir()?;
            let pid_file = root.path().join("child.pid");
            let mut command = Command::new("bun");
            command.args(["--no-env-file", "--no-install", "-e",
                "await Bun.write(Bun.argv[1], String(process.pid)); if (Bun.argv[2] === 'overflow') await Bun.write(Bun.stdout, 'xxxx'); setInterval(() => {}, 1000);"])
                .arg(&pid_file).arg(mode).env_clear()
                .env("PATH", std::env::var_os("PATH").unwrap_or_default());
            let task = tokio::spawn(capture_bounded(command, None, Duration::from_secs(2), 3));
            let pid = timeout(Duration::from_secs(5), async {
                loop {
                    if let Ok(text) = tokio::fs::read_to_string(&pid_file).await
                        && let Ok(pid) = text.parse::<i32>() { break Pid::from_raw(pid); }
                    tokio::time::sleep(Duration::from_millis(5)).await;
                }
            }).await?;
            if mode == "cancel" {
                task.abort();
                assert!(task.await.unwrap_err().is_cancelled());
            } else {
                assert!(task.await?.is_err(), "{mode}");
            }
            timeout(Duration::from_secs(5), async {
                while kill(pid, None) != Err(Errno::ESRCH) {
                    tokio::time::sleep(Duration::from_millis(5)).await;
                }
            }).await.context("stopped child still exists or was not reaped")?;
        }
        Ok(())
    }

    #[tokio::test]
    async fn preflight_rejects_a_competing_session_header_even_when_identity_is_readable() -> Result<()> {
        let root = tempfile::tempdir()?;
        let path = root.path().join("head.jsonl");
        let valid = "{\"type\":\"session\",\"id\":\"head\"}\n{\"type\":\"custom\",\"id\":\"1\"}\n";
        std::fs::write(&path, valid)?;
        assert!(verify_session_journal(&path, "head").await?);
        std::fs::write(&path, format!("{valid}{{\"type\":\n\"session\",\"id\":\"head\"}}\n"))?;
        assert_eq!(session_id(&path).await?.as_deref(), Some("head"));
        assert!(!verify_session_journal(&path, "head").await?);
        Ok(())
    }

    #[tokio::test]
    async fn a_cancelled_header_read_keeps_its_slot_but_never_supplies_the_next_identity() -> Result<()> {
        let (entered, started) = oneshot::channel();
        let (release, stalled) = std::sync::mpsc::channel();
        let first = tokio::spawn(await_journal_read(move || {
            entered.send(()).unwrap();
            stalled.recv().unwrap();
            Ok(Some("old"))
        }));
        started.await?;
        first.abort(); // Like the operation deadline, this drops the waiter, not the syscall.
        assert!(first.await.unwrap_err().is_cancelled());
        let retry = await_journal_read(|| Ok(Some("current")));
        tokio::pin!(retry);
        assert!(timeout(Duration::from_millis(50), &mut retry).await.is_err());
        release.send(())?;
        assert_eq!(retry.await?, Some("current"));
        Ok(())
    }
}
