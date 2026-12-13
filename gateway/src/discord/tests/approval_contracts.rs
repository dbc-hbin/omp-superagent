use super::*;
use axum::extract::{FromRequest, Multipart};
use rusqlite::Connection;

const CARD: &str = "/channels/99/messages/700";

async fn approval_rest(AxumState(fixture): AxumState<RestFixture>, request: Request) -> Response {
    let path = request.uri().path().to_owned();
    let method = request.method().as_str().to_owned();
    if path.contains("/reactions/") {
        assert_eq!(request.headers()["authorization"], "Bot offline-token");
        fixture.emitted.send((format!("{method} {path}"), Value::Null)).unwrap();
        return match fixture.responses.lock().unwrap().get(&path) {
            Some((status, body)) => (*status, Json(body.clone())).into_response(),
            None => StatusCode::NO_CONTENT.into_response(),
        };
    }
    if !request.headers().get("content-type").is_some_and(|value| value.as_bytes().starts_with(b"multipart/")) {
        let failure = fixture.responses.lock().unwrap().get(&format!("after {method} {path}")).cloned();
        let response = rest(AxumState(fixture), request).await;
        return failure.map_or(response, |(status, body)| (status, Json(body)).into_response());
    }
    assert_eq!(request.headers()["authorization"], "Bot offline-token");
    let path = request.uri().path().to_owned();
    assert!(matches!(path.as_str(), "/channels/99/messages" | CARD));
    let mut parts = Multipart::from_request(request, &fixture).await.unwrap();
    let mut payload = Value::Null;
    let mut files = Vec::new();
    while let Some(field) = parts.next_field().await.unwrap() {
        let name = field.name().unwrap().to_owned();
        let filename = field.file_name().map(str::to_owned);
        let bytes = field.bytes().await.unwrap();
        if name == "payload_json" {
            payload = serde_json::from_slice(&bytes).unwrap();
        } else {
            files.push(json!({"name":filename,"text":String::from_utf8(bytes.to_vec()).unwrap()}));
        }
    }
    let remote = json!({"id":"700","channel_id":"99","author":{"id":"71","bot":true},
        "components":payload["components"]});
    *fixture.last_card.lock().unwrap() = remote.clone();
    payload["files"] = json!(files);
    fixture.emitted.send((path, payload)).unwrap();
    Json(remote).into_response()
}

struct Fixture {
    temporary: Temp,
    store: Arc<Store>,
    hub: Arc<Hub>,
    socket: FixtureSocket,
    observed: mpsc::UnboundedReceiver<(String, Value)>,
    card: Arc<SyncMutex<Value>>,
    server: JoinHandle<()>,
    responses: Responses,
    state: Arc<State>,
    sequence: u64,
}

impl Fixture {
    async fn new() -> Self {
        let temporary = Temp::new();
        let store = Arc::new(Store::open(&temporary.0).unwrap());
        let (hub, ws, observed, card, server, responses, state) = discord_fixture_with_http(
            json!({"discord":{}}), &store, DmPostReceipts::default(), Router::new().fallback(approval_rest),
        ).await;
        let socket = addressing_tests::start(&hub, &ws, false).await;
        Self { temporary, store, hub, socket, observed, card, server, responses, state, sequence: 3 }
    }

    async fn show(&mut self, approval: Value) -> Value {
        assert_eq!(self.hub.effect("showApproval", &[approval]).await.unwrap(), "700");
        received(&mut self.observed, "/channels/99/messages").await
    }

    fn action(&self, action: &str, component: u8, values: Value) -> Value {
        let card = self.card.lock().unwrap().clone();
        let original = card["components"][0]["components"][0]["custom_id"].as_str().unwrap();
        let token = cards::split_control(original).unwrap().0;
        let data = if component == 4 {
            json!({"custom_id":cards::control_id(token, action),"components":[{"type":1,
                "components":[{"type":4,"custom_id":"value","value":values}]}]})
        } else {
            json!({"custom_id":cards::control_id(token, action),"component_type":component,"values":values})
        };
        let mut input = interaction("900", if component == 4 {5} else {3}, data);
        input["message"] = card;
        input
    }

    async fn deliver(&mut self, mut input: Value) -> (Value, Option<Value>) {
        let id = (1_000 + self.sequence).to_string();
        input["id"] = json!(id);
        dispatch(&mut self.socket, self.sequence, "INTERACTION_CREATE", input).await;
        self.sequence += 1;
        let ack = received(&mut self.observed, &format!("/interactions/{id}/offline-interaction/callback")).await;
        let edit = if ack["type"] == 6 {
            Some(received(&mut self.observed, CARD).await)
        } else { None };
        // The recorded HTTP request precedes its response; wait until the handler
        // releases the card before another control or a synchronous fault probe.
        for pending in self.state.cards.pending.read().await.values() { drop(pending.lock().await); }
        (ack, edit)
    }

    async fn act(&mut self, action: &str, component: u8, values: Value) -> (Value, Option<Value>) {
        self.deliver(self.action(action, component, values)).await
    }

    async fn finish(self) {
        self.hub.stop().await.unwrap();
        assert!(self.observed.is_empty());
        assert_eq!(self.store.pending().unwrap(), 0);
        self.server.abort();
    }
}

fn approval(id: &str, request: Value) -> Value {
    json!({"id":id,"target":"main","generation":3,"requestId":id,"state":"pending","remoteId":null,
        "route":{"platform":"discord","accountId":"71","authorityId":"42","guildId":null,
            "channelId":"99","threadId":null,"topicId":"original-topic"},"request":request})
}

#[tokio::test]
async fn modal_answers_preserve_original_topic_exact_text_and_source_authority() {
    for (method, style) in [("input", 1), ("editor", 2)] {
        let mut f = Fixture::new().await;
        let request = approval(method, json!({"method":method,"title":"Enter response","prefill":"old value","placeholder":"Type here"}));
        let args = [request.clone()];
        let (first, second) = tokio::join!(f.hub.effect("showApproval", &args), f.hub.effect("showApproval", &args));
        assert_eq!(first.unwrap(), "700");
        assert_eq!(second.unwrap(), "700");
        received(&mut f.observed, "/channels/99/messages").await;
        assert!(f.observed.is_empty(), "concurrent presentation publishes one card");
        let (modal, edit) = f.act("open", 2, json!([])).await;
        assert_eq!(modal["type"], 9);
        assert_eq!(modal["data"]["components"][0]["components"][0]["style"], style);
        assert!(edit.is_none());
        if method == "editor" { assert_eq!(modal["data"]["components"][0]["components"][0]["value"], "old value"); }
        let original = f.action("value", 4, json!("  exact\nvalue  "));
        for corruption in 0..7 {
            let mut forged = original.clone();
            match corruption {
                0 => forged["user"]["id"] = json!("43"),
                1 => forged["user"]["bot"] = json!(true),
                2 => forged["guild_id"] = json!("77"),
                3 => forged["channel"]["id"] = json!("98"),
                4 => forged["message"]["id"] = json!("701"),
                5 => forged["message"]["author"]["id"] = json!("73"),
                _ => forged["message"]["components"][0]["components"][0]["custom_id"] = json!("omp:000000000000000000000000:open"),
            }
            assert_eq!(f.deliver(forged).await.0["type"], 4);
            assert_eq!(f.store.pending().unwrap(), 0);
        }
        let (ack, edit) = f.deliver(original.clone()).await;
        assert_eq!(ack["type"], 6);
        assert_eq!(edit.unwrap()["components"], json!([]));
        assert_eq!(event(&f.hub, &f.store).await, json!({"kind":"answer","approvalId":method,
            "route":request["route"],"response":{"value":"  exact\nvalue  "}}));
        assert_eq!(f.deliver(original).await.0["type"], 4);
        f.show(approval("cancel", json!({"method":method,"title":"Cancel me"}))).await;
        f.act("cancel", 2, json!([])).await;
        assert_eq!(event(&f.hub, &f.store).await["response"], json!({"cancelled":true}));
        f.finish().await;
    }
}

#[tokio::test]
async fn select_navigation_keeps_markers_full_attachment_text_and_exact_original_label() {
    let mut f = Fixture::new().await;
    let label = format!(" {} 🙂 ", "가나다".repeat(58));
    let description = format!("Details {} end", "x".repeat(2_050));
    let mut options = (0..26).map(|index| json!(format!("Choice {}", index + 1))).collect::<Vec<_>>();
    options[25] = json!(label);
    let mut details = vec![json!({}); 26];
    details[25] = json!({"description":description});
    let posted = f.show(approval("select", json!({"method":"select","title":"Choose","options":options,
        "optionDetails":details,"selectionMarker":"checkbox","markableCount":3,"checkedIndices":[0,2]}))).await;
    let text = posted["files"][0]["text"].as_str().unwrap_or_else(|| posted["content"].as_str().unwrap());
    assert!(text.contains("☑️ #1: Choice 1") && text.contains("⬜ #2: Choice 2") && text.contains("☑️ #3: Choice 3"));
    assert!(!text.contains("⬜ #4: Choice 4"));
    assert_eq!(posted["components"][0]["components"][0]["max_values"], 1);
    let (ack, edit) = f.act("page-1", 2, json!([])).await;
    assert_eq!(ack["type"], 6);
    let edit = edit.unwrap();
    let file = edit["files"][0]["text"].as_str().unwrap();
    assert!(file.contains(&label) && file.contains(&description));
    assert!(edit["components"][0]["components"][0]["options"][0]["label"].as_str().unwrap().encode_utf16().count() <= 100);
    assert_eq!(f.store.pending().unwrap(), 0);
    assert_eq!(f.act("select-1", 3, json!(["0"])).await.0["type"], 4);
    let (ack, edit) = f.act("select-1", 3, json!(["25"])).await;
    assert_eq!(ack["type"], 6);
    assert_eq!(edit.unwrap()["components"], json!([]));
    assert_eq!(event(&f.hub, &f.store).await["response"], json!({"value":label}));
    f.finish().await;
}

#[tokio::test]
async fn tracked_ask_keeps_private_drafts_and_can_retry_failed_durable_final_admission() {
    let mut f = Fixture::new().await;
    let mut request = approval("ask", json!({"method":"ask","questions":[
        {"id":"q1","question":"Single?","options":[{"label":"A"},{"label":"B"}]},
        {"id":"q2","question":"Multiple?","multi":true,"options":[{"label":"C"},{"label":"D"}]}]}));
    request["decision"] = json!({"id":"tracked","sourceId":null,"sessionId":"native"});
    request["ownerContext"] = json!("The choice changes the retention commitment.");
    let posted = f.show(request).await;
    assert!(posted["content"].as_str().unwrap().contains("retention commitment"));
    assert_eq!(f.act("next-0", 2, json!([])).await.0["type"], 4);
    f.act("choose-0", 3, json!(["0"])).await;
    assert_eq!(f.act("other-0", 2, json!([])).await.0["type"], 9);
    for (action, component, values) in [
        ("custom-0", 4, json!("  private first answer  ")),
        ("next-0", 2, json!([])),
        ("choose-1", 3, json!(["0","1"])),
        ("custom-1", 4, json!("  private second answer  ")),
    ] {
        let (ack, edit) = f.act(action, component, values).await;
        assert_eq!(ack["type"], 6);
        assert!(!edit.unwrap().to_string().contains("private"));
        assert_eq!(f.store.pending().unwrap(), 0);
    }
    assert_eq!(f.act("choose-0", 3, json!(["0"])).await.0["type"], 4);
    assert_eq!(f.act("choose-1", 3, json!(["0","0"])).await.0["type"], 4);
    let final_answer = f.action("next-1", 2, json!([]));
    let db = Connection::open(f.temporary.0.join("coordination.sqlite")).unwrap();
    db.execute_batch("CREATE TRIGGER fail_answer BEFORE INSERT ON gateway_events BEGIN SELECT RAISE(FAIL, 'fixture unavailable'); END;").unwrap();
    assert!(f.state.interaction(final_answer.clone(), true, true).await.is_err());
    assert_eq!(f.store.pending().unwrap(), 0);
    assert!(f.observed.is_empty(), "failed durable admission neither ACKs nor edits the draft");
    db.execute_batch("DROP TRIGGER fail_answer;").unwrap();
    f.act("choose-1", 3, json!(["1"])).await;
    f.deliver(final_answer.clone()).await;
    assert_eq!(event(&f.hub, &f.store).await["response"], json!({"answers":[
        {"id":"q1","selectedOptions":[],"customInput":"private first answer"},
        {"id":"q2","selectedOptions":["D"],"customInput":"private second answer"}]}));
    assert_eq!(f.deliver(final_answer).await.0["type"], 4);
    drop(db);
    f.finish().await;
}

#[tokio::test]
async fn unsupported_secret_or_capacity_requests_cancel_without_disclosing_content() {
    let mut f = Fixture::new().await;
    let requests = [
        json!({"method":"input","title":"SECRET-TITLE","placeholder":"SECRET-CONTENT","secret":true}),
        json!({"method":"select","title":"Choose","options":["one"],"selectionMarker":"checkbox","markableCount":2,"checkedIndices":[0]}),
        json!({"method":"ask","questions":[{"id":"q","question":"Many?","options":(0..26).map(|i| json!({"label":i.to_string()})).collect::<Vec<_>>()}]}),
        json!({"method":"ask","questions":[{"id":"q","question":"Wide?","options":[{"label":"x".repeat(101)}]}]}),
        json!({"method":"ask","questions":[{"id":"q","question":"Details?","options":[{"label":"one","description":"x".repeat(101)}]}]}),
        json!({"method":"input","title":""}),
        json!({"method":"input","title":"x".repeat(46)}),
        json!({"method":"input","title":"Input","placeholder":"x".repeat(101)}),
        json!({"method":"editor","title":"Edit","prefill":"x".repeat(4_001)}),
        json!({"method":"confirm","title":"Huge","message":"x".repeat(8 * 1024 * 1024 - 64 * 1024)}),
    ];
    for (index, request) in requests.into_iter().enumerate() {
        let posted = f.show(approval(&format!("unsupported-{index}"), request)).await;
        assert!(posted["content"].as_str().unwrap().starts_with("Request cancelled:"));
        assert!(!posted.to_string().contains("SECRET"));
        assert_eq!(posted["components"], json!([]));
        assert!(posted.get("files").is_none());
        assert_eq!(event(&f.hub, &f.store).await["response"], json!({"cancelled":true}));
    }
    f.finish().await;
}

#[tokio::test]
async fn restored_cards_wait_for_startup_and_missing_or_foreign_receipts_never_repost() {
    let mut f = Fixture::new().await;
    let mut request = approval("restore", json!({"method":"confirm","title":"Check","message":"Allow?"}));
    f.show(request.clone()).await;
    let original = f.card.lock().unwrap().clone();
    let click = f.action("yes", 2, json!([]));
    f.hub.stop().await.unwrap();
    f.server.abort();
    let (hub, ws, observed, card, server, responses, state) = discord_fixture_with_http(
        json!({"discord":{}}), &f.store, DmPostReceipts::default(), Router::new().fallback(approval_rest),
    ).await;
    f.hub = hub;
    f.socket = addressing_tests::start(&f.hub, &ws, false).await;
    f.hub.ready.send_replace(false);
    f.observed = observed;
    f.card = card;
    f.server = server;
    f.responses = responses;
    f.state = state;
    *f.card.lock().unwrap() = original.clone();
    f.sequence = 4;
    let mut blocked = click.clone();
    blocked["id"] = json!("1003");
    dispatch(&mut f.socket, 3, "INTERACTION_CREATE", blocked).await;
    addressing_recovery_tests::assert_checkpoint(&mut f.socket, 3).await;
    assert!(f.observed.is_empty());
    assert_eq!(f.store.pending().unwrap(), 0);
    request["remoteId"] = json!("700");
    for (status, body) in [
        (StatusCode::NOT_FOUND, json!({"code":10008,"message":"Unknown Message"})),
        (StatusCode::OK, { let mut forged = original.clone(); forged["author"]["id"] = json!("73"); forged }),
        (StatusCode::OK, { let mut forged = original.clone(); forged["components"][0]["components"][0]["custom_id"] = json!("omp:000000000000000000000000:yes"); forged }),
    ] {
        addressing_tests::respond(&f.responses, CARD, status, body);
        assert!(f.hub.effect("showApproval", &[request.clone()]).await.is_err());
        assert!(f.observed.is_empty());
    }
    f.responses.lock().unwrap().remove(CARD);
    let fault = format!("after PATCH {CARD}");
    addressing_tests::respond(&f.responses, &fault, StatusCode::SERVICE_UNAVAILABLE,
        json!({"message":"lost response after editing"}));
    assert_eq!(f.hub.effect("showApproval", &[request.clone()]).await.unwrap_err().certainty, "uncertain");
    received(&mut f.observed, CARD).await;
    assert!(f.observed.is_empty(), "ambiguous restore must not POST a replacement card");
    f.responses.lock().unwrap().remove(&fault);
    assert_eq!(f.hub.effect("showApproval", &[request.clone()]).await.unwrap(), "700");
    received(&mut f.observed, CARD).await;
    f.hub.ready.send_replace(true);
    assert_eq!(received(&mut f.observed, "/interactions/1003/offline-interaction/callback").await["type"], 6);
    received(&mut f.observed, CARD).await;
    assert_eq!(event(&f.hub, &f.store).await, json!({"kind":"answer","approvalId":"restore",
        "route":request["route"],"response":{"confirmed":true}}));
    assert_eq!(f.deliver(click).await.0["type"], 4);
    f.finish().await;
}

#[tokio::test]
async fn dismissal_invalidates_before_cleanup_and_is_idempotent_after_failure() {
    let mut f = Fixture::new().await;
    let mut request = approval("dismiss", json!({"method":"confirm","title":"Check","message":"Allow?"}));
    f.show(request.clone()).await;
    request["remoteId"] = json!("700");
    let click = f.action("yes", 2, json!([]));
    let mut foreign = f.card.lock().unwrap().clone();
    foreign["author"]["id"] = json!("73");
    addressing_tests::respond(&f.responses, CARD, StatusCode::OK, foreign);
    assert!(f.hub.effect("dismissApproval", &[request.clone()]).await.is_err());
    assert_eq!(f.deliver(click.clone()).await.0["type"], 4);
    assert_eq!(f.store.pending().unwrap(), 0);
    f.responses.lock().unwrap().remove(CARD);
    f.hub.effect("dismissApproval", &[request.clone()]).await.unwrap();
    assert_eq!(received(&mut f.observed, CARD).await["components"], json!([]));
    f.hub.effect("dismissApproval", &[request]).await.unwrap();
    assert!(f.observed.is_empty());
    assert_eq!(f.deliver(click).await.0["type"], 4);
    f.finish().await;
}

#[tokio::test]
async fn approval_feedback_failures_keep_one_durable_answer_without_replaying_cleanup() {
    for failure in ["ack", "cleanup"] {
        let mut f = Fixture::new().await;
        f.show(approval("feedback", json!({"method":"confirm","title":"Check","message":"Allow?"}))).await;
        let click = f.action("yes", 2, json!([]));
        let path = if failure == "ack" { "/interactions/1003/offline-interaction/callback".to_owned() }
            else { format!("after PATCH {CARD}") };
        addressing_tests::respond(&f.responses, &path, StatusCode::SERVICE_UNAVAILABLE,
            json!({"message":"private-token after remote write"}));
        let (ack, edit) = f.deliver(click.clone()).await;
        assert_eq!(ack["type"], 6);
        assert_eq!(edit.unwrap()["components"], json!([]), "cleanup is attempted even when ACK fails");
        assert_eq!(f.store.pending().unwrap(), 1);
        assert_eq!(event(&f.hub, &f.store).await["response"], json!({"confirmed":true}));
        assert!(f.observed.is_empty(), "failed remote feedback is never retried automatically");
        let (expired, edit) = f.deliver(click).await;
        assert_eq!(expired["type"], 4, "a new stale envelope may receive protocol feedback");
        assert!(edit.is_none(), "duplicate feedback must not replay external cleanup");
        assert_eq!(f.store.pending().unwrap(), 0, "duplicate feedback must not replay user work");
        f.finish().await;
    }
}

#[tokio::test]
async fn command_faults_preserve_admission_identity_and_redacted_one_attempt_feedback() {
    let command = || interaction("900", 2, json!({"type":1,"name":"status"}));
    let callback = "/interactions/900/offline-interaction/callback";
    let mut f = Fixture::new().await;
    let db = Connection::open(f.temporary.0.join("coordination.sqlite")).unwrap();
    db.execute_batch("CREATE TRIGGER fail_command BEFORE INSERT ON gateway_events BEGIN SELECT RAISE(FAIL, 'private-token'); END;").unwrap();
    f.state.interaction(command(), true, true).await.unwrap();
    let response = received(&mut f.observed, callback).await;
    let text = response["data"]["content"].as_str().unwrap();
    assert_eq!(response["data"]["flags"], 64);
    assert!(text.contains("could not confirm acceptance") && text.contains("may already have been recorded"));
    for excluded in ["accepted this command", "resubmit", "try again", "private-token"] { assert!(!text.contains(excluded)); }
    assert_eq!(f.store.pending().unwrap(), 0);
    assert!(f.observed.is_empty(), "admission failure must not schedule another attempt or followup");
    db.execute_batch("DROP TRIGGER fail_command;").unwrap();
    drop(db);
    f.finish().await;
    for accepted in [true, false] {
        let mut f = Fixture::new().await;
        let mut input = command();
        if !accepted { input["user"]["id"] = json!("43"); }
        addressing_tests::respond(&f.responses, callback, StatusCode::SERVICE_UNAVAILABLE,
            json!({"message":"private-token","token":"private-token"}));
        for replay in [false, true] {
            let error = f.state.interaction(input.clone(), true, true).await.unwrap_err();
            assert_eq!(error.certainty, "uncertain");
            assert!(!error.message.contains("private-token"));
            let ack = received(&mut f.observed, callback).await;
            assert_eq!(ack["type"], 4);
            assert_eq!(ack["data"]["flags"], 64);
            assert_eq!(ack["data"]["content"].as_str().unwrap().contains("accepted this command"), accepted);
            if accepted && !replay {
                let admitted = event(&f.hub, &f.store).await;
                assert_eq!(admitted["input"]["id"], "discord:71:interaction:900");
                assert_eq!(admitted["input"]["messageId"], Value::Null);
                assert_eq!(admitted["input"]["interactionId"], "900");
                assert!(!admitted.to_string().contains("offline-interaction"));
            } else { assert_eq!(f.store.pending().unwrap(), 0); }
            assert!(f.observed.is_empty(), "one envelope makes one callback and no followup");
        }
        f.finish().await;
    }
}

#[tokio::test]
async fn replacing_approval_generation_retires_the_old_token_before_accepting_the_new_card() {
    let mut f = Fixture::new().await;
    let mut request = approval("generation", json!({"method":"confirm","title":"Check","message":"Allow?"}));
    f.show(request.clone()).await;
    let old = f.action("yes", 2, json!([]));
    request["generation"] = json!(4);
    assert_eq!(f.hub.effect("showApproval", &[request]).await.unwrap(), "700");
    assert_eq!(received(&mut f.observed, CARD).await["components"], json!([]));
    received(&mut f.observed, "/channels/99/messages").await;
    let current = f.action("yes", 2, json!([]));
    assert_ne!(old["data"]["custom_id"], current["data"]["custom_id"]);
    assert_eq!(f.deliver(old).await.0["type"], 4);
    assert_eq!(f.store.pending().unwrap(), 0);
    assert_eq!(f.deliver(current.clone()).await.0["type"], 6);
    assert_eq!(event(&f.hub, &f.store).await["response"], json!({"confirmed":true}));
    assert_eq!(f.deliver(current).await.0["type"], 4);
    f.finish().await;
}

#[tokio::test]
async fn activity_mutates_only_own_reactions_on_authorized_original_routes_without_retry() {
    let mut f = Fixture::new().await;
    let parent = addressing_tests::parent();
    let mut thread = parent.clone();
    thread["threadId"] = json!("90");
    let dm = approval("route", json!({}))["route"].clone();
    for (route, channel) in [(parent.clone(),"88"), (thread,"90"), (dm,"99")] {
        for (activity, method, emoji) in [
            ("received","PUT","%F0%9F%91%80"), ("received","PUT","%F0%9F%91%80"),
            ("thinking","PUT","%F0%9F%92%AD"), ("thinking","PUT","%F0%9F%92%AD"),
            ("idle","DELETE","%F0%9F%92%AD"), ("idle","DELETE","%F0%9F%92%AD"),
        ] {
            f.hub.effect("setActivity", &[json!({"route":route,"messageId":"100"}), json!(activity)]).await.unwrap();
            received(&mut f.observed, &format!("{method} /channels/{channel}/messages/100/reactions/{emoji}/@me")).await;
        }
    }
    addressing_tests::respond(&f.responses, "/channels/97", StatusCode::OK,
        json!({"id":"97","type":1,"recipients":[{"id":"43"}]}));
    for (field, value) in [("platform","telegram"),("accountId","72"),("authorityId","43"),
        ("guildId","78"),("channelId","89"),("threadId","91"),("dm","97")] {
        let mut route = parent.clone();
        if field == "dm" { route["guildId"] = Value::Null; route["channelId"] = json!(value); }
        else { route[field] = json!(value); }
        for activity in ["received","thinking","idle"] {
            assert_eq!(f.hub.effect("setActivity", &[json!({"route":route,"messageId":"100"}),json!(activity)])
                .await.unwrap_err().certainty, "rejected");
        }
    }
    for id in ["".to_owned(),"100/../101".to_owned(),"not-a-snowflake".to_owned(),"1".repeat(21)] {
        assert_eq!(f.hub.effect("setActivity", &[json!({"route":parent,"messageId":id}),json!("received")])
            .await.unwrap_err().certainty, "rejected");
    }
    assert!(f.observed.is_empty(), "unauthorized activity must make no reaction request");
    let path = "/channels/88/messages/100/reactions/%F0%9F%92%AD/@me";
    for (status, certainty, retry) in [(StatusCode::FORBIDDEN,"rejected",None),
        (StatusCode::SERVICE_UNAVAILABLE,"uncertain",None),(StatusCode::TOO_MANY_REQUESTS,"rejected",Some(1_250))] {
        addressing_tests::respond(&f.responses, path, status,
            json!({"code":50013,"message":"private-token","retry_after":1.25}));
        let error = f.hub.effect("setActivity", &[json!({"route":parent,"messageId":"100"}),json!("thinking")])
            .await.unwrap_err();
        assert_eq!((error.certainty,error.retry_after_ms), (certainty,retry));
        assert!(!error.message.contains("private-token"));
        received(&mut f.observed, &format!("PUT {path}")).await;
        assert!(f.observed.is_empty(), "an uncertain or rejected reaction is not retried");
    }
    f.finish().await;
}

#[tokio::test]
async fn stopped_startup_gate_cannot_later_admit_or_ack_its_queued_approval() {
    let mut f = Fixture::new().await;
    f.show(approval("stopped", json!({"method":"confirm","title":"Check","message":"Allow?"}))).await;
    let click = f.action("yes", 2, json!([]));
    f.hub.ready.send_replace(false);
    dispatch(&mut f.socket, 3, "INTERACTION_CREATE", click).await;
    addressing_recovery_tests::assert_checkpoint(&mut f.socket, 3).await;
    assert_eq!(f.store.pending().unwrap(), 0);
    assert!(f.observed.is_empty());
    time::timeout(Duration::from_secs(5), f.hub.stop()).await.unwrap().unwrap();
    f.hub.ready.send_replace(true);
    assert_eq!(f.store.pending().unwrap(), 0);
    assert!(f.observed.is_empty(), "releasing readiness after stop cannot resume queued callbacks");
    f.server.abort();
}

#[tokio::test]
async fn linked_send_rejects_foreign_references_and_never_falls_back_after_a_failed_post() {
    let mut f = Fixture::new().await;
    let route = approval("route", json!({}))["route"].clone();
    for field in ["platform","accountId","authorityId","guildId","channelId","threadId"] {
        let mut foreign = route.clone();
        foreign[field] = json!("77");
        let output = json!({"id":"forged","route":route,"text":"answer","replyTo":{"route":foreign,"messageId":"100"}});
        assert_eq!(f.hub.effect("send", &[output]).await.unwrap_err().certainty, "rejected");
    }
    for id in ["","interaction:201","101:invocation"] {
        let output = json!({"id":"malformed","route":route,"text":"answer","replyTo":{"route":route,"messageId":id}});
        assert_eq!(f.hub.effect("send", &[output]).await.unwrap_err().certainty, "rejected");
    }
    assert!(f.observed.is_empty(), "foreign references must not reach transport");
    for (status, certainty) in [(StatusCode::NOT_FOUND,"rejected"), (StatusCode::SERVICE_UNAVAILABLE,"uncertain")] {
        addressing_tests::respond(&f.responses, "/channels/99/messages", status,
            json!({"code":10008,"message":"private-token"}));
        let output = json!({"id":format!("linked-{status}"),"route":route,"text":"answer",
            "replyTo":{"route":route,"messageId":"100"}});
        let error = f.hub.effect("send", &[output]).await.unwrap_err();
        assert_eq!(error.certainty, certainty);
        assert!(!error.message.contains("private-token"));
        let posted = received(&mut f.observed, "/channels/99/messages").await;
        assert_eq!(posted["message_reference"], json!({"message_id":"100","fail_if_not_exists":false}));
        assert!(f.observed.is_empty(), "failed linked output must not retry as an unlinked send");
    }
    f.finish().await;
}
