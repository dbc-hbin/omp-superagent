use std::sync::Arc;

use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use serde::{Deserialize as _, Serialize};
use serde_json::{Value, json};
use tokio::sync::{OwnedSemaphorePermit, watch};

use crate::{
    model_journal,
    owner::{Barrier, GoalResume, Operation, Owner, ReplyVoice, data},
    projection::MessageUpdates,
    recovery_journal,
    transport::{Channel, Error, LONG_TIMEOUT, Packet, Result, new_id},
    worker_attachments, worker_rpc,
};

struct Command {
    frame: Value,
    id: String,
    name: String,
    reply_voice: Option<Value>,
    journal_projection: Option<JournalProjection>,
}

enum JournalProjection {
    Model(Value),
    Recovery(recovery_journal::Scope),
}

enum WorkerDispatchRefusal {
    Forbidden,
    Attachments,
    Checkout,
    Fenced,
    ReplyVoice,
}

impl WorkerDispatchRefusal {
    fn response(self, pre_dispatch: bool) -> Value {
        let (code, error) = match self {
            Self::Forbidden => (
                "worker_rpc_forbidden",
                "Command or arguments are not allowed on a remote worker Host",
            ),
            Self::Attachments => (
                "worker_attachments_rejected",
                "Worker attachments were not safely prepared",
            ),
            Self::Checkout => (
                "worker_checkout_unverified",
                "Worker-current checkout or Git revision no longer matches the admitted pin",
            ),
            Self::Fenced => (
                "worker_admission_fenced",
                "Worker command cancelled before native admission",
            ),
            Self::ReplyVoice => (
                "worker_reply_voice_unavailable",
                "Native reply voice is unavailable before worker submission",
            ),
        };
        let mut response = json!({"success": false, "code": code, "error": error});
        if pre_dispatch {
            response["workerDispatch"] = json!("not_dispatched");
        }
        response
    }
}

impl Command {
    fn read_only(&self) -> bool {
        self.name.starts_with("get_")
    }

    fn interrupt(&self) -> bool {
        matches!(
            self.name.as_str(),
            "abort" | "abort_and_restore_queue" | "abort_and_prompt"
        )
    }

    fn input(&self) -> bool {
        matches!(
            self.name.as_str(),
            "prompt"
                | "steer"
                | "follow_up"
                | "abort_and_prompt"
                | "steer_subagent"
                | "dictation_start"
        )
    }

    fn background(&self) -> bool {
        matches!(self.name.as_str(), "bash" | "predict_word")
    }

    fn priority_query(&self) -> bool {
        matches!(self.name.as_str(), "get_state" | "get_session_stats" | "get_head_rotation")
    }

    fn goal_stop(&self) -> bool {
        self.name == "goal" && matches!(self.frame["op"].as_str(), Some("pause" | "drop"))
    }

    fn stop(&self) -> bool {
        matches!(self.name.as_str(), "abort" | "abort_and_restore_queue") || self.goal_stop()
    }

    fn goal_resume(&self) -> bool {
        self.name == "goal" && self.frame["op"] == "resume"
    }

    fn worker_work(&self, worker: bool) -> bool {
        worker && (self.name == "prompt" || self.goal_resume())
    }

    fn respond(&self, peer: &Channel, response: Value) -> Result<()> {
        if peer.is_closed() {
            return Ok(());
        }
        let Value::Object(mut response) = response else {
            return Err(Error::Unavailable("Native response is unavailable"));
        };
        response.insert("type".to_owned(), json!("response"));
        response.insert("command".to_owned(), json!(self.name));
        response.insert("id".to_owned(), json!(self.id));
        if let Some(projection) = self.journal_projection.as_ref()
            && response.get("success").and_then(Value::as_bool) == Some(true)
        {
            // Honor the limit on the original, re-correlated response before
            // making it smaller. Keep overflow handling in the codec.
            let packet = Packet::new(Value::Object(response))?;
            if packet.bytes() - 1 > peer.max_response_bytes()? {
                return peer.send_packet(packet);
            }
            let mut frame = Arc::unwrap_or_clone(packet.frame);
            match projection {
                JournalProjection::Model(query) => {
                    if let Some(query) = model_journal::Query::parse(query) {
                        frame["data"] = model_journal::project(&frame["data"], query);
                    }
                }
                JournalProjection::Recovery(scope) => {
                    if let Some(data) = frame.get_mut("data") {
                        recovery_journal::project(data, scope);
                    }
                }
            }
            return peer.send(frame);
        }
        peer.send(Value::Object(response))
    }

    fn worker_refusal(&self, peer: &Channel, worker: bool) -> Result<()> {
        self.respond(peer, WorkerDispatchRefusal::Forbidden.response(self.worker_work(worker)))
    }
}

pub(crate) fn admit(owner: &Arc<Owner>, frame: Value, peer: &Channel, peer_id: &str) -> Result<()> {
    let name = frame["type"]
        .as_str()
        .ok_or(Error::Unavailable("Invalid Host command"))?
        .to_owned();
    let id = frame["id"].as_str().map_or_else(new_id, str::to_owned);
    let mut command = Command {
        frame,
        id,
        name,
        reply_voice: None,
        journal_projection: None,
    };
    let worker = owner.is_worker();
    let worker_work = command.worker_work(worker);
    if (worker && !worker_rpc::allows(&command.name, &command.frame))
        || (command.name == "get_worker_memory" && (!worker || !owner.worker_memory_supported()))
        || (command.name == "copy_worker_result_attachment"
            && (!worker || peer.max_response_bytes()? < crate::wire::MAX_REASSEMBLED_BYTES))
        || (!worker && (command.name == worker_attachments::COMMAND || command.frame.get("workerAttachments").is_some()
            || command.frame.get("workerResult").is_some()))
    {
        return command.worker_refusal(peer, worker);
    }
    if owner.pr_review_only() && !allows_pr_review(&command) {
        return command.respond(
            peer,
            json!({
                "success": false, "code": "pr_review_rpc_forbidden",
                "error": "Command or arguments are not allowed on a static PR review Host",
            }),
        );
    }
    if let Some(fields) = command.frame.as_object_mut()
        && fields.contains_key("replyVoice")
    {
        // Worker admission already checked the sidecar's shape.
        if (!worker && !worker_rpc::reply_voice(&command.name, fields))
            || !owner.supports_reply_voice()
        {
            return command.respond(
                peer,
                if worker_work {
                    WorkerDispatchRefusal::ReplyVoice.response(true)
                } else {
                    json!({"success": false, "error": "Reply voice requires a supported initial prompt"})
                },
            );
        }
        command.reply_voice = fields.remove("replyVoice");
    }
    if command.name == "set_pr_review_model" && !owner.pr_review_only() {
        return command.respond(
            peer,
            json!({"success": false, "error": "Static PR review Host required"}),
        );
    }
    if !worker
        && command.name == "set_lane_model"
        && !worker_rpc::lane_model_selection(&command.frame)
    {
        return command.respond(
            peer,
            json!({"success": false, "error": "An exact provider and modelId are required"}),
        );
    }
    let mut state = owner.state()?;
    if command.frame.get("workerResult").is_some() && !state.worker_result_version {
        return command.worker_refusal(peer, worker);
    }
    if command.name == worker_attachments::COMMAND {
        let generation = state.generation;
        let accepted = (command.frame["op"] == "discard" || (!state.fenced() && !state.worker_attachment_staging))
            && worker_attachments::Upload::receive(&mut state.worker_attachments, &command.frame, peer_id, generation);
        return command.respond(peer, if accepted { json!({"success": true}) } else { WorkerDispatchRefusal::Attachments.response(false) });
    }
    if command.reply_voice.as_ref().is_some_and(|voice| {
        state.reply_voice_control.is_none()
            || state.reply_voice_control == Some(1) && voice.get("concept").is_some()
    }) {
        return command.respond(
            peer,
            if worker_work {
                WorkerDispatchRefusal::ReplyVoice.response(true)
            } else {
                json!({"success": false, "error": "Native reply voice is unavailable"})
            },
        );
    }
    match command.name.as_str() {
        "extension_ui_response" => {
            if let Some(index) = state
                .ui
                .iter()
                .position(|frame| frame["id"].as_str() == Some(&command.id))
            {
                if worker && !worker_rpc::allows_answer(&command.frame, &state.ui[index]) {
                    return command.worker_refusal(peer, worker);
                }
                state.invalidate_memory_read();
                owner.native.send(command.frame)?;
                state.ui.remove(index);
            }
            return Ok(());
        }
        "negotiate_protocol" => {
            if command.frame["protocolVersion"].as_u64() != Some(2) {
                return command.respond(
                    peer,
                    json!({"success": false, "error": "Unsupported adapter protocol"}),
                );
            }
            peer.set_v2()?;
            return command.respond(
                peer,
                json!({"success": true, "data": {"protocolVersion": 2}}),
            );
        }
        "set_host_message_updates" => {
            let Ok(mode) = MessageUpdates::deserialize(&command.frame["messageUpdates"]) else {
                return command.respond(
                    peer,
                    json!({"success": false, "error": "Unsupported owned Host message update mode"}),
                );
            };
            // The state lock also guards fanout: the new projection cannot
            // enter this peer's write queue ahead of its acknowledgement.
            command.respond(
                peer,
                json!({"success": true, "data": {"messageUpdates": mode}}),
            )?;
            return peer.set_message_updates(mode);
        }
        "get_host_admission" => {
            let pending: Vec<_> = state
                .goal_resumes
                .iter()
                .map(|resume| {
                    json!({
                        "id": resume.id,
                        "generation": resume.generation,
                        "current": resume.generation == state.generation,
                    })
                })
                .collect();
            let mut data = json!({
                "fenced": state.fenced(), "generation": state.generation, "pendingGoalResumes": pending,
            });
            if command.frame["messageUpdateCapability"] == true {
                data["messageUpdates"] = json!(MessageUpdates::Activity);
                data["modelJournalVersion"] = json!(1);
                data["recoveryJournalVersion"] = json!(1);
                data["recoveryJournalCursor"] = json!(true);
            }
            return command.respond(peer, json!({"success": true, "data": data}));
        }
        _ => {}
    }
    if state.fenced()
        && !matches!(command.name.as_str(), "get_state" | "shutdown_host")
        && !command.stop()
    {
        if worker_work {
            return command.respond(peer, WorkerDispatchRefusal::Fenced.response(true));
        }
        return command.respond(
            peer,
            json!({"success": false, "error": "Host admission is fenced"}),
        );
    }
    // An explicit stock set_event_filter falls through to normal native
    // dispatch, keeping the installed CLI's global behavior.
    if command.name == "copy_worker_result_attachment" {
        let request_id = command.frame["requestId"].as_str().ok_or(Error::Unavailable("Worker request is unavailable"))?;
        let source = command.frame["sourceId"].as_str().ok_or(Error::Unavailable("Worker result source is unavailable"))?;
        let Some(request_token) = state.worker_result_prompt(request_id, peer_id, source).map(str::to_owned) else {
            return command.respond(peer, busy("Worker result attachment is unavailable"));
        };
        let copying = matches!(command.frame["op"].as_str(), Some("begin" | "read"));
        if copying && state.worker_result_copy {
            return command.respond(peer, busy("Worker result attachment is unavailable"));
        }
        let capacity = peer.admit_command()?;
        let request_id = request_id.to_owned();
        let source = source.to_owned();
        let peer_id = peer_id.to_owned();
        let run_ordinal = state.run_ordinal;
        if copying { state.worker_result_copy = true; }
        drop(state);
        let owner = Arc::clone(owner);
        let peer = peer.clone();
        tokio::spawn(async move {
            let _capacity = capacity;
            // The target carries the private token from this connection's
            // exact consumed stock input, not a peer-supplied owner identity.
            if let Some(fields) = command.frame.as_object_mut() {
                fields.remove("requestId");
                fields.insert("runOrdinal".to_owned(), json!(run_ordinal));
                fields.insert("requestToken".to_owned(), json!(request_token));
            }
            let result = if peer.is_closed() {
                Err(Error::Disconnected)
            } else {
                owner.copy_worker_result_attachment(std::mem::take(&mut command.frame)).await
            };
            let Ok(mut state) = owner.state() else {
                peer.close();
                return;
            };
            if copying { state.worker_result_copy = false; }
            let copy = result.ok().filter(|_| {
                !state.fenced() && state.run_ordinal == run_ordinal
                    && state.worker_result_prompt(&request_id, &peer_id, &source) == Some(request_token.as_str())
            });
            if command.respond(&peer, match copy {
                Some(data) => json!({"success": true, "data": data}),
                None => json!({"success": false, "error": "Worker result attachment is unavailable"}),
            }).is_err() {
                peer.close();
            }
        });
        return Ok(());
    }
    if command.name == "get_worker_memory" {
        if state.memory_read.is_some() || state.active_commands != 0 || !state.requests.is_empty() {
            return command.respond(peer, busy("Host is busy (session_busy)"));
        }
        state.memory_read = Some(false);
        drop(state);
        let owner = Arc::clone(owner);
        let peer = peer.clone();
        tokio::spawn(async move {
            let result = worker_memory(&owner, &mut command, &peer).await;
            if let Ok(mut state) = owner.state() {
                state.memory_read = None;
            }
            if result.is_err() {
                peer.close();
            }
        });
        return Ok(());
    }
    let capacity = peer.admit_command()?;
    if !command.read_only() {
        state.invalidate_memory_read();
    }
    if command.interrupt() || command.goal_stop() {
        state.generation = state.generation.checked_add(1).ok_or(Error::Unavailable(
            "Host admission generation is unavailable",
        ))?;
        state.worker_attachments = None;
        if command.interrupt() {
            owner.clear_reply_voice(&mut state, None)?;
        }
    }
    if matches!(
        command.name.as_str(),
        "shutdown_host" | "set_model_preset" | "set_pr_review_model" | "set_lane_model" | "set_head_fast_mode"
    ) {
        if state.maintenance_active || state.worker_result_copy || state.active_commands != 0 || !state.requests.is_empty() {
            return command.respond(peer, busy("Host is busy (session_busy)"));
        }
        state.maintenance_active = true;
        drop(state);
        let owner = Arc::clone(owner);
        let peer = peer.clone();
        tokio::spawn(async move {
            let _capacity = capacity;
            let result = maintenance(&owner, &mut command, &peer).await;
            if let Ok(mut state) = owner.state() {
                state.maintenance_active = false;
                if result.is_err() {
                    state.unresolved_effect = true;
                }
            }
            if result.is_err() {
                peer.close();
            }
        });
        return Ok(());
    }

    let generation = state.generation;
    let read_only = command.read_only();
    if !read_only {
        state.active_commands = state
            .active_commands
            .checked_add(1)
            .ok_or(Error::Unavailable("Host command count is unavailable"))?;
    }
    let resume_token = command.goal_resume().then(new_id);
    if let Some(token) = &resume_token {
        state.goal_resumes.push(GoalResume {
            token: token.clone(),
            id: command.id.clone(),
            generation,
        });
    }
    let predecessor = state.serial.clone();
    let previous_interrupt = state.interrupts.clone();
    let (previous_dispatch, dispatch_done) =
        if !command.interrupt() && !command.background() && !command.priority_query() {
            let (done, next) = Barrier::slot();
            (state.dispatch.replace(next), Some(done))
        } else {
            (None, None)
        };
    let serial_done = if command.interrupt()
        || (!command.input() && !command.background() && !command.priority_query())
    {
        let (done, next) = Barrier::slot();
        state.serial = Some(next);
        if command.interrupt() {
            // An interrupt can run beside the serial tail, but its place in
            // that tail cannot release later input before both have settled.
            let (interrupt_serial_done, interrupt_serial) = Barrier::slot();
            let earlier = predecessor.clone();
            tokio::spawn(async move {
                let _done = done;
                wait(earlier).await;
                interrupt_serial.wait().await;
            });
            Some(interrupt_serial_done)
        } else {
            Some(done)
        }
    } else {
        None
    };
    let interrupt_done = if command.interrupt() {
        let (done, next) = Barrier::slot();
        state.interrupts = Some(next);
        Some(done)
    } else {
        None
    };
    drop(state);
    let admitted = Admitted {
        owner: Arc::clone(owner),
        read_only,
        resume_token,
        _capacity: capacity,
        _serial_done: serial_done,
        _interrupt_done: interrupt_done,
    };
    let order = Dispatch {
        generation,
        predecessor,
        previous_interrupt,
        dispatch_done,
        worker_result_peer: command.frame.get("workerResult").is_some().then(|| peer_id.to_owned()),
    };
    let peer = peer.clone();
    let attachment_peer = (command.frame["workerAttachments"] == true).then(|| peer_id.to_owned());
    tokio::spawn(async move {
        wait(previous_dispatch).await;
        let result = execute(&admitted, &mut command, &peer, order, attachment_peer.as_deref()).await;
        let response = match result {
            Ok(value) => value,
            Err(error) if error.ambiguous() && !read_only => {
                hold(&admitted.owner, &peer);
                return;
            }
            Err(error) => json!({"success": false, "error": error.to_string()}),
        };
        if command.respond(&peer, response).is_err() {
            peer.close();
        }
    });
    Ok(())
}

fn allows_pr_review(command: &Command) -> bool {
    match command.name.as_str() {
        "prompt" => {
            command.frame.as_object().is_some_and(|fields| {
                fields.keys().all(|key| matches!(key.as_str(), "type" | "id" | "message"))
            }) && command.frame["message"].as_str().is_some_and(|message| {
                // Prefix is controller-owned; the entire remainder is a JSON
                // string/record, with native reference sigils escaped.
                message.strip_prefix("Static PR review input:\n").is_some_and(|data| {
                    !data.contains(['@', '^', '\r', '\n'])
                        && serde_json::from_str::<Value>(data).is_ok_and(|value| value.is_object())
                })
            })
        }
        "get_session_stats" => command.frame.as_object().is_some_and(|fields| {
            fields.keys().all(|key| matches!(key.as_str(), "id" | "type"))
        }),
        // A separate private SDK control validates the native candidate and
        // the tool-free guard before changing this session. Never forward the
        // stock set_model command or caller-supplied settings to a review.
        "set_pr_review_model" => command.frame.as_object().is_some_and(|fields| {
            let selectors = ["provider", "modelId", "previousProvider", "previousModelId"];
            fields.keys().all(|key| matches!(key.as_str(), "id" | "type") || selectors.contains(&key.as_str()))
                && selectors.iter().all(|key| worker_rpc::model_id(&command.frame[*key]))
        }),
        "negotiate_protocol"
        | "set_host_message_updates"
        | "get_host_admission"
        | "get_state"
        | "get_journal_cursor"
        | "get_entries"
        | "get_subagents"
        | "abort"
        | "abort_and_restore_queue"
        | "shutdown_host" => worker_rpc::allows(&command.name, &command.frame),
        _ => false,
    }
}

struct Admitted {
    owner: Arc<Owner>,
    read_only: bool,
    resume_token: Option<String>,
    _capacity: OwnedSemaphorePermit,
    _serial_done: Option<watch::Sender<()>>,
    _interrupt_done: Option<watch::Sender<()>>,
}

struct Dispatch {
    generation: u64,
    predecessor: Option<Barrier>,
    previous_interrupt: Option<Barrier>,
    dispatch_done: Option<watch::Sender<()>>,
    worker_result_peer: Option<String>,
}

impl Drop for Admitted {
    fn drop(&mut self) {
        if let Ok(mut state) = self.owner.state() {
            if let Some(token) = &self.resume_token {
                state.goal_resumes.retain(|resume| resume.token != *token);
            }
            if !self.read_only {
                state.active_commands = state.active_commands.saturating_sub(1);
            }
        }
    }
}

async fn wait(barrier: Option<Barrier>) {
    if let Some(barrier) = barrier {
        barrier.wait().await;
    }
}

fn busy(error: &str) -> Value {
    json!({"success": false, "code": "session_busy", "error": error})
}

async fn idle(owner: &Owner) -> Result<()> {
    {
        let state = owner.state()?;
        if state.active_commands != 0 || !state.requests.is_empty() {
            return Err(Error::Unavailable("Host is busy (session_busy)"));
        }
    }
    let value = owner.snapshot().await?;
    let state = owner.state()?;
    if state.active_commands == 0
        && state.requests.is_empty()
        && state.ui.is_empty()
        && owner.observations_known(&state)
        && value["isSettled"] == true
        && value["isStreaming"] == false
        && value["isCompacting"] == false
        && value["hasPendingAsyncWork"] == false
        && value["queuedMessageCount"].as_u64() == Some(0)
        && value["hasOwnedRunningWork"] == false
        && value["admitted"] == false
        && value["postPromptWork"] == false
        && value["mutationHeld"] == false
        && (value["goal"]["enabled"].is_null() || value["goal"]["enabled"] == false)
    {
        Ok(())
    } else {
        Err(Error::Unavailable("Host is busy (session_busy)"))
    }
}

async fn worker_memory(owner: &Owner, command: &mut Command, peer: &Channel) -> Result<()> {
    if idle(owner).await.is_err() || owner.state()?.memory_read != Some(false) {
        return command.respond(peer, busy("Host is busy (session_busy)"));
    }
    let page = owner.worker_memory_page(std::mem::take(&mut command.frame)).await;
    let state = owner.state()?;
    if state.memory_read != Some(false) || state.fenced() || state.active_commands != 0
        || !state.requests.is_empty() || !state.ui.is_empty() || !owner.observations_known(&state)
    {
        return command.respond(peer, busy("Host is busy (session_busy)"));
    }
    match page {
        Ok(page) => command.respond(peer, json!({"success": true, "data": page})),
        Err(_) => command.respond(peer, json!({"success": false, "error": "Worker memory is unavailable"})),
    }
}

async fn maintenance(owner: &Owner, command: &mut Command, peer: &Channel) -> Result<()> {
    let confirmed = async {
        idle(owner).await?;
        idle(owner).await
    }
    .await;
    if let Err(error) = confirmed {
        if command.respond(peer, busy(&error.to_string())).is_err() {
            peer.close();
        }
        return Ok(());
    }
    let control = owner.control()?;
    let requested_model = (command.name == "set_lane_model").then(|| {
        json!({"provider": command.frame["provider"], "id": command.frame["modelId"]})
    });
    let mut response = control.request(std::mem::take(&mut command.frame)).await?;
    let success = response["success"].as_bool().ok_or(Error::Disconnected)?;
    if !success {
        let snapshot = data(control.request(json!({"type": "snapshot"})).await?)?;
        if snapshot["mutationHeld"] == true {
            owner.state()?.unresolved_effect = true;
        }
        sanitize_private_error(&mut response);
    }
    if let Some(model) = requested_model {
        response = if success {
            if response["data"]["provider"] != model["provider"]
                || response["data"]["id"] != model["id"]
            {
                return Err(Error::Disconnected);
            }
            json!({"success": true, "data": model})
        } else if response["error"] == "session_busy" {
            busy("Host is busy (session_busy)")
        } else {
            json!({"success": false, "error": "Native request failed"})
        };
    }
    let shutdown = success && command.name == "shutdown_host";
    if shutdown {
        // Keep the terminal fence even if the peer no longer accepts the ACK.
        owner.fence_shutdown(&response["data"])?;
    }
    if command.respond(peer, response).is_err() {
        peer.close();
    }
    if shutdown {
        owner.native.end_input().await?;
    }
    Ok(())
}

fn hold(owner: &Owner, peer: &Channel) {
    if let Ok(mut state) = owner.state() {
        state.unresolved_effect = true;
    }
    peer.close();
}

fn sanitize_private_error(response: &mut Value) {
    if response["success"] == false {
        let message = match response["error"].as_str() {
            Some("session_busy") => "session_busy",
            Some("Host is busy") => "Host is busy",
            _ => "Native request failed",
        };
        response["error"] = json!(message);
    }
}

async fn execute(
    admitted: &Admitted,
    command: &mut Command,
    peer: &Channel,
    order: Dispatch,
    attachment_peer: Option<&str>,
) -> Result<Value> {
    let owner = &admitted.owner;
    let worker_work = command.worker_work(owner.is_worker());
    if command.interrupt() {
        wait(order.previous_interrupt).await;
    } else if !command.background() && !command.priority_query() {
        wait(order.predecessor).await;
    }
    if (command.input() || admitted.resume_token.is_some()) && !command.interrupt() {
        let state = owner.state()?;
        if state.generation != order.generation || state.fenced() {
            if worker_work {
                return Ok(WorkerDispatchRefusal::Fenced.response(true));
            }
            let error = if admitted.resume_token.is_some() {
                "Goal resume cancelled before admission"
            } else {
                "Input cancelled before native admission"
            };
            return Err(Error::Unavailable(error));
        }
    }
    match command.name.as_str() {
        "get_state" => {
            let mut response = json!({"success": true});
            response["data"] = owner.snapshot().await?;
            return Ok(response);
        }
        "get_session_stats" | "get_head_rotation" => {
            let mut response = owner
                .control()?
                .request(std::mem::take(&mut command.frame))
                .await?;
            sanitize_private_error(&mut response);
            return Ok(response);
        }
        "get_journal_cursor" => {
            return Ok(json!({"success": true, "data": {"leafId": owner.journal_cursor().await?}}));
        }
        "get_entries" => {
            owner
                .observations_flushed()
                .await
                .map_err(|_| Error::Unavailable("Durable native observations are unavailable"))?;
            if let Some(fields) = command.frame.as_object_mut() {
                if let Some(query) = fields.remove(model_journal::FIELD) {
                    if fields.keys().any(|key| !matches!(key.as_str(), "type" | "id"))
                        || model_journal::Query::parse(&query).is_none()
                    {
                        return Err(Error::Unavailable("Invalid native model journal projection"));
                    }
                    command.journal_projection = Some(JournalProjection::Model(query));
                } else if let Some(query) = fields.remove(recovery_journal::FIELD) {
                    let scope = recovery_journal::Scope::parse(&query)
                        .filter(|_| fields.keys().all(|key| matches!(key.as_str(), "type" | "id")))
                        .ok_or(Error::Unavailable("Invalid native recovery journal projection"))?;
                    command.journal_projection = Some(JournalProjection::Recovery(scope));
                }
            }
        }
        _ => {}
    }
    let mut attachment_files = None;
    if let Some(peer_id) = attachment_peer {
        let Some(dir) = owner.worker_attachment_directory() else { return Ok(WorkerDispatchRefusal::Attachments.response(true)) };
        let upload = {
            let mut state = owner.state()?;
            if peer.is_closed() || state.generation != order.generation || state.fenced() {
                return Ok(WorkerDispatchRefusal::Fenced.response(true));
            }
            let Some(upload) = worker_attachments::Upload::claim(&mut state.worker_attachments, peer_id, &command.id, order.generation)
            else { return Ok(WorkerDispatchRefusal::Attachments.response(true)) };
            state.worker_attachment_staging = true;
            upload
        };
        let dir = dir.to_owned();
        let files = tokio::task::spawn_blocking(move || upload.materialize(&dir)).await;
        owner.state()?.worker_attachment_staging = false;
        let Ok(Ok(mut files)) = files else { return Ok(WorkerDispatchRefusal::Attachments.response(true)) };
        if let Some(fields) = command.frame.as_object_mut() {
            fields.remove("workerAttachments");
        }
        files.apply(&mut command.frame);
        attachment_files = Some(files);
    }
    let id = new_id();
    let restore_queue = command.name == "abort_and_restore_queue";
    if restore_queue {
        // Resolve the trusted SDK formatter before interrupt_maintenance
        // withdraws any queued input. The real payload is not known yet.
        let empty = json!({"steering": [], "followUp": []});
        fit(owner, peer, &command.id, &empty, &empty).await?;
    }
    let restored = if command.interrupt() {
        let control = owner.control()?;
        let restored = data(
            control
                .request_with(
                    json!({
                        "type": "interrupt_maintenance", "restoreQueue": restore_queue,
                    }),
                    &id,
                    Some(crate::transport::REQUEST_TIMEOUT),
                )
                .await?,
        )
        .map_err(|_| Error::Disconnected)?;
        {
            let mut state = owner.state()?;
            for request in &state.ui {
                owner.native.send(json!({
                    "type": "extension_ui_response", "id": request["id"], "cancelled": true,
                }))?;
            }
            state.ui.clear();
        }
        // Native abort calls share a barrier. Wait for the priority abort
        // to finish before the stock RPC is allowed to lower that barrier.
        data(
            control
                .request_with(
                    json!({
                        "type": "finish_interrupt", "token": id,
                    }),
                    &new_id(),
                    Some(LONG_TIMEOUT),
                )
                .await?,
        )
        .map_err(|_| Error::Disconnected)?;
        Some(restored)
    } else {
        None
    };
    let result_owner = if let Some(peer_id) = order.worker_result_peer {
        let source = command.frame["workerResult"]["sourceId"].as_str()
            .ok_or(Error::Unavailable("Worker result source is unavailable"))?.to_owned();
        let carrier = URL_SAFE_NO_PAD.encode(json!({"token": &id, "sourceId": &source,
            "path": command.frame["workerResult"]["path"]}).to_string());
        let message = command.frame["message"].as_str()
            .ok_or(Error::Unavailable("Worker result input is unavailable"))?;
        command.frame["message"] = json!(format!("{message}{}{RESULT_MARKER}{carrier}\n```",
            worker_rpc::RESULT_CONTEXT, RESULT_MARKER = worker_rpc::RESULT_MARKER));
        if let Some(fields) = command.frame.as_object_mut() { fields.remove("workerResult"); }
        Some((peer_id, source, carrier))
    } else {
        None
    };
    // Stage at most one voice per native run. The stock-only marker correlates
    // the exact input even when other RPC commands are already awaiting replies.
    let stage = {
        let mut state = owner.state()?;
        if let Some(voice) = command.reply_voice.take()
            && state.requests.is_empty()
            && state.reply_voice.is_none()
        {
            state.reply_voice = Some(ReplyVoice {
                id: id.clone(),
                claimable: true,
            });
            Some(voice)
        } else {
            None
        }
    };
    let mut staged = false;
    if let Some(voice) = stage {
        let response = owner
            .control()?
            .request(json!({
                "type": "stage_reply_voice", "token": id, "message": command.frame["message"], "voice": voice,
            }))
            .await;
        match response {
            Ok(response) if response["success"] == true && response["data"]["staged"] == true => {
                staged = true;
            }
            Ok(response) if response["success"] == true && response["data"]["staged"] == false => {
                owner.state()?.reply_voice.take_if(|voice| voice.id == id);
            }
            _ => {
                let mut state = owner.state()?;
                owner.clear_reply_voice(&mut state, Some(&id))?;
                if worker_work {
                    return Ok(WorkerDispatchRefusal::ReplyVoice.response(true));
                }
                return Err(Error::Unavailable("Native reply voice staging failed before submission"));
            }
        }
    }
    let checkout_pending = (command.name == "prompt" || admitted.resume_token.is_some())
        && owner.worker_checkout_pending()?;
    let checkout_unverified = checkout_pending && owner.attest_worker_checkout().await.is_err();
    let wait = (command.name != "compact").then_some(LONG_TIMEOUT);
    let (request, earlier_run) = {
        let mut state = owner.state()?;
        // A priority interrupt can cross the private staging ACK. Check the
        // same admission epoch again and hold it through enqueueing on stock stdin.
        if (command.input() || worker_work)
            && !command.interrupt()
            && (state.generation != order.generation || state.fenced()
                || ((staged || attachment_files.is_some() || result_owner.is_some()) && peer.is_closed()))
        {
            owner.clear_reply_voice(&mut state, Some(&id))?;
            if worker_work {
                return Ok(WorkerDispatchRefusal::Fenced.response(true));
            }
            return Err(Error::Unavailable("Input cancelled before native admission"));
        }
        if checkout_unverified {
            owner.clear_reply_voice(&mut state, Some(&id))?;
            return Ok(WorkerDispatchRefusal::Checkout.response(true));
        }
        if !admitted.read_only {
            if let Some((peer_id, source, carrier)) = result_owner {
                state.begin_worker_result_prompt(&id, &command.id, peer_id, source, carrier);
            }
            state.requests.insert(id.clone(), command.id.clone());
        }
        if staged && let Some(message) = command.frame["message"].as_str() {
            // The root extension removes this exact token before any other
            // input handler, command, transcript or provider can see it.
            command.frame["message"] = json!(format!("\0omp-superagent-reply-voice:{id}\n{message}"));
        }
        let result = owner.native.begin_request(std::mem::take(&mut command.frame), &id);
        if result.is_err() {
            state.retire_worker_result_prompt(&id, false);
            owner.clear_reply_voice(&mut state, Some(&id))?;
        }
        let request = result?;
        if let Some(files) = &mut attachment_files {
            // Native steering/queue entries and the persisted transcript can
            // refer to these files after the controller disconnects.
            files.preserve();
        }
        (request, state.run_ordinal)
    };
    // Hold the first worker work slot until stock acknowledges it. Another
    // prompt may otherwise check the launch base while that first run edits it.
    let mut dispatch_done = order.dispatch_done;
    if !checkout_pending {
        drop(dispatch_done.take());
    }
    let response = request.response(wait).await;
    if checkout_pending {
        owner.settle_worker_checkout_admission(&response, order.generation, earlier_run)?;
    }
    drop(dispatch_done);
    if staged {
        let mut state = owner.state()?;
        if !response.as_ref().is_ok_and(|response| {
            response["success"] == true && response["data"]["agentInvoked"] != false
        }) || state
            .reply_voice
            .as_ref()
            .is_some_and(|voice| voice.id == id && voice.claimable)
        {
            owner.clear_reply_voice(&mut state, Some(&id))?;
        }
    }
    let mut response = response?;
    // Only this owner issues non-dispatch receipts; a stock reply is past enqueue.
    if worker_work && let Some(fields) = response.as_object_mut() {
        fields.remove("workerDispatch");
    }
    if restore_queue && response["success"] == true {
        let fitted = if let Some(restored) = &restored {
            fit(owner, peer, &command.id, restored, &response["data"]).await
        } else {
            Err(Error::Disconnected)
        };
        // A failed fit is not proof that the native interrupt did not
        // remove input. Do not return a partial queue or invite a replay.
        response = fitted.map_err(|_| Error::Disconnected)?;
    }
    if matches!(command.name.as_str(), "prompt" | "abort_and_prompt") {
        if response["success"] != true {
            // Only this continuation receives the first response. A later
            // same-ID error still owes a prompt_result under the caller's ID.
            let mut state = owner.state()?;
            state.requests.remove(&id);
            state.retire_worker_result_prompt(&id, false);
        } else if response["data"]["agentInvoked"] == false {
            // Native already accepted the command. A lost durable observation
            // is not a rejection and must not invite a replay.
            owner
                .prompt_acknowledged(&id)
                .await
                .map_err(|_| Error::Disconnected)?;
        }
    }
    Ok(response)
}

async fn fit(
    owner: &Owner,
    peer: &Channel,
    id: &str,
    restored: &Value,
    remaining: &Value,
) -> Result<Value> {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct FitInput<'a> {
        id: &'a str,
        restored: &'a Value,
        remaining: &'a Value,
        max_response_bytes: usize,
    }
    let input = FitInput {
        id,
        restored,
        remaining,
        max_response_bytes: peer.max_response_bytes()?,
    };
    let response = owner.helper.call(Operation::Fit, &input).await?;
    if response["success"] != true {
        return Err(Error::Unavailable(
            "Native restored queue response is unavailable",
        ));
    }
    Ok(response)
}
