use super::*;
use crate::worker_checkout::{DirectoryGitProof, GitCheckoutProof};

fn worker_identity() -> OnceLock<Identity> {
    ordinary_identity(true)
}

fn ordinary_identity(worker: bool) -> OnceLock<Identity> {
    OnceLock::from(Identity {
        session_id: "worker-session".into(),
        session_file: "/worker-session.jsonl".into(),
        generation: None,
        instance_key: None,
        worker_attempt: worker.then(|| "worker-attempt".into()),
        worker_checkout_proof: None,
        pr_review_only: false,
        journal_cursor: true,
        worker_memory: false,
    })
}

#[tokio::test]
async fn reaped_worker_disconnects_without_promoting_unverified_persistence() {
    for flushed in [true, false] {
        let directory = std::env::temp_dir().join(format!("omp-owner-exit-{}", new_id()));
        fs::create_dir(&directory).await.unwrap();
        let socket_path = directory.join("worker.sock");
        let journal = directory.join("session.jsonl");
        let mut identity = worker_identity();
        let identity_state = identity.get_mut().unwrap();
        identity_state.session_file = journal.to_str().unwrap().to_owned();
        let mut fixture = Fixture::with_identity(identity).await;
        let start = fixture.owner.identity.get().unwrap();
        let terminal = json!({
            "type": "prompt_result", "id": "ordinary-turn", "status": "completed",
            "agentInvoked": true, "sessionSettled": true,
        });
        fixture.native.send(json!({"type": "agent_start"})).await;
        assert_eq!(fixture.peer.frame().await["type"], "agent_start");
        fixture.native.send(terminal.clone()).await;
        let observed = fixture.control.frame().await;
        assert_eq!(observed["type"], "observe");
        assert_eq!(observed["frame"], terminal);

        let mut journal_entries = vec![
            json!({"type": "session", "id": start.session_id}),
            json!({"type": "custom", "id": "run-start", "customType": "rpc_agent_start",
                "data": {"hostPid": fixture.owner.native_pid, "runOrdinal": 1}}),
        ];
        if flushed {
            journal_entries.push(json!({
                "type": "custom", "id": "terminal", "customType": "rpc_prompt_result",
                "data": {"frame": terminal}
            }));
        }
        let transcript = journal_entries.iter().map(|entry| format!("{entry}\n")).collect::<String>();
        fs::write(&journal, &transcript).await.unwrap();
        fixture.control.reply(&observed, json!({
            "success": true, "data": {"entryId": "terminal"}
        })).await;
        assert_eq!(fixture.peer.frame().await, terminal);
        fixture.owner.state().unwrap().child_exited = true;
        fixture.native.output.shutdown().await.unwrap();

        let code = timeout(Duration::from_secs(5), exit(
            &fixture.owner, ExitStatus::from_raw(0), fixture.native_drain, &socket_path,
        ))
        .await.expect("a reaped remote worker must not park").unwrap();
        assert_eq!(code, Termination::Return(if flushed { ExitCode::SUCCESS } else { ExitCode::FAILURE }));
        assert!(fixture.owner.control().unwrap().is_closed());
        assert_eq!(fixture.peer.read().await, None);
        let receipt_bytes = fs::read(directory.join("worker.sock.exit.json")).await.unwrap();
        let receipt: Value = serde_json::from_slice(&receipt_bytes).unwrap();
        assert_eq!(receipt["persisted"], true);
        assert_eq!(receipt["observationsFlushed"], flushed);
        assert_eq!(receipt["sessionId"], start.session_id);
        assert_eq!(receipt["workerAttempt"], "worker-attempt");
        assert_eq!(fs::read_to_string(journal).await.unwrap(), transcript);
        fs::remove_dir_all(directory).await.unwrap();
    }
}

async fn expect_refusal(peer: &mut Wire, frame: Value) {
    let mut refused = json!({
        "type": "response",
        "command": frame["type"],
        "id": frame["id"],
        "success": false,
        "code": "worker_rpc_forbidden",
        "error": "Command or arguments are not allowed on a remote worker Host",
    });
    if frame["type"] == "prompt" || (frame["type"] == "goal" && frame["op"] == "resume") {
        refused["workerDispatch"] = json!("not_dispatched");
    }
    peer.send(frame).await;
    assert_eq!(peer.frame().await, refused);
}

#[tokio::test]
async fn pinned_worker_peer_rejects_pipelined_work_before_stock_dispatch() {
    for (pin, replaced_proof) in [
        (CheckoutProof::Git(GitCheckoutProof {
            checkout_identity: "1:2/1:3/1:2".to_owned(),
            revision: "a".repeat(40),
        }), None),
        (CheckoutProof::Directory { directory_identity: "1:2".to_owned(), git: None },
            Some(json!({"directoryIdentity": "1:3"}))),
        (
            CheckoutProof::Directory {
                directory_identity: "1:2".to_owned(),
                git: Some(DirectoryGitProof {
                    checkout_identity: "1:2/1:3/1:2".to_owned(),
                    git_metadata_identity: "1:4".to_owned(),
                }),
            },
            Some(json!({"directoryIdentity": "1:2", "git": {
                "checkoutIdentity": "1:2/1:3/1:2", "gitMetadataIdentity": "1:5",
            }})),
        ),
    ] {
        let mut identity = worker_identity();
        let owned = identity.get_mut().unwrap();
        let rejected = match replaced_proof {
            None => json!({"success": false}),
            Some(proof) => json!({"success": true, "data": {
                "sessionId": owned.session_id, "sessionFile": owned.session_file,
                "hostPid": 1, "workerAttempt": owned.worker_attempt,
                "workerCheckoutProof": proof,
            }}),
        };
        owned.worker_checkout_proof = Some(pin);
        let mut fixture = Fixture::with_identity(identity).await;
        // All frames reach the same selected socket before any verification reply.
        for frame in [
            json!({"type": "prompt", "id": "first", "message": "Queued owner work"}),
            json!({"type": "goal", "id": "resume", "op": "resume"}),
            json!({"type": "get_entries", "id": "recovery"}),
        ] {
            fixture.peer.send(frame).await;
        }
        for (id, command) in [("first", "prompt"), ("resume", "goal")] {
            let proof = fixture.control.frame().await;
            assert_eq!(proof["type"], "attest_worker_checkout");
            fixture.control.reply(&proof, rejected.clone()).await;
            let response = fixture.peer.frame().await;
            assert_eq!(response["id"], id);
            assert_eq!(response["command"], command);
            assert_eq!(response["success"], false);
            assert_eq!(response["code"], "worker_checkout_unverified");
            assert_eq!(response["workerDispatch"], "not_dispatched");
        }
        let stock = fixture.native.frame().await;
        assert_eq!(stock["type"], "get_entries");
        fixture.native.reply(&stock, json!({"success": true, "data": {"entries": []}})).await;
        assert_eq!(fixture.peer.frame().await["id"], "recovery");
    }
}

#[tokio::test]
async fn worker_work_fences_refuse_before_stock_enqueue_even_across_checkout_attestation() {
    use std::os::unix::fs::DirBuilderExt;

    const INPUT_ID: &str = "sg-0123456789abcdef01234567-1";
    for frame in [
        json!({"type": "prompt", "id": INPUT_ID, "message": "Do ordinary work", "streamingBehavior": "steer"}),
        json!({"type": "prompt", "id": INPUT_ID, "message": "Use staged files", "workerAttachments": true}),
        json!({"type": "goal", "id": INPUT_ID, "op": "resume"}),
    ] {
        for after_attestation in [false, true] {
            let directory = std::env::temp_dir().canonicalize().unwrap().join(new_id());
            std::fs::DirBuilder::new().mode(0o700).create(&directory).unwrap();
            let mut identity = worker_identity();
            let owned = identity.get_mut().unwrap();
            owned.session_file = directory.join("session.jsonl").to_str().unwrap().to_owned();
            let pin = CheckoutProof::Git(GitCheckoutProof {
                checkout_identity: "1:2/1:3/1:2".to_owned(),
                revision: "a".repeat(40),
            });
            let proof = json!({"sessionId": owned.session_id, "sessionFile": owned.session_file,
                "hostPid": 1, "workerAttempt": owned.worker_attempt, "workerCheckoutProof": pin});
            owned.worker_checkout_proof = Some(pin);
            let mut fixture = Fixture::with_identity(identity).await;
            if frame["workerAttachments"] == true {
                for upload in [
                    json!({"type": "stage_worker_attachments", "id": "begin", "op": "begin", "requestId": INPUT_ID,
                        "files": [{"size": 1, "mimeType": "application/octet-stream"}]}),
                    json!({"type": "stage_worker_attachments", "id": "write", "op": "write", "requestId": INPUT_ID,
                        "offset": 0, "data": "QQ=="}),
                ] {
                    fixture.admit(upload);
                    assert_eq!(fixture.peer.frame().await["success"], true);
                }
            }
            fixture.admit(frame.clone());
            let attest = if after_attestation {
                let attest = fixture.control.frame().await;
                assert_eq!(attest["type"], "attest_worker_checkout");
                Some(attest)
            } else {
                None // No yield: the pause invalidates the generation before checkout attestation.
            };
            fixture.admit(json!({"type": "goal", "id": "pause", "op": "pause"}));
            if let Some(attest) = attest {
                fixture.control.reply(&attest, json!({"success": true, "data": proof})).await;
            }
            let receipt = fixture.peer.frame().await;
            assert_eq!(receipt["id"], INPUT_ID);
            assert_eq!(receipt["command"], frame["type"]);
            assert_eq!(receipt["success"], false);
            assert_eq!(receipt["workerDispatch"], "not_dispatched");
            assert_eq!(receipt["code"], "worker_admission_fenced");

            let stock = fixture.native.frame().await;
            assert_eq!(stock["type"], "goal");
            assert_eq!(stock["op"], "pause", "only the pause reached stock stdin");
            fixture.native.reply(&stock, json!({"success": true})).await;
            assert_eq!(fixture.peer.frame().await["id"], "pause");

            fixture.owner.state().unwrap().maintenance_active = true;
            fixture.admit(frame.clone());
            assert_eq!(fixture.peer.frame().await, receipt, "the same receipt at the immediate admission fence");
            fixture.owner.state().unwrap().maintenance_active = false;
            fixture.peer.send(json!({"type": "get_entries", "id": "sentinel"})).await;
            let stock = fixture.native.frame().await;
            assert_eq!(stock["type"], "get_entries", "no refused work reached stock stdin");
            fixture.native.reply(&stock, json!({"success": true})).await;
            assert_eq!(fixture.peer.frame().await["id"], "sentinel");
            fs::remove_dir_all(directory).await.unwrap();
        }
    }
}

#[tokio::test]
async fn worker_peer_refuses_non_head_rpc_before_native_dispatch() {
    let mut fixture = Fixture::with_identity(worker_identity()).await;
    fixture
        .peer
        .send(json!({
            "type": "negotiate_protocol", "id": "protocol", "protocolVersion": 2,
        }))
        .await;
    assert_eq!(fixture.peer.frame().await["data"]["protocolVersion"], 2);
    fixture
        .peer
        .send(json!({
            "type": "get_host_admission", "id": "capability", "messageUpdateCapability": true,
        }))
        .await;
    assert_eq!(
        fixture.peer.frame().await["data"]["messageUpdates"],
        "activity-v1"
    );
    fixture
        .peer
        .send(json!({
            "type": "set_host_message_updates", "id": "projection", "messageUpdates": "activity-v1",
        }))
        .await;
    assert_eq!(fixture.peer.frame().await["success"], true);

    for frame in [
        json!({"type": "get_future_path_lookup"}),
        json!({"type": "attest_worker_checkout"}),
        json!({"type": "get_subagent_messages", "sessionFile": "/another-session.jsonl"}),
        json!({"type": "open_session", "sessionDir": "/another-session"}),
        json!({"type": "switch_session", "sessionPath": "/another-session.jsonl"}),
        json!({"type": "export_html", "outputPath": "/another-folder/export.html"}),
        json!({"type": "bash", "command": "echo fixture"}),
        json!({"type": "set_event_filter", "events": []}),
        json!({"type": "set_host_tools", "tools": []}),
        json!({"type": "goal", "op": "create", "objective": "Do work"}),
        json!({"type": "abort_and_prompt", "message": "Start something else"}),
        json!({"type": "prompt", "message": "Do work", "cwd": "/another-checkout"}),
        json!({"type": "get_entries", "since": "leaf", "sessionFile": "/another-session.jsonl"}),
        json!({"type": "get_worker_memory", "after": 0}),
        json!({"type": "set_model_preset", "name": "code", "preset": {"modelRoles": {}}, "preserveActiveModel": true}),
        json!({"type": "set_model_preset", "name": "code", "preset": {"modelRoles": {}, "configPath": "/another-config"}}),
        json!({"type": "set_lane_model", "provider": "test-offline", "modelId": "coding", "role": "smol"}),
        json!({"type": "set_lane_model", "provider": "test-offline", "modelId": "with spaces"}),
        json!({"type": "set_lane_model", "modelId": "coding"}),
        json!({"type": "shutdown_host", "headRotation": "inapplicable-head-receipt"}),
        json!({"type": "prompt", "message": "\u{feff}\n  /reload"}),
        json!({"type": "prompt", "message": "Start with /skill:some-skill then continue"}),
        json!({"type": "prompt", "message": "Do ordinary work", "replyVoice": "arbitrary instructions"}),
        json!({"type": "prompt", "message": "Read this image", "images": [
            {"type": "image", "data": "AA==", "mimeType": "image/png"}
        ]}),
        json!({"type": "prompt", "message": "Use this file", "workerAttachments": "/another-session/attachments"}),
        json!({"type": "stage_worker_attachments", "requestId": "sg-0123456789abcdef01234567-1",
            "op": "write", "offset": 0, "data": "QQ==", "path": "/another-session/attachments"}),
    ] {
        let mut frame = frame;
        frame["id"] = json!("refused");
        expect_refusal(&mut fixture.peer, frame).await;
    }

    let message = "```superagent-runtime-context\nRequest ID: request\n```\n\nExplain /reload.";
    fixture
        .peer
        .send(json!({
            "type": "prompt", "id": "admitted", "message": message, "streamingBehavior": "steer",
        }))
        .await;
    let native = fixture.native.frame().await;
    assert_eq!(native["type"], "prompt");
    assert_eq!(native["message"], message);
    assert_eq!(native["streamingBehavior"], "steer");
    fixture
        .native
        .reply(&native, json!({"success": true}))
        .await;
    assert_eq!(
        fixture.peer.frame().await,
        json!({"type": "response", "command": "prompt", "id": "admitted", "success": true})
    );
}

#[tokio::test]
async fn worker_attachment_prompt_uses_only_its_complete_peer_owned_batch() {
    use std::os::unix::fs::{DirBuilderExt, PermissionsExt};

    let directory = std::env::temp_dir().canonicalize().unwrap().join(new_id());
    std::fs::DirBuilder::new().mode(0o700).create(&directory).unwrap();
    let mut identity = worker_identity();
    identity.get_mut().unwrap().session_file = directory.join("session.jsonl").to_str().unwrap().to_owned();
    let mut fixture = Fixture::with_identity(identity).await;
    let mut other_peer = Fixture::connect(&fixture.owner).await;
    let id = "sg-0123456789abcdef01234567-1";
    let message = json!({"type": "prompt", "id": id, "message": "Use the staged files", "workerAttachments": true,
        "streamingBehavior": "steer"});
    fixture.peer.send(json!({"type": "stage_worker_attachments", "op": "begin", "id": "begin",
        "requestId": id, "files": [{"size": 8, "mimeType": "image/png"}, {"size": 3, "mimeType": "application/octet-stream"},
            {"size": 0, "mimeType": "application/octet-stream"}]
    })).await;
    assert_eq!(fixture.peer.frame().await["success"], true);
    for (wire, expected) in [(&mut other_peer, false), (&mut fixture.peer, true)] {
        wire.send(json!({"type": "stage_worker_attachments", "op": "write", "id": "chunk",
            "requestId": id, "offset": 0, "data": "iVBORw0KGgo="
        })).await;
        assert_eq!(wire.frame().await["success"], expected);
        wire.send(message.clone()).await;
        assert_eq!(wire.frame().await["code"], "worker_attachments_rejected");
    }
    fixture.peer.send(json!({"type": "stage_worker_attachments", "op": "write", "id": "last",
        "requestId": id, "offset": 8, "data": "AQL/"
    })).await;
    assert_eq!(fixture.peer.frame().await["success"], true);
    other_peer.send(message.clone()).await;
    let receipt = other_peer.frame().await;
    assert_eq!(receipt["code"], "worker_attachments_rejected");
    assert_eq!(receipt["workerDispatch"], "not_dispatched");

    fixture.peer.send(message.clone()).await;
    let native = fixture.native.frame().await;
    assert_eq!(native["type"], "prompt");
    assert_eq!(native["streamingBehavior"], "steer");
    assert!(native.get("workerAttachments").is_none());
    assert_eq!(native["images"], json!([{"type": "image", "data": "iVBORw0KGgo=", "mimeType": "image/png"}]));
    let files: Vec<String> = native["message"].as_str().unwrap().lines()
        .filter_map(|line| line.strip_prefix("Attachment file ").and_then(|line| line.split_once(": ")))
        .map(|(_, path)| serde_json::from_str(path).unwrap())
        .collect();
    assert_eq!(files.len(), 3);
    let batch = Path::new(&files[0]).parent().unwrap();
    assert_eq!(batch.parent().unwrap(), directory.join("attachments"));
    assert_eq!(fs::metadata(batch).await.unwrap().permissions().mode() & 0o777, 0o700);
    for (path, expected) in files.iter().zip([b"\x89PNG\r\n\x1a\n".as_slice(), &[1, 2, 255], &[]]) {
        assert_eq!(Path::new(path).parent().unwrap(), batch);
        assert_eq!(fs::read(path).await.unwrap(), expected);
        assert_eq!(fs::metadata(path).await.unwrap().permissions().mode() & 0o777, 0o600);
    }
    fixture.native.reply(&native, json!({"success": true})).await;
    assert_eq!(fixture.peer.frame().await["success"], true);
    fixture.peer.send(message).await;
    assert_eq!(fixture.peer.frame().await["code"], "worker_attachments_rejected");
    fs::remove_dir_all(directory).await.unwrap();
}

#[tokio::test]
async fn worker_can_apply_a_frozen_preset_through_the_owned_maintenance_path() {
    let mut fixture = Fixture::with_identity(worker_identity()).await;
    let preset = json!({
        "modelRoles": {"default": "test-offline/coding", "review": "test-offline/reviewer"},
        "defaultThinkingLevel": "auto",
    });
    fixture
        .peer
        .send(json!({"type": "set_model_preset", "id": "preset", "name": "coding", "preset": preset}))
        .await;

    answer_idle_checks(&mut fixture, true).await;
    let private = fixture.control.frame().await;
    assert_eq!(private["type"], "set_model_preset");
    assert_eq!(private["name"], "coding");
    assert_eq!(private["preset"], preset);
    fixture
        .control
        .reply(&private, json!({"success": true}))
        .await;
    assert_eq!(
        fixture.peer.frame().await,
        json!({"type": "response", "command": "set_model_preset", "id": "preset", "success": true})
    );
}

async fn answer_idle_checks(fixture: &mut Fixture, worker: bool) {
    for _ in 0..2 {
        answer_idle_check(fixture, worker).await;
    }
}

async fn answer_idle_check(fixture: &mut Fixture, worker: bool) {
    let native = fixture.native.frame().await;
    assert_eq!(native["type"], "get_state");
    fixture
        .native
        .reply(
            &native,
            json!({"success": true, "data": {
                "sessionId": "worker-session", "sessionFile": "/worker-session.jsonl",
                "isSettled": true, "isStreaming": false, "isCompacting": false,
                "hasPendingAsyncWork": false, "queuedMessageCount": 0,
            }}),
        )
        .await;
    let snapshot = fixture.control.frame().await;
    assert_eq!(snapshot["type"], "snapshot");
    let mut data = memory_control_identity();
    data["hasOwnedRunningWork"] = json!(false);
    data["admitted"] = json!(false);
    data["postPromptWork"] = json!(false);
    data["mutationHeld"] = json!(false);
    if !worker {
        data.as_object_mut().unwrap().remove("workerAttempt");
    }
    fixture
        .control
        .reply(&snapshot, json!({"success": true, "data": data}))
        .await;
}

fn memory_control_identity() -> Value {
    json!({
        "sessionId": "worker-session", "sessionFile": "/worker-session.jsonl",
        "hostPid": 1, "workerAttempt": "worker-attempt",
    })
}

#[tokio::test]
async fn worker_memory_is_exact_and_loses_to_ordinary_input() {
    let mut identity = worker_identity();
    identity.get_mut().unwrap().worker_memory = true;
    let mut fixture = Fixture::with_identity(identity).await;
    for request in [
        json!({"type": "get_worker_memory", "id": "refused", "after": 1, "unchanged": "a".repeat(64)}),
        json!({"type": "get_worker_memory", "id": "refused", "after": 0, "sessionFile": "/foreign"}),
        json!({"type": "get_worker_memory", "id": "refused", "after": 1.25}),
        json!({"type": "get_worker_memory", "id": "refused", "after": 9007199254740992_u64}),
    ] {
        expect_refusal(&mut fixture.peer, request).await;
    }
    fixture.peer.send(json!({"type": "get_worker_memory", "id": "exact", "after": 64})).await;
    answer_idle_check(&mut fixture, true).await;
    let exact = fixture.control.frame().await;
    assert_eq!(exact["type"], "get_worker_memory");
    assert_eq!(exact["after"], 64);
    let page = json!({"after": 64, "next": 0, "records": [], "stamp": "a".repeat(64)});
    let mut reply = memory_control_identity();
    reply["page"] = page.clone();
    reply["nativeDiagnostics"] = json!("never forwarded");
    fixture.control.reply(&exact, json!({"success": true, "data": reply})).await;
    assert_eq!(fixture.peer.frame().await["data"], page);

    fixture.peer.send(json!({"type": "get_worker_memory", "id": "race", "after": 64})).await;
    answer_idle_check(&mut fixture, true).await;
    let race = fixture.control.frame().await;
    fixture.peer.send(json!({"type": "prompt", "id": "ordinary", "message": "Do ordinary work"})).await;
    let native = fixture.native.frame().await;
    assert_eq!(native["type"], "prompt");
    fixture.control.reply(&race, json!({"success": true, "data": reply})).await;
    let discarded = fixture.peer.frame().await;
    assert_eq!(discarded["id"], "race");
    assert_eq!(discarded["code"], "session_busy");
    fixture.native.reply(&native, json!({"success": true})).await;
    assert_eq!(fixture.peer.frame().await["id"], "ordinary");
}

#[tokio::test]
async fn worker_result_attachment_copy_requires_the_consumed_prompt_and_authenticated_peer() {
    let mut fixture = Fixture::with_identity(worker_identity()).await;
    fixture.owner.state().unwrap().worker_result_version = true;
    let copy = json!({"type": "copy_worker_result_attachment", "id": "copy",
        "sourceId": "discord:2:42:original", "toolCallId": "result", "requestId": "owner-turn", "op": "begin"});
    fixture.peer.send(copy.clone()).await;
    assert_eq!(fixture.peer.frame().await["code"], "worker_rpc_forbidden");
    fixture.peer.send(json!({"type": "negotiate_protocol", "id": "protocol", "protocolVersion": 2})).await;
    assert_eq!(fixture.peer.frame().await["success"], true);

    let mut with_path = copy.clone();
    with_path["path"] = json!("/foreign/path");
    expect_refusal(&mut fixture.peer, with_path).await;
    fixture.peer.send(copy.clone()).await;
    assert_eq!(fixture.peer.frame().await["success"], false, "no active original prompt");
    fixture.peer.send(json!({"type": "prompt", "id": "owner-turn", "message": "Attach the original owner's result",
        "workerResult": {"sourceId": copy["sourceId"], "path": "result.bin"}})).await;
    let native = fixture.native.frame().await;
    assert!(native.get("workerResult").is_none(), "stock RPC must not receive the wire field");
    fixture.native.reply(&native, json!({"success": true})).await;
    assert_eq!(fixture.peer.frame().await["id"], "owner-turn");
    fixture.peer.send(copy.clone()).await;
    assert_eq!(fixture.peer.frame().await["success"], false, "stock acknowledgement is not consumed input");

    fixture.native.send(json!({"type": "agent_start"})).await;
    assert_eq!(fixture.peer.frame().await["type"], "agent_start");
    fixture.native.send(json!({"type": "message_start",
        "message": {"role": "user", "content": [{"type": "text", "text": native["message"]}]}})).await;
    assert_eq!(fixture.peer.frame().await["type"], "message_start");

    // Another authenticated attachment consumes a genuine, different steer
    // in the same native run. Neither public ID can impersonate the first.
    let mut other = Fixture::connect(&fixture.owner).await;
    other.send(json!({"type": "negotiate_protocol", "id": "protocol", "protocolVersion": 2})).await;
    assert_eq!(other.frame().await["success"], true);
    other.send(json!({"type": "prompt", "id": "other-turn", "message": "Attach my second file", "streamingBehavior": "steer",
        "workerResult": {"sourceId": "discord:2:43:original", "path": "other.bin"}})).await;
    let steer = fixture.native.frame().await;
    fixture.native.reply(&steer, json!({"success": true})).await;
    assert_eq!(other.frame().await["id"], "other-turn");
    fixture.native.send(json!({"type": "message_start", "message": {"role": "user", "content": steer["message"]}})).await;
    assert_eq!(other.frame().await["type"], "message_start");
    assert_eq!(fixture.peer.frame().await["type"], "message_start");
    other.send(copy.clone()).await;
    assert_eq!(other.frame().await["success"], false);
    let mut impersonated = copy.clone();
    impersonated["requestId"] = json!("other-turn");
    other.send(impersonated.clone()).await;
    assert_eq!(other.frame().await["success"], false);
    fixture.peer.send(impersonated).await;
    assert_eq!(fixture.peer.frame().await["success"], false);
    expect_refusal(&mut other, json!({"type": "prompt", "id": "replay", "message": native["message"]})).await;

    fixture.native.send(json!({"type": "prompt_result", "id": native["id"], "status": "completed",
        "agentInvoked": true, "sessionSettled": true})).await;
    let observed = fixture.control.frame().await;
    assert_eq!(observed["type"], "observe");
    fixture.control.reply(&observed, json!({"success": true, "data": {"entryId": "terminal-copy-parent"}})).await;
    assert_eq!(fixture.peer.frame().await["id"], "owner-turn");
    assert_eq!(other.frame().await["id"], "owner-turn");

    let mut own_steer = copy.clone();
    own_steer["sourceId"] = json!("discord:2:43:original");
    own_steer["requestId"] = json!("other-turn");
    own_steer["toolCallId"] = json!("steered-result");
    own_steer["op"] = json!("reserve");
    other.send(own_steer.clone()).await;
    let private = fixture.control.frame().await;
    assert_eq!(private["requestToken"], steer["id"]);
    let mut identity = memory_control_identity();
    identity["copy"] = json!({});
    fixture.control.reply(&private, json!({"success": true, "data": identity})).await;
    assert_eq!(other.frame().await["success"], true);
    own_steer["op"] = json!("read");
    own_steer["offset"] = json!(1);
    expect_refusal(&mut other, own_steer).await;

    for exact in [false, true] {
        let mut command = copy.clone();
        if !exact { command["toolCallId"] = json!("invalid-native-identity"); }
        fixture.peer.send(command.clone()).await;
        let private = fixture.control.frame().await;
        assert_eq!(private["type"], copy["type"]);
        assert_eq!(private["sourceId"], copy["sourceId"]);
        assert_eq!(private["toolCallId"], command["toolCallId"]);
        assert_eq!(private["requestToken"], native["id"]);
        assert_ne!(private["requestToken"], steer["id"]);
        assert_eq!(private["runOrdinal"], 1);
        assert!(private.get("requestId").is_none() && private.get("path").is_none());
        let mut identity = memory_control_identity();
        if !exact {
            identity["sessionId"] = json!("replaced-worker-session");
        }
        let payload = json!({"name": "result.bin", "total": 8, "data": "AP5CCg=="});
        identity["copy"] = payload.clone();
        fixture.control.reply(&private, json!({"success": true, "data": identity})).await;
        let response = fixture.peer.frame().await;
        assert_eq!(response["success"], exact);
        if exact {
            assert_eq!(response["data"], payload);
        } else {
            assert!(response.get("data").is_none());
        }
    }
}

#[tokio::test]
async fn managed_lane_model_uses_the_private_fence_and_redacts_the_native_receipt() {
    for worker in [false, true] {
        let model_id = if worker {
            "org/coding"
        } else {
            "org/coding exact"
        };
        let mut fixture = Fixture::with_identity(ordinary_identity(worker)).await;
        let request = json!({
            "type": "set_lane_model", "id": "choice", "provider": "test/offline", "modelId": model_id,
        });
        fixture.peer.send(request.clone()).await;
        answer_idle_checks(&mut fixture, worker).await;
        let private = fixture.control.frame().await;
        assert_eq!(private["type"], request["type"]);
        assert_eq!(private["provider"], request["provider"]);
        assert_eq!(private["modelId"], request["modelId"]);
        fixture
            .peer
            .send(json!({"type": "prompt", "id": "racing", "message": "Do work"}))
            .await;
        let refusal = fixture.peer.frame().await;
        assert_eq!(refusal["type"], "response");
        assert_eq!(refusal["command"], "prompt");
        assert_eq!(refusal["id"], "racing");
        assert_eq!(refusal["success"], false);
        if worker {
            assert_eq!(refusal["workerDispatch"], "not_dispatched");
            assert_eq!(refusal["code"], "worker_admission_fenced");
        } else {
            assert_eq!(refusal["error"], "Host admission is fenced");
            assert!(refusal.get("workerDispatch").is_none());
        }
        fixture
            .control
            .reply(&private, json!({"success": true, "data": {
                "provider": "test/offline", "id": model_id, "headers": {"secret": "private"},
            }, "privateDiagnostic": "untrusted private data"}))
            .await;
        assert_eq!(
            fixture.peer.frame().await,
            json!({"type": "response", "command": "set_lane_model", "id": "choice", "success": true,
                "data": {"provider": "test/offline", "id": model_id}}),
        );
    }
}

#[tokio::test]
async fn managed_lane_model_preserves_a_late_native_busy_refusal() {
    let mut fixture = Fixture::with_identity(ordinary_identity(false)).await;
    fixture
        .peer
        .send(json!({
            "type": "set_lane_model", "id": "late", "provider": "test-offline", "modelId": "coding",
        }))
        .await;
    answer_idle_checks(&mut fixture, false).await;
    let request = fixture.control.frame().await;
    fixture
        .control
        .reply(&request, json!({"success": false, "error": "session_busy",
            "data": {"privateJournal": "/private/session.jsonl"}}))
        .await;
    let snapshot = fixture.control.frame().await;
    assert_eq!(snapshot["type"], "snapshot");
    fixture.control.reply(&snapshot, json!({"success": true, "data": {"mutationHeld": false}})).await;
    assert_eq!(
        fixture.peer.frame().await,
        json!({"type": "response", "command": "set_lane_model", "id": "late", "success": false,
            "code": "session_busy", "error": "Host is busy (session_busy)"}),
    );
    fixture.peer.send(json!({"type": "get_host_admission", "id": "admission"})).await;
    let response = fixture.peer.frame().await;
    assert_eq!(response["id"], "admission");
    assert_eq!(response["data"]["fenced"], false);
}

#[tokio::test]
async fn restricted_review_socket_cannot_use_the_ordinary_lane_model_endpoint() {
    let identity = OnceLock::from(Identity {
        session_id: "review-session".into(),
        session_file: "/review-session.jsonl".into(),
        generation: None,
        instance_key: None,
        worker_attempt: None,
        worker_checkout_proof: None,
        pr_review_only: true,
        journal_cursor: true,
        worker_memory: false,
    });
    let mut fixture = Fixture::with_identity(identity).await;
    fixture
        .peer
        .send(json!({
            "type": "set_lane_model", "id": "review", "provider": "test-offline", "modelId": "coding",
        }))
        .await;
    assert_eq!(
        fixture.peer.frame().await,
        json!({"type": "response", "command": "set_lane_model", "id": "review", "success": false,
            "code": "pr_review_rpc_forbidden", "error": "Command or arguments are not allowed on a static PR review Host"}),
    );
}

#[tokio::test]
async fn worker_ui_receipts_only_settle_the_exact_outstanding_native_question() {
    let mut fixture = Fixture::with_identity(worker_identity()).await;
    let question = json!({
        "type": "extension_ui_request",
        "id": "native-ask",
        "method": "ask",
        "questions": [{"id": "native-question", "options": [{"label": "Use A"}, {"label": "Use B"}]}],
    });
    fixture.native.send(question.clone()).await;
    assert_eq!(fixture.peer.frame().await, question);
    fixture
        .peer
        .send(json!({
            "type": "extension_ui_response", "id": "other-dialog", "cancelled": true,
        }))
        .await;
    for response in [
        json!({"confirmed": true}),
        json!({"cancelled": true, "confirmed": true}),
        json!({"answers": [{"id": "other-question", "selectedOptions": ["Use B"]}]}),
        json!({"answers": [{"id": "native-question", "selectedOptions": ["Not an option"]}]}),
        json!({"answers": [{"id": "native-question", "selectedOptions": [], "path": "/other"}]}),
    ] {
        let mut response = response;
        response["type"] = json!("extension_ui_response");
        response["id"] = json!("native-ask");
        expect_refusal(&mut fixture.peer, response).await;
    }
    let valid = json!({
        "type": "extension_ui_response", "id": "native-ask",
        "answers": [{"id": "native-question", "selectedOptions": ["Use B"]}],
    });
    fixture.peer.send(valid.clone()).await;
    fixture.peer.send(valid.clone()).await;
    assert_eq!(fixture.native.frame().await, valid);

    fixture
        .peer
        .send(json!({"type": "get_entries", "id": "inspect", "since": "leaf"}))
        .await;
    let native = fixture.native.frame().await;
    assert_eq!(native["type"], "get_entries");
    assert_eq!(native["since"], "leaf");
    fixture
        .native
        .reply(&native, json!({"success": true, "data": {"entries": []}}))
        .await;
    assert_eq!(fixture.peer.frame().await["id"], "inspect");
}

#[tokio::test]
async fn journal_projections_keep_stock_errors_and_peer_response_limits() {
    let mut fixture = Fixture::with_identity(worker_identity()).await;
    let stock_data = json!({"leafId": "retry", "entries": [
        {"id": "configured", "parentId": null, "type": "model_change", "model": "fixture/configured"},
        {"id": "tool", "parentId": "configured", "type": "message", "message": {
            "role": "toolResult", "stopReason": null, "content": "o".repeat(wire::MAX_FRAME_BYTES),
        }},
        {"id": "retry", "parentId": "tool", "type": "model_change", "model": "fixture/retry",
            "role": "fallback", "resolvedModelIsFallback": true},
        {"id": "off-branch", "type": "model_change", "role": null},
    ]});
    let projected = json!({"modelJournal": {"kind": "fallback", "after": "configured"}});
    let recovery = json!({"recoveryJournal": true});
    for fields in [json!({}), projected.clone(), recovery.clone()] {
        let mut query = fields;
        query["type"] = json!("get_entries");
        query["id"] = json!("query");
        fixture.peer.send(query).await;
        let request = fixture.native.frame().await;
        assert_eq!(request, json!({"type": "get_entries", "id": request["id"]}));
        wire::write_frame(&mut fixture.native.output, &json!({
            "type": "response", "command": "get_entries", "id": request["id"],
            "success": true, "data": stock_data,
        }), 2).await.unwrap();
        assert_eq!(fixture.peer.frame().await, json!({"type": "response", "command": "get_entries",
            "id": "query", "success": false, "error": "RPC response exceeded the transport limit"}));
    }

    fixture.peer.send(json!({"type": "negotiate_protocol", "id": "v2", "protocolVersion": 2})).await;
    assert_eq!(fixture.peer.frame().await["success"], true);
    for (kind, stock, expected_data) in [
        ("projected", json!({"success": true, "data": stock_data}), Some(json!({"modelJournal": {
            "leaf": "retry", "changes": [
                {"id": "retry", "model": "fixture/retry", "role": "fallback", "resolvedModelIsFallback": true},
                {"id": "configured", "model": "fixture/configured"},
            ],
        }}))),
        ("invalid-history", {
            let mut invalid = stock_data.clone();
            invalid["entries"][0]["resolvedModelIsFallback"] = Value::Null;
            json!({"success": true, "data": invalid})
        }, Some(json!({"modelJournal": null}))),
        ("native-error", json!({"success": false, "error": "stock refusal", "code": "fixture"}), None),
    ] {
        fixture.peer.send(json!({"type": "get_entries", "id": kind, "modelJournal": projected["modelJournal"]})).await;
        let request = fixture.native.frame().await;
        assert_eq!(request, json!({"type": "get_entries", "id": request["id"]}));
        let mut reply = stock;
        reply["type"] = json!("response");
        reply["command"] = json!("get_entries");
        reply["id"] = request["id"].clone();
        wire::write_frame(&mut fixture.native.output, &reply, 2).await.unwrap();
        reply["id"] = json!(kind);
        if let Some(data) = expected_data {
            reply["data"] = data;
        }
        assert_eq!(fixture.peer.frame().await, reply);
    }

    for (stock, expected) in [
        (json!({"success": true, "data": stock_data}), json!({"success": true, "data": {
            "leafId": "retry", "entries": [
                {"id": "configured", "type": "model_change"},
                {"id": "tool", "type": "message", "message": {"role": "toolResult", "stopReason": null}},
                {"id": "retry", "type": "model_change"},
                {"id": "off-branch", "type": "model_change"},
            ],
        }})),
        (json!({"success": true, "data": {"entries": {"malformed": true}}}),
            json!({"success": true, "data": {"entries": {"malformed": true}}})),
        (json!({"success": false, "code": "fixture", "error": "stock refusal"}),
            json!({"success": false, "code": "fixture", "error": "stock refusal"})),
    ] {
        fixture.peer.send(json!({"type": "get_entries", "id": "recovery", "recoveryJournal": true})).await;
        let request = fixture.native.frame().await;
        assert_eq!(request, json!({"type": "get_entries", "id": request["id"]}));
        let mut reply = stock;
        reply["type"] = json!("response");
        reply["command"] = json!("get_entries");
        reply["id"] = request["id"].clone();
        wire::write_frame(&mut fixture.native.output, &reply, 2).await.unwrap();
        let mut reply = expected;
        reply["type"] = json!("response");
        reply["command"] = json!("get_entries");
        reply["id"] = json!("recovery");
        assert_eq!(fixture.peer.frame().await, reply);
    }

    fixture.peer.send(json!({"type": "get_entries", "id": "mixed", "since": "tool", "modelJournal": projected["modelJournal"]})).await;
    assert_eq!(fixture.peer.frame().await["code"], "worker_rpc_forbidden");
    for query in [
        json!({"recoveryJournal": false}),
        json!({"recoveryJournal": {"from": null}}),
        json!({"recoveryJournal": {"from": "tool", "since": true}}),
        json!({"recoveryJournal": true, "since": "tool"}),
        json!({"recoveryJournal": true, "modelJournal": {"kind": "default"}}),
    ] {
        let mut query = query;
        query["type"] = json!("get_entries");
        query["id"] = json!("forbidden");
        fixture.peer.send(query).await;
        assert_eq!(fixture.peer.frame().await["code"], "worker_rpc_forbidden");
    }
    fixture.peer.send(json!({"type": "get_entries", "id": "ordinary", "since": "tool"})).await;
    let request = fixture.native.frame().await;
    assert_eq!(request, json!({"type": "get_entries", "id": request["id"], "since": "tool"}));
    let sliced = json!({"leafId": "retry", "entries": [stock_data["entries"][2]]});
    fixture.native.reply(&request, json!({"success": true, "data": sliced})).await;
    assert_eq!(fixture.peer.frame().await["data"], sliced);
}

#[tokio::test]
async fn journal_projections_cannot_cross_a_failed_observation() {
    for mut query in [json!({"modelJournal": {"kind": "default"}}), json!({"recoveryJournal": true})] {
        let mut fixture = Fixture::with_identity(worker_identity()).await;
        fixture.owner.native_event(json!({"type": "prompt_result", "id": "turn", "status": "completed"})).await.unwrap();
        let observation = fixture.control.frame().await;
        assert_eq!(observation["type"], "observe");
        query["type"] = json!("get_entries");
        query["id"] = json!("query");
        fixture.admit(query);
        fixture.control.reply(&observation, json!({"success": false, "error": "fixture observation failed"})).await;
        assert_eq!(fixture.peer.frame().await, json!({"type": "response", "command": "get_entries",
            "id": "query", "success": false, "error": "Durable native observations are unavailable"}));
        // The failed observation fences peers; use a marker on the owner's
        // stock channel to witness that the evidence read did not reach stdin.
        fixture.owner.native.send(json!({"type": "sentinel"})).unwrap();
        assert_eq!(fixture.native.frame().await["type"], "sentinel");
    }
}

#[tokio::test]
async fn local_peer_retains_stock_command_dispatch() {
    let mut fixture = Fixture::new().await;
    fixture
        .peer
        .send(json!({"type": "set_event_filter", "id": "local", "events": []}))
        .await;
    let native = fixture.native.frame().await;
    assert_eq!(native["type"], "set_event_filter");
    assert_eq!(native["events"], json!([]));
    fixture
        .native
        .reply(&native, json!({"success": true}))
        .await;
    assert_eq!(fixture.peer.frame().await["success"], true);
}
