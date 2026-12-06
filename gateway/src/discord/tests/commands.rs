use super::{
    *,
    addressing_tests::{mention, owner, parent, start},
};

#[tokio::test]
async fn discord_repair_preserves_live_route_without_using_normalized_text_as_authority() {
    let (_temporary, store, hub, ws, mut observed, _, server) =
        discord_fixture(json!({"discord":{"requireAddressing":true}})).await;
    let mut socket = start(&hub, &ws, false).await;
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
    hub.stop().await.unwrap();
    server.abort();
}

#[tokio::test]
async fn discord_repair_journal_never_promotes_diagnostic_or_prior_boot_candidates() {
    let temporary = Temp::new();
    let route = parent();
    let first = super::super::model::snowflake_before(crate::store::now().unwrap() * 1000).unwrap();
    {
        let store = Store::open(&temporary.0).unwrap();
        for (offset, command, epoch) in [
            (1, "/repair", None),
            (2, "/repair close", Some(store.repair_epoch())),
        ] {
            let id = (first + offset).to_string();
            let source = message(&id, Some("77"), "88", "42", command);
            let mut row = json!({"account_id":"71","owner_id":"42","id":id,"channel_id":"88","guild_id":"77",
                "exact_guild":true,"create":true,"require_addressing":false,"repair_live":epoch.is_none(),
                "evidence":{"Verified":{"route":route,"message":source}}});
            if let Some(epoch) = epoch {
                row["repair_epoch"] = json!(epoch);
            }
            crate::store::DiscordIntake(&store).push(("71","42","88"), &row.to_string()).unwrap();
        }
    }
    let store = Arc::new(Store::open(&temporary.0).unwrap());
    let (hub, ws, _, _, server, _, _) = discord_fixture_with_store(json!({"discord":{}}), &store).await;
    let mut socket = start(&hub, &ws, false).await;
    let id = (first + 3).to_string();
    dispatch(&mut socket, 3, "MESSAGE_CREATE", owner(&id, "ordinary after reopen")).await;
    assert_eq!(event(&hub, &store).await["input"]["messageId"], id);
    assert!(store.claim_repair().unwrap().is_none());
    hub.stop().await.unwrap();
    server.abort();
}

#[tokio::test]
async fn discord_argument_commands_preserve_the_request_on_native_and_addressed_ingress() {
    let (_temporary, store, hub, ws, mut observed, _, server) =
        discord_fixture(json!({"discord":{"requireAddressing":true}})).await;
    let mut socket = start(&hub, &ws, false).await;
    let route = parent();

    // Check the real WebSocket -> durable intake path, not the old Bun parser.
    // Keep these representative requests independent of the generated catalog.
    for (index, (name, args)) in [
        ("head", "Compare these  two topics:\n- 변경 사항\n- The literal `<@71>`"),
        ("cron", r#"add "every 2h" Check the build"#),
        ("resolve", "--lane discord:71:203"),
        ("model", "--lane openai-codex/gpt-6.2-sol"),
        ("effort", "high"),
        ("compact", "Keep the exact IDs.\nOmit repeated observations."),
        ("stop", "head"),
        ("new", "cwd: \"/tmp/work tree\"\nDraft  two notes."),
    ]
    .into_iter()
    .enumerate()
    {
        let sequence = 3 + 3 * u64::try_from(index).unwrap();
        let interaction_id = (500 + sequence).to_string();
        let expected = format!("/{name} {args}");
        let payload = json!({
            "application_id":"72","guild_id":"77","member":{"user":{"id":"42"}},
            "channel":{"id":"88","type":0},
            "token":"offline-interaction","type":2,"id":interaction_id,
            "data":{
                "id":(800 + sequence).to_string(),"type":1,"name":name,
                "options":[{"type":3,"name":"text","value":format!(" {args} ")}],
            }
        });
        dispatch(&mut socket, sequence, "INTERACTION_CREATE", payload).await;
        let ack = received(
            &mut observed,
            &format!("/interactions/{interaction_id}/offline-interaction/callback"),
        )
        .await;
        assert_eq!(ack["type"], 4);
        assert_eq!(ack["data"]["flags"], 64);
        let native = event(&hub, &store).await;
        assert_eq!(native["input"]["text"], expected, "native /{name}");
        assert_eq!(native["input"]["route"], route);
        assert_eq!(native["input"]["interactionId"], interaction_id);
        assert_eq!(native["input"]["messageId"], Value::Null);

        let ignored_id = (700 + sequence + 1).to_string();
        dispatch(
            &mut socket,
            sequence + 1,
            "MESSAGE_CREATE",
            owner(&ignored_id, &expected),
        )
        .await;
        let message_id = (700 + sequence + 2).to_string();
        let written = if index % 2 == 0 {
            format!("<@!71> {expected}")
        } else {
            format!("{expected} <@71>")
        };
        dispatch(
            &mut socket,
            sequence + 2,
            "MESSAGE_CREATE",
            mention(&message_id, &written),
        )
        .await;
        let text = event(&hub, &store).await;
        assert_eq!(text["input"]["text"], expected, "addressed /{name}");
        assert_eq!(text["input"]["route"], route);
        assert_eq!(text["input"]["messageId"], message_id);
        assert_eq!(text["input"]["discordOriginalText"], written);
        assert!(text["input"].get("interactionId").is_none());
    }

    hub.stop().await.unwrap();
    server.abort();
}

#[tokio::test]
async fn discord_argument_commands_reject_stale_options_without_durable_admission() {
    let (_temporary, store, hub, ws, mut observed, _, server) =
        discord_fixture(json!({"discord":{}})).await;
    let mut socket = start(&hub, &ws, false).await;

    let text = json!({"type":3,"name":"text","value":"high"});
    for (index, (name, options)) in [
        ("effort", json!([{"type":3,"name":"level","value":"high"}])),
        ("effort", json!([{"type":7,"name":"text","value":"700"}])),
        ("effort", json!([{"type":3,"name":"text","value":1}])),
        ("effort", json!([{"type":3,"name":"text","value":"high","focused":true}])),
        ("effort", json!([text, text])),
        ("fast", json!([{"type":3,"name":"text","value":"ultra"}])),
    ]
    .into_iter()
    .enumerate()
    {
        let sequence = 3 + u64::try_from(index).unwrap();
        let id = (500 + sequence).to_string();
        dispatch(
            &mut socket,
            sequence,
            "INTERACTION_CREATE",
            interaction(&id, 2, json!({"type":1,"name":name,"options":options})),
        )
        .await;
        let ack = received(
            &mut observed,
            &format!("/interactions/{id}/offline-interaction/callback"),
        )
        .await;
        assert_eq!(ack["data"]["flags"], 64);
        assert!(
            ack["data"]["content"]
                .as_str()
                .unwrap()
                .contains("unsupported or stale")
        );
        assert_eq!(store.pending().unwrap(), 0, "malformed /{name} options");
    }

    hub.stop().await.unwrap();
    server.abort();
}

fn chips() -> Value {
    json!({
        "requestOption":{"name":"요청","description":"Request"},
        "skillOption":{"name":"스킬","description":"Skill"},
        "commands":[
            {"name":"sa-고치기","description":"Fix","prefix":"/super 원인을 찾아 고치고: "},
            {"name":"sa-분석","description":"Analyze","prefix":"직접 확인해 분석해: "},
            {"name":"sa-스킬","description":"Skill","skills":["super-plan","hyperplan"]},
        ],
    })
}

#[tokio::test]
async fn discord_chips_admit_only_the_owner_text_they_expand_to() {
    let (_temporary, store, hub, ws, mut observed, _, server) =
        discord_fixture(json!({"discord":{"chips":chips()}})).await;
    let mut socket = start(&hub, &ws, false).await;
    let request = |value: &str| json!({"type":3,"name":"요청","value":value});
    let skill = |value: &str| json!({"type":3,"name":"스킬","value":value});
    for (index, (name, options, expected)) in [
        ("sa-고치기", json!([request("  로그인 오류\n재현 포함  ")]), "/super 원인을 찾아 고치고: 로그인 오류\n재현 포함"),
        ("sa-분석", json!([request("두 봇 비교")]), "직접 확인해 분석해: 두 봇 비교"),
        // Discord does not promise option order.
        ("sa-스킬", json!([request("배포 계획"), skill("super-plan")]), "/super-plan 배포 계획"),
        ("sa-스킬", json!([skill("hyperplan"), request("구조 개편")]), "/hyperplan 구조 개편"),
    ]
    .into_iter()
    .enumerate()
    {
        let sequence = 3 + u64::try_from(index).unwrap();
        let id = (500 + sequence).to_string();
        dispatch(&mut socket, sequence, "INTERACTION_CREATE",
            interaction(&id, 2, json!({"type":1,"name":name,"options":options}))).await;
        let ack = received(&mut observed, &format!("/interactions/{id}/offline-interaction/callback")).await;
        assert!(ack["data"]["content"].as_str().unwrap().contains("accepted"), "/{name}");
        let native = event(&hub, &store).await;
        assert_eq!(native["input"]["text"], expected, "/{name}");
        assert_eq!(native["input"]["interactionId"], id);
        assert_eq!(native["input"]["id"], format!("discord:71:interaction:{id}"));
    }

    let mut stranger = interaction("520", 2, json!({"type":1,"name":"sa-고치기","options":[request("무엇이든")]}));
    stranger["user"]["id"] = json!("43");
    let rejected = [
        (stranger, "Only the configured owner"),
        (interaction("521", 2, json!({"type":1,"name":"sa-스킬","options":[skill("restart"), request("x")]})), "unsupported or stale"),
        (interaction("522", 2, json!({"type":1,"name":"sa-스킬","options":[request("x")]})), "unsupported or stale"),
        (interaction("523", 2, json!({"type":1,"name":"sa-고치기","options":[request("   ")]})), "unsupported or stale"),
        (interaction("524", 2, json!({"type":1,"name":"sa-고치기","options":[request("x"), skill("hyperplan")]})), "unsupported or stale"),
        (interaction("525", 2, json!({"type":1,"name":"sa-고치기","options":[request("x"), request("y")]})), "unsupported or stale"),
        (interaction("526", 2, json!({"type":1,"name":"sa-문샷","options":[request("x")]})), "unsupported or stale"),
        (interaction("527", 2, json!({"type":1,"name":"sa-고치기","options":[{"type":7,"name":"요청","value":"88"}]})), "unsupported or stale"),
    ];
    for (offset, (payload, reason)) in rejected.into_iter().enumerate() {
        let id = payload["id"].as_str().unwrap().to_owned();
        dispatch(&mut socket, 10 + u64::try_from(offset).unwrap(), "INTERACTION_CREATE", payload).await;
        let ack = received(&mut observed, &format!("/interactions/{id}/offline-interaction/callback")).await;
        assert!(ack["data"]["content"].as_str().unwrap().contains(reason), "interaction {id}");
        assert_eq!(store.pending().unwrap(), 0, "interaction {id}");
    }

    hub.stop().await.unwrap();
    server.abort();
}

#[tokio::test]
async fn discord_chips_are_unknown_commands_until_configured() {
    let (_temporary, store, hub, ws, mut observed, _, server) = discord_fixture(json!({"discord":{}})).await;
    let mut socket = start(&hub, &ws, false).await;
    dispatch(&mut socket, 3, "INTERACTION_CREATE", interaction("503", 2,
        json!({"type":1,"name":"sa-고치기","options":[{"type":3,"name":"요청","value":"x"}]}))).await;
    let ack = received(&mut observed, "/interactions/503/offline-interaction/callback").await;
    assert!(ack["data"]["content"].as_str().unwrap().contains("unsupported or stale"));
    assert_eq!(store.pending().unwrap(), 0);
    hub.stop().await.unwrap();
    server.abort();
}
