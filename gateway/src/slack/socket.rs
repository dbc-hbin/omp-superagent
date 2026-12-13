use std::sync::Arc;

use anyhow::Context as _;
use serde_json::{Value, json};
use tokio::sync::{mpsc, oneshot};
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;

use crate::{adapter::EffectError, sdk::Client};
use super::{Inner, api::{ApiError, Identity}};

#[path = "socket_dispatch.rs"]
mod dispatch;
use dispatch::Dispatchers;

const QUEUE_CAPACITY: usize = 1_024;

pub(super) struct Socket {
    client: Client,
    events: mpsc::Receiver<Value>,
}

pub(super) struct SocketTask {
    stop: Option<oneshot::Sender<()>>,
    join: JoinHandle<()>,
}

impl SocketTask {
    pub(super) async fn stop(mut self) -> anyhow::Result<()> {
        if let Some(stop) = self.stop.take() { let _ = stop.send(()); }
        (&mut self.join).await.context("Slack SDK worker stopped unexpectedly")
    }
}

impl Drop for SocketTask {
    fn drop(&mut self) { self.join.abort(); }
}

pub(super) enum Event {
    Events { body: Value, replayed: bool, repair_arrival: Option<i64> },
    Slash { body: Value, repair_arrival: Option<i64> },
    Interactive(Value),
    Unknown,
}

struct Envelope { ack: Ack, event: Event }

pub(super) struct Ack {
    pub(super) id: String,
    key: Value,
    accepts_payload: bool,
    client: Client,
}

impl Ack {
    pub(super) async fn send(self, payload: Option<Value>) -> Result<(), EffectError> {
        self.client.call("ack", json!({"key":self.key,
            "payload":payload.filter(|_| self.accepts_payload)})).await
            .map(|_| ()).map_err(|_| EffectError::uncertain("Slack SDK could not confirm the original socket ACK"))
    }
}

impl Inner {
    pub(super) async fn connect(&self, identity: &Identity) -> anyhow::Result<Socket> {
        let client = self.api.sdk().await?;
        let events = client.events().await?;
        client.call("start", json!({"appId":identity.app_id,"repairReady":self.ctx.repair_arrival().is_some()})).await
            .map_err(|error| if error["kind"] == "identity" {
                anyhow::anyhow!("Slack Socket Mode application does not match the authenticated bot")
            } else { ApiError::from_sdk(error).into() })?;
        Ok(Socket { client, events })
    }

    pub(super) fn spawn_socket(self: Arc<Self>, mut socket: Socket, identity: Arc<Identity>) -> SocketTask {
        let (stop, mut cancelled) = oneshot::channel();
        let join = tokio::spawn(async move {
            let mut recovering = false;
            loop {
                if !self.dispatch_sdk(&mut socket, &identity, &mut cancelled, recovering).await {
                    let _ = socket.client.call("stop", Value::Null).await;
                    return;
                }
                eprintln!("Slack SDK process ended; restoring intake without replaying sends");
                loop {
                    tokio::select! {
                        biased;
                        _ = &mut cancelled => return,
                        _ = tokio::time::sleep(std::time::Duration::from_secs(1)) => {}
                    }
                    let replace = async {
                        self.api.replace_sdk().await?;
                        let fresh = self.authenticate(true).await?;
                        anyhow::ensure!(fresh.account == identity.account && fresh.app_id == identity.app_id
                            && fresh.bot_id == identity.bot_id, "Slack SDK authenticated identity changed");
                        self.connect(&identity).await
                    };
                    let restored = tokio::select! {
                        biased;
                        _ = &mut cancelled => return,
                        result = replace => result,
                    };
                    match restored {
                        Ok(next) => { socket = next; recovering = true; break; }
                        Err(error) if error.downcast_ref::<ApiError>().is_some_and(ApiError::is_transient) => {
                            eprintln!("Slack SDK restoration is temporarily unavailable; retrying intake");
                        }
                        Err(_) => { eprintln!("Slack SDK identity or restoration failed; intake stopped"); return; }
                    }
                }
            }
        });
        SocketTask { stop: Some(stop), join }
    }

    async fn dispatch_sdk(
        self: &Arc<Self>, socket: &mut Socket, identity: &Arc<Identity>,
        cancelled: &mut oneshot::Receiver<()>, recovering: bool,
    ) -> bool {
        let mut dispatch: Option<Dispatchers> = None;
        let mut connected = recovering;
        let lost = loop {
            tokio::select! {
                biased;
                _ = &mut *cancelled => break false,
                () = async {
                    if let Some(worker) = dispatch.as_mut() { worker.ended().await; }
                    else { std::future::pending::<()>().await; }
                } => break false,
                frame = socket.events.recv() => {
                    let Some(frame) = frame else { break true };
                    match frame["event"].as_str() {
                        Some("connected") => {
                            if let Some(worker) = dispatch.take() { worker.finish().await; }
                            match Dispatchers::new(self.clone(), identity.clone(), connected, socket.client.clone()) {
                                Ok(worker) => dispatch = Some(worker),
                                Err(_) => break false,
                            }
                            connected = true;
                        }
                        Some("reconnecting" | "disconnected") => {
                            if let Some(worker) = dispatch.take() { worker.finish().await; }
                        }
                        Some("envelope") => {
                            let replayed = frame["retry"].as_u64().is_some_and(|attempt| attempt > 0);
                            // A wait in the SDK pipe cannot make a pre-readiness or stale repair live.
                            let repair_arrival = if !replayed && frame["repairReady"] == true && self.ctx.repair_arrival().is_some() {
                                frame["receivedAt"].as_i64()
                            } else { None };
                            let body = frame["body"].clone();
                            let event = match frame["type"].as_str() {
                                Some("events_api") => Event::Events { body, replayed, repair_arrival },
                                Some("slash_commands") => Event::Slash { body, repair_arrival },
                                Some("interactive") => Event::Interactive(body),
                                _ => Event::Unknown,
                            };
                            let envelope = Envelope {
                                ack: Ack {
                                    id: frame["id"].as_str().unwrap_or_default().to_owned(),
                                    key: frame["key"].clone(), accepts_payload: frame["acceptsPayload"] == true,
                                    client: socket.client.clone(),
                                }, event,
                            };
                            if let Some(worker) = &dispatch {
                                if worker.send(envelope).is_err() { break true; }
                            }
                        }
                        _ => {}
                    }
                }
            }
        };
        if let Some(worker) = dispatch { worker.finish().await; }
        lost
    }
}

#[cfg(test)]
#[path = "socket_tests.rs"]
mod tests;
