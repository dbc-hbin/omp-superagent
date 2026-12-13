use super::{addressing_tests::{parent, respond, start}, *};
use axum::Extension;
use permissions::{CREATE_PUBLIC_THREADS, MANAGE_THREADS, READ_HISTORY, SEND_IN_THREADS, SEND_MESSAGES, VIEW_CHANNEL};

const ALL: u64 = VIEW_CHANNEL | READ_HISTORY | SEND_MESSAGES | SEND_IN_THREADS | CREATE_PUBLIC_THREADS | MANAGE_THREADS;

#[derive(Default)]
struct PatchFixture {
    reads: Vec<String>,
    writes: Vec<Value>,
    failure: Option<StatusCode>,
    readback: Option<(StatusCode, Value)>,
    revoke: bool,
}

async fn thread_rest(
    AxumState(fixture): AxumState<RestFixture>,
    Extension(patches): Extension<Arc<SyncMutex<PatchFixture>>>,
    request: Request,
) -> Response {
    let path = request.uri().path().strip_prefix("/api/v10").unwrap().to_owned();
    if request.method() == "GET" {
        patches.lock().unwrap().reads.push(path.clone());
    }
    if request.method() == "PATCH" && path == "/channels/90" {
        assert_eq!(request.headers()["authorization"], "Bot offline-token");
        let body: Value = serde_json::from_slice(&to_bytes(request.into_body(), 64 * 1024).await.unwrap()).unwrap();
        let mut patches = patches.lock().unwrap();
        patches.writes.push(body.clone());
        if let Some(status) = patches.failure {
            return (status, Json(json!({"code":50013,"message":"fixture rejection"}))).into_response();
        }
        let old = fixture.responses.lock().unwrap()[&path].1.clone();
        let mut updated = old.clone();
        for field in ["name", "applied_tags"] {
            if let Some(value) = body.get(field) { updated[field] = value.clone(); }
        }
        if let Some(value) = body.get("archived") { updated["thread_metadata"]["archived"] = value.clone(); }
        let (status, value) = patches.readback.clone().unwrap_or((StatusCode::OK, updated));
        respond(&fixture.responses, &path, status, value);
        if patches.revoke { roles(&fixture.responses, 0); }
        // A successful PATCH body is deliberately stale: only the next GET is authoritative.
        return Json(old).into_response();
    }
    if request.method() == "POST" && matches!(path.as_str(), "/channels/88/messages/700/threads" | "/channels/88/messages/456/threads") {
        let body: Value = serde_json::from_slice(&to_bytes(request.into_body(), 64 * 1024).await.unwrap()).unwrap();
        fixture.emitted.send((path, body.clone())).unwrap();
        return Json(json!({"id":"92","guild_id":"77","parent_id":"88","type":11,"name":body["name"]})).into_response();
    }
    rest(AxumState(fixture), request).await
}

fn roles(replies: &Responses, permissions: u64) {
    respond(replies, "/guilds/77/roles", StatusCode::OK, json!([{"id":"77","permissions":permissions.to_string()}]));
}

fn thread() -> Value {
    let mut route = parent();
    route["threadId"] = json!("90");
    route
}

fn channel(kind: u8, required: bool) -> Value {
    json!({"id":"88","guild_id":"77","type":kind,"name":"Parent","flags":if required {16} else {0},
        "available_tags":(601..=606).map(|id| json!({"id":id.to_string(),"name":format!("tag-{id}"),"moderated":id == 606})).collect::<Vec<_>>()})
}

fn current_thread() -> Value {
    json!({"id":"90","guild_id":"77","parent_id":"88","type":11,"name":"Current",
        "thread_metadata":{"archived":false},"applied_tags":["601"]})
}

fn setup(replies: &Responses, kind: u8, required: bool, permissions: u64) {
    for (path, value) in [
        ("/channels/88", channel(kind, required)),
        ("/channels/90", current_thread()),
        ("/guilds/77", json!({"id":"77","owner_id":"42"})),
        ("/guilds/77/members/71", json!({"user":{"id":"71","bot":true},"roles":[]})),
    ] { respond(replies, path, StatusCode::OK, value); }
    roles(replies, permissions);
}

#[tokio::test]
async fn creation_uses_fresh_capabilities_and_exact_source_without_fallback() {
    let temp = Temp::new();
    let store = Arc::new(Store::open(&temp.0).unwrap());
    let patches = Arc::new(SyncMutex::new(PatchFixture::default()));
    let (hub, ws, mut observed, _, server, replies, state) = discord_fixture_with_http(
        json!({"discord":{}}), &store, DmPostReceipts::default(),
        Router::new().fallback(thread_rest).layer(Extension(patches.clone())),
    ).await;
    let _socket = start(&hub, &ws, false).await;
    for kind in [0, 5, 15, 16] {
        setup(&replies, kind, false, ALL);
        assert_eq!(hub.effect("canCreateThread", &[parent()]).await.unwrap(), true);
        let last = if kind >= 15 { READ_HISTORY } else { CREATE_PUBLIC_THREADS };
        for missing in [VIEW_CHANNEL, SEND_MESSAGES, SEND_IN_THREADS, last] {
            roles(&replies, ALL & !missing);
            assert_eq!(hub.effect("canCreateThread", &[parent()]).await.unwrap(), false, "kind={kind}, missing={missing}");
        }
        roles(&replies, ALL & if kind >= 15 { !CREATE_PUBLIC_THREADS } else { u64::MAX });
        let route = hub.effect("createThread", &[parent(), json!("<@42> Work")]).await.unwrap();
        assert_eq!(route["threadId"], "92");
        let endpoint = if kind == 5 {
            let starter = received(&mut observed, "/channels/88/messages").await;
            assert_eq!(starter["allowed_mentions"]["parse"], json!([]));
            "/channels/88/messages/700/threads"
        } else { "/channels/88/threads" };
        let created = received(&mut observed, endpoint).await;
        assert_eq!(created["name"], "<@42> Work");
        if kind >= 15 {
            assert_eq!(created["message"]["content"], "<@42> Work");
            assert_eq!(created["message"]["allowed_mentions"]["parse"], json!([]));
        }
        received(&mut observed, "/channels/92/thread-members/42").await;
        settled(&state).await;
    }
    setup(&replies, 0, false, ALL);
    let source = json!({"id":"456","channel_id":"88","guild_id":"77","author":{"id":"42"},"type":0,"content":"source"});
    respond(&replies, "/channels/88/messages/456", StatusCode::OK, source.clone());
    hub.effect("createThread", &[parent(), json!("From source"), json!("456")]).await.unwrap();
    received(&mut observed, "/channels/88/messages/456/threads").await;
    received(&mut observed, "/channels/92/thread-members/42").await;
    settled(&state).await;
    for (field, value) in [("id", "457"), ("channel_id", "89"), ("guild_id", "78")] {
        let mut foreign = source.clone(); foreign[field] = json!(value);
        respond(&replies, "/channels/88/messages/456", StatusCode::OK, foreign);
        assert!(hub.effect("createThread", &[parent(), json!("Bad source"), json!("456")]).await.is_err());
    }
    for kind in [2, 4, 13] {
        setup(&replies, kind, false, ALL);
        assert_eq!(hub.effect("canCreateThread", &[parent()]).await.unwrap(), false);
    }
    for route in [thread(), json!({"platform":"discord","accountId":"71","authorityId":"42","guildId":null,"channelId":"99","threadId":null})] {
        let before = patches.lock().unwrap().reads.len();
        assert_eq!(hub.effect("canCreateThread", &[route]).await.unwrap(), false);
        assert_eq!(patches.lock().unwrap().reads.len(), before);
    }
    assert!(observed.try_recv().is_err());
    hub.stop().await.unwrap(); server.abort();
}

#[tokio::test]
async fn forum_tag_selection_is_explicit_fresh_bounded_and_permission_checked() {
    let temp = Temp::new();
    let store = Arc::new(Store::open(&temp.0).unwrap());
    let (hub, ws, mut observed, _, server, replies, state) = discord_fixture_with_store(json!({"discord":{}}), &store).await;
    let _socket = start(&hub, &ws, false).await;
    for kind in [15, 16] {
        setup(&replies, kind, true, ALL);
        for tags in [Value::Null, json!([]), json!(["tag-601"]), json!(["999"]), json!(["601","601"]), json!(["601","602","603","604","605","606"]), json!("601"), json!([601])] {
            assert!(hub.effect("createThread", &[parent(), json!("Tags"), Value::Null, tags]).await.is_err());
        }
        for source in ["", "456"] {
            assert!(hub.effect("createThread", &[parent(), json!("Tags"), json!(source), json!(["601"])]).await.is_err());
        }
        roles(&replies, ALL & !MANAGE_THREADS);
        assert!(hub.effect("canCreateThread", &[parent(), json!(["606"])]).await.is_err());
        assert!(hub.effect("createThread", &[parent(), json!("Tags"), Value::Null, json!(["606"])]).await.is_err());
        roles(&replies, ALL);
        assert_eq!(hub.effect("canCreateThread", &[parent(), json!(["601"])]).await.unwrap(), true);
        let mut changed = channel(kind, true);
        changed["available_tags"] = json!([]);
        respond(&replies, "/channels/88", StatusCode::OK, changed);
        assert!(hub.effect("createThread", &[parent(), json!("Stale tag"), Value::Null, json!(["601"])]).await.is_err());
        setup(&replies, kind, true, ALL);
        for tags in [json!(["601","602","603","604","605"]), json!(["606"])] {
            hub.effect("createThread", &[parent(), json!("Tags"), Value::Null, tags.clone()]).await.unwrap();
            assert_eq!(received(&mut observed, "/channels/88/threads").await["applied_tags"], tags);
            received(&mut observed, "/channels/92/thread-members/42").await;
            settled(&state).await;
        }
        setup(&replies, kind, false, ALL);
        hub.effect("createThread", &[parent(), json!("Empty"), Value::Null, json!([])]).await.unwrap();
        assert_eq!(received(&mut observed, "/channels/88/threads").await["applied_tags"], json!([]));
        received(&mut observed, "/channels/92/thread-members/42").await;
        settled(&state).await;
        respond(&replies, "/channels/88/threads", StatusCode::SERVICE_UNAVAILABLE, json!({"code":0}));
        assert_eq!(hub.effect("createThread", &[parent(), json!("Lost receipt")]).await.unwrap_err().certainty, "uncertain");
        received(&mut observed, "/channels/88/threads").await;
        replies.lock().unwrap().remove("/channels/88/threads");
    }
    for kind in [0, 5] {
        setup(&replies, kind, false, ALL);
        for tags in [json!([]), json!(["601"])] {
            assert!(hub.effect("canCreateThread", &[parent(), tags.clone()]).await.is_err());
            assert!(hub.effect("createThread", &[parent(), json!("No tags"), Value::Null, tags]).await.is_err());
        }
    }
    assert!(observed.try_recv().is_err(), "rejected selection and uncertain creation never trigger fallback writes");
    hub.stop().await.unwrap(); server.abort();
}

#[tokio::test]
async fn thread_inspection_and_update_preserve_identity_permissions_and_exact_fields() {
    let temp = Temp::new();
    let store = Arc::new(Store::open(&temp.0).unwrap());
    let patches = Arc::new(SyncMutex::new(PatchFixture::default()));
    let (hub, ws, mut observed, _, server, replies, _) = discord_fixture_with_http(
        json!({"discord":{}}), &store, DmPostReceipts::default(),
        Router::new().fallback(thread_rest).layer(Extension(patches.clone())),
    ).await;
    let _socket = start(&hub, &ws, false).await;
    for kind in [0, 5, 15, 16] {
        setup(&replies, kind, false, VIEW_CHANNEL | READ_HISTORY);
        let mut topic = thread(); topic["topicId"] = json!("local-topic");
        let info = hub.effect("inspectThread", &[topic]).await.unwrap();
        assert_eq!(info["route"], thread());
        assert_eq!(info["title"], "Current");
        assert_eq!(info["archived"], false);
        assert_eq!(info["appliedTags"], json!(["601"]));
        assert_eq!(info["availableTags"][0]["id"], "601");
        assert!(hub.effect("updateThread", &[thread(), json!({"title":"Changed"})]).await.is_err());
        for missing in [VIEW_CHANNEL, READ_HISTORY] {
            roles(&replies, ALL & !missing);
            assert!(hub.effect("inspectThread", &[thread()]).await.is_err());
            assert!(hub.effect("updateThread", &[thread(), json!({"title":"Changed"})]).await.is_err());
        }
        roles(&replies, VIEW_CHANNEL | READ_HISTORY | MANAGE_THREADS);
        for archived in [true, false] {
            let before = patches.lock().unwrap().writes.len();
            let updated = hub.effect("updateThread", &[thread(), json!({"archived":archived})]).await.unwrap();
            assert_eq!(updated["archived"], archived);
            assert_eq!(updated["title"], "Current");
            assert_eq!(updated["appliedTags"], json!(["601"]));
            assert_eq!(&patches.lock().unwrap().writes[before..], &[json!({"archived":archived})]);
        }
    }
    setup(&replies, 15, true, ALL);
    let before = patches.lock().unwrap().writes.len();
    for update in [Value::Null, json!([]), json!("bad"), json!({}), json!({"title":""}), json!({"title":" "}), json!({"title":"x".repeat(101)}), json!({"archived":"yes"}), json!({"unknown":true}), json!({"appliedTags":"601"}), json!({"appliedTags":[601]}), json!({"appliedTags":["601","601"]}), json!({"appliedTags":["601","602","603","604","605","606"]}), json!({"appliedTags":[]}), json!({"appliedTags":["999"]})] {
        assert!(hub.effect("updateThread", &[thread(), update.clone()]).await.is_err(), "{update}");
    }
    assert_eq!(patches.lock().unwrap().writes.len(), before);
    for title in ["x".to_owned(), "x".repeat(100)] {
        assert_eq!(hub.effect("updateThread", &[thread(), json!({"title":title})]).await.unwrap()["title"], title);
    }
    let before = patches.lock().unwrap().writes.len();
    let combined = hub.effect("updateThread", &[thread(), json!({"title":"New","archived":true,"appliedTags":["602","601"]})]).await.unwrap();
    assert_eq!(combined["title"], "New");
    assert_eq!(combined["archived"], true);
    assert_eq!(combined["appliedTags"], json!(["602","601"]));
    assert_eq!(&patches.lock().unwrap().writes[before..], &[json!({"name":"New","archived":true,"applied_tags":["602","601"]})]);
    setup(&replies, 15, false, ALL);
    assert_eq!(hub.effect("updateThread", &[thread(), json!({"appliedTags":[]})]).await.unwrap()["appliedTags"], json!([]));
    for kind in [0, 5] {
        setup(&replies, kind, false, ALL);
        assert!(hub.effect("updateThread", &[thread(), json!({"appliedTags":[]})]).await.is_err());
    }
    assert!(observed.try_recv().is_err());
    hub.stop().await.unwrap(); server.abort();
}

#[tokio::test]
async fn thread_authority_failures_precede_mutation_and_readback_failures_remain_uncertain() {
    let temp = Temp::new();
    let store = Arc::new(Store::open(&temp.0).unwrap());
    let patches = Arc::new(SyncMutex::new(PatchFixture::default()));
    let (hub, ws, _, _, server, replies, _) = discord_fixture_with_http(
        json!({"discord":{}}), &store, DmPostReceipts::default(),
        Router::new().fallback(thread_rest).layer(Extension(patches.clone())),
    ).await;
    let _socket = start(&hub, &ws, false).await;
    setup(&replies, 15, false, ALL);
    for (field, value) in [("guildId","78"),("channelId","89"),("accountId","72"),("authorityId","43")] {
        let mut foreign = parent(); foreign[field] = json!(value);
        let reads = patches.lock().unwrap().reads.len();
        assert!(hub.effect("canCreateThread", &[foreign.clone()]).await.is_err());
        foreign["threadId"] = json!("90");
        assert!(hub.effect("inspectThread", &[foreign.clone()]).await.is_err());
        assert!(hub.effect("updateThread", &[foreign, json!({"title":"Denied"})]).await.is_err());
        assert_eq!(patches.lock().unwrap().reads.len(), reads);
    }
    for (path, response) in [
        ("/channels/90", json!({"id":"91","guild_id":"77","parent_id":"88","type":11})),
        ("/channels/90", json!({"id":"90","guild_id":"78","parent_id":"88","type":11})),
        ("/channels/90", json!({"id":"90","guild_id":"77","parent_id":"89","type":11})),
        ("/channels/88", json!({"id":"88","guild_id":"78","type":15})),
        ("/channels/88", channel(2, false)),
    ] {
        setup(&replies, 15, false, ALL);
        respond(&replies, path, StatusCode::OK, response);
        assert!(hub.effect("inspectThread", &[thread()]).await.is_err());
        assert!(hub.effect("updateThread", &[thread(), json!({"title":"Denied"})]).await.is_err());
    }
    for path in ["/channels/88", "/channels/90", "/guilds/77/members/71"] {
        for status in [StatusCode::FORBIDDEN, StatusCode::SERVICE_UNAVAILABLE] {
            setup(&replies, 15, false, ALL);
            respond(&replies, path, status, json!({"code":50013}));
            assert!(hub.effect("inspectThread", &[thread()]).await.is_err());
            assert!(hub.effect("updateThread", &[thread(), json!({"title":"Denied"})]).await.is_err());
            if path != "/channels/90" { assert!(hub.effect("canCreateThread", &[parent()]).await.is_err()); }
        }
    }
    assert!(patches.lock().unwrap().writes.is_empty());
    for (status, certainty) in [(StatusCode::FORBIDDEN,"rejected"), (StatusCode::SERVICE_UNAVAILABLE,"uncertain")] {
        setup(&replies, 15, false, ALL);
        let before = patches.lock().unwrap().writes.len();
        patches.lock().unwrap().failure = Some(status);
        assert_eq!(hub.effect("updateThread", &[thread(), json!({"title":"Attempt"})]).await.unwrap_err().certainty, certainty);
        assert_eq!(patches.lock().unwrap().writes.len(), before + 1);
    }
    patches.lock().unwrap().failure = None;
    let mut foreign = current_thread(); foreign["parent_id"] = json!("89");
    let mut confirmed = current_thread();
    confirmed["name"] = json!("Changed");
    confirmed["thread_metadata"]["archived"] = json!(true);
    confirmed["applied_tags"] = json!(["602"]);
    let mut wrong_title = confirmed.clone(); wrong_title["name"] = json!("Old");
    let mut wrong_archive = confirmed.clone(); wrong_archive["thread_metadata"]["archived"] = json!(false);
    let mut wrong_tags = confirmed; wrong_tags["applied_tags"] = json!(["601"]);
    for readback in [
        (StatusCode::SERVICE_UNAVAILABLE,json!({"code":0})),
        (StatusCode::OK,foreign),
        (StatusCode::OK,current_thread()),
        (StatusCode::OK,wrong_title),
        (StatusCode::OK,wrong_archive),
        (StatusCode::OK,wrong_tags),
    ] {
        setup(&replies, 15, false, ALL);
        let before = patches.lock().unwrap().writes.len();
        patches.lock().unwrap().readback = Some(readback);
        assert_eq!(hub.effect("updateThread", &[thread(), json!({"title":"Changed","archived":true,"appliedTags":["602"]})]).await.unwrap_err().certainty, "uncertain");
        assert_eq!(patches.lock().unwrap().writes.len(), before + 1);
    }
    setup(&replies, 15, false, ALL);
    patches.lock().unwrap().readback = None;
    patches.lock().unwrap().revoke = true;
    let before = patches.lock().unwrap().writes.len();
    assert_eq!(hub.effect("updateThread", &[thread(), json!({"title":"Changed"})]).await.unwrap_err().certainty, "uncertain");
    assert_eq!(patches.lock().unwrap().writes.len(), before + 1);
    hub.stop().await.unwrap(); server.abort();
}
