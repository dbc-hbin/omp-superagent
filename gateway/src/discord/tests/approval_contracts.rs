use super::*;
use axum::extract::{FromRequest, Multipart};

const CARD: &str = "/channels/99/messages/700";

async fn approval_rest(AxumState(fixture): AxumState<RestFixture>, request: Request) -> Response {
    let path = request.uri().path().strip_prefix("/api/v10").unwrap().to_owned();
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
    _temporary: Temp,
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
            json!({"discord":{}}), &store, Router::new().fallback(approval_rest),
        ).await;
        let socket = addressing_tests::start(&hub, &ws, false).await;
        Self { _temporary: temporary, store, hub, socket, observed, card, server, responses, state, sequence: 3 }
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
async fn restored_cards_wait_for_startup_and_missing_or_foreign_receipts_never_repost() {
    let mut f = Fixture::new().await;
    let mut request = approval("restore", json!({"method":"confirm","title":"Check","message":"Allow?"}));
    f.show(request.clone()).await;
    let original = f.card.lock().unwrap().clone();
    let click = f.action("yes", 2, json!([]));
    f.hub.stop().await.unwrap();
    f.server.abort();
    let (hub, ws, observed, card, server, responses, state) = discord_fixture_with_http(
        json!({"discord":{}}), &f.store, Router::new().fallback(approval_rest),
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
