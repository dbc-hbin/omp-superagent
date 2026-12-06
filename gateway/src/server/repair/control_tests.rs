use std::{cell::Cell, fs, path::Path};

use anyhow::{anyhow, bail, ensure};
use async_trait::async_trait;
use nix::{errno::Errno, sys::signal::kill, unistd::Pid};
use rusqlite::{Connection, TransactionBehavior};
use tokio::process::Command as ProcessCommand;
use tokio::sync::{Notify, oneshot};

use super::*;
use crate::{
    adapter::{Adapter, Context as AdapterContext, EffectError, Hub as Adapters},
    server::tests::LifecycleFixture,
};

struct LocalMessenger;

#[async_trait]
impl Adapter for LocalMessenger {
    async fn start(&self) -> Result<()> { Ok(()) }
    async fn stop(&self) -> Result<()> { Ok(()) }

    async fn effect(&self, operation: &str, args: &[Value]) -> Result<Value, EffectError> {
        match operation {
            "assertRoute" if args[0]["authorityId"] == "42" => Ok(Value::Null),
            "send" => Ok(json!("local-report")),
            _ => Err(EffectError::rejected("Unexpected fixture operation")),
        }
    }

    async fn attachment(&self, _: &Value, _: &Value) -> Result<reqwest::Response, EffectError> {
        Err(EffectError::rejected("Fixture accepts no attachments"))
    }
}

fn admit(ctx: &AdapterContext, number: u32, text: &str) -> Result<bool> {
    ctx.admit_repair(json!({"kind":"message", "input":{
        "id":format!("telegram:71:99:{number}:original"), "messageId":number.to_string(),
        "route":{"platform":"telegram", "accountId":"71", "authorityId":"42",
            "guildId":null, "channelId":"99", "threadId":null},
        "receivedAt":crate::store::now()?, "text":text, "attachments":[]
    }}))
}

async fn fixture(root: &Path) -> Result<(Arc<Hub>, AdapterContext)> {
    let store = Arc::new(Store::open(root)?);
    let mut ctx = None;
    let adapters = Adapters::with_factory(&json!({"telegram":{}}), store.clone(), |_, _, context| {
        ctx = Some(context);
        Ok(Box::new(LocalMessenger))
    })?;
    let ctx = ctx.unwrap();
    adapters.start().await?;
    adapters.ready.send_replace(true);
    let hub = Arc::new(Hub::new(store, Arc::new(LifecycleFixture), adapters));
    Ok((hub, ctx))
}

#[tokio::test(start_paused = true)]
async fn reader_recovers_after_sqlite_contention_and_shutdown_is_not_held_by_it() -> Result<()> {
    let root = tempfile::tempdir()?;
    let (hub, ctx) = fixture(root.path()).await?;
    assert!(admit(&ctx, 100, "/repair")?);

    let mut writer = Connection::open(root.path().join("coordination.sqlite"))?;
    let opened = Notify::new();
    let shutdown_requested = Cell::new(false);
    let (stop, stopped) = oneshot::channel();
    let reader = hub.run_repairs(async || {
        opened.notify_one();
        Err(anyhow!("This fixture does not start a native process"))
    }, async { let _ = stopped.await; });
    let driver = async {
        let blocker = writer.transaction_with_behavior(TransactionBehavior::Immediate)?;
        assert!(timeout(CLAIM_RETRY * 3, opened.notified()).await.is_err());
        blocker.rollback()?;
        timeout(Duration::from_secs(1), opened.notified()).await?;

        // A later admitted command is also consumed; contention didn't end
        // normal intake or turn the pending opener into a duplicate.
        assert!(admit(&ctx, 101, "/repair")?);
        timeout(Duration::from_secs(1), opened.notified()).await?;
        let _blocker = writer.transaction_with_behavior(TransactionBehavior::Immediate)?;
        shutdown_requested.set(true);
        let _ = stop.send(());
        // Keep the competing writer alive until run_repairs has returned.
        std::future::pending::<Result<()>>().await
    };
    tokio::pin!(driver);
    tokio::select! {
        biased;
        result = &mut driver => result,
        result = timeout(Duration::from_secs(4), reader) => {
            result??;
            assert!(shutdown_requested.get(), "repair reader stopped before the operator's shutdown");
            Ok(())
        },
    }
}

const FIXTURE_LIMIT: Duration = Duration::from_secs(3);

async fn exercise_gated_open(stop_while_opening: bool) -> Result<()> {
    let root = tempfile::tempdir()?;
    let (hub, ctx) = fixture(root.path()).await?;
    let journal = root.path().join("frames");
    let exit_gate = root.path().join("release-exit");
    let open_gate = Notify::new();
    let opened = Notify::new();
    let pid = Cell::new(None);
    let (stop, stopped) = oneshot::channel();
    let reader = hub.run_repairs(async || {
        let mut command = ProcessCommand::new("/bin/sh");
        command.arg("-c").arg(r#"
            directory="$1" frames="$2" exit_gate="$3"
            IFS= read -r frame || exit 1
            printf '%s\n' "$frame" >> "$frames"
            printf '{"type":"response","id":"repair-ready","command":"get_state","success":true,"data":{"sessionFile":"%s/fresh.jsonl","sessionId":"01234567-89ab-4cde-8fab-0123456789ab","messageCount":0,"isSettled":true}}\n' "$directory"
            while IFS= read -r frame; do printf '%s\n' "$frame" >> "$frames"; done
            printf 'eof\n' >> "$frames"
            while [ ! -e "$exit_gate" ]; do /bin/sleep 0.01; done
        "#).arg("fixture").arg(root.path()).arg(&journal).arg(&exit_gate);
        let session = RepairSession::start_fixture(command, root.path()).await?;
        pid.set(session.process_id().map(|id| Pid::from_raw(id as i32)));
        opened.notify_one();
        open_gate.notified().await;
        Ok(session)
    }, async { let _ = stopped.await; });
    tokio::pin!(reader);

    assert!(admit(&ctx, 100, "/repair")?);
    let exercise = async {
        opened.notified().await;
        let pid = pid.get().ok_or_else(|| anyhow!("Expected an owned repair child"))?;
        assert!(admit(&ctx, 101, "/repair close")?);
        let stop = if stop_while_opening {
            stop.send(()).map_err(|_| anyhow!("Reader dropped shutdown input during open"))?;
            // Let the reader observe shutdown before handing it the child.
            tokio::task::yield_now().await;
            None
        } else {
            Some(stop)
        };
        open_gate.notify_one();
        let frames = loop {
            let frames = fs::read_to_string(&journal)?;
            if frames.ends_with("eof\n") { break frames; }
            sleep(Duration::from_millis(10)).await;
        };
        let mut frames = frames.lines();
        assert_eq!(serde_json::from_str::<Value>(frames.next().unwrap())?["type"], "get_state");
        assert_eq!(frames.collect::<Vec<_>>(), ["eof"], "diagnosis reached a cancelled startup");
        assert!(kill(pid, None).is_ok(), "reader must still own the child until it can reap it");
        fs::write(&exit_gate, [])?;
        if let Some(stop) = stop {
            // Prove the local close reaped the session before signaling shutdown.
            while kill(pid, None) != Err(Errno::ESRCH) { sleep(Duration::from_millis(10)).await; }
            stop.send(()).map_err(|_| anyhow!("Reader exited before shutdown"))?;
        }
        Ok::<Pid, anyhow::Error>(pid)
    };
    let pid = tokio::select! {
        biased;
        result = &mut reader => {
            result?;
            bail!("Reader returned before the owned child could close");
        },
        pid = timeout(FIXTURE_LIMIT, exercise) => pid??,
    };
    timeout(FIXTURE_LIMIT, reader).await??;
    ensure!(kill(pid, None) == Err(Errno::ESRCH), "exact repair child was not reaped");
    Ok(())
}

#[tokio::test]
async fn an_admitted_close_during_startup_preempts_the_first_diagnostic_prompt() -> Result<()> {
    exercise_gated_open(false).await
}

#[tokio::test]
async fn shutdown_during_startup_awaits_the_owned_child_and_never_prompts_it() -> Result<()> {
    exercise_gated_open(true).await
}
