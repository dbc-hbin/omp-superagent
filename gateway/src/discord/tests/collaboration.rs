use super::{
    *,
    addressing_tests::{mention, parent, respond, start},
};
use super::super::model::snowflake_before;

const PEER: &str = "74";
const THREAD: &str = "93";
const TEXT: &str = "The integration checks are green; I can review the next patch.";

struct Loopback {
    socket: FixtureSocket,
    observed: mpsc::UnboundedReceiver<(String, Value)>,
    responses: Responses,
    base: u64,
    sequence: u64,
}

impl Loopback {
    async fn open(
        temporary: &Temp,
        base: u64,
        sequence: u64,
    ) -> (Self, Arc<Hub>, Arc<Store>, JoinHandle<()>) {
        let store = Arc::new(Store::open(&temporary.0).unwrap());
        let (hub, ws, observed, _, server, responses, _) =
            discord_fixture_with_store(json!({"discord":{"requireAddressing":true}}), &store).await;
        respond(&responses, "/users/74", StatusCode::OK,
            json!({"id":"74","bot":true,"username":"peer"}));
        respond(&responses, "/users/75", StatusCode::OK,
            json!({"id":"75","bot":false,"username":"human"}));
        let socket = start(&hub, &ws, false).await;
        (Self { socket, observed, responses, base, sequence }, hub, store, server)
    }

    fn next_id(&self) -> String {
        // Each dispatch advances the actual snowflake timestamp by one millisecond.
        (self.base + (self.sequence << 22)).to_string()
    }

    async fn send(&mut self, name: &str, body: Value) {
        dispatch(&mut self.socket, self.sequence, name, body).await;
        self.sequence += 1;
    }

    async fn command(&mut self, owner: &str, text: &str) -> String {
        let id = self.next_id();
        let invocation = json!({
            "application_id":"72","guild_id":"77","member":{"user":{"id":owner}},
            "channel":{"id":THREAD,"type":11},"token":"offline-interaction",
            "type":2,"id":id,"data":{
                "type":1,"name":"collab","options":[{"type":3,"name":"text","value":text}],
            },
        });
        self.send("INTERACTION_CREATE", invocation).await;
        id
    }

    async fn callback(&mut self, id: &str) -> Value {
        received(
            &mut self.observed,
            &format!("/interactions/{id}/offline-interaction/callback"),
        )
        .await
    }

    async fn card(&mut self, text: &str, peer_lookup: Option<&str>) -> Value {
        let message_id = (self.base + (self.sequence << 22) + 1).to_string();
        let id = self.command("42", text).await;
        if let Some(path) = peer_lookup {
            received(&mut self.observed, path).await;
        }
        let callback = self.callback(&id).await;
        assert_eq!(callback["type"], 4);
        assert_eq!(callback["data"]["flags"], 64);
        json!({
            "id":message_id,"guild_id":"77","channel_id":THREAD,"flags":64,
            "author":{"id":"71","bot":true},"components":callback["data"]["components"],
            "interaction_metadata":{"id":id,"type":2,"user":{"id":"42"}},
        })
    }

    async fn send_click(&mut self, owner: &str, thread: &str, card: &Value, control: &Value) -> String {
        let id = self.next_id();
        let click = json!({
            "application_id":"72","guild_id":"77","member":{"user":{"id":owner}},
            "channel":{"id":thread,"type":11},"token":"offline-interaction","type":3,"id":id,
            "data":{"custom_id":control,"component_type":2},"message":card,
        });
        self.send("INTERACTION_CREATE", click).await;
        id
    }

    async fn click(&mut self, owner: &str, thread: &str, card: &Value, control: &Value) -> Value {
        let id = self.send_click(owner, thread, card, control).await;
        self.callback(&id).await
    }

    async fn peer(&mut self, channel: &str, author: &str, bot: bool, webhook: Option<&str>) -> String {
        let id = self.next_id();
        let mut raw = peer_message(&id, channel, author, bot);
        if let Some(webhook) = webhook {
            raw["webhook_id"] = json!(webhook);
        }
        self.send("MESSAGE_CREATE", raw).await;
        id
    }

    async fn owner_barrier(&mut self, hub: &Hub, store: &Store) {
        let id = self.next_id();
        let mut raw = mention(&id, "<@71> Owner message after the peer checks");
        raw["channel_id"] = json!(THREAD);
        self.send("MESSAGE_CREATE", raw).await;
        let next = event(hub, store).await;
        assert_eq!(next["kind"], "message", "unexpected admission: {next}");
        assert_eq!(next["input"]["messageId"], id);
        assert_eq!(store.pending().unwrap(), 0);
    }
}

fn button(card: &Value, label: &str) -> Value {
    let controls = card["components"]
        .as_array().unwrap().iter()
        .flat_map(|row| row["components"].as_array().unwrap())
        .collect::<Vec<_>>();
    assert_eq!(controls.len(), 2);
    let control = controls.into_iter()
        .find(|control| control["type"] == 2 && control["label"] == label)
        .unwrap_or_else(|| panic!("missing {label} button on {card}"));
    assert!(control["custom_id"].as_str().is_some_and(|id| !id.is_empty()));
    control["custom_id"].clone()
}

fn denied(callback: Value) {
    assert_eq!(callback["type"], 4, "expected a refusal: {callback}");
    assert_eq!(callback["data"]["flags"], 64);
    assert!(callback["data"]["components"].as_array().is_none_or(Vec::is_empty));
}

fn closed(callback: Value) {
    assert_eq!(callback["type"], 7, "expected the exact card to be updated: {callback}");
    assert_eq!(callback["data"]["components"], json!([]));
}

fn peer_message(id: &str, channel: &str, author: &str, bot: bool) -> Value {
    let mut raw = message(id, Some("77"), channel, author, TEXT);
    raw["author"]["bot"] = json!(bot);
    raw
}

fn thread_route() -> Value {
    let mut route = parent();
    route["threadId"] = json!(THREAD);
    route
}

async fn assert_peer_event(hub: &Hub, store: &Store, id: &str) {
    let receipt = event(hub, store).await;
    assert_eq!(receipt["kind"], "discord-peer-message", "unexpected admission: {receipt}");
    assert_eq!(receipt["input"]["route"], thread_route());
    assert_eq!(receipt["input"]["messageId"], id);
    assert_eq!(receipt["input"]["discordPeerBotId"], PEER);
    assert_eq!(receipt["input"]["text"], TEXT);
}

#[tokio::test]
async fn discord_collab_card_grants_exact_peer_route_and_revokes_without_replay() {
    let temporary = Temp::new();
    let before_us = crate::store::now().unwrap() * 1000;
    let base = snowflake_before(before_us - 2_000_000).unwrap();
    let (mut wire, hub, store, server) = Loopback::open(&temporary, base, 3).await;
    wire.owner_barrier(&hub, &store).await;

    let stranger = wire.command("43", PEER).await;
    denied(wire.callback(&stranger).await);
    let human = wire.command("42", "75").await;
    received(&mut wire.observed, "/users/75").await;
    denied(wire.callback(&human).await);
    for text in ["remove\u{85}74", "remove \u{85}74"] {
        let invalid = wire.command("42", text).await;
        denied(wire.callback(&invalid).await);
    }

    let card = wire.card(PEER, Some("/users/74")).await;
    let allow = button(&card, "Allow");
    let cancel = button(&card, "Cancel");
    assert_ne!(allow, cancel);
    closed(wire.click("42", THREAD, &card, &cancel).await);
    denied(wire.click("42", THREAD, &card, &allow).await);

    let card = wire.card("<@74>", Some("/users/74")).await;
    let allow = button(&card, "Allow");
    denied(wire.click("43", THREAD, &card, &allow).await);
    // This sibling-thread card has matching physical coordinates within the
    // packet, but the control belongs to the request opened in THREAD.
    let mut wrong_route = card.clone();
    wrong_route["channel_id"] = json!("90");
    denied(wire.click("42", "90", &wrong_route, &allow).await);
    // Messages not owned by the application in this destination receive no
    // callback. The recorder must see only the following explicit refusal.
    let mut wrong_author = card.clone();
    wrong_author["author"]["id"] = json!(PEER);
    wire.send_click("42", THREAD, &wrong_author, &allow).await;
    wire.send_click("42", THREAD, &wrong_route, &allow).await;
    let mut wrong_controls = card.clone();
    wrong_controls["components"] = json!([]);
    denied(wire.click("42", THREAD, &wrong_controls, &allow).await);
    let mut wrong_interaction = card.clone();
    wrong_interaction["interaction_metadata"]["id"] = json!(wire.next_id());
    denied(wire.click("42", THREAD, &wrong_interaction, &allow).await);
    let mut public_card = card.clone();
    public_card["flags"] = json!(0);
    denied(wire.click("42", THREAD, &public_card, &allow).await);
    wire.peer(THREAD, PEER, true, None).await;
    wire.owner_barrier(&hub, &store).await;

    let older_id = (base + ((wire.sequence - 1) << 22) + 1).to_string();
    let delayed = peer_message(&older_id, THREAD, PEER, true);
    closed(wire.click("42", THREAD, &card, &allow).await);
    // A previously unseen message created before approval cannot acquire a
    // grant merely because Discord delivers it after the button press.
    wire.send("MESSAGE_CREATE", delayed.clone()).await;
    for (route, author, bot, webhook) in [
        (THREAD, "76", true, None),
        ("88", PEER, true, None),
        ("90", PEER, true, None),
        (THREAD, PEER, false, None),
        (THREAD, PEER, true, Some("78")),
    ] {
        wire.peer(route, author, bot, webhook).await;
    }
    let accepted = wire.peer(THREAD, PEER, true, None).await;
    assert_peer_event(&hub, &store, &accepted).await;
    wire.owner_barrier(&hub, &store).await;

    // A bounded gap read obeys the same grant cutoff. Old callers that do
    // not opt into peer ingress must still receive no bot messages.
    let missed = (base + (wire.sequence << 22) + 1).to_string();
    let upper = snowflake_before(before_us).unwrap();
    respond(
        &wire.responses,
        &format!("/channels/{THREAD}/messages?before={upper}&limit=100"),
        StatusCode::OK,
        json!([peer_message(&missed, THREAD, PEER, true), delayed]),
    );
    let mut args = vec![thread_route(), json!(base.to_string()), json!(before_us)];
    assert_eq!(hub.effect("fetchAfter", &args).await.unwrap(), json!([]));
    args.push(json!(true));
    let recovered = hub.effect("fetchAfter", &args).await.unwrap();
    assert_eq!(recovered.as_array().unwrap().len(), 1, "unexpected recovery: {recovered}");
    assert_eq!(recovered[0]["messageId"], missed);
    assert_eq!(recovered[0]["discordPeerBotId"], PEER);
    assert_eq!(recovered[0]["route"], thread_route());

    let removal = wire.card("remove\u{feff}\t  \u{feff}74", None).await;
    let remove = button(&removal, "Remove");
    assert_ne!(remove, button(&removal, "Cancel"));
    closed(wire.click("42", THREAD, &removal, &remove).await);
    denied(wire.click("42", THREAD, &card, &allow).await);
    wire.peer(THREAD, PEER, true, None).await;
    wire.owner_barrier(&hub, &store).await;

    let grant = wire.card(PEER, Some("/users/74")).await;
    closed(wire.click("42", THREAD, &grant, &button(&grant, "Allow")).await);
    let next_sequence = wire.sequence;
    hub.stop().await.unwrap();
    server.abort();
    drop((wire, hub, store));

    // Open a new Discord adapter and SQLite connection against the same state.
    let (mut wire, hub, store, server) = Loopback::open(&temporary, base, next_sequence).await;
    let accepted = wire.peer(THREAD, PEER, true, None).await;
    assert_peer_event(&hub, &store, &accepted).await;
    wire.owner_barrier(&hub, &store).await;
    hub.stop().await.unwrap();
    server.abort();
}
