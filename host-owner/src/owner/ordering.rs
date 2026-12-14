use std::{future::ready, time::Duration};

use super::*;
use tokio::io::{BufReader, ReadHalf, WriteHalf, split};

mod worker;

pub(super) struct Wire {
    input: BufReader<ReadHalf<UnixStream>>,
    output: WriteHalf<UnixStream>,
    decoder: wire::Decoder,
}

impl Wire {
    pub(super) fn new(stream: UnixStream) -> Self {
        let (input, output) = split(stream);
        Self {
            input: BufReader::new(input),
            output,
            decoder: wire::Decoder::default(),
        }
    }

    async fn read(&mut self) -> Option<Value> {
        timeout(
            Duration::from_secs(5),
            wire::read_frame(&mut self.input, &mut self.decoder),
        )
        .await
        .expect("timed out reading an RPC frame or EOF")
        .expect("invalid RPC frame")
    }

    pub(super) async fn frame(&mut self) -> Value {
        self.read().await.expect("unexpected RPC disconnect")
    }

    pub(super) async fn send(&mut self, frame: Value) {
        wire::write_frame(&mut self.output, &frame, 1)
            .await
            .unwrap();
    }

    pub(super) async fn reply(&mut self, command: &Value, response: Value) {
        let mut response = response;
        response["type"] = json!("response");
        response["command"] = command["type"].clone();
        response["id"] = command["id"].clone();
        self.send(response).await;
    }
}

pub(super) struct Fixture {
    owner: Arc<Owner>,
    native: Wire,
    control: Wire,
    peer: Wire,
    native_drain: JoinHandle<bool>,
}

impl Fixture {
    async fn new() -> Self {
        Self::with_identity(OnceLock::new()).await
    }

    async fn with_identity(identity: OnceLock<Identity>) -> Self {
        Self::with_helper(identity, None).await
    }

    async fn with_helper(identity: OnceLock<Identity>, helper: Option<Helper>) -> Self {
        let (owner, pump, control) = Self::start_control(
            identity,
            helper,
            INVENTORY_CONCURRENCY,
        );
        let (stock, fake_native) = UnixStream::pair().unwrap();
        let (input, output) = stock.into_split();
        let native_drain = owner.start_native(pump, input, output);
        let peer = Self::connect(&owner).await;
        Self {
            owner,
            native: Wire::new(fake_native),
            control,
            peer,
            native_drain,
        }
    }

    pub(super) fn start_control(
        identity: OnceLock<Identity>,
        helper: Option<Helper>,
        inventory_slots: usize,
    ) -> (Arc<Owner>, Pump, Wire) {
        let (native, pump) = Channel::new(Link::Stdio);
        let (control, control_pump) = Channel::new(Link::Control);
        let owner = Arc::new(Owner {
            native,
            helper: helper.unwrap_or_else(|| Helper {
                bun: OsString::new(),
                script: PathBuf::new(),
                manifest: PathBuf::new(),
                cwd: PathBuf::new(),
            }),
            control: OnceLock::from(control.clone()),
            identity,
            native_pid: 1,
            state: Mutex::default(),
            inventory_slots: Semaphore::new(inventory_slots),
        });
        let (lifecycle, fake_control) = UnixStream::pair().unwrap();
        let (input, output) = lifecycle.into_split();
        let _control_reader = control.start(control_pump, input, output, |_, _| ready(()), ready);
        (owner, pump, Wire::new(fake_control))
    }

    pub(super) async fn connect(owner: &Arc<Owner>) -> Wire {
        let (host, client) = UnixStream::pair().unwrap();
        owner.connect(host).unwrap();
        let mut peer = Wire::new(client);
        assert_eq!(peer.frame().await["type"], "ready");
        peer
    }

    fn admit(&self, frame: Value) {
        let peer = self
            .owner
            .state()
            .unwrap()
            .peers
            .values()
            .next()
            .unwrap()
            .clone();
        commands::admit(&self.owner, frame, &peer, "fixture-peer").unwrap();
    }

    async fn expect_maintenance_refused_without_fencing(&mut self) {
        // Observe the admission state in the same turn as both refusals, so a
        // transient fence cannot pass by disappearing before the readback.
        for kind in ["shutdown_host", "set_model_preset", "get_host_admission"] {
            self.admit(json!({"type": kind, "id": kind}));
        }
        for kind in ["shutdown_host", "set_model_preset"] {
            let refused = self.peer.frame().await;
            assert_eq!(refused["id"], kind);
            assert_eq!(refused["command"], kind);
            assert_eq!(refused["success"], false);
            assert_eq!(refused["code"], "session_busy");
        }
        let admission = self.peer.frame().await;
        assert_eq!(admission["id"], "get_host_admission");
        assert_eq!(admission["data"]["fenced"], false);
    }
}

#[tokio::test]
async fn native_forms_are_cancelled_without_a_peer_and_never_forwarded_or_reanswered() {
    let mut fixture = Fixture::new().await;
    fixture.peer.output.shutdown().await.unwrap();
    assert_eq!(fixture.peer.read().await, None);

    for id in ["detached-form", "attached-form"] {
        fixture
            .native
            .send(json!({
                "type": "extension_ui_request",
                "method": "form",
                "id": id,
                "html": "<form><input name=\"secret\"></form>",
            }))
            .await;
        assert_eq!(
            fixture.native.frame().await,
            json!({"type": "extension_ui_response", "id": id, "cancelled": true})
        );
        if id == "detached-form" {
            fixture.peer = Fixture::connect(&fixture.owner).await;
        }
    }
    let next = json!({"type": "extension_ui_request", "method": "notify", "message": "next"});
    fixture.native.send(next.clone()).await;
    assert_eq!(fixture.peer.frame().await, next);

    for id in ["detached-form", "attached-form"] {
        fixture
            .peer
            .send(json!({"type": "extension_ui_response", "id": id, "data": {"secret": "late"}}))
            .await;
    }
    fixture
        .peer
        .send(json!({"type": "get_messages", "id": "still-connected"}))
        .await;
    let query = fixture.native.frame().await;
    assert_eq!(query["type"], "get_messages");
    fixture
        .native
        .reply(&query, json!({"success": true, "data": {"messages": []}}))
        .await;
    assert_eq!(
        fixture.peer.frame().await,
        json!({"type": "response", "command": "get_messages", "id": "still-connected",
            "success": true, "data": {"messages": []}})
    );
}

#[tokio::test]
async fn stock_state_cannot_advertise_unattested_owner_capabilities() {
    let mut fixture = Fixture::new().await;
    assert!(
        fixture
            .owner
            .identity
            .set(Identity {
                session_id: "session".into(),
                session_file: "/session.jsonl".into(),
                native_activation_id: "activation".into(),
                generation: None,
                instance_key: None,
                worker_attempt: None,
                worker_checkout_proof: None,
                pr_review_only: false,
                journal_cursor: false,
            })
            .is_ok()
    );
    for (id, commands) in [("old-control", None), ("known-absence", Some(json!([])))] {
        fixture.admit(json!({"type": "get_state", "id": id}));
        let stock = fixture.native.frame().await;
        fixture
            .native
            .reply(
                &stock,
                json!({"success": true, "data": {"sessionId": "session", "sessionFile": "/session.jsonl",
                    "journalCursorControlVersion": 1, "journalCursorVersion": 1,
                    "managedSuperkitCommands": ["super"]}}),
            )
            .await;
        let snapshot = fixture.control.frame().await;
        let mut control_state = json!({"hostPid": 1, "sessionId": "session", "sessionFile": "/session.jsonl",
            "nativeActivationId": "activation", "hasOwnedRunningWork": false});
        if let Some(commands) = &commands {
            control_state["managedSuperkitCommands"] = commands.clone();
        }
        fixture
            .control
            .reply(&snapshot, json!({"success": true, "data": control_state}))
            .await;
        let response = fixture.peer.frame().await;
        assert_eq!(response["success"], true);
        assert!(response["data"].get("journalCursorVersion").is_none());
        assert!(response["data"].get("journalCursorControlVersion").is_none());
        assert_eq!(response["data"].get("managedSuperkitCommands"), commands.as_ref());
    }

    fixture.admit(json!({"type": "get_journal_cursor", "id": "lookup"}));
    let response = fixture.peer.frame().await;
    assert_eq!(response["id"], "lookup");
    assert_eq!(response["success"], false);
}

#[tokio::test]
async fn maintenance_cannot_fence_an_earlier_admitted_prompt() {
    let mut fixture = Fixture::new().await;

    // Before the spawned dispatch has had a chance to run.
    fixture.admit(json!({"type": "prompt", "id": "earlier", "message": "test"}));
    fixture.expect_maintenance_refused_without_fencing().await;
    let prompt = fixture.native.frame().await;
    assert_eq!(prompt["type"], "prompt");
    fixture
        .native
        .reply(&prompt, json!({"success": true}))
        .await;
    let accepted = fixture.peer.frame().await;
    assert_eq!(accepted["id"], "earlier");
    assert_eq!(accepted["success"], true);

    // After the command returns, native still owes its terminal receipt.
    fixture.expect_maintenance_refused_without_fencing().await;
}

#[tokio::test]
async fn local_prompt_response_uses_native_outcome_without_a_synthetic_receipt() {
    let mut fixture = Fixture::new().await;
    fixture
        .peer
        .send(json!({"type": "prompt", "id": "local", "message": "/test"}))
        .await;
    let prompt = fixture.native.frame().await;
    assert_eq!(prompt["type"], "prompt");
    fixture
        .native
        .reply(
            &prompt,
            json!({"success": true, "data": {"agentInvoked": false}}),
        )
        .await;
    assert_eq!(
        fixture.peer.frame().await,
        json!({"type": "response", "command": "prompt", "id": "local", "success": true, "data": {"agentInvoked": false}}),
    );
    let mut reconnect = Fixture::connect(&fixture.owner).await;
    reconnect
        .send(json!({"type": "get_host_admission", "id": "reconnect"}))
        .await;
    let admission = reconnect.frame().await;
    assert_eq!(admission["id"], "reconnect");
    assert_eq!(admission["data"]["fenced"], false);
    reconnect
        .send(json!({"type": "prompt", "id": "next", "message": "test"}))
        .await;
    let next = fixture.native.frame().await;
    assert_eq!(next["type"], "prompt");
    fixture.native.reply(&next, json!({"success": true})).await;
    let admitted = reconnect.frame().await;
    assert_eq!(admitted["id"], "next");
    assert_eq!(admitted["success"], true);
}
