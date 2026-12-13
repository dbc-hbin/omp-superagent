use std::time::Duration;

use anyhow::Result;
use futures_util::StreamExt;
use serde::Deserialize;
use serde_json::Value;
use tokio::{sync::{mpsc, oneshot}, time};
use tokio_util::sync::CancellationToken;
use twilight_gateway::{CloseFrame, Message, Shard, ShardState};

use super::dispatch::{Connection, Dispatcher, Ready};

#[derive(Deserialize)]
struct Dispatch {
    op: u8,
    t: Option<String>,
    #[serde(default)]
    d: Value,
}

pub(super) async fn run(
    dispatcher: &Dispatcher,
    mut shard: Shard,
    presence_account: Option<String>,
    mut startup: Option<oneshot::Sender<Result<()>>>,
    mut admission: oneshot::Receiver<()>,
    cancel: &CancellationToken,
) -> Result<()> {
    let state = dispatcher.state();
    let mut presence = state.presence.link();
    let mut presence_allowed = None;
    let mut authenticated = false;
    let mut admitted = false;
    let (mut outbound, mut packets) = mpsc::channel::<Value>(32);
    loop {
        let presence_pending = presence.pending().is_some();
        let allowed = presence_allowed.unwrap_or_else(time::Instant::now);
        tokio::select! {
            biased;
            () = cancel.cancelled() => {
                packets.close();
                shard.close(CloseFrame::NORMAL);
                let _ = time::timeout(Duration::from_secs(3), async {
                    while let Some(message) = shard.next().await {
                        if matches!(message, Ok(Message::Close(_))) { break; }
                    }
                }).await;
                return Ok(());
            }
            admission = &mut admission, if !admitted => {
                admission.map_err(|_| anyhow::anyhow!("Discord initial approval readiness closed"))?;
                admitted = true;
            }
            outgoing = packets.recv(), if authenticated => {
                if let Some(value) = outgoing { shard.send(value.to_string()); }
            }
            () = time::sleep_until(allowed), if authenticated && presence_pending => {
                presence.update(&mut shard, &mut presence_allowed).await?;
            }
            changed = presence.changed() => { changed?; }
            received = shard.next() => {
                if shard.state() != ShardState::Active && authenticated {
                    authenticated = false;
                    presence.disconnected();
                    if let Some(voice) = &state.voice { voice.on_disconnect().await; }
                    (outbound, packets) = mpsc::channel(32);
                }
                let raw = match received {
                    Some(Ok(Message::Text(raw))) => raw,
                    Some(Ok(Message::Close(_))) => continue,
                    Some(Err(_)) => {
                        eprintln!("Discord Gateway connection is recovering");
                        continue;
                    }
                    None => anyhow::bail!("Discord Gateway rejected authentication or intents"),
                };
                let frame: Dispatch = serde_json::from_str(&raw)
                    .map_err(|_| anyhow::anyhow!("Discord Gateway sent an invalid dispatch"))?;
                if frame.op != 0 { continue; }
                let Some(event) = frame.t.as_deref() else { continue; };
                if event == "READY" {
                    let ready = Ready::deserialize(&frame.d)
                        .map_err(|_| anyhow::anyhow!("Discord Gateway READY is invalid"))?;
                    ready.authenticate(state, presence_account.as_deref())?;
                    dispatcher.prepare_ready(startup.is_none()).await?;
                    state.restore_ready_presence().await?;
                }
                dispatcher.event(event, frame.d, &Connection {
                    fresh: authenticated, admission_ready: admitted, outbound: &outbound,
                }).await?;
                if matches!(event, "READY" | "RESUMED") && !authenticated {
                    if startup.is_some() { dispatcher.initial_login()?; }
                    else if event == "RESUMED" { dispatcher.reconnect()?; }
                    authenticated = true;
                    presence.connected(None);
                    if let Some(startup) = startup.take() {
                        startup.send(Ok(())).map_err(|_| anyhow::anyhow!("Discord startup receiver closed"))?;
                    }
                }
            }
        }
    }
}
