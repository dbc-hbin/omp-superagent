use super::*;

fn route(thread: bool) -> Value {
    json!({"platform":"slack","accountId":"TLOCAL:UBOT","authorityId":"UOWNER",
        "guildId":"TLOCAL","channelId":"CALLOWED",
        "threadId":if thread { Some("1000.000001") } else { None }})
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
