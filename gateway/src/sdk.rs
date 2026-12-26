//! Private SDK child transport. Native admission and effect receipts remain authoritative.
use std::{
    collections::HashMap,
    path::PathBuf,
    process::Stdio,
    sync::{Arc, Mutex as SyncMutex, atomic::{AtomicU64, Ordering}},
    time::Duration,
};

use anyhow::{Context, ensure};
use serde_json::{Value, json};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    process::{ChildStdin, Command},
    sync::{Mutex, mpsc, oneshot},
};
use tokio_util::task::AbortOnDropHandle;

const LIMIT: usize = 24 * 1024 * 1024;
type Pending = Arc<SyncMutex<HashMap<u64, oneshot::Sender<Value>>>>;

/// One SDK child per adapter. Poll the platform's launch future only while holding the slot.
#[derive(Default)]
pub(crate) struct Worker(Mutex<Option<Client>>);

impl Worker {
    pub(crate) async fn get_or_start<E>(&self, open: impl Future<Output = Result<Client, E>>) -> Result<Client, E> {
        let mut worker = self.0.lock().await;
        if let Some(client) = worker.as_ref() { return Ok(client.clone()); }
        let client = open.await?;
        *worker = Some(client.clone());
        Ok(client)
    }

    pub(crate) async fn replace<E>(&self, open: impl Future<Output = Result<Client, E>>) -> Result<(), E> {
        let mut worker = self.0.lock().await;
        if let Some(old) = worker.as_ref() { old.close().await; }
        *worker = Some(open.await?);
        Ok(())
    }

    pub(crate) async fn close(&self) {
        if let Some(client) = self.0.lock().await.take() { client.close().await; }
    }
}

#[derive(Clone)]
pub(crate) struct Client(Arc<Inner>);

struct Inner {
    #[cfg(test)]
    pid: u32,
    input: Mutex<ChildStdin>,
    pending: Pending,
    events: Mutex<Option<mpsc::Receiver<Value>>>,
    next: AtomicU64,
    task: Mutex<Option<AbortOnDropHandle<()>>>,
}

fn failure() -> Value { json!({"kind":"transport"}) }

impl Client {
    pub(crate) async fn start(platform: &str, config: Value) -> anyhow::Result<Self> {
        let root = if cfg!(test) {
            PathBuf::from(env!("CARGO_MANIFEST_DIR")).parent().unwrap().to_owned()
        } else { crate::lifecycle::launcher_path("OMP_SUPERAGENT_ROOT")? };
        let bun = if cfg!(test) {
            std::env::var_os("OMP_SUPERAGENT_BUN").map(PathBuf::from).unwrap_or_else(|| "bun".into())
        } else { crate::lifecycle::launcher_path("OMP_SUPERAGENT_BUN")? };
        let (script, expected): (&str, &[u8]) = match platform {
            "slack" => ("src/gateway/slack-sdk.ts", include_bytes!("../../src/gateway/slack-sdk.ts")),
            "telegram" => ("src/gateway/telegram-sdk.ts", include_bytes!("../../src/gateway/telegram-sdk.ts")),
            "live" => ("src/gateway/live-sdk.ts", include_bytes!("../../src/gateway/live-sdk.ts")),
            _ => anyhow::bail!("Unsupported messenger SDK"),
        };
        ensure!(std::fs::read(root.join(script))? == expected &&
            std::fs::read(root.join("src/gateway/sdk-worker.ts"))? == include_bytes!("../../src/gateway/sdk-worker.ts"),
            "Messenger SDK transport does not match the installed Gateway");
        let mut command = Command::new(bun);
        command.args(["--no-env-file", "--no-install"]).arg(root.join(script)).current_dir(root)
            .env_clear().env("PATH", std::env::var_os("PATH").unwrap_or_default())
            .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null()).kill_on_drop(true);
        if std::env::var_os("REQUEST_METHOD").is_none() {
            for (upper, lower) in [("HTTP_PROXY","http_proxy"),("HTTPS_PROXY","https_proxy"),
                ("ALL_PROXY","all_proxy"),("NO_PROXY","no_proxy")] {
                if let Ok(value) = std::env::var(upper).or_else(|_| std::env::var(lower)) { command.env(upper, value); }
            }
        }
        let mut child = command.spawn().context("Cannot start messenger SDK")?;
        #[cfg(test)]
        let pid = child.id().context("Missing messenger SDK process identity")?;
        let mut input = child.stdin.take().context("Missing messenger SDK input")?;
        input.write_all(&serde_json::to_vec(&config)?).await?;
        input.write_all(b"\n").await?;
        let output = child.stdout.take().context("Missing messenger SDK output")?;
        let pending: Pending = Arc::default();
        let completions = pending.clone();
        let (events, receiver) = mpsc::channel(if platform == "live" { 64 } else { 1024 });
        let task = tokio::spawn(async move {
            let mut output = BufReader::new(output);
            let mut line = Vec::new();
            loop {
                line.clear();
                match (&mut output).take((LIMIT + 1) as u64).read_until(b'\n', &mut line).await {
                    Ok(0) | Err(_) => break,
                    Ok(_) if line.len() > LIMIT => break,
                    Ok(_) => {}
                }
                let Ok(frame) = serde_json::from_slice::<Value>(&line) else { break };
                if frame.get("event").is_some() {
                    if events.try_send(frame).is_err() { break; }
                } else if let Some(id) = frame["id"].as_u64() {
                    if let Some(waiter) = completions.lock().unwrap().remove(&id) { let _ = waiter.send(frame); }
                } else { break; }
            }
            completions.lock().unwrap().clear();
            let _ = child.start_kill();
            let _ = child.wait().await;
        });
        Ok(Self(Arc::new(Inner {
            #[cfg(test)]
            pid,
            input: Mutex::new(input), pending, events: Mutex::new(Some(receiver)), next: AtomicU64::new(1),
            task: Mutex::new(Some(AbortOnDropHandle::new(task))),
        })))
    }

    #[cfg(test)]
    pub(crate) fn pid(&self) -> u32 { self.0.pid }

    async fn write(&self, frame: Value) -> Result<(), Value> {
        let mut bytes = serde_json::to_vec(&frame).map_err(|_| failure())?;
        if bytes.len() > LIMIT { return Err(failure()); }
        bytes.push(b'\n');
        self.0.input.lock().await.write_all(&bytes).await.map_err(|_| failure())
    }

    pub(crate) async fn call(&self, method: &str, body: Value) -> Result<Value, Value> {
        let id = self.0.next.fetch_add(1, Ordering::Relaxed);
        let (sender, receiver) = oneshot::channel();
        self.0.pending.lock().unwrap().insert(id, sender);
        let result = async {
            self.write(json!({"id":id,"method":method,"body":body})).await?;
            let mut reply = receiver.await.map_err(|_| failure())?;
            if reply["ok"] == true { Ok(reply["value"].take()) } else { Err(reply["error"].take()) }
        };
        let answer = tokio::time::timeout(Duration::from_secs(90), result).await.unwrap_or_else(|_| Err(failure()));
        self.0.pending.lock().unwrap().remove(&id);
        answer
    }

    pub(crate) async fn events(&self) -> anyhow::Result<mpsc::Receiver<Value>> {
        self.0.events.lock().await.take().context("Messenger SDK events already owned")
    }

    pub(crate) async fn reply(&self, id: &Value, result: Result<Value, ()>) -> Result<(), Value> {
        self.write(match result {
            Ok(value) => json!({"reply":id,"ok":true,"value":value}),
            Err(()) => json!({"reply":id,"ok":false}),
        }).await
    }

    pub(crate) async fn close(&self) {
        let _ = tokio::time::timeout(Duration::from_secs(5), self.call("_close", Value::Null)).await;
        if let Some(task) = self.0.task.lock().await.take() {
            let _ = tokio::time::timeout(Duration::from_secs(5), task).await;
        }
        self.0.pending.lock().unwrap().clear();
    }
}
