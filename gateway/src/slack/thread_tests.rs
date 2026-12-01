use super::*;

fn parent_route() -> Value {
    json!({
        "platform":"slack","accountId":"TLOCAL:UBOT","authorityId":"UOWNER",
        "guildId":"TLOCAL","channelId":"CALLOWED","threadId":null,
    })
}

#[tokio::test]
async fn slack_edits_only_a_bot_created_work_starter_and_keeps_the_same_root() {
    let mut fixture = Fixture::new().await;
    let (_peer, started) = fixture.start("ALOCAL").await;
    started.expect("authenticated adapter");
    fixture.hub.ready.send(true).expect("open readiness");
    let parent = parent_route();
    let thread = fixture.hub.effect("createThread", &[parent.clone(), json!("Work item")])
        .await.expect("create a managed starter");
    let post = fixture.called("chat.postMessage").await;
    assert!(post.get("thread_ts").is_none());
    let root = thread["threadId"].clone();
    let before = fixture.hub.effect("inspectThread", &[thread.clone()]).await.expect("verify managed root");
    assert_eq!(before["title"], "Work item");
    assert_eq!(before["editableTitle"], true);
    assert!(before["archived"].is_null());
    let updated = fixture.hub.effect("updateThread", &[thread.clone(), json!({"title":"✅ Work complete"})])
        .await.expect("edit bot-owned work starter");
    assert_eq!(updated["route"], thread);
    assert_eq!(updated["title"], "✅ Work complete");
    let update = fixture.called("chat.update").await;
    assert_eq!(update["ts"], root);
    assert_eq!(update["channel"], parent["channelId"]);
    assert!(fixture.hub.effect("updateThread", &[thread.clone(), json!({"archived":true})]).await.is_err());

    let owner_root = json!({"type":"message","user":"UOWNER","ts":root,
        "thread_ts":root,"text":"Original owner message","channel":"CALLOWED","team":"TLOCAL"});
    *fixture.state.card.lock().await = owner_root.clone();
    let owner = fixture.hub.effect("inspectThread", &[thread.clone()]).await.expect("inspect owner root");
    assert_eq!(owner["route"], thread);
    let mut edited_root = owner_root;
    edited_root["text"] = json!("Edited owner message");
    edited_root["edited"] = json!({"user":"UOWNER","ts":"2001.000001"});
    *fixture.state.card.lock().await = edited_root.clone();
    let edited = fixture.hub.effect("inspectThread", &[thread.clone()]).await.expect("inspect same owner root after edit");
    assert_eq!(edited, owner);
    assert_eq!(edited["botStarter"], false);
    assert_ne!(edited["editableTitle"], true);
    assert!(fixture.hub.effect("updateThread", &[thread.clone(), json!({"title":"Not mine"})]).await.is_err());

    let mut file_root = edited_root.clone();
    file_root["subtype"] = json!("file_share");
    file_root["files"] = json!([{"id":"FROOT"}]);
    *fixture.state.card.lock().await = file_root;
    let anchored = fixture.hub.effect("createThread", &[parent, json!("File work"), root])
        .await.expect("reuse the original owner file-share root");
    assert_eq!(anchored, thread);
    assert_eq!(fixture.hub.effect("inspectThread", &[anchored.clone()]).await
        .expect("inspect owner file-share root"), owner);
    assert!(fixture.hub.effect("updateThread", &[anchored, json!({"title":"Not mine"})]).await.is_err());

    for (field, value) in [
        ("user", "UOTHER"),
        ("team", "TOTHER"),
        ("channel", "COTHER"),
        ("ts", "2000.000002"),
        ("thread_ts", "1000.000001"),
        ("subtype", "message_changed"),
    ] {
        let mut invalid = edited_root.clone();
        invalid[field] = json!(value);
        *fixture.state.card.lock().await = invalid;
        assert!(fixture.hub.effect("inspectThread", &[thread.clone()]).await.is_err(), "accepted mismatched {field}");
    }
    while let Ok((method, _)) = fixture.traces.try_recv() {
        assert!(!matches!(method.as_str(), "chat.update" | "chat.postMessage"));
    }
    fixture.hub.stop().await.expect("stop Slack adapter");
}

#[tokio::test]
async fn slack_work_starter_block_ids_change_per_post_and_revision_and_accept_legacy_roots() {
    let mut fixture = Fixture::new().await;
    let (_peer, started) = fixture.start("ALOCAL").await;
    started.expect("authenticated adapter");
    let parent = parent_route();
    let mut ids = std::collections::HashSet::new();
    let mut roots = Vec::new();
    for _ in 0..2 {
        let start = fixture.hub.effect("createThread", &[parent.clone(), json!("Same title")])
            .await.expect("create work starter");
        let post = fixture.called("chat.postMessage").await;
        let id = post["blocks"][0]["block_id"].as_str().expect("managed title marker");
        assert!(ids.insert(id.to_owned()), "same title must not reuse a Block Kit ID");
        roots.push(start);
    }
    assert_ne!(roots[0]["threadId"], roots[1]["threadId"]);
    let start = &roots[1];
    fixture.state.card.lock().await["blocks"][0]["block_id"] = json!("omp-work-thread-title");
    let legacy = fixture.hub.effect("inspectThread", &[start.clone()]).await
        .expect("recognize old managed starter");
    assert_eq!(legacy["title"], "Same title");
    assert_eq!(legacy["editableTitle"], true);
    for title in ["Changed", "Same title", "Changed"] {
        let result = fixture.hub.effect("updateThread", &[start.clone(), json!({"title":title})])
            .await.expect("edit same managed starter");
        assert_eq!(result["title"], title);
        let update = fixture.called("chat.update").await;
        assert_eq!(update["ts"], start["threadId"]);
        let id = update["blocks"][0]["block_id"].as_str().expect("revised title marker");
        assert!(ids.insert(id.to_owned()), "title update must not reuse a Block Kit ID");
    }
    assert_eq!(fixture.state.posts.load(Ordering::Relaxed), 2, "edits did not create replacement roots");
    fixture.hub.stop().await.expect("stop Slack adapter");
}

#[tokio::test]
async fn slack_work_title_accepts_canonical_update_only_after_exact_readback_without_retry() {
    let mut fixture = Fixture::new().await;
    let (_peer, started) = fixture.start("ALOCAL").await;
    started.expect("authenticated adapter");
    let thread = fixture.hub.effect("createThread", &[parent_route(), json!("Original")])
        .await.expect("create a managed starter");
    fixture.called("chat.postMessage").await;

    for (mode, title) in [
        (1, "Confirmed & <title>"),
        (2, "Stale title"),
        (3, "Right title with stale block ID"),
    ] {
        fixture.state.root_update_mode.store(mode, Ordering::Relaxed);
        let result = fixture.hub.effect("updateThread", &[thread.clone(), json!({"title":title})]).await;
        if mode == 1 {
            let updated = result.expect("exact bot-owned readback confirms update without receipt blocks");
            assert_eq!(updated["route"], thread);
            assert_eq!(updated["title"], title);
        } else {
            assert_eq!(result.unwrap_err().certainty, "uncertain", "{title}");
        }
        let calls = std::iter::from_fn(|| fixture.traces.try_recv().ok())
            .filter(|(method, _)| matches!(method.as_str(), "conversations.history" | "chat.update" | "chat.postMessage"))
            .collect::<Vec<_>>();
        let methods = calls.iter().map(|(method, _)| method.as_str()).collect::<Vec<_>>();
        assert_eq!(methods, ["conversations.history", "chat.update", "conversations.history"]);
        for args in [&calls[0].1, &calls[2].1] {
            assert_eq!(args["channel"], thread["channelId"]);
            assert_eq!(args["oldest"], thread["threadId"]);
            assert_eq!(args["latest"], thread["threadId"]);
            assert_eq!(args["inclusive"], "true");
        }
        assert_eq!(calls[1].1["channel"], thread["channelId"]);
        assert_eq!(calls[1].1["ts"], thread["threadId"]);
    }
    fixture.hub.stop().await.expect("stop Slack adapter");
}
