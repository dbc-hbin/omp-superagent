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

fn approval_with(request: Value) -> Value {
    json!({
        "id":"contract-approval","target":"lane","generation":3,"requestId":"native-request",
        "route":{"platform":"slack","accountId":"TLOCAL:UBOT","authorityId":"UOWNER",
            "guildId":"TLOCAL","channelId":"CALLOWED","threadId":"1000.000001","topicId":"original-topic"},
        "state":"pending","remoteId":null,"request":request,
    })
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
        let db = Connection::open(fixture.root.0.join("coordination.sqlite")).unwrap();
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
