//! Native RPC state, authenticated peers, and bounded SDK inventory requests.

use std::{
    collections::HashMap,
    ffi::OsString,
    future::ready,
    path::{Path, PathBuf},
    process::Stdio,
    sync::{Arc, Mutex, MutexGuard, OnceLock},
};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::{
    io::{AsyncRead, AsyncReadExt as _, AsyncWrite, AsyncWriteExt as _},
    net::UnixStream,
    process::Command,
    sync::{Semaphore, watch},
    task::JoinHandle,
    time::timeout,
};

use crate::{
    commands,
    exit_receipt::NativeCheckpoint,
    transport::{Channel, Error, Link, Packet, Pump, REQUEST_TIMEOUT, Result, new_id},
    wire, worker_attachments,
    worker_checkout::{CheckoutPin, CheckoutProof},
    worker_rpc,
};

mod lifecycle;
pub(crate) mod native_exec;
pub(crate) use lifecycle::{Termination, report_worker_failure, run};
#[cfg(test)]
pub(crate) use lifecycle::bound_worker_cleanup;

const INVENTORY_QUERIES: usize = 64;
const INVENTORY_CONCURRENCY: usize = 8;
const PEER_LIMIT: usize = 64;
const NATIVE_PROFILE_ENV: &str = "OMP_SUPERAGENT_NATIVE_PROFILE";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Manifest {
    options: Options,
    args: Vec<String>,
    config_path: PathBuf,
    native_socket: PathBuf,
    helper_path: PathBuf,
    tools_explicitly_selected: bool,
    no_tools: bool,
    #[serde(default)]
    empty_tool_selection: bool,
    native_profile_binding: Option<Value>,
    replayable_argv_hash: Option<String>,
    head_hibernation_session_id: Option<String>,
    #[serde(default)]
    worker_native_profile: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Options {
    command: Vec<String>,
    cwd: PathBuf,
    managed_ulw_path: Option<PathBuf>,
    #[serde(default)]
    pr_review_only: bool,
    session_file: String,
    socket_path: PathBuf,
    model_preset: Option<Preset>,
    model_settings: Option<Value>,
    worker_checkout_pin: Option<CheckoutPin>,
    worker_result_workspace: Option<String>,
}

#[derive(Deserialize)]
struct Preset {
    name: String,
    preset: Value,
}

pub(crate) struct Owner {
    pub(crate) native: Channel,
    pub(crate) helper: Helper,
    control: OnceLock<Channel>,
    identity: OnceLock<Identity>,
    native_pid: u32,
    state: Mutex<State>,
    inventory_slots: Semaphore,
}

struct Identity {
    session_id: String,
    session_file: String,
    native_activation_id: String,
    generation: Option<Value>,
    instance_key: Option<Value>,
    worker_attempt: Option<String>,
    worker_checkout_proof: Option<CheckoutProof>,
    pr_review_only: bool,
    journal_cursor: bool,
}

#[derive(Default)]
pub(crate) struct State {
    peers: HashMap<String, Channel>,
    pub(crate) worker_attachments: Option<worker_attachments::Upload>,
    pub(crate) worker_attachment_staging: bool,
    pub(crate) ui: Vec<Arc<Value>>,
    pub(crate) requests: HashMap<String, String>,
    pub(crate) reply_voice: Option<ReplyVoice>,
    pub(crate) goal_resumes: Vec<GoalResume>,
    pub(crate) generation: u64,
    pub(crate) active_commands: usize,
    stock_thinking_levels: bool,
    pub(crate) reply_voice_control: Option<u64>,
    pub(crate) serial: Option<Barrier>,
    pub(crate) dispatch: Option<Barrier>,
    pub(crate) interrupts: Option<Barrier>,
    pub(crate) maintenance_active: bool,
    worker_checkout_admitted: bool,
    pub(crate) worker_result_copy: bool,
    pub(crate) worker_result_version: bool,
    worker_result_prompts: HashMap<String, WorkerResultPrompt>,
    pub(crate) unresolved_effect: bool,
    shutdown_settled: bool,
    shutdown_checkpoint: Option<NativeCheckpoint>,
    child_exited: bool,
    native_failed: bool,
    pub(crate) run_ordinal: u64,
    inventory_waiters: usize,
}

struct WorkerResultPrompt {
    original: String,
    peer: String,
    source: String,
    carrier: String,
    generation: u64,
    run: Option<u64>,
    settled: bool,
}

impl State {
    pub(crate) const fn fenced(&self) -> bool {
        self.maintenance_active
            || self.unresolved_effect
            || self.child_exited
            || self.native_failed
    }

    pub(crate) fn begin_worker_result_prompt(&mut self, id: &str, original: &str, peer: String, source: String, carrier: String) {
        self.worker_result_prompts.retain(|_, prompt| prompt.generation == self.generation);
        if self.worker_result_prompts.len() >= 64 || self.worker_result_prompts.values().any(|prompt|
            prompt.original == original && prompt.peer == peer) { return; }
        self.worker_result_prompts.insert(id.to_owned(), WorkerResultPrompt {
            original: original.to_owned(), peer, source, carrier,
            generation: self.generation, run: None, settled: false,
        });
    }

    pub(crate) fn worker_result_prompt(&self, request: &str, peer: &str, source: &str) -> Option<&str> {
        self.worker_result_prompts.iter().find_map(|(id, prompt)| {
            (prompt.original == request && prompt.peer == peer && prompt.source == source &&
                prompt.generation == self.generation && prompt.run == Some(self.run_ordinal)).then_some(id.as_str())
        })
    }

    fn observe_worker_result_input(&mut self, frame: &Value) {
        let message = &frame["message"];
        if frame["type"] != "message_start" || message["role"] != "user" || message["attribution"] == "agent"
            || message["synthetic"] == true { return; }
        let text = message["content"].as_str().or_else(||
            message["content"].as_array()?.iter().find(|part| part["type"] == "text")?["text"].as_str());
        let Some(carrier) = text.and_then(|text| {
            let (_, carrier) = text.rsplit_once(worker_rpc::RESULT_CONTEXT)?;
            carrier.strip_prefix(worker_rpc::RESULT_MARKER)?.strip_suffix("\n```")
        }) else { return; };
        if let Some(prompt) = self.worker_result_prompts.values_mut().find(|prompt|
            prompt.carrier == carrier && prompt.generation == self.generation && prompt.run.is_none()) {
            prompt.run = Some(self.run_ordinal);
        }
    }

    pub(crate) fn retire_worker_result_prompt(&mut self, id: &str, completed: bool) {
        if completed {
            if let Some(prompt) = self.worker_result_prompts.get_mut(id) {
                prompt.settled = true;
            }
        } else {
            self.worker_result_prompts.remove(id);
        }
    }
}

#[derive(Clone)]
pub(crate) struct Barrier(pub(crate) watch::Receiver<()>);

impl Barrier {
    pub(crate) fn slot() -> (watch::Sender<()>, Self) {
        let (done, wait) = watch::channel(());
        (done, Self(wait))
    }

    pub(crate) async fn wait(mut self) {
        // The ticket's sender never writes; dropping it marks completion.
        while self.0.changed().await.is_ok() {}
    }
}

pub(crate) struct GoalResume {
    pub(crate) token: String,
    pub(crate) id: String,
    pub(crate) generation: u64,
}

pub(crate) struct ReplyVoice {
    pub(crate) id: String,
    pub(crate) claimable: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct InventoryQuery {
    #[serde(skip_serializing_if = "Option::is_none")]
    project_dir: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    service_name: Option<String>,
}

pub(crate) struct Helper {
    bun: OsString,
    script: PathBuf,
    manifest: PathBuf,
    cwd: PathBuf,
}

#[derive(Clone, Copy)]
pub(crate) enum Operation {
    Inventory,
    Fit,
    Exit,
}

impl Helper {
    pub(crate) async fn call(&self, operation: Operation, input: &impl Serialize) -> Result<Value> {
        let (name, message) = match operation {
            Operation::Inventory => ("inventory", "Native service ownership is unavailable"),
            Operation::Fit => ("fit", "Native restored queue response is unavailable"),
            Operation::Exit => ("verify-exit", "Native exit journal is unavailable"),
        };
        let unavailable = Error::Unavailable(message);
        let bytes = serde_json::to_vec(input).map_err(|_| unavailable)?;
        let invoke = async {
            let mut child = Command::new(&self.bun)
                .arg("--no-env-file")
                .arg(&self.script)
                .arg(name)
                .arg(&self.manifest)
                .current_dir(if matches!(operation, Operation::Exit) {
                    self.script.parent().ok_or(unavailable)?
                } else { &self.cwd })
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .kill_on_drop(true)
                .spawn()
                .map_err(|_| unavailable)?;
            let mut stdin = child.stdin.take().ok_or(unavailable)?;
            let stdout = child.stdout.take().ok_or(unavailable)?;
            let limit = u64::try_from(wire::MAX_REASSEMBLED_BYTES.saturating_add(1))
                .map_err(|_| unavailable)?;
            let mut stdout = stdout.take(limit);
            let mut output = Vec::new();
            let write = async move {
                stdin.write_all(&bytes).await?;
                stdin.shutdown().await
            };
            tokio::try_join!(write, stdout.read_to_end(&mut output)).map_err(|_| unavailable)?;
            if output.len() > wire::MAX_REASSEMBLED_BYTES
                || !child.wait().await.map_err(|_| unavailable)?.success()
            {
                return Err(unavailable);
            }
            serde_json::from_slice(&output).map_err(|_| unavailable)
        };
        match operation {
            // inventory_request already bounds the whole operation, including
            // queueing, SDK startup and the daemon query.
            Operation::Inventory | Operation::Exit => invoke.await,
            Operation::Fit => timeout(REQUEST_TIMEOUT, invoke)
                .await
                .map_err(|_| unavailable)?,
        }
    }
}

impl Owner {
    pub(crate) fn state(&self) -> Result<MutexGuard<'_, State>> {
        self.state
            .lock()
            .map_err(|_| Error::Unavailable("Host residency state is unavailable"))
    }

    pub(crate) fn control(&self) -> Result<&Channel> {
        self.control.get().ok_or(Error::Unavailable(
            "Native lifecycle control is unavailable",
        ))
    }

    pub(crate) fn fence_shutdown(&self, reply: &Value) -> Result<()> {
        let mut state = self.state()?;
        state.unresolved_effect = true;
        let checkpoint = serde_json::from_value::<NativeCheckpoint>(reply["journalCheckpoint"].clone()).ok();
        state.shutdown_checkpoint = checkpoint.filter(|checkpoint| self.identity.get().is_some_and(|identity| {
            reply["shutdown"] == true
                && reply["sessionId"].as_str() == Some(&identity.session_id)
                && reply["sessionFile"].as_str() == Some(&identity.session_file)
                && checkpoint.activation_id == identity.native_activation_id
                && reply["journalCheckpoint"].get("leafId").is_some()
                && checkpoint.leaf_id.as_ref().is_none_or(|id| !id.is_empty())
        }));
        state.shutdown_settled = self.is_worker() && state.shutdown_checkpoint.is_some();
        Ok(())
    }

    pub(crate) fn is_worker(&self) -> bool {
        self.identity
            .get()
            .is_some_and(|identity| identity.worker_attempt.is_some())
    }

    pub(crate) fn worker_attachment_directory(&self) -> Option<&Path> {
        let identity = self.identity.get()?;
        identity.worker_attempt.as_ref()?;
        Path::new(&identity.session_file).parent()
    }

    pub(crate) fn pr_review_only(&self) -> bool {
        self.identity.get().is_some_and(|identity| identity.pr_review_only)
    }

    pub(crate) fn supports_reply_voice(&self) -> bool {
        !self.pr_review_only()
            && self.control.get().is_some_and(|control| !control.is_closed())
    }

    pub(crate) fn clear_reply_voice(&self, state: &mut State, id: Option<&str>) -> Result<()> {
        if let Some(voice) = state
            .reply_voice
            .take_if(|voice| id.is_none_or(|id| voice.id == id))
        {
            let control = self.control()?;
            if let Err(error) = control.send(json!({
                "type": "clear_reply_voice", "id": new_id(), "token": voice.id,
            })) {
                control.close();
                return Err(error);
            }
        }
        Ok(())
    }

    pub(crate) fn native_available(&self, state: &State) -> bool {
        !state.child_exited && !state.native_failed
    }

    fn native_failure(&self) {
        if let Ok(mut state) = self.state() {
            state.native_failed = true;
            for peer in state.peers.values() {
                peer.close();
            }
        }
    }

    fn native_response(&self, frame: &Value) -> Result<()> {
        let Some(id) = frame["id"].as_str() else {
            return Ok(());
        };
        let prompt = matches!(
            frame["command"].as_str(),
            Some("prompt" | "abort_and_prompt")
        );
        if !prompt {
            self.state()?.requests.remove(id);
        } else if frame["success"] == true && frame["data"]["agentInvoked"] == false {
            let mut state = self.state()?;
            state.requests.remove(id);
            state.retire_worker_result_prompt(id, false);
        }
        Ok(())
    }

    async fn native_event(&self, mut frame: Value) -> Result<()> {
        if frame["type"] == "extension_ui_request" && frame["method"] == "form" {
            // Managed Hosts have no safe HTML renderer. Answer stock RPC
            // before translating IDs or queuing anything for a socket peer.
            if let Some(id) = frame["id"].as_str() {
                self.native.send(json!({
                    "type": "extension_ui_response", "id": id, "cancelled": true,
                }))?;
            }
            return Ok(());
        }
        if frame["type"] == "extension_error"
            && frame["extensionPath"]
                .as_str()
                .is_some_and(|path| path.ends_with("/host-extension.ts"))
        {
            self.state()?.native_failed = true;
        }
        let terminal_prompt = frame["type"] == "prompt_result";
        let mut terminal_id = None;
        // The single stdout reader translates native IDs before forwarding.
        if let Some(id) = frame["id"].as_str() {
            let mut state = self.state()?;
            if terminal_prompt
                && (frame["sessionSettled"] == true || frame["agentInvoked"] == false)
            {
                self.clear_reply_voice(&mut state, Some(id))?;
            }
            if let Some(original) = state.requests.get(id).cloned() {
                if terminal_prompt {
                    terminal_id = Some(id.to_owned());
                }
                frame["id"] = Value::String(original);
            }
        }
        let packet = Packet::new(frame)?;
        let frame = packet.frame.as_ref();
        let mut state = self.state()?;
        if frame["type"] == "agent_start" {
            state.worker_result_prompts.retain(|_, prompt| !prompt.settled && prompt.run.is_none());
            state.run_ordinal = state
                .run_ordinal
                .checked_add(1)
                .ok_or(Error::Unavailable("Native run sequence is unavailable"))?;
        }
        if state.worker_result_version {
            state.observe_worker_result_input(frame);
        }
        if let Some(id) = terminal_id {
            state.requests.remove(&id);
            state.retire_worker_result_prompt(&id, frame["status"] == "completed" && frame["agentInvoked"] == true);
        }
        if frame["type"] == "extension_ui_request" && frame["id"].is_string() {
            match frame["method"].as_str() {
                Some("cancel") => {
                    state
                        .ui
                        .retain(|request| request["id"] != frame["targetId"]);
                }
                Some("select" | "confirm" | "input" | "editor" | "ask") => {
                    if let Some(request) = state
                        .ui
                        .iter_mut()
                        .find(|request| request["id"] == frame["id"])
                    {
                        *request = Arc::clone(&packet.frame);
                    } else {
                        state.ui.push(Arc::clone(&packet.frame));
                    }
                }
                _ => {}
            }
        }
        for peer in state.peers.values() {
            if peer.send_packet(packet.clone()).is_err() {
                peer.close();
            }
        }
        Ok(())
    }

    fn start_native<R, W>(self: &Arc<Self>, pump: Pump, stdout: R, stdin: W) -> JoinHandle<bool>
    where
        R: AsyncRead + Unpin + Send + 'static,
        W: AsyncWrite + Unpin + Send + 'static,
    {
        let events = Arc::clone(self);
        let responses = Arc::clone(self);
        self.native.start(
            pump,
            stdout,
            stdin,
            move |frame, _| {
                let owner = Arc::clone(&events);
                async move {
                    if owner.native_event(frame).await.is_err() {
                        owner.native_failure();
                    }
                }
            },
            move |frame| {
                let owner = Arc::clone(&responses);
                async move {
                    if owner.native_response(&frame).is_err() {
                        owner.native_failure();
                    }
                    frame
                }
            },
        )
    }

    fn validate_control_identity(&self, owned: &Value) -> Result<&Identity> {
        let identity = self
            .identity
            .get()
            .ok_or(Error::Unavailable("Native launch identity mismatch"))?;
        if owned["sessionId"].as_str() != Some(identity.session_id.as_str())
            || owned["sessionFile"].as_str() != Some(identity.session_file.as_str())
            || owned["nativeActivationId"].as_str() != Some(identity.native_activation_id.as_str())
            || owned["hostPid"].as_u64() != Some(u64::from(self.native_pid))
            || owned.get("generation") != identity.generation.as_ref()
            || owned.get("instanceKey") != identity.instance_key.as_ref()
            || owned["workerAttempt"].as_str() != identity.worker_attempt.as_deref()
            || identity.worker_checkout_proof.as_ref().is_some_and(|proof| !proof.matches(&owned["workerCheckoutProof"]))
        {
            return Err(Error::Unavailable("Native identity/generation changed"));
        }
        Ok(identity)
    }

    pub(crate) fn worker_checkout_pending(&self) -> Result<bool> {
        Ok(self.identity.get().is_some_and(|identity| identity.worker_checkout_proof.is_some())
            && !self.state()?.worker_checkout_admitted)
    }

    pub(crate) async fn attest_worker_checkout(&self) -> Result<()> {
        let owned = data(self.control()?.request(json!({"type": "attest_worker_checkout"})).await?)?;
        self.validate_control_identity(&owned)?;
        Ok(())
    }

    pub(crate) fn settle_worker_checkout_admission(&self, response: &Result<Value>, generation: u64, earlier_run: u64) -> Result<()> {
        let mut state = self.state()?;
        match response {
            // Stock can acknowledge a local no-op or an input cancelled by
            // the priority interrupt without having admitted ordinary work.
            Ok(frame) if frame["success"] == true
                && (state.run_ordinal > earlier_run
                    || (state.generation == generation && frame["data"]["agentInvoked"] != false)) =>
                state.worker_checkout_admitted = true,
            Err(error) if error.ambiguous() => state.unresolved_effect = true,
            _ => {}
        }
        Ok(())
    }

    pub(crate) async fn journal_cursor(&self) -> Result<Option<String>> {
        if !self
            .identity
            .get()
            .is_some_and(|identity| identity.journal_cursor)
        {
            return Err(Error::Unavailable("Native journal cursor is unavailable"));
        }
        let mut owned = data(
            self.control()?
                .request(json!({"type": "get_journal_cursor"}))
                .await?,
        )?;
        self.validate_control_identity(&owned)?;
        match owned.get_mut("leafId").map(Value::take) {
            Some(Value::Null) => Ok(None),
            Some(Value::String(leaf)) if !leaf.is_empty() => Ok(Some(leaf)),
            _ => Err(Error::Unavailable("Native journal cursor is unavailable")),
        }
    }

    pub(crate) async fn copy_worker_result_attachment(&self, request: Value) -> Result<Value> {
        let control_only = matches!(request["op"].as_str(), Some("reserve" | "discard"));
        let offset = request["offset"].as_u64().and_then(|value| usize::try_from(value).ok()).unwrap_or(0);
        let mut owned = data(self.control()?.request(request).await?)?;
        self.validate_control_identity(&owned)?;
        let copy = owned["copy"].take();
        if control_only && copy.as_object().is_some_and(serde_json::Map::is_empty) {
            return Ok(copy);
        }
        let total = copy["total"].as_u64().and_then(|total| usize::try_from(total).ok());
        if control_only || !copy.as_object().is_some_and(|fields| fields.len() == 3)
            || !copy["name"].as_str().is_some_and(|name| !name.is_empty() && name.len() <= 180)
            || !total.is_some_and(|total| total > offset && total <= worker_rpc::RESULT_MAX_ENCODED && total % 4 == 0
                && copy["data"].as_str().is_some_and(|data| data.len() == (total - offset).min(worker_rpc::RESULT_CHUNK))) {
            return Err(Error::Unavailable("Worker result attachment is unavailable"));
        }
        Ok(copy)
    }

    pub(crate) async fn snapshot(&self) -> Result<Value> {
        let control = self.control()?;
        let (active, stock_thinking_levels) = {
            let state = self.state()?;
            (state.active_commands != 0, state.stock_thinking_levels)
        };
        let rpc = if active { control } else { &self.native };
        // The busy bridge should advertise only selectors that this CLI puts
        // into ordinary get_state. Older stock Hosts still use separate discovery.
        let request = if active && stock_thinking_levels {
            json!({"type": "get_state", "thinkingLevels": true})
        } else {
            json!({"type": "get_state"})
        };
        let native = data(rpc.request(request).await?)?;
        let owned = data(control.request(json!({"type": "snapshot"})).await?)?;
        let identity = self.validate_control_identity(&owned)?;
        if (owned["prReviewPolicy"]["version"] == 1) != identity.pr_review_only {
            return Err(Error::Unavailable("Static PR review policy identity changed"));
        }
        if owned.get("sessionId") != native.get("sessionId")
            || owned.get("sessionFile") != native.get("sessionFile")
        {
            return Err(Error::Unavailable("Native identity/generation changed"));
        }
        if !owned["hasOwnedRunningWork"].is_boolean() {
            return Err(Error::Unavailable(
                "Native owned work cannot be authoritatively established; residency remains held",
            ));
        }
        let Value::Object(mut native) = native else {
            return Err(Error::Unavailable("Native state is unavailable"));
        };
        let Value::Object(mut owned) = owned else {
            return Err(Error::Unavailable("Native state is unavailable"));
        };
        if native.contains_key("thinkingLevels") {
            // Keep the configured selector paired with the native model and
            // effective level, not a later observation from the ownership probe.
            owned.remove("configuredThinkingLevel");
            native.entry("configuredThinkingLevel").or_insert(Value::Null);
        }
        let owned_voice = owned
            .remove("replyVoiceControlVersion")
            .and_then(|value| value.as_u64());
        native.remove("prReviewPolicy");
        // Command ownership is attested by private lifecycle control, never stock RPC.
        native.remove("managedSuperkitCommands");
        if identity.pr_review_only {
            owned.remove("managedSuperkitCommands");
        }
        native.extend(owned);
        // Only publish the capability attested by this owner's private launch control.
        native.remove("journalCursorControlVersion");
        native.remove("journalCursorVersion");
        native.remove("replyVoiceVersion");
        native.remove("replyVoiceControlVersion");
        native.remove("workerMemoryControlVersion");
        native.remove("memorySyncVersion");
        let result_capability = native.remove("workerResultControlVersion").is_some_and(|value| value == 1);
        native.remove("workerResultVersion");
        if result_capability && self.state()?.worker_result_version {
            native.insert("workerResultVersion".to_owned(), json!(1));
        }
        if let Some(version) = owned_voice
            && self.state()?.reply_voice_control == Some(version) && self.supports_reply_voice()
        {
            native.insert("replyVoiceVersion".to_owned(), json!(version));
        }
        if identity.worker_attempt.is_none() {
            native.remove("workerAttempt");
        }
        native.remove("workerCheckoutProof");
        if let Some(proof) = &identity.worker_checkout_proof {
            native.insert("workerCheckoutProof".to_owned(), json!(proof));
        }
        native.insert("adapterOwnerPid".to_owned(), json!(std::process::id()));
        native.insert("adapterProtocol".to_owned(), json!("owned-stock-stdio-v1"));
        if identity.journal_cursor {
            native.insert("journalCursorVersion".to_owned(), json!(1));
        }
        let pending_ui = self
            .state()?
            .ui
            .iter()
            .map(|request| request.as_ref().clone())
            .collect();
        native.insert("pendingUiRequests".to_owned(), Value::Array(pending_ui));
        Ok(Value::Object(native))
    }

    fn control_request(self: &Arc<Self>, frame: Value, control: &Channel) -> Result<()> {
        if let (Some("retire_reply_voice"), Some(token)) =
            (frame["type"].as_str(), frame["token"].as_str())
        {
            self.state()?
                .reply_voice
                .take_if(|voice| voice.id == token && !voice.claimable);
            return Ok(());
        }
        if let (Some("claim_reply_voice"), Some(id), Some(token)) =
            (frame["type"].as_str(), frame["id"].as_str(), frame["token"].as_str())
        {
            let mut state = self.state()?;
            let claimed = !state.fenced()
                && state.requests.contains_key(token)
                && state.reply_voice.as_mut().is_some_and(|voice| {
                    if voice.id != token || !voice.claimable {
                        return false;
                    }
                    voice.claimable = false;
                    true
                });
            return control.send(json!({
                "type": "response", "command": "claim_reply_voice", "id": id, "success": true,
                "data": {"claimed": claimed},
            }));
        }
        self.inventory_request(frame, control)
    }

    fn inventory_request(self: &Arc<Self>, frame: Value, control: &Channel) -> Result<()> {
        let (Some("list_service_units"), Some(id)) = (frame["type"].as_str(), frame["id"].as_str())
        else {
            return Ok(());
        };
        let query = InventoryQuery {
            project_dir: frame["projectDir"].as_str().map(str::to_owned),
            service_name: frame["serviceName"].as_str().map(str::to_owned),
        };
        {
            let mut state = self.state()?;
            if state.inventory_waiters >= INVENTORY_QUERIES {
                return control.send(inventory_response(id, None));
            }
            state.inventory_waiters += 1;
        }
        let id = id.to_owned();
        let owner = Arc::clone(self);
        let control = control.clone();
        tokio::spawn(async move {
            let result = async {
                let _slot = owner
                    .inventory_slots
                    .acquire()
                    .await
                    .map_err(|_| Error::Disconnected)?;
                owner.helper.call(Operation::Inventory, &query).await
            };
            let inventory = tokio::select! {
                () = control.closed() => None,
                result = timeout(REQUEST_TIMEOUT, result) => match result {
                    Ok(Ok(value)) if value["units"].is_array() => Some(value),
                    _ => None,
                }
            };
            let retired = owner.state().map(|mut state| {
                state.inventory_waiters = state.inventory_waiters.saturating_sub(1);
            });
            if retired.is_err() || control.send(inventory_response(&id, inventory.as_ref())).is_err() {
                control.close();
            }
        });
        Ok(())
    }

    fn connect(self: &Arc<Self>, stream: UnixStream) -> Result<()> {
        let (peer, pump) = Channel::new(Link::Peer);
        let peer_id = new_id();
        {
            let mut state = self.state()?;
            if state.peers.len() >= PEER_LIMIT {
                return Err(Error::Disconnected);
            }
            state.peers.insert(peer_id.clone(), peer.clone());
        }
        let (input, output) = stream.into_split();
        let owner = Arc::clone(self);
        let admission_peer_id = peer_id.clone();
        let reader = peer.start(
            pump,
            input,
            output,
            move |frame, peer| {
                if commands::admit(&owner, frame, peer, &admission_peer_id).is_err() {
                    peer.close();
                }
                ready(())
            },
            ready,
        );
        let mut ready_frame = json!({
            "type": "ready", "protocolVersion": 1, "supportedProtocolVersions": [1, 2],
            "maxFrameBytes": wire::MAX_FRAME_BYTES, "maxReassembledFrameBytes": wire::MAX_REASSEMBLED_BYTES,
        });
        if let Some(identity) = self.identity.get()
            && let Some(attempt) = &identity.worker_attempt
        {
            // This is launch identity, not live authority to dispatch work.
            // The first prompt or goal resume re-attests before stock enqueue.
            ready_frame["workerIdentity"] = json!({
                "workerAttempt": attempt, "hostPid": self.native_pid,
                "adapterOwnerPid": std::process::id(), "sessionId": identity.session_id,
                "sessionFile": identity.session_file,
            });
            if let Some(proof) = &identity.worker_checkout_proof {
                ready_frame["workerIdentity"]["workerCheckoutProof"] = json!(proof);
            }
        }
        if peer.send(ready_frame).is_err() {
            peer.close();
        }
        let owner = Arc::clone(self);
        tokio::spawn(async move {
            if reader.await.is_err() {
                peer.close();
            }
            if let Ok(mut state) = owner.state() {
                state.peers.remove(&peer_id);
                state.worker_result_prompts.retain(|_, prompt| prompt.peer != peer_id);
                state.worker_attachments.take_if(|upload| upload.belongs_to(&peer_id));
            }
        });
        Ok(())
    }
}

fn inventory_response(id: &str, data: Option<&Value>) -> Value {
    if let Some(data) = data {
        json!({"type": "response", "command": "list_service_units", "id": id, "success": true, "data": data})
    } else {
        json!({"type": "response", "command": "list_service_units", "id": id, "success": false,
            "error": "Native service ownership is unavailable"})
    }
}

pub(crate) fn require_success(frame: &Value) -> Result<()> {
    if frame["success"] == true {
        Ok(())
    } else {
        Err(Error::Unavailable("Native request failed"))
    }
}

pub(crate) fn data(mut frame: Value) -> Result<Value> {
    require_success(&frame)?;
    Ok(frame
        .as_object_mut()
        .and_then(|frame| frame.remove("data"))
        .unwrap_or(Value::Null))
}

#[cfg(test)]
mod ordering;
