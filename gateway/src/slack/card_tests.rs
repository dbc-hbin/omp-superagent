use super::*;

#[tokio::test]
async fn slack_modal_and_rehydrated_card_keep_their_original_route_and_generation() {
    let mut fixture = Fixture::new().await;
    let (mut peer, result) = fixture.start("ALOCAL").await;
    result.expect("matching Slack application");
    fixture.hub.ready.send(true).expect("open native readiness");
    let route = json!({
        "platform":"slack", "accountId":"TLOCAL:UBOT", "authorityId":"UOWNER", "guildId":null,
        "channelId":"DOWNER", "threadId":"1000.000001", "topicId":"original-logical-topic",
    });
    let mut approval = json!({
        "id":"original-approval", "target":"head", "generation":7, "requestId":"original-native-request",
        "route": route, "state":"pending", "remoteId":null,
        "request":{"method":"editor","title":"Review <!channel>", "prefill":"private prefill"},
    });
    let receipt = fixture
        .hub
        .effect("showApproval", &[approval.clone()])
        .await
        .expect("show card");
    assert_eq!(receipt, "2000.000001");
    approval["remoteId"] = receipt.clone();
    let posted = fixture.called("chat.postMessage").await;
    assert_eq!(posted["thread_ts"], route["threadId"]);
    assert_eq!(posted["blocks"][0]["text"]["type"], "plain_text");
    assert!(!posted.to_string().contains("private prefill"));
    let card = fixture.state.card.lock().await.clone();
    let action = card["blocks"][1]["elements"][0]["action_id"].clone();
    // Expected identity is sha256(JSON.stringify([id, generation, target, requestId, routeKey])), truncated.
    let correlation = "omp:6a38ce570f9520b4762b9fc6:open";
    assert_eq!(action, correlation);

    let mut forged = approval.clone();
    forged["generation"] = json!(8);
    assert!(fixture.hub.effect("showApproval", &[forged]).await.is_err());
    let card = fixture.state.card.lock().await.clone();
    let open = json!({
        "type":"interactive","envelope_id":"open","payload":{
            "type":"block_actions","api_app_id":"ALOCAL","team":{"id":"TLOCAL"},"user":{"id":"UOWNER"},
            "channel":{"id":"DOWNER"},"container":{"type":"message","channel_id":"DOWNER","message_ts":receipt},
            "message":card,"actions":[{"type":"button","action_ts":"2001.000001","action_id":action}],
            "trigger_id":"open-private-capability",
        },
    });
    send(&mut peer, open).await;
    assert_eq!(ack(&mut peer).await, json!({"envelope_id":"open","payload":{}}));
    let opened = fixture.called("views.open").await;
    let view = &opened["view"];
    assert_eq!(
        view["blocks"][0]["element"]["initial_value"],
        "private prefill"
    );

    let make_submit = |id, metadata: Value| {
        json!({
            "type":"interactive", "envelope_id":id, "payload":{
                "type":"view_submission", "team":{"id":"TLOCAL"}, "user":{"id":"UOWNER"},
                "view":{
                    "callback_id":view["callback_id"], "id":"VMODAL","private_metadata":metadata,
                    "state":{"values":{"response":{"value":{"type":"plain_text_input","value":"  exact private reply\n"}}}},
                },
            },
        })
    };
    send(&mut peer, make_submit("forged", json!("forged-metadata"))).await;
    assert_eq!(ack(&mut peer).await, json!({"envelope_id":"forged","payload":{}}));
    assert!(
        fixture
            .store
            .next(None)
            .expect("look for forged answer")
            .is_none()
    );
    send(
        &mut peer,
        make_submit("submitted", view["private_metadata"].clone()),
    )
    .await;
    assert_eq!(ack(&mut peer).await, json!({"envelope_id":"submitted","payload":{}}));
    let row = fixture
        .store
        .next(None)
        .expect("read durable answer")
        .expect("admit linked modal");
    assert_eq!(
        row.event,
        json!({"kind":"answer", "approvalId":"original-approval",
        "response":{"value":"  exact private reply\n"}, "route":route})
    );
    let updated = fixture.called("chat.update").await;
    assert!(
        updated["blocks"]
            .as_array()
            .expect("Slack card blocks")
            .iter()
            .all(|block| block["type"] != "actions")
    );
    assert!(!updated.to_string().contains("exact private reply"));
    fixture.hub.stop().await.expect("stop Slack adapter");

    // A durably queued answer prevents callbacks or a second card after restart.
    let (mut replacement, result) = fixture.start("ALOCAL").await;
    result.expect("restart same Slack account");
    assert_eq!(
        fixture
            .hub
            .effect("showApproval", &[approval])
            .await
            .expect("resolve authoritative original card"),
        receipt
    );
    send(
        &mut replacement,
        make_submit("retried", view["private_metadata"].clone()),
    )
    .await;
    assert_eq!(
        ack(&mut replacement).await,
        json!({"envelope_id":"retried","payload":{}})
    );
    assert_eq!(
        fixture.store.pending().expect("exact pending answer count"),
        1
    );
    fixture
        .hub
        .stop()
        .await
        .expect("stop restarted Slack adapter");
}

const DECISION_ID: &str = "d-0123456789abcdef01234567";

fn approval_with(request: Value) -> Value {
    json!({
        "id":"contract-approval","target":"lane","generation":3,"requestId":"native-request",
        "route":{"platform":"slack","accountId":"TLOCAL:UBOT","authorityId":"UOWNER",
            "guildId":"TLOCAL","channelId":"CALLOWED","threadId":"1000.000001","topicId":"original-topic"},
        "state":"pending","remoteId":null,"request":request,
    })
}

fn modal_submission(view: &Value, id: &str, envelope: &str, text: &str) -> Value {
    json!({"type":"interactive","envelope_id":envelope,"payload":{
        "type":"view_submission","team":{"id":"TLOCAL"},"user":{"id":"UOWNER"},
        "view":{"id":id,"callback_id":view["callback_id"],"private_metadata":view["private_metadata"],
            "state":{"values":{"response":{"value":{"type":"plain_text_input","value":text}}}}},
    }})
}

#[tokio::test]
async fn native_slack_serializes_distinct_choices_and_deduplicates_original_actions() {
    let mut fixture = Fixture::new().await;
    let (mut peer, started) = fixture.start("ALOCAL").await;
    started.expect("authenticated adapter");
    fixture.hub.ready.send(true).expect("reconciled native requests");
    let approval = approval_with(json!({"method":"ask","questions":[
        {"id":"choice","question":"Pick one","options":[{"label":"A"},{"label":"B"}]},
    ]}));
    fixture.hub.effect("showApproval", &[approval.clone()]).await.unwrap();
    fixture.called("chat.postMessage").await;
    let card = fixture.state.card.lock().await.clone();
    let mut first = decision_action(&card, "choose-0", "first");
    first["payload"]["actions"][0]["selected_option"] = json!({"value":"0"});
    let mut latest = decision_action(&card, "choose-0", "latest");
    latest["payload"]["actions"][0]["action_ts"] = json!("2001.000002");
    let mut retry = first.clone();
    retry["envelope_id"] = json!("retry");
    let submit = decision_action(&card, "next-0", "submit");

    // Hold the actual history read behind the first refresh. Later callbacks
    // must queue by card identity even when the earlier receipt has been ACKed.
    let remote = fixture.state.card.clone();
    let held = remote.lock().await;
    send(&mut peer, first).await;
    assert_eq!(ack(&mut peer).await, json!({"envelope_id":"first","payload":{}}));
    fixture.called("conversations.replies").await;
    for event in [latest, retry, submit] {
        send(&mut peer, event).await;
    }
    assert!(timeout(Duration::from_millis(100), peer.next()).await.is_err());
    assert_eq!(fixture.store.pending().unwrap(), 0);
    drop(held);
    for envelope in ["latest", "retry", "submit"] {
        assert_eq!(ack(&mut peer).await, json!({"envelope_id":envelope,"payload":{}}));
    }
    let event = fixture.store.next(None).unwrap().unwrap().event;
    assert_eq!(event, json!({"kind":"answer","approvalId":approval["id"],"route":approval["route"],
        "response":{"answers":[{"id":"choice","selectedOptions":["B"]}]}}));
    let mut updates = 0;
    while let Ok((method, _)) = fixture.traces.try_recv() {
        if method == "chat.update" { updates += 1; }
    }
    assert_eq!(updates, 3, "two distinct refreshes and one final closure");
    assert_eq!(fixture.state.posts.load(Ordering::Relaxed), 1);
    fixture.hub.stop().await.unwrap();
}

#[tokio::test]
async fn native_slack_keeps_multi_question_modal_drafts_private_until_exact_durable_answer() {
    let mut fixture = Fixture::new().await;
    let (mut peer, started) = fixture.start("ALOCAL").await;
    started.expect("authenticated adapter");
    fixture.hub.ready.send(true).unwrap();
    let mut approval = approval_with(json!({"method":"ask","questions":[
        {"id":"many","question":"Choose many","multi":true,"options":[{"label":" A "},{"label":"B"}]},
        {"id":"free","question":"Choose or type","options":[{"label":"Original label"}]},
    ]}));
    let receipt = fixture.hub.effect("showApproval", &[approval.clone()]).await.unwrap();
    approval["remoteId"] = receipt.clone();
    fixture.called("chat.postMessage").await;
    let draft = "  private-first-draft <@UOTHER>\n";
    let final_draft = "private-second-draft & exact ";

    for (index, text, view_id) in [(0, draft, "VFIRST"), (1, final_draft, "VSECOND")] {
        let card = fixture.state.card.lock().await.clone();
        let choose = format!("choose-{index}");
        let mut selection = decision_action(&card, &choose, &choose);
        let action = &mut selection["payload"]["actions"][0];
        if index == 0 {
            action["selected_options"] = json!([{"value":"0"},{"value":"1"}]);
        } else {
            action["selected_option"] = json!({"value":"0"});
        }
        send(&mut peer, selection).await;
        assert_eq!(ack(&mut peer).await, json!({"envelope_id":choose,"payload":{}}));
        fixture.called("chat.update").await;

        fixture.state.api_overrides.lock().await.insert("views.open",
            Json(json!({"ok":true,"view":{"id":view_id}})).into_response());
        let card = fixture.state.card.lock().await.clone();
        let other = format!("other-{index}");
        let mut open = decision_action(&card, &other, &other);
        open["payload"]["trigger_id"] = json!("original-private-trigger");
        send(&mut peer, open).await;
        assert_eq!(ack(&mut peer).await, json!({"envelope_id":other,"payload":{}}));
        let opened = fixture.called("views.open").await;
        let view = &opened["view"];
        let submit = modal_submission(view, view_id, "draft", text);
        for (pointer, value) in [
            ("/payload/team/id", "TOTHER"), ("/payload/user/id", "UOTHER"),
            ("/payload/view/id", "VFOREIGN"), ("/payload/view/private_metadata", "forged"),
        ] {
            let mut forged = submit.clone();
            *forged.pointer_mut(pointer).unwrap() = json!(value);
            send(&mut peer, forged).await;
            assert_eq!(ack(&mut peer).await, json!({"envelope_id":"draft","payload":{}}));
            assert_eq!(fixture.store.pending().unwrap(), 0);
        }
        send(&mut peer, submit.clone()).await;
        assert_eq!(ack(&mut peer).await, json!({"envelope_id":"draft","payload":{}}));
        let updated = fixture.called("chat.update").await;
        assert!(!updated.to_string().contains("private-"));
        send(&mut peer, submit).await;
        assert_eq!(ack(&mut peer).await, json!({"envelope_id":"draft","payload":{}}));
        assert_eq!(fixture.store.pending().unwrap(), 0);

        let card = fixture.state.card.lock().await.clone();
        let next = format!("next-{index}");
        let event = decision_action(&card, &next, &next);
        if index == 0 {
            send(&mut peer, event).await;
            assert_eq!(ack(&mut peer).await, json!({"envelope_id":next,"payload":{}}));
            fixture.called("chat.update").await;
        } else {
            let mut writer = Connection::open(fixture.root.join("coordination.sqlite")).unwrap();
            let transaction = writer.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate).unwrap();
            send(&mut peer, event.clone()).await;
            assert!(timeout(Duration::from_millis(100), peer.next()).await.is_err(),
                "final callback ACKed before durable answer admission");
            assert!(fixture.state.card.lock().await["blocks"].as_array().unwrap()
                .iter().any(|block| block["type"] == "actions"));
            transaction.rollback().unwrap();
            assert_eq!(ack(&mut peer).await, json!({"envelope_id":next,"payload":{}}));
            let closed = fixture.called("chat.update").await;
            assert!(!closed.to_string().contains("private-"));
            assert!(closed["blocks"].as_array().unwrap().iter().all(|block| block["type"] != "actions"));
            send(&mut peer, event).await;
            assert_eq!(ack(&mut peer).await, json!({"envelope_id":next,"payload":{}}));
        }
    }
    assert_eq!(fixture.store.next(None).unwrap().unwrap().event,
        json!({"kind":"answer","approvalId":approval["id"],"route":approval["route"],"response":{"answers":[
            {"id":"many","selectedOptions":[" A ","B"],"customInput":draft},
            {"id":"free","selectedOptions":[],"customInput":final_draft},
        ]}}));
    assert_eq!(fixture.store.pending().unwrap(), 1);
    assert_eq!(fixture.state.posts.load(Ordering::Relaxed), 1);
    fixture.hub.stop().await.unwrap();
}

#[tokio::test]
async fn native_slack_exact_select_and_cancellation_never_disclose_unsupported_values() {
    for (request, selected, expected) in [
        (json!({"method":"select","title":"Original labels","options":[" A ","Done selecting"],
            "selectionMarker":"checkbox","markableCount":1,"checkedIndices":[0]}),
            Some("0"), json!({"value":" A "})),
        (json!({"method":"input","title":"Secret","secret":true,"prefill":"private-secret"}),
            None, json!({"cancelled":true})),
        (json!({"method":"select","title":"Long label","options":["x".repeat(76)]}),
            None, json!({"cancelled":true})),
        (json!({"method":"editor","title":"Long editor","prefill":"x".repeat(3001)}),
            None, json!({"cancelled":true})),
    ] {
        let mut fixture = Fixture::new().await;
        let (mut peer, started) = fixture.start("ALOCAL").await;
        started.expect("authenticated adapter");
        fixture.hub.ready.send(true).unwrap();
        let approval = approval_with(request);
        fixture.hub.effect("showApproval", &[approval.clone()]).await.unwrap();
        let posted = fixture.called("chat.postMessage").await;
        assert!(!posted.to_string().contains("private-secret"));
        if let Some(selected) = selected {
            let card = fixture.state.card.lock().await.clone();
            let mut event = decision_action(&card, "select", "select");
            event["payload"]["actions"][0]["selected_option"] = json!({"value":selected});
            send(&mut peer, event).await;
            assert_eq!(ack(&mut peer).await, json!({"envelope_id":"select","payload":{}}));
        } else {
            assert!(posted["blocks"].as_array().unwrap().iter().all(|block| block["type"] != "actions"));
        }
        assert_eq!(fixture.store.next(None).unwrap().unwrap().event,
            json!({"kind":"answer","approvalId":approval["id"],"route":approval["route"],"response":expected}));
        assert_eq!(fixture.store.pending().unwrap(), 1);
        fixture.hub.stop().await.unwrap();
    }
}

#[tokio::test]
async fn native_slack_cancel_invalidates_open_modal_without_publishing_private_draft() {
    for ask in [false, true] {
        let mut fixture = Fixture::new().await;
        let (mut peer, started) = fixture.start("ALOCAL").await;
        started.unwrap();
        fixture.hub.ready.send(true).unwrap();
        let request = if ask {
            json!({"method":"ask","questions":[{"id":"choice","question":"Choose or type","options":[{"label":"A"}]}]})
        } else { json!({"method":"input","title":"Original input"}) };
        let mut approval = approval_with(request);
        approval["remoteId"] = fixture.hub.effect("showApproval", &[approval.clone()]).await.unwrap();
        fixture.called("chat.postMessage").await;
        let card = fixture.state.card.lock().await.clone();
        let control = if ask { "other-0" } else { "open" };
        let mut open = decision_action(&card, control, "open");
        open["payload"]["trigger_id"] = json!("private-trigger");
        send(&mut peer, open.clone()).await;
        assert_eq!(ack(&mut peer).await, json!({"envelope_id":"open","payload":{}}));
        let first = fixture.called("views.open").await;
        if ask {
            let remote = fixture.state.card.clone();
            let held = remote.lock().await;
            let mut selection = decision_action(&card, "choose-0", "choose");
            selection["payload"]["actions"][0]["selected_option"] = json!({"value":"0"});
            send(&mut peer, selection).await;
            assert_eq!(ack(&mut peer).await, json!({"envelope_id":"choose","payload":{}}));
            fixture.called("conversations.replies").await;
            send(&mut peer, modal_submission(&first["view"], "VMODAL", "draft", "private-cancel-draft")).await;
            assert!(timeout(Duration::from_millis(100), peer.next()).await.is_err(),
                "modal submission must wait behind the earlier selection refresh");
            drop(held);
            assert_eq!(ack(&mut peer).await, json!({"envelope_id":"draft","payload":{}}));
            for _ in 0..2 {
                assert!(!fixture.called("chat.update").await.to_string().contains("private-cancel-draft"));
            }
        } else {
            let mut closed = modal_submission(&first["view"], "VMODAL", "closed", "");
            closed["payload"]["type"] = json!("view_closed");
            send(&mut peer, closed).await;
            assert_eq!(ack(&mut peer).await, json!({"envelope_id":"closed","payload":{}}));
        }
        assert_eq!(fixture.store.pending().unwrap(), 0);
        fixture.state.api_overrides.lock().await.insert("views.open",
            Json(json!({"ok":true,"view":{"id":"VSECOND"}})).into_response());
        open["envelope_id"] = json!("reopen");
        open["payload"]["actions"][0]["action_ts"] = json!("2001.000002");
        send(&mut peer, open).await;
        assert_eq!(ack(&mut peer).await, json!({"envelope_id":"reopen","payload":{}}));
        let second = fixture.called("views.open").await;
        if ask {
            assert_eq!(second["view"]["blocks"][0]["element"]["initial_value"], "private-cancel-draft");
        }
        let card = fixture.state.card.lock().await.clone();
        send(&mut peer, decision_action(&card, "cancel", "cancel")).await;
        assert_eq!(ack(&mut peer).await, json!({"envelope_id":"cancel","payload":{}}));
        let closed = fixture.called("chat.update").await;
        assert!(closed["blocks"].as_array().unwrap().iter().all(|block| block["type"] != "actions"));
        assert!(!closed.to_string().contains("private-cancel-draft"));
        if ask { assert!(closed["text"].as_str().unwrap().contains("Request cancelled.")); }
        for (view, id) in [(&first["view"], "VMODAL"), (&second["view"], "VSECOND")] {
            send(&mut peer, modal_submission(view, id, "late", "private-late-answer")).await;
            assert_eq!(ack(&mut peer).await, json!({"envelope_id":"late","payload":{}}));
        }
        approval["state"] = json!("answered");
        fixture.hub.effect("dismissApproval", &[approval.clone()]).await.unwrap();
        fixture.hub.effect("dismissApproval", &[approval.clone()]).await.unwrap();
        assert_eq!(fixture.store.next(None).unwrap().unwrap().event,
            json!({"kind":"answer","approvalId":approval["id"],"route":approval["route"],"response":{"cancelled":true}}));
        assert_eq!(fixture.store.pending().unwrap(), 1);
        while let Ok((method, args)) = fixture.traces.try_recv() {
            if method.starts_with("chat.") { assert!(!args.to_string().contains("private-")); }
        }
        fixture.hub.stop().await.unwrap();
    }
}

#[tokio::test]
async fn native_slack_answer_failures_never_readmit_or_repeat_the_remote_mutation() {
    use std::os::fd::AsRawFd;
    use nix::libc;

    for failure in ["admission", "update", "ack"] {
        let mut fixture = Fixture::new().await;
        let (mut peer, started) = fixture.start("ALOCAL").await;
        started.unwrap();
        fixture.hub.ready.send(true).unwrap();
        let mut approval = approval_with(json!({"method":"ask","questions":[
            {"id":"choice","question":"Pick one","options":[{"label":"A"}]},
        ]}));
        let receipt = fixture.hub.effect("showApproval", &[approval.clone()]).await.unwrap();
        approval["remoteId"] = receipt.clone();
        fixture.called("chat.postMessage").await;
        let card = fixture.state.card.lock().await.clone();
        let mut selection = decision_action(&card, "choose-0", "choice");
        selection["payload"]["actions"][0]["selected_option"] = json!({"value":"0"});
        send(&mut peer, selection).await;
        assert_eq!(ack(&mut peer).await, json!({"envelope_id":"choice","payload":{}}));
        fixture.called("chat.update").await;
        // Showing the same pending card waits for the earlier refresh to finish.
        assert_eq!(fixture.hub.effect("showApproval", &[approval.clone()]).await.unwrap(), receipt);
        let card = fixture.state.card.lock().await.clone();
        let mut final_action = decision_action(&card, "next-0", "final");
        let db = Connection::open(fixture.root.join("coordination.sqlite")).unwrap();
        if failure == "admission" {
            db.execute_batch("CREATE TRIGGER fail_answer BEFORE INSERT ON gateway_events
                BEGIN SELECT RAISE(ABORT, 'fixture admission failure'); END;").unwrap();
        } else if failure == "update" {
            fixture.state.api_overrides.lock().await.insert("chat.update",
                Json(json!({"ok":false,"error":"internal_error"})).into_response());
        }
        let remote = fixture.state.card.clone();
        let held = if failure == "ack" { Some(remote.lock().await) } else { None };
        send(&mut peer, final_action.clone()).await;
        if failure == "ack" {
            // Admission has committed, but the final card read still holds the ACK.
            fixture.called("conversations.replies").await;
            let reset = libc::linger { l_onoff: 1, l_linger: 0 };
            assert_eq!(unsafe {
                libc::setsockopt(peer.get_ref().as_raw_fd(), libc::SOL_SOCKET, libc::SO_LINGER,
                    (&reset as *const libc::linger).cast(), std::mem::size_of_val(&reset) as libc::socklen_t)
            }, 0, "reset the actual Slack receipt connection");
            drop(peer);
            drop(held);
            peer = timeout(Duration::from_secs(10), fixture.accept("ALOCAL")).await.expect("fresh Socket Mode connection");
        }
        let attempted_close = fixture.called("chat.update").await;
        assert_eq!(attempted_close["channel"], approval["route"]["channelId"]);
        assert_eq!(attempted_close["ts"], receipt);
        assert_eq!(fixture.hub.effect("showApproval", &[approval.clone()]).await.unwrap(), receipt);
        if failure != "ack" {
            assert!(timeout(Duration::from_millis(100), peer.next()).await.is_err(),
                "failed {failure} must not acknowledge the original final action");
        }
        let settled = fixture.state.card.lock().await.clone();
        match failure {
            "admission" => {
                assert!(settled["text"].as_str().unwrap().contains("Request closed."));
                assert!(!settled.to_string().contains("Answers submitted."));
                // Recovery must not turn the ambiguous original action into a new answer.
                db.execute_batch("DROP TRIGGER fail_answer").unwrap();
            }
            "update" => assert_eq!(settled, card, "failed publication must not claim submission"),
            "ack" => assert!(settled["text"].as_str().unwrap().contains("Answers submitted.")),
            _ => unreachable!(),
        }
        let answers = || db.query_row(
            "SELECT COUNT(*) FROM gateway_events WHERE json_extract(data,'$.kind')='answer'",
            [], |row| row.get::<_, i64>(0)).unwrap();
        let expected = i64::from(failure != "admission");
        assert_eq!(answers(), expected, "{failure}");
        if expected == 1 {
            let row = fixture.store.next(None).unwrap().unwrap();
            assert_eq!(row.event, json!({"kind":"answer","approvalId":approval["id"],
                "route":approval["route"],"response":{"answers":[{"id":"choice","selectedOptions":["A"]}]}}));
            fixture.store.receipt(row.sequence, crate::store::GatewayReceipt::Accepted).unwrap();
        }
        final_action["envelope_id"] = json!("retried");
        send(&mut peer, final_action.clone()).await;
        if failure == "admission" {
            assert!(timeout(Duration::from_millis(100), peer.next()).await.is_err());
        } else {
            assert_eq!(ack(&mut peer).await, json!({"envelope_id":"retried","payload":{}}));
        }
        final_action["envelope_id"] = json!("late");
        final_action["payload"]["actions"][0]["action_ts"] = json!("2001.000002");
        send(&mut peer, final_action).await;
        assert_eq!(ack(&mut peer).await, json!({"envelope_id":"late","payload":{}}));
        assert_eq!(answers(), expected, "{failure} replay after recovery");
        assert_eq!(db.query_row("SELECT COUNT(*) FROM gateway_events
            WHERE delivered_at IS NULL AND json_extract(data,'$.kind')='answer'",
            [], |row| row.get::<_, i64>(0)).unwrap(), 0);
        assert_eq!(*fixture.state.card.lock().await, settled);
        assert_eq!(fixture.state.posts.load(Ordering::Relaxed), 1);
        while let Ok((method, _)) = fixture.traces.try_recv() {
            assert!(!matches!(method.as_str(), "chat.update" | "chat.postMessage" | "views.open"),
                "{failure} replay repeated {method}");
        }
        fixture.hub.stop().await.unwrap();
    }
}

#[tokio::test]
async fn native_slack_reconciles_queued_original_controls_and_stop_discards_unready_work() {
    for reconciled in [true, false] {
        let fixture = Fixture::new().await;
        let (_first_peer, started) = fixture.start("ALOCAL").await;
        started.unwrap();
        let mut approval = approval_with(json!({"method":"confirm","title":"Original approval","message":"Continue?"}));
        approval["remoteId"] = fixture.hub.effect("showApproval", &[approval.clone()]).await.unwrap();
        let card = fixture.state.card.lock().await.clone();
        fixture.hub.stop().await.unwrap();
        let (mut peer, started) = fixture.start("ALOCAL").await;
        started.unwrap();
        send(&mut peer, decision_action(&card, "yes", "old-card")).await;
        send(&mut peer, message("queued-input", "CALLOWED", "queued owner input")).await;
        peer.send(Message::Ping(vec![42].into())).await.unwrap();
        assert_eq!(timeout(LIMIT, peer.next()).await.unwrap().unwrap().unwrap(), Message::Pong(vec![42].into()));
        assert_eq!(fixture.store.pending().unwrap(), 0);
        if reconciled {
            assert_eq!(fixture.hub.effect("showApproval", &[approval.clone()]).await.unwrap(), approval["remoteId"]);
            fixture.hub.ready.send(true).unwrap();
            let mut receipts = std::collections::HashSet::new();
            for _ in 0..2 {
                receipts.insert(ack(&mut peer).await["envelope_id"].as_str().unwrap().to_owned());
            }
            assert_eq!(receipts, ["old-card".to_owned(), "queued-input".to_owned()].into_iter().collect::<std::collections::HashSet<_>>());
            let first = fixture.store.next(None).unwrap().unwrap();
            let second = fixture.store.next(Some(first.sequence + 1)).unwrap().unwrap();
            let answer = [&first.event, &second.event].into_iter().find(|event| event["kind"] == "answer").unwrap();
            assert_eq!(answer, &json!({"kind":"answer","approvalId":approval["id"],
                "route":approval["route"],"response":{"confirmed":true}}));
            assert!([&first.event, &second.event].iter().any(|event| event["input"]["text"] == "queued owner input"));
            assert_eq!(fixture.store.pending().unwrap(), 2);
            fixture.hub.stop().await.unwrap();
        } else {
            // An unresolved or failed reconciliation never opens the native gate.
            fixture.hub.stop().await.unwrap();
            fixture.hub.ready.send(true).unwrap();
            while let Ok(Some(frame)) = timeout(Duration::from_millis(100), peer.next()).await {
                assert!(!matches!(frame, Ok(Message::Text(_))), "stopped unready work was ACKed");
            }
            assert_eq!(fixture.store.pending().unwrap(), 0);
        }
        assert_eq!(fixture.state.posts.load(Ordering::Relaxed), 1);
    }
}

fn decision_approval(decision_id: &str, suffixes: [&str; 2]) -> Value {
    json!({
        "id":"lane-approval", "target":"lane-12", "generation":7, "requestId":"native-decision-request",
        "route":{
            "platform":"slack", "accountId":"TLOCAL:UBOT", "authorityId":"UOWNER", "guildId":null,
            "channelId":"DOWNER", "threadId":"1000.000001", "topicId":"original-logical-topic",
        },
        "state":"pending", "remoteId":null, "decision":{"id":decision_id},
        "request":{"method":"ask","questions":[
            {"id":format!("{decision_id}{}", suffixes[0]),"question":"Choose an approach",
             "options":[{"label":"Implement"},{"label":"Inspect"}]},
            {"id":format!("{decision_id}{}", suffixes[1]),"question":"Choose a brief",
             "options":[{"label":"Full"},{"label":"Summary"}]},
        ]},
    })
}

fn decision_action(card: &Value, control: &str, envelope: &str) -> Value {
    let element = card["blocks"]
        .as_array()
        .expect("card blocks")
        .iter()
        .filter_map(|block| block["elements"].as_array())
        .flatten()
        .find(|element| {
            element["action_id"]
                .as_str()
                .and_then(|id| id.rsplit_once(':'))
                .is_some_and(|(_, action)| action == control)
        })
        .expect("original question control");
    let mut action = json!({
        "type":element["type"], "action_id":element["action_id"], "action_ts":"2001.000001",
    });
    if element["type"] == "static_select" {
        action["selected_option"] = json!({"value":"1"});
    }
    json!({
        "type":"interactive","envelope_id":envelope,"payload":{
            "type":"block_actions","api_app_id":"ALOCAL","team":{"id":"TLOCAL"},"user":{"id":"UOWNER"},
            "channel":{"id":card["channel"]},
            "container":{"type":"message","channel_id":card["channel"],"message_ts":card["ts"]},
            "message":card,"actions":[action],
        },
    })
}

#[tokio::test]
async fn slack_decision_cards_submit_both_original_id_formats_on_the_original_route() {
    for (suffixes, context) in [
        ([":0", ":1"], None),
        (
            [":head:0", ":head:1"],
            Some("The owner chooses the report format."),
        ),
    ] {
        let mut fixture = Fixture::new().await;
        let (mut peer, result) = fixture.start("ALOCAL").await;
        result.expect("matching Slack application");
        fixture.hub.ready.send(true).expect("open native readiness");
        let mut approval = decision_approval(DECISION_ID, suffixes);
        if let Some(context) = context {
            approval["ownerContext"] = json!(context);
        }

        let receipt = fixture
            .hub
            .effect("showApproval", std::slice::from_ref(&approval))
            .await
            .expect("show original decision card");
        assert_eq!(receipt, "2000.000001");
        let posted = fixture.called("chat.postMessage").await;
        let route = &approval["route"];
        assert_eq!(posted["channel"], route["channelId"]);
        assert_eq!(posted["thread_ts"], route["threadId"]);
        if let Some(context) = context {
            assert!(
                posted["text"]
                    .as_str()
                    .expect("card text")
                    .contains(context)
            );
        }
        assert_eq!(fixture.store.pending().expect("pending answer count"), 0);

        let mut wrong_receipt = approval.clone();
        wrong_receipt["remoteId"] = json!("2000.000002");
        assert!(
            fixture
                .hub
                .effect("showApproval", &[wrong_receipt])
                .await
                .is_err()
        );

        for index in 0..2 {
            let card = fixture.state.card.lock().await.clone();
            send(&mut peer, decision_action(&card, &format!("next-{index}"), "empty")).await;
            assert!(timeout(Duration::from_millis(100), peer.next()).await.is_err());
            assert_eq!(fixture.store.pending().unwrap(), 0, "empty tracked answer advanced the decision");
            assert_eq!(*fixture.state.card.lock().await, card);
            let choose = format!("choose-{index}");
            send(&mut peer, decision_action(&card, &choose, &choose)).await;
            assert_eq!(ack(&mut peer).await, json!({"envelope_id":choose,"payload":{}}));
            fixture.called("chat.update").await;

            let card = fixture.state.card.lock().await.clone();
            let next = format!("next-{index}");
            if index == 1 {
                let mut forged = decision_action(&card, &next, "wrong-thread");
                forged["payload"]["message"]["thread_ts"] = json!("1000.000002");
                send(&mut peer, forged).await;
                assert_eq!(ack(&mut peer).await, json!({"envelope_id":"wrong-thread","payload":{}}));
                assert_eq!(fixture.store.pending().expect("pending answer count"), 0);
            }
            send(&mut peer, decision_action(&card, &next, &next)).await;
            assert_eq!(ack(&mut peer).await, json!({"envelope_id":next,"payload":{}}));
            let updated = fixture.called("chat.update").await;
            assert_eq!(updated["channel"], route["channelId"]);
            assert_eq!(updated["ts"], receipt);
        }

        let row = fixture
            .store
            .next(None)
            .expect("read durable answer")
            .expect("admit original decision answers");
        assert_eq!(
            row.event,
            json!({"kind":"answer","approvalId":"lane-approval","route":route,"response":{"answers":[
                {"id":format!("{DECISION_ID}{}", suffixes[0]),"selectedOptions":["Inspect"]},
                {"id":format!("{DECISION_ID}{}", suffixes[1]),"selectedOptions":["Summary"]},
            ]}}),
        );
        assert_eq!(fixture.store.pending().expect("pending answer count"), 1);
        fixture.hub.stop().await.expect("stop Slack adapter");
    }
}

#[tokio::test]
async fn slack_decision_cards_cancel_malformed_question_ids_on_the_original_route() {
    for (id, suffixes) in [
        (DECISION_ID, [":head:0", ":1"]),
        (DECISION_ID, [":0", ":head:1"]),
        (DECISION_ID, [":head:0", ":head:2"]),
        (DECISION_ID, [":0", ":2"]),
        (DECISION_ID, [":head:00", ":head:1"]),
        ("d-0123456789abcdef01234567:head", [":0", ":1"]),
    ] {
        let mut fixture = Fixture::new().await;
        let (_peer, result) = fixture.start("ALOCAL").await;
        result.expect("matching Slack application");
        let approval = decision_approval(id, suffixes);

        let receipt = fixture
            .hub
            .effect("showApproval", std::slice::from_ref(&approval))
            .await
            .expect("deliver unsupported-dialog notice");
        assert_eq!(receipt, "2000.000001");
        let posted = fixture.called("chat.postMessage").await;
        let route = &approval["route"];
        assert_eq!(posted["channel"], route["channelId"]);
        assert_eq!(posted["thread_ts"], route["threadId"]);
        assert!(
            posted["blocks"]
                .as_array()
                .expect("notice blocks")
                .iter()
                .all(|block| block["type"] != "actions"),
            "malformed decision supplied controls: {id} {suffixes:?}",
        );
        let row = fixture
            .store
            .next(None)
            .expect("read durable cancellation")
            .expect("cancel unsupported native dialog");
        assert_eq!(
            row.event,
            json!({"kind":"answer","approvalId":"lane-approval","route":route,
                "response":{"cancelled":true}}),
        );
        assert_eq!(fixture.store.pending().expect("pending answer count"), 1);
        fixture.hub.stop().await.expect("stop Slack adapter");
    }
}
