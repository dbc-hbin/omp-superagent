use super::*;

fn route(thread: bool) -> Value {
    json!({"platform":"slack","accountId":"TLOCAL:UBOT","authorityId":"UOWNER",
        "guildId":"TLOCAL","channelId":"CALLOWED",
        "threadId":if thread { Some("1000.000001") } else { None }})
}

#[tokio::test]
async fn native_slack_history_advances_each_real_pager_without_losing_sources() {
    let mut fixture = Fixture::new().await;
    let (_peer, started) = fixture.start("ALOCAL").await;
    started.unwrap();
    while fixture.traces.try_recv().is_ok() {}
    for mode in ["cursor", "root-time", "thread-time"] {
        let thread = mode == "thread-time";
        let seconds = if mode == "cursor" { "9999999999999" } else { "1000" };
        let ts = |value: u8| format!("{seconds}.{value:06}");
        let source = ts(if mode == "cursor" { 0 } else { 1 });
        let message = |value| {
            let mut event = json!({"type":"message","user":"UOWNER","team":"TLOCAL",
                "channel":"CALLOWED","text":format!("source {value}"),"ts":ts(value)});
            if thread { event["thread_ts"] = json!("1000.000001"); }
            event
        };
        let (pages, expected) = match mode {
            "cursor" => {
                let mut reply = message(4);
                reply["thread_ts"] = json!(ts(3));
                (vec![
                    json!({"ok":true,"messages":[message(3),reply],"has_more":true,
                        "response_metadata":{"next_cursor":"second-page"}}),
                    json!({"ok":true,"messages":[message(1),message(2)],"has_more":false}),
                ], vec![ts(1), ts(2), ts(3)])
            }
            "root-time" => (vec![
                json!({"ok":true,"messages":[message(4),message(3)],"has_more":true}),
                json!({"ok":true,"messages":[message(2)],"has_more":false}),
            ], vec![ts(2), ts(3), ts(4)]),
            _ => (vec![
                json!({"ok":true,"messages":[message(2)],"has_more":true}),
                json!({"ok":true,"messages":[message(3)],"has_more":false}),
            ], vec![ts(2), ts(3)]),
        };
        *fixture.state.history_pages.lock().await = pages.into();
        let inputs = fixture.hub.effect("fetchAfter", &[route(thread), json!(source)]).await.unwrap();
        assert_eq!(inputs.as_array().unwrap().iter()
            .map(|input| input["messageId"].as_str().unwrap().to_owned()).collect::<Vec<_>>(), expected, "{mode}");
        let mut calls = Vec::new();
        while let Ok((method, args)) = fixture.traces.try_recv() {
            if matches!(method.as_str(), "conversations.history" | "conversations.replies") {
                assert_eq!(method, if thread { "conversations.replies" } else { "conversations.history" });
                assert_eq!(args["channel"], "CALLOWED");
                calls.push(args);
            }
        }
        assert_eq!(calls.len(), 2, "{mode}");
        assert_eq!(calls[0]["oldest"], source);
        match mode {
            "cursor" => {
                assert_eq!(calls[1]["cursor"], "second-page");
                assert_eq!(calls[1]["oldest"], source);
            }
            "root-time" => {
                assert_eq!(calls[1]["latest"], ts(3));
                assert_eq!(calls[1]["oldest"], source);
            }
            _ => {
                assert_eq!(calls[1]["oldest"], ts(2));
                assert!(calls.iter().all(|call| call["ts"] == "1000.000001"));
            }
        }
        assert!(fixture.state.history_pages.lock().await.is_empty());
        assert_eq!(fixture.store.pending().unwrap(), 0);
    }
    fixture.hub.stop().await.unwrap();
}

#[tokio::test]
async fn native_slack_history_never_claims_completeness_after_a_failed_or_stalled_page() {
    let mut fixture = Fixture::new().await;
    let (_peer, started) = fixture.start("ALOCAL").await;
    started.unwrap();
    while fixture.traces.try_recv().is_ok() {}
    for (thread, page, repetitions, message) in [
        (true, json!({"ok":false,"error":"missing_scope"}), 1, "missing_scope"),
        (true, json!({"ok":false,"error":"not_allowed_token_type"}), 1, "not_allowed_token_type"),
        (true, json!({"ok":true,"messages":[],"is_limited":true}), 1, "retention"),
        (true, json!({"ok":true,"messages":[],"has_more":true}), 1, "did not advance"),
        (false, json!({"ok":true,"messages":[],"has_more":true}), 1, "did not advance"),
        (false, json!({"ok":true,"messages":[],"has_more":true,
            "response_metadata":{"next_cursor":"repeated"}}), 2, "cursor did not advance"),
    ] {
        *fixture.state.history_pages.lock().await = vec![page; repetitions].into();
        let error = fixture.hub.effect("fetchAfter", &[route(thread), json!("1000.000001")]).await.unwrap_err();
        assert_eq!(error.certainty, "rejected");
        assert!(error.message.contains(message), "{}", error.message);
        assert!(fixture.state.history_pages.lock().await.is_empty());
        let mut calls = 0;
        while let Ok((method, _)) = fixture.traces.try_recv() {
            if matches!(method.as_str(), "conversations.history" | "conversations.replies") { calls += 1; }
        }
        assert_eq!(calls, repetitions, "failed history must not retry or discover other conversations");
    }
    fixture.state.api_overrides.lock().await.insert("conversations.replies",
        (StatusCode::TOO_MANY_REQUESTS, [("retry-after", "10")],
            Json(json!({"ok":false,"error":"ratelimited"}))).into_response());
    let error = fixture.hub.effect("fetchAfter", &[route(true), json!("1000.000001")]).await.unwrap_err();
    assert_eq!(error.retry_after_ms, Some(10_000));
    fixture.called("conversations.replies").await;
    assert!(fixture.traces.try_recv().is_err());
    assert_eq!(fixture.store.pending().unwrap(), 0);
    fixture.hub.stop().await.unwrap();
}
