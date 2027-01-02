use super::*;
use super::super::lifecycle::exit;
use crate::worker_checkout::{DirectoryGitProof, GitCheckoutProof};
use std::{os::unix::{fs::PermissionsExt, process::ExitStatusExt}, process::{ExitCode, ExitStatus}};
use tokio::fs;

fn worker_identity() -> OnceLock<Identity> {
    ordinary_identity(true)
}

fn ordinary_identity(worker: bool) -> OnceLock<Identity> {
    OnceLock::from(Identity {
        session_id: "worker-session".into(),
        session_file: "/worker-session.jsonl".into(),
        native_activation_id: "activation".into(),
        generation: None,
        instance_key: None,
        worker_attempt: worker.then(|| "worker-attempt".into()),
        worker_checkout_proof: None,
        pr_review_only: false,
        journal_cursor: true,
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
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap();
        let mut fixture = Fixture::with_helper(identity, Some(Helper {
            bun: OsString::from("bun"),
            script: root.join("src/host-sdk-helper.ts"),
            manifest: directory.join("unused-manifest"),
            cwd: directory.clone(),
        })).await;
        let start = fixture.owner.identity.get().unwrap();
        let terminal = json!({
            "type": "prompt_result", "id": "ordinary-turn", "status": "completed",
            "agentInvoked": true, "sessionSettled": true,
        });
        fixture.native.send(json!({"type": "agent_start"})).await;
        assert_eq!(fixture.peer.frame().await["type"], "agent_start");
        fixture.native.send(terminal.clone()).await;
        assert_eq!(fixture.peer.frame().await, terminal);

        let mut journal_entries = vec![
            json!({"type": "session", "id": start.session_id}),
            json!({"type": "custom", "id": "activation", "customType": "session_activation"}),
        ];
        if flushed {
            journal_entries.push(json!({
                "type": "message", "id": "terminal", "parentId": "activation",
                "message": {"role": "assistant", "content": [], "stopReason": "stop"}
            }));
        }
        let transcript = journal_entries.iter().map(|entry| format!("{entry}\n")).collect::<String>();
        fs::write(&journal, &transcript).await.unwrap();
        fixture.owner.fence_shutdown(&json!({"shutdown": true,
            "sessionId": start.session_id, "sessionFile": start.session_file,
            "journalCheckpoint": {"activationId": "activation", "leafId": "terminal"},
        })).unwrap();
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

#[tokio::test]
async fn reaped_head_with_lost_events_stays_held_until_its_exact_operator_release() {
    for (persisted, releasable) in [(true, true), (false, false)] {
        let directory = std::env::temp_dir().join(format!("omp-owner-held-{}", new_id()));
        fs::create_dir(&directory).await.unwrap();
        let socket_path = directory.join("main.sock");
        let verifier = directory.join("verifier");
        fs::write(&verifier, format!(
            "#!/bin/sh\ncat >/dev/null\necho '{{\"persisted\":{persisted},\"observationsFlushed\":false}}'\n",
        )).await.unwrap();
        fs::set_permissions(&verifier, std::fs::Permissions::from_mode(0o700)).await.unwrap();
        let mut fixture = Fixture::with_helper(ordinary_identity(false), Some(Helper {
            bun: verifier.clone().into_os_string(),
            script: verifier,
            manifest: directory.join("unused-manifest"),
            cwd: directory.clone(),
        })).await;
        fixture.native.output.write_all(b"{\"type\":\"private event\n").await.unwrap();
        fixture.native.output.shutdown().await.unwrap();
        let drain = std::mem::replace(&mut fixture.native_drain, tokio::spawn(async { Ok(()) }));
        let owner = Arc::clone(&fixture.owner);
        owner.state().unwrap().child_exited = true;
        let receipt_path = directory.join("main.sock.exit.json");
        let exited = tokio::spawn(async move {
            exit(&owner, ExitStatus::from_raw(0), drain, &socket_path).await.unwrap()
        });
        timeout(Duration::from_secs(20), async {
            while fs::metadata(&receipt_path).await.is_err()
                || releasable && fixture.owner.state().unwrap().reaped_release.is_none()
            {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        }).await.expect("the reaped Host did not publish its exit receipt");
        let receipt: Value = serde_json::from_slice(&fs::read(&receipt_path).await.unwrap()).unwrap();
        assert_eq!(receipt["persisted"], persisted);
        assert_eq!(receipt["observationsFlushed"], false);

        let exact = json!({"type": "shutdown_host", "reapedPid": 1,
            "ownerPid": std::process::id(), "sessionId": "worker-session"});
        for (field, value) in [("reapedPid", json!(2)), ("ownerPid", json!(1)), ("sessionId", json!("other"))] {
            let mut other = exact.clone();
            other["id"] = json!(field);
            other[field] = value;
            fixture.peer.send(other).await;
            assert_eq!(fixture.peer.frame().await["success"], false);
        }
        fixture.peer.send(json!({"type": "prompt", "id": "work", "message": "test"})).await;
        assert_eq!(fixture.peer.frame().await["error"], "Host admission is fenced");
        assert!(!exited.is_finished());

        let mut exact = exact;
        exact["id"] = json!("release");
        fixture.peer.send(exact).await;
        if releasable {
            let code = timeout(Duration::from_secs(5), exited).await.expect("released Host stayed held").unwrap();
            assert_eq!(code, Termination::Return(ExitCode::FAILURE));
        } else {
            assert_eq!(fixture.peer.frame().await["success"], false);
            assert!(!exited.is_finished());
            exited.abort();
        }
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
                "nativeActivationId": owned.native_activation_id,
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
                "nativeActivationId": owned.native_activation_id,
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
    let mut data = worker_control_identity();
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

fn worker_control_identity() -> Value {
    json!({
        "sessionId": "worker-session", "sessionFile": "/worker-session.jsonl",
        "hostPid": 1, "workerAttempt": "worker-attempt", "nativeActivationId": "activation",
    })
}

#[tokio::test]
async fn busy_state_tracks_stock_user_pause_across_a_pending_command() {
    let mut fixture = Fixture::with_identity(ordinary_identity(false)).await;
    let mut owned = worker_control_identity();
    owned.as_object_mut().unwrap().remove("workerAttempt");
    owned["hasOwnedRunningWork"] = json!(false);
    let session = json!({"sessionId": "worker-session", "sessionFile": "/worker-session.jsonl"});
    for (id, paused) in [("idle", true), ("busy", true), ("resumed", false), ("paused", true)] {
        if id == "busy" {
            fixture.admit(json!({"type": "prompt", "id": "pending", "message": "test"}));
            assert_eq!(fixture.native.frame().await["type"], "prompt");
        } else if id != "idle" {
            let event = json!({"type": "paused_changed", "paused": paused});
            fixture.native.send(event.clone()).await;
            assert_eq!(fixture.peer.frame().await, event);
        }
        fixture.admit(json!({"type": "get_state", "id": id}));
        let mut data = session.clone();
        let wire = if id == "idle" {
            data["paused"] = json!(paused);
            &mut fixture.native
        } else {
            &mut fixture.control
        };
        let request = wire.frame().await;
        assert_eq!(request["type"], "get_state");
        wire.reply(&request, json!({"success": true, "data": data})).await;
        let snapshot = fixture.control.frame().await;
        fixture.control.reply(&snapshot, json!({"success": true, "data": owned})).await;
        let response = fixture.peer.frame().await;
        assert_eq!(response["id"], id);
        assert_eq!(response["data"]["paused"], paused);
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
async fn journal_reads_and_real_results_do_not_require_a_second_writer() {
    let mut fixture = Fixture::with_identity(worker_identity()).await;
    let terminal = json!({"type": "prompt_result", "id": "turn", "status": "completed"});
    fixture.owner.native_event(terminal.clone()).unwrap();
    assert_eq!(fixture.peer.frame().await, terminal);
    fixture.admit(json!({"type": "get_entries", "id": "query"}));
    let request = fixture.native.frame().await;
    assert_eq!(request["type"], "get_entries");
    fixture.native.reply(&request, json!({"success": true, "data": {"leafId": null, "entries": []}})).await;
    assert_eq!(fixture.peer.frame().await, json!({"type": "response", "command": "get_entries",
        "id": "query", "success": true, "data": {"leafId": null, "entries": []}}));
    fixture.owner.control().unwrap().send(json!({"type": "marker"})).unwrap();
    assert_eq!(fixture.control.frame().await["type"], "marker");
}
