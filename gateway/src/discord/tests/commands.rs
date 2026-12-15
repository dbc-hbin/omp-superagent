use super::{
    *,
    addressing_tests::{mention, start},
};

#[tokio::test]
async fn discord_repair_preserves_live_route_without_using_normalized_text_as_authority() {
    let definitions = crate::operator::discord::definitions();
    let names: Vec<_> = definitions.iter().map(|row| row["name"].as_str().unwrap()).collect();
    assert_eq!(names, ["help", "head", "status", "repair", "restart", "reset", "update", "context", "usage",
        "cron", "resume", "resolve", "main", "model", "effort", "fast", "compact", "stop", "new",
        "usage-reset", "collab"]);
    for row in &definitions {
        assert_eq!(row["contexts"], json!([0, 1]));
        assert_eq!(row["integration_types"], json!([0]));
        let options = row["options"].as_array().map(Vec::as_slice).unwrap_or_default();
        let accepts_text = ["head", "repair", "cron", "resolve", "model", "effort", "compact", "stop", "new", "collab"]
            .contains(&row["name"].as_str().unwrap());
        assert_eq!(options.len(), usize::from(accepts_text));
        for option in options {
            let engine = row["name"] == "head";
            assert_eq!(option["name"], if engine { "engine" } else { "text" });
            assert_eq!(option["type"], 3);
            assert_eq!(option["required"], engine);
            assert_eq!(option["autocomplete"].as_bool().unwrap_or(false), false);
            if engine { assert_eq!(option["choices"], json!([{"name":"OMP","value":"omp"},{"name":"AGY","value":"agy"}])); }
        }
    }
    assert_eq!(super::super::commands::command(&json!({"type":1,"name":"collab",
        "options":[{"type":3,"name":"text","value":"remove   123456789"}]})), Some("/collab remove   123456789".into()));
    for data in [
        json!({"type":1,"name":"model","options":[{"type":3,"name":"model","value":"preset high"}]}),
        json!({"type":1,"name":"model","options":[{"type":4,"name":"text","value":1}]}),
        json!({"type":1,"name":"head","options":[{"type":3,"name":"text","value":"one"},{"type":3,"name":"text","value":"two"}]}),
        json!({"type":1,"name":"head","options":[{"type":3,"name":"text","value":"agy","focused":true}]}),
        json!({"type":1,"name":"head"}),
        json!({"type":1,"name":"head","options":[{"type":3,"name":"text","value":"agy"}]}),
        json!({"type":1,"name":"head","options":[{"type":3,"name":"engine","value":"summarize the work"}]}),
        json!({"type":1,"name":"usage","options":[{"type":3,"name":"text","value":"reset"}]}),
        json!({"type":1,"name":"dashboard"}),
    ] {
        assert!(super::super::commands::command(&data).is_none(), "{data}");
    }
    let temporary = Temp::new();
    let store = Arc::new(Store::open(&temporary.0).unwrap());
    let registrations = Arc::new(SyncMutex::new((vec![
        json!({"id":"1000","application_id":"72","type":1,"name":"dashboard","description":"retired"}),
        json!({"id":"1001","application_id":"72","type":1,"name":"head","description":"Legacy free-form request",
            "options":[{"type":3,"name":"text","description":"Request","required":false,"autocomplete":true}]}),
    ], 0, 0)));
    let recorded = Arc::clone(&registrations);
    let router = Router::new().fallback(move |AxumState(fixture): AxumState<RestFixture>, request: Request| {
        let recorded = Arc::clone(&recorded);
        async move {
            if request.uri().path() != "/api/v10/applications/72/commands" {
                return rest(AxumState(fixture), request).await;
            }
            assert_eq!(request.headers().get("authorization").unwrap(), "Bot offline-token");
            let update: Option<Vec<Value>> = if request.method() == "PUT" {
                Some(serde_json::from_slice(&to_bytes(request.into_body(), 64 * 1024).await.unwrap()).unwrap())
            } else { None };
            let mut recorded = recorded.lock().unwrap();
            if let Some(rows) = update {
                recorded.0 = rows.into_iter().enumerate().map(|(index, mut row)| {
                    row["id"] = json!((1000 + index).to_string());
                    row["application_id"] = json!("72");
                    row
                }).collect();
                recorded.1 += 1;
            } else { recorded.2 += 1; }
            Json(json!(recorded.0)).into_response()
        }
    });
    let (hub, ws, mut observed, _, server, responses, state) =
        discord_fixture_with_http(json!({"discord":{"requireAddressing":true}}), &store, router).await;
    let mut socket = start(&hub, &ws, false).await;
    time::timeout(Duration::from_secs(5), async {
        while registrations.lock().unwrap().2 < 2 { tokio::task::yield_now().await; }
    }).await.unwrap();
    assert_eq!(registrations.lock().unwrap().1, 1, "startup repairs the stale menu once");
    assert!(registrations.lock().unwrap().0.iter().all(|row| row["name"] != "dashboard"));
    state.reconcile_command_menu().await.unwrap();
    assert_eq!(registrations.lock().unwrap().1, 1, "matching definitions only need GET");
    registrations.lock().unwrap().0.push(json!({"id":"1999","application_id":"72","type":1,"name":"unrelated","description":"preserved"}));
    assert!(state.reconcile_command_menu().await.is_err());
    assert_eq!(registrations.lock().unwrap().1, 1, "startup preserves unrelated global commands");
    registrations.lock().unwrap().0.pop();
    responses.lock().unwrap().insert("/applications/72/guilds/77/commands".into(), (StatusCode::OK,
        json!([{"id":"2000","application_id":"72","guild_id":"77","type":1,"name":"model","description":"guild shadow"}])));
    assert!(state.reconcile_command_menu().await.is_err());
    assert_eq!(registrations.lock().unwrap().1, 1, "guild shadows block writes");
    responses.lock().unwrap().remove("/applications/72/guilds/77/commands");
    let first = super::super::model::snowflake_before(crate::store::now().unwrap() * 1000).unwrap();
    let id = |offset: u64| (first + offset).to_string();
    let mut derived = mention(&id(1), "<@71> /repair close");
    derived["channel_id"] = json!("90");
    dispatch(&mut socket, 3, "MESSAGE_CREATE", derived).await;
    assert_eq!(event(&hub, &store).await["input"]["text"], "/repair close");
    assert!(store.claim_repair().unwrap().is_none());

    let live = message(&id(2), Some("77"), "90", "42", "/repair\tCompare  two lines:\n  details");
    let mut forwarded = live.clone();
    forwarded["id"] = json!(id(3));
    forwarded["message_snapshots"] = json!([{"message":{"content":"other text"}}]);
    dispatch(&mut socket, 4, "MESSAGE_CREATE", live.clone()).await;
    dispatch(&mut socket, 5, "MESSAGE_CREATE", live).await;
    dispatch(&mut socket, 6, "MESSAGE_CREATE", forwarded).await;
    assert_eq!(event(&hub, &store).await["input"]["messageId"], id(3));
    let claimed = store.claim_repair().unwrap().expect("original text command");
    assert_eq!(claimed["messageId"], id(2));
    assert_eq!(claimed["routingText"], "/repair Compare  two lines:\n  details");
    assert_eq!(claimed["route"]["channelId"], "88");
    assert_eq!(claimed["route"]["threadId"], "90");
    assert!(store.claim_repair().unwrap().is_none());

    let invocation = id(4);
    dispatch(&mut socket, 7, "INTERACTION_CREATE", interaction(&invocation, 2, json!({
        "type":1,"name":"repair","options":[{"type":3,"name":"text","value":"answer ticket two  words"}]
    }))).await;
    let path = format!("/interactions/{invocation}/offline-interaction/callback");
    let callback = time::timeout(Duration::from_secs(5), async {
        loop {
            let (target, body) = observed.recv().await.expect("Discord REST recorder");
            if target == path { break body; }
        }
    }).await.unwrap();
    assert!(callback["data"]["content"].as_str().unwrap().contains("accepted"));
    let claimed = store.claim_repair().unwrap().expect("native slash command");
    assert!(claimed["messageId"].is_null());
    assert_eq!(claimed["interactionId"], invocation);
    assert_eq!(claimed["text"], "/repair answer ticket two  words");
    assert_eq!(claimed["route"]["channelId"], "99");
    assert!(store.next(None).unwrap().is_none());

    for (index, data) in [
        json!({"type":1,"name":"head"}),
        json!({"type":1,"name":"head","options":[{"type":3,"name":"text","value":"agy"}]}),
        json!({"type":1,"name":"head","options":[{"type":3,"name":"engine","value":"지금 상황 정리해"}]}),
    ].into_iter().enumerate() {
        let invocation = id(5 + index as u64);
        dispatch(&mut socket, 8 + index as u64, "INTERACTION_CREATE", interaction(&invocation, 2, data)).await;
        let path = format!("/interactions/{invocation}/offline-interaction/callback");
        let callback = time::timeout(Duration::from_secs(5), async {
            loop {
                let (target, body) = observed.recv().await.expect("Discord REST recorder");
                if target == path { break body; }
            }
        }).await.unwrap();
        assert!(callback["data"]["content"].as_str().unwrap().contains("unsupported or stale"));
        assert!(store.next(None).unwrap().is_none(), "free-form HEAD commands never admit work");
    }

    for (index, (name, argument, expected)) in [
        ("head", "omp", "/head omp"),
        ("head", "agy", "/head agy"),
        ("cron", "add \"every 2h\" Check  the inbox", "/cron add \"every 2h\" Check  the inbox"),
        ("resolve", "--lane  lane-one", "/resolve --lane  lane-one"),
        ("model", "\u{feff}preset   high\u{feff}", "/model preset   high"),
        ("effort", "\t high\t", "/effort high"),
        ("compact", "Keep  decisions\n  and unfinished work", "/compact Keep  decisions\n  and unfinished work"),
        ("stop", " head ", "/stop head"),
        ("new", "cwd: \"/tmp/work tree\"\nDo  this task", "/new cwd: \"/tmp/work tree\"\nDo  this task"),
        ("compact", " \u{85}retain this\u{85} ", "/compact \u{85}retain this\u{85}"),
    ].into_iter().enumerate() {
        let invocation = id(10 + index as u64);
        dispatch(&mut socket, 11 + index as u64, "INTERACTION_CREATE", interaction(&invocation, 2,
            json!({"type":1,"name":name,"options":[{"type":3,"name":if name == "head" { "engine" } else { "text" },"value":argument}]}))).await;
        let input = event(&hub, &store).await["input"].clone();
        assert_eq!(input["text"], expected, "{name}");
        assert_eq!(input["interactionId"], invocation);
        assert_eq!(input["route"]["channelId"], "99");
        assert!(input["messageId"].is_null());
    }
    hub.stop().await.unwrap();
    server.abort();
}
