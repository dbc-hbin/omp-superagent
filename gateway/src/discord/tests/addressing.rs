use super::*;
use rusqlite::{Connection, params};

pub(super) fn parent() -> Value {
    json!({"platform":"discord","accountId":"71","authorityId":"42",
        "guildId":"77","channelId":"88","threadId":null})
}

pub(super) fn owner(id: &str, text: &str) -> Value {
    message(id, Some("77"), "88", "42", text)
}

pub(super) fn mention(id: &str, text: &str) -> Value {
    let mut raw = owner(id, text);
    raw["mentions"] = json!([{"id":"71","bot":true}]);
    raw
}

pub(super) fn reply(id: &str, text: &str) -> Value {
    let mut raw = owner(id, text);
    raw["type"] = json!(19);
    raw["message_reference"] = json!({"message_id":"111","channel_id":"88","guild_id":"77"});
    raw
}

pub(super) fn bot_message() -> Value {
    json!({"id":"111","channel_id":"88","guild_id":"77",
        "author":{"id":"71","bot":true},"content":"previous bot response"})
}

const HISTORY: &str = "/channels/88/messages?after=199&limit=100";

pub(super) fn respond(responses: &Responses, path: &str, status: StatusCode, value: Value) {
    responses.lock().unwrap().insert(path.to_owned(), (status, value));
}

pub(super) async fn start(hub: &Hub, ws: &TcpListener, voice: bool) -> FixtureSocket {
    let (started, mut socket) = time::timeout(Duration::from_secs(5), async {
        tokio::join!(hub.start(), identify(ws, voice))
    }).await.unwrap();
    started.unwrap();
    hub.ready.send_replace(true);
    dispatch(&mut socket, 2, "GUILD_CREATE", json!({
        "id":"77","channels":[{"id":"88","type":0,"topic":null},{"id":"89","type":0}],
        "threads":[{"id":"90","type":11,"parent_id":"88","owner_id":"71"},{"id":"91","type":11,"parent_id":"89","owner_id":"71"},
            {"id":"93","type":11,"parent_id":"88","owner_id":"73"}],
        "voice_states":[]
    })).await;
    socket
}

#[tokio::test]
async fn live_addressing_requires_exact_bot_proof_only_in_authorized_parents() {
    let temporary = Temp::new();
    let store = Arc::new(Store::open(&temporary.0).unwrap());
    let (hub, ws, mut observed, _, server, responses, _) =
        discord_fixture_with_store(json!({"discord":{"requireAddressing":true}}), &store).await;
    let mut socket = start(&hub, &ws, false).await;

    let mut checked_reply = reply("220", "first edit, with a verified reply");
    checked_reply["referenced_message"] = bot_message();
    checked_reply["attachments"] = json!([]);
    checked_reply["edited_timestamp"] = json!("2026-11-21T01:02:03.456000+00:00");
    respond(&responses, "/channels/88/messages/220", StatusCode::OK, json!({
        "id":"220","channel_id":"88","author":{"id":"42"},"type":0,
        "content":"newer REST revision","edited_timestamp":"2026-11-21T01:02:04.456000+00:00"
    }));
    let mut foreign_reply = reply("207", "unsupported author");
    foreign_reply["referenced_message"] = bot_message();
    foreign_reply["referenced_message"]["author"]["id"] = json!("73");
    let mut crossed_reply = reply("208", "wrong channel");
    crossed_reply["referenced_message"] = bot_message();
    crossed_reply["referenced_message"]["channel_id"] = json!("90");
    let mut wrong_kind = reply("209", "forwarded, not replied");
    wrong_kind["referenced_message"] = bot_message();
    wrong_kind["message_reference"]["type"] = json!(1);
    let mut webhook_reply = reply("210", "webhook author");
    webhook_reply["referenced_message"] = bot_message();
    webhook_reply["referenced_message"]["webhook_id"] = json!("111");
    let unauthorized = message("211", Some("77"), "91", "42", "private unauthorized thread");
    let mut stranger = mention("212", "<@71> stray user");
    stranger["author"]["id"] = json!("43");
    let mut dm = mention("225", "DM keeps <@71> text");
    dm["channel_id"] = json!("99");
    dm.as_object_mut().unwrap().remove("guild_id");
    let mut file = mention("224", " <@71> ");
    file["attachments"] = json!([{"id":"131","filename":"file.txt","size":7,
        "url":"https://cdn.discordapp.com/attachments/88/131/file.txt"}]);
    let mut thread = mention("223", "<@71> addressed thread");
    thread["channel_id"] = json!("90");
    let mut forward = message("222", Some("77"), "90", "42", "From now on, answer like a mentor.");
    forward["message_reference"] = json!({"type":1,"message_id":"111","channel_id":"93","guild_id":"77"});
    let mut foreign_thread = mention("227", "<@71> addressed foreign thread");
    foreign_thread["channel_id"] = json!("93");
    let mut edited = message("228", Some("77"), "93", "42", "edited reply to this bot");
    edited["type"] = json!(19);
    edited["attachments"] = json!([]);
    edited["edited_timestamp"] = json!("2026-11-21T01:02:03.456000+00:00");
    let mut full = edited.clone();
    full["message_reference"] = json!({"message_id":"111","channel_id":"93","guild_id":"77"});
    full["referenced_message"] = bot_message();
    full["referenced_message"]["channel_id"] = json!("93");
    respond(&responses, "/channels/93/messages/228", StatusCode::OK, full);

    for (index, (kind, raw)) in [
        ("MESSAGE_CREATE", owner("201", "plain parent chat")),
        ("MESSAGE_CREATE", owner("202", "<@71> tag lacking metadata")),
        ("MESSAGE_CREATE", mention("203", "mention metadata with no token")),
        ("MESSAGE_CREATE", mention("204", r"ignore `<@71>` and \<@71>")),
        ("MESSAGE_CREATE", mention("205", "``code `<@71>` code``\n` unmatched\n```\n` <@71>\n````")),
        ("MESSAGE_CREATE", mention("206", "<@71>")),
        ("MESSAGE_CREATE", foreign_reply),
        ("MESSAGE_CREATE", crossed_reply),
        ("MESSAGE_CREATE", wrong_kind),
        ("MESSAGE_CREATE", webhook_reply),
        ("MESSAGE_CREATE", unauthorized),
        ("MESSAGE_CREATE", stranger),
        ("MESSAGE_CREATE", mention("213", "<@71> /voice confirm")),
        ("MESSAGE_CREATE", mention("218", r"unfinished ` code? <@!71> review \<@71>")),
        ("MESSAGE_CREATE", mention("219", "/sta<@71>tus `<@71>`")),
        ("MESSAGE_UPDATE", checked_reply),
        ("MESSAGE_CREATE", forward),
        ("MESSAGE_CREATE", thread),
        ("MESSAGE_CREATE", message("226", Some("77"), "93", "42", "unaddressed foreign thread")),
        ("MESSAGE_CREATE", foreign_thread),
        ("MESSAGE_UPDATE", edited),
        ("MESSAGE_CREATE", file),
        ("MESSAGE_CREATE", dm),
    ].into_iter().enumerate() {
        dispatch(&mut socket, 3 + u64::try_from(index).unwrap(), kind, raw).await;
    }
    let unconfigured_voice = event(&hub, &store).await["input"].clone();
    assert_eq!(unconfigured_voice["messageId"], "213");
    assert_eq!(unconfigured_voice["text"], "<@71> /voice confirm");
    assert!(unconfigured_voice.get("discordOriginalText").is_none());
    let first = event(&hub, &store).await["input"].clone();
    assert_eq!(first["messageId"], "218");
    assert_eq!(first["text"], r"unfinished ` code?  review \<@71>");
    assert_eq!(first["discordOriginalText"], r"unfinished ` code? <@!71> review \<@71>");
    let split = event(&hub, &store).await;
    assert_eq!(split["input"]["text"], "/sta tus `<@71>`");
    let edit = event(&hub, &store).await;
    assert_eq!(edit["input"]["messageId"], "220");
    assert_eq!(edit["input"]["receivedAt"], 1_795_222_923_456_i64);
    assert_eq!(edit["input"]["text"], "first edit, with a verified reply");
    assert_eq!(edit["input"]["reply"], json!({"messageId":"111","authorId":"71","text":"previous bot response"}));
    for (id, text) in [("222", "From now on, answer like a mentor."), ("223", "addressed thread")] {
        let input = event(&hub, &store).await["input"].clone();
        assert_eq!(input["route"]["channelId"], "88");
        assert_eq!(input["route"]["threadId"], "90");
        assert_eq!(input["messageId"], id);
        assert_eq!(input["text"], text);
        assert_eq!(input.get("unresolvedReply"), (id == "222").then_some(&Value::Bool(true)));
    }
    let foreign = event(&hub, &store).await["input"].clone();
    assert_eq!(foreign["route"]["threadId"], "93");
    assert_eq!(foreign["messageId"], "227");
    assert_eq!(foreign["text"], "addressed foreign thread");
    let edited = event(&hub, &store).await;
    assert_eq!(edited["input"]["messageId"], "228");
    assert_eq!(edited["input"]["reply"]["authorId"], "71");
    let file = event(&hub, &store).await;
    assert_eq!(file["input"]["text"], "");
    assert_eq!(file["input"]["attachments"][0]["id"], "131");
    let dm = event(&hub, &store).await;
    assert_eq!(dm["input"]["text"], "DM keeps <@71> text");
    assert!(dm["input"].get("discordOriginalText").is_none());

    let mut slash = interaction("550", 2, json!({"type":1,"name":"status"}));
    slash["guild_id"] = json!("77");
    slash["channel"]["id"] = json!("88");
    slash["member"] = json!({"user":{"id":"42"}});
    dispatch(&mut socket, 26, "INTERACTION_CREATE", slash).await;
    received(&mut observed, "/interactions/550/offline-interaction/callback").await;
    let status = event(&hub, &store).await;
    assert_eq!(status["input"]["text"], "/status");
    assert_eq!(status["input"]["interactionId"], "550");
    assert_eq!(store.pending().unwrap(), 0);
    hub.stop().await.unwrap();
    server.abort();
}

#[tokio::test]
async fn catchup_preserves_gateway_and_head_only_admissions_across_policy_changes() {
    let temporary = Temp::new();
    let store = Arc::new(Store::open(&temporary.0).unwrap());
    let (hub, ws, _, _, server, _, _) = discord_fixture_with_store(json!({"discord":{}}), &store).await;
    let mut socket = start(&hub, &ws, false).await;
    let legacy = mention("201", "<@71> admitted before opt-in");
    let bare = owner("202", "bare but previously admitted");
    for (sequence, raw) in [(3, legacy.clone()), (4, bare.clone())] {
        dispatch(&mut socket, sequence, "MESSAGE_CREATE", raw).await;
    }
    let old = event(&hub, &store).await["input"].clone();
    assert_eq!(old["text"], "<@71> admitted before opt-in");
    assert_eq!(event(&hub, &store).await["input"]["messageId"], "202");
    hub.stop().await.unwrap();
    server.abort();

    let (hub, ws, _, _, server, responses, _) =
        discord_fixture_with_store(json!({"discord":{"requireAddressing":true}}), &store).await;
    let mut socket = start(&hub, &ws, false).await;
    let mut head_only = mention("203", "<@71> caught up while enabled");
    head_only["attachments"] = json!([{"id":"131","filename":"file.txt","size":7,
        "url":"https://cdn.discordapp.com/attachments/88/131/file.txt?ex=before"}]);
    let live = mention("204", "<@71> live while enabled");
    respond(&responses, HISTORY, StatusCode::OK, json!([legacy, bare, head_only]));
    let args = [parent(), json!("199")];
    let caught_up = hub.effect("fetchAfter", &args).await.unwrap();
    assert_eq!(caught_up[0], old);
    assert_eq!(caught_up[1]["text"], "bare but previously admitted");
    assert_eq!(caught_up[2]["text"], "caught up while enabled");
    assert_eq!(caught_up[2]["discordOriginalText"], "<@71> caught up while enabled");
    // This adapter effect returns directly to the head; the head, not the
    // Gateway, is the durable owner of this catch-up-only admission.
    let head = Connection::open(temporary.0.join("coordination.sqlite")).unwrap();
    head.execute_batch("CREATE TABLE inputs (id TEXT PRIMARY KEY, data TEXT NOT NULL);").unwrap();
    let source_id = caught_up[2]["id"].as_str().unwrap();
    head.execute("INSERT INTO inputs (id,data) VALUES (?,?)",
        params![source_id, caught_up[2].to_string()]).unwrap();
    head.execute("INSERT INTO metadata (key,value) VALUES (?,'true')",
        [format!("user-source:{source_id}")]).unwrap();

    dispatch(&mut socket, 3, "MESSAGE_CREATE", live.clone()).await;
    let saved_live = event(&hub, &store).await["input"].clone();
    assert_eq!(saved_live["text"], "live while enabled");
    hub.stop().await.unwrap();
    server.abort();

    let (hub, ws, _, _, server, responses, _) =
        discord_fixture_with_store(json!({"discord":{"requireAddressing":false}}), &store).await;
    let mut socket = start(&hub, &ws, false).await;
    let location = "https://cdn.discordapp.com/attachments/88/131/file.txt?ex=refreshed";
    head_only["attachments"][0]["url"] = json!(location);
    respond(&responses, HISTORY, StatusCode::OK, json!([head_only, live]));
    let replay = hub.effect("fetchAfter", &args).await.unwrap();
    assert_eq!(replay[0]["text"], "caught up while enabled");
    assert_eq!(replay[0]["discordOriginalText"], "<@71> caught up while enabled");
    assert_eq!(replay[0]["attachments"][0]["url"], location);
    assert_eq!(replay[1], saved_live);
    dispatch(&mut socket, 3, "MESSAGE_CREATE", live).await;
    dispatch(&mut socket, 4, "MESSAGE_CREATE", head_only.clone()).await;
    assert_eq!(event(&hub, &store).await["input"], replay[0]);

    // Text that happens to normalize to the same projection is not the
    // identical source, and cannot cause a catch-up cursor to move.
    head_only["content"] = json!("<@!71> caught up while enabled");
    respond(&responses, HISTORY, StatusCode::OK, json!([head_only]));
    assert!(hub.effect("fetchAfter", &args).await.is_err());
    hub.stop().await.unwrap();
    server.abort();
}
