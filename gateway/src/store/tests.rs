use std::{fs, path::PathBuf};

use anyhow::{Context, Result};
use rusqlite::{Connection, params};
use serde_json::{Value, json};
use uuid::Uuid;

use super::{GatewayReceipt, HEAD_ROTATION, HEAD_SESSION_FILE, HibernationChange, Store, answer_digest};

mod recovery;

struct StateDir(PathBuf);

impl StateDir {
    fn new() -> Result<Self> {
        let path = std::env::temp_dir().join(format!("gateway-store-{}", Uuid::new_v4()));
        fs::create_dir(&path)?;
        Ok(Self(path))
    }
}

impl Drop for StateDir {
    fn drop(&mut self) {
        if let Err(error) = fs::remove_dir_all(&self.0) {
            eprintln!("Could not remove Gateway store test directory: {error}");
        }
    }
}

#[test]
fn repair_observes_head_holds_without_exposing_their_contents() -> Result<()> {
    let root = StateDir::new()?;
    let store = Store::open(&root.0)?;
    assert!(store.repair_queue_observation().is_err(), "missing tables are not evidence of an empty queue");
    store.db()?.execute_batch("
        CREATE TABLE inputs(target, state, data);
        INSERT INTO inputs VALUES ('main','submitted','private request'), ('main','pending','private queue'),
            ('main','uncertain','private hold'), ('lane','submitted','unrelated'), ('main','done','old');
        CREATE TABLE approvals(target, state, data);
        INSERT INTO approvals VALUES ('main','pending','private approval'), ('lane','pending','unrelated');
        CREATE TABLE outputs(state, text);
        INSERT INTO outputs VALUES ('uncertain','private delivery'), ('sent','old');")?;
    assert_eq!(store.repair_queue_observation()?, json!({"headPending":1,"headSubmitted":1,
        "headUncertain":1,"headPendingApprovals":1,"uncertainOutputs":1}));
    Ok(())
}

#[tokio::test]
async fn repair_claims_only_the_current_boot_without_promoting_diagnostic_receipts() -> Result<()> {
    let root = StateDir::new()?;
    let route = json!({"platform":"discord","accountId":"71","authorityId":"42",
        "guildId":null,"channelId":"99","threadId":null});
    let repair = json!({"kind":"message","input":{
        "id":"discord:71:100:original","messageId":"100","route":route,
        "receivedAt":1,"text":"/repair","attachments":[]
    }});
    let mut ordinary = repair.clone();
    ordinary["input"]["id"] = json!("discord:71:101:original");
    ordinary["input"]["messageId"] = json!("101");
    ordinary["input"]["text"] = json!("ordinary question");
    let mut abandoned = repair.clone();
    abandoned["input"]["id"] = json!("discord:71:102:original");
    abandoned["input"]["messageId"] = json!("102");
    abandoned["input"]["text"] = json!("/repair close");
    let mut legacy = repair.clone();
    legacy["input"]["id"] = json!("discord:71:103:original");
    legacy["input"]["messageId"] = json!("103");
    {
        let store = Store::open(&root.0)?;
        // Exact pre-upgrade diagnostic disposition, still pending its old runner.
        store.db()?.execute(
            "INSERT INTO gateway_events(identity,data,received_at,delivered_at,delivery_error)
             VALUES ('message:discord:71:103:original',?,1,1,'gateway-repair')",
            [legacy.to_string()],
        )?;
        assert!(store.claim_repair()?.is_none());
        assert!(store.admit_repair(&repair)?);
        tokio::select! {
            biased;
            () = store.repair_notified() => (),
            () = store.ingress_changed() => panic!("repair woke HEAD intake"),
            () = std::future::ready(()) => panic!("repair notification was lost"),
        }
        tokio::select! {
            biased;
            () = store.ingress_changed() => panic!("repair also woke HEAD intake"),
            () = std::future::ready(()) => (),
        }
        assert!(!store.admit(&repair)?);
        assert_eq!(store.claim_repair()?, Some(repair["input"].clone()));
        assert!(store.claim_repair()?.is_none());
        assert!(store.admit_repair(&abandoned)?);
        assert!(store.next(None)?.is_none());
        assert!(!store.has_wake_input()?);
    }
    let store = Store::open(&root.0)?;
    for old in [&repair, &abandoned, &legacy] {
        assert!(!store.admit_repair(old)?);
    }
    assert!(store.claim_repair()?.is_none());
    assert_eq!(store.ordered_history(&route, None, vec![
        repair["input"].clone(), abandoned["input"].clone(), legacy["input"].clone(), ordinary["input"].clone(),
    ])?, vec![ordinary["input"].clone()]);
    let mut fresh = repair;
    fresh["input"]["id"] = json!("discord:71:104:original");
    fresh["input"]["messageId"] = json!("104");
    assert!(store.admit_repair(&fresh)?);
    assert_eq!(store.claim_repair()?, Some(fresh["input"].clone()));
    assert!(store.admit(&ordinary)?);
    assert_eq!(store.next(None)?.context("ordinary receipt")?.event, ordinary);
    Ok(())
}

#[test]
fn slack_repair_keeps_the_first_legacy_receipt_and_rejects_payload_conflicts() -> Result<()> {
    let root = StateDir::new()?;
    let store = Store::open(&root.0)?;
    let first = json!({"kind":"message","input":{
        "id":"slack:TLOCAL:UBOT:CALLOWED:1000.000001:original", "messageId":"1000.000001",
        "route":{"platform":"slack","accountId":"TLOCAL:UBOT","authorityId":"UOWNER",
            "guildId":"TLOCAL","channelId":"CALLOWED","threadId":null},
        "text":"!repair","receivedAt":1_000_000.001,"attachments":[]
    }});
    assert!(store.admit(&first)?);
    let mut repair = first.clone();
    repair["input"]["text"] = json!("/repair");
    repair["input"]["slackOriginalText"] = json!("!repair");
    assert!(!store.admit_slack_message(&repair, Some(&first["input"]), true, true)?);
    assert_eq!(store.next(None)?.context("original Slack receipt")?.event, first);
    assert!(store.claim_repair()?.is_none());
    repair["input"]["route"]["threadId"] = json!("999.000001");
    let mut conflicting_old = first["input"].clone();
    conflicting_old["route"]["threadId"] = json!("999.000001");
    assert!(store.admit_slack_message(&repair, Some(&conflicting_old), true, true).is_err());
    Ok(())
}

#[test]
fn slack_message_compatibility_rejects_other_platforms_and_nonphysical_ids() -> Result<()> {
    let root = StateDir::new()?;
    let store = Store::open(&root.0)?;
    for (platform, id, message_id, invocation_id) in [
        ("discord", "slack:TLOCAL:UBOT:CALLOWED:1000.000001:original", json!("1000.000001"), None),
        ("slack", "slack:TLOCAL:UBOT:COTHER:1000.000001:original", json!("1000.000001"), None),
        ("slack", "slack:TLOCAL:UBOT:CALLOWED:invocation:abc", Value::Null, Some("abc")),
    ] {
        let mut legacy = json!({"kind":"message","input":{
            "id":id, "messageId":message_id, "text":"!usage-reset",
            "receivedAt":1_000_000.001, "attachments":[],
            "route":{"platform":platform,"accountId":"TLOCAL:UBOT","authorityId":"UOWNER",
                "guildId":"TLOCAL","channelId":"CALLOWED","threadId":null}
        }});
        if let Some(invocation) = invocation_id {
            legacy["input"]["invocationId"] = json!(invocation);
        }
        assert!(store.admit(&legacy)?);
        let mut replay = legacy.clone();
        replay["input"]["text"] = json!("/usage-reset");
        assert!(store.admit_slack_message(&replay, Some(&legacy["input"]), true, false).is_err(), "accepted {platform} {id}");
    }
    Ok(())
}

#[test]
fn rotation_keeps_later_input_durable_without_redelivering_preceding_input() -> Result<()> {
    let root = StateDir::new()?;
    let route = json!({"platform":"telegram","accountId":"bot","authorityId":"owner",
        "guildId":null,"channelId":"chat","threadId":null,"topicId":"original"});
    let answer = |id| json!({"kind":"answer","approvalId":id,"route":route,"response":{"confirmed":true}});
    let stopping = json!({"stage":"stopping"}).to_string();
    {
        let store = Store::open(&root.0)?;
        assert!(store.admit(&answer("old"))?);
        assert!(!store.begin_rotation(None, None, &stopping)?);
        let event = store.next(None)?.context("Prior event not delivered")?;
        store.receipt(event.sequence, GatewayReceipt::Accepted)?;
        assert!(store.begin_rotation(None, None, &stopping)?);
        assert!(store.admit(&answer("during-rotation"))?);
        assert!(store.next(None)?.is_none());
    }
    let store = Store::open(&root.0)?;
    assert_eq!(store.pending()?, 1);
    assert!(store.next(None)?.is_none());
    store.finish_rotation(
        &json!({"sessionId":"new"}),
        &json!({"stage":"complete","original":{"sessionId":"old"},
            "attestation":{"selection":{"modelSettings":{}}}}).to_string(),
    )?;
    let event = store.next(None)?.context("Durable rotation input was lost")?;
    assert_eq!(event.event["approvalId"], "during-rotation");
    store.receipt(event.sequence, GatewayReceipt::Accepted)?;
    assert!(store.next(None)?.is_none());
    Ok(())
}

#[test]
fn rotation_shutdown_authority_is_refused_after_an_operator_lifecycle_fence() -> Result<()> {
    let root = StateDir::new()?;
    let store = Store::open(&root.0)?;
    let stopping = json!({"stage":"stopping"}).to_string();
    store.set_meta("gateway:operator-stop", "explicit-stop")?;
    assert!(!store.begin_rotation(None, None, &stopping)?);
    store.set_meta("head:restart-fence", "{}")?;
    assert!(!store.begin_rotation(None, Some("explicit-stop"), &stopping)?);
    assert!(store.get_meta(super::HEAD_ROTATION)?.is_none());
    Ok(())
}

#[test]
fn hibernation_allows_only_a_current_fresh_exact_repair_receipt() -> Result<()> {
    let root = StateDir::new()?;
    let mut input = json!({"id":"opened-here","receivedAt":super::now()?,"text":"/repair",
        "route":{"platform":"slack","accountId":"TLOCAL:UBOT","authorityId":"UOWNER",
            "guildId":"TLOCAL","channelId":"CALLOWED","threadId":"1000.000001","topicId":"work"}});
    let event = |input: &Value| json!({"kind":"message","input":input});
    let output = |input: &Value| json!({"id":"repair:receipt","sourceId":input["id"],
        "route":input["route"],"text":"Verified diagnostic"});
    {
        let store = Store::open(&root.0)?;
        let mut ordinary = input.clone();
        ordinary["id"] = json!("ordinary");
        assert!(store.admit(&event(&ordinary))?);
        assert!(store.admit_repair(&event(&input))?);
        store.set_meta(HEAD_ROTATION, r#"{"mode":"hibernate","stage":"stopping"}"#)?;
        assert!(store.begin_repair_effect("ordinary", &ordinary, &output(&ordinary)).is_err());
        assert!(store.begin_repair_effect("unclaimed", &input, &output(&input)).is_err());
        assert_eq!(store.claim_repair()?, Some(input.clone()));
        for stage in ["stopping", "sleeping", "launching"] {
            store.set_meta(HEAD_ROTATION, &json!({"mode":"hibernate","stage":stage}).to_string())?;
            let mut wrong_route = input.clone();
            wrong_route["route"]["threadId"] = json!("1000.000002");
            assert!(store.begin_repair_effect("wrong-source-route", &wrong_route, &output(&wrong_route)).is_err());
            assert!(store.begin_repair_effect("wrong-output-route", &input, &output(&wrong_route)).is_err());
            let mut other_topic = output(&input);
            other_topic["route"]["topicId"] = json!("different-topic");
            assert!(store.begin_repair_effect("wrong-output-topic", &input, &other_topic).is_err());
            let head = store.begin_effect("head-send", "send", &[output(&input)]);
            assert!(head.is_err_and(|error| error.to_string().contains("HEAD is not awake")));
            store.begin_repair_effect(stage, &input, &output(&input))?;
            assert!(store.begin_repair_effect(stage, &input, &output(&input)).is_err(), "no replay of an attempted receipt");
            store.finish_effect(stage, &json!({"ok":true,"value":"2000.000001"}))?;
            assert!(store.begin_repair_effect(stage, &input, &output(&input)).is_err(), "no reuse of a completed receipt");
        }
        let mut stale = input.clone();
        stale["id"] = json!("stale-on-arrival");
        stale["receivedAt"] = json!(super::now()? - 301_000);
        assert!(store.admit_repair(&event(&stale))?);
        assert_eq!(store.claim_repair()?, Some(stale.clone()));
        assert!(store.begin_repair_effect("stale", &stale, &output(&stale)).is_err());
        let mut queued_close = stale;
        queued_close["id"] = json!("queued-close");
        queued_close["text"] = json!("/repair close");
        let arrival = queued_close["receivedAt"].as_i64().unwrap();
        store.db()?.execute(
            "INSERT INTO gateway_events(identity,data,received_at,delivered_at,delivery_error)
             VALUES ('message:queued-close',?1,?2,?2,?3)",
            params![event(&queued_close).to_string(), arrival, format!("gateway-repair:{}", store.repair_epoch())],
        )?;
        assert_eq!(store.claim_repair()?, Some(queued_close.clone()));
        store.begin_repair_effect("queued-close", &queued_close, &output(&queued_close))?;
        store.finish_effect("queued-close", &json!({"ok":true,"value":"2000.000002"}))?;
        let long_ago = super::now()? - 700_000;
        input["id"] = json!("expired-claim");
        input["receivedAt"] = json!(long_ago);
        store.db()?.execute(
            "INSERT INTO gateway_events(identity,data,received_at,delivered_at,delivery_error,attempted_at)
             VALUES ('message:expired-claim',?1,?2,?2,?3,?2)",
            params![event(&input).to_string(), long_ago, format!("gateway-repair:{}", store.repair_epoch())],
        )?;
        assert!(store.begin_repair_effect("expired", &input, &output(&input)).is_err());
    }
    let store = Store::open(&root.0)?;
    let saved: String = store.db()?.query_row("SELECT data FROM gateway_events WHERE identity='message:opened-here'", [], |row| row.get(0))?;
    let prior: Value = serde_json::from_str(&saved)?;
    assert!(store.begin_repair_effect("prior-boot", &prior["input"], &output(&prior["input"])).is_err());
    let receipts: u64 = store.db()?.query_row("SELECT COUNT(*) FROM gateway_effects WHERE operation='repair-report' AND state='complete'", [], |row| row.get(0))?;
    assert_eq!(receipts, 4);
    Ok(())
}

#[test]
fn hibernation_preserves_same_session_and_holds_later_ingress_in_order_across_reopen() -> Result<()> {
    let root = StateDir::new()?;
    let journal = "/saved/sessions/main/rotated/current/session.jsonl";
    let original = json!({"sessionId":"same","sessionFile":journal,"pid":101,"ownerPid":102,"dev":1,"ino":1});
    let settings = json!({"modelRoles":{"default":"provider/model"},"defaultThinkingLevel":"high"});
    let mut plan = json!({"id":"sleep","mode":"hibernate","stage":"stopping","original":original,
        "sessionFile":journal,"stopBoundary":null,"replacementSessionId":null,"replacementOwnerPid":null,
        "attestation":{"generation":3,"selection":{"modelSettings":settings}}});
    let stopping = plan.to_string();
    {
        let store = Store::open(&root.0)?;
        store.set_meta(HEAD_SESSION_FILE, journal)?;
        store.set_meta("main:sessionId", "same")?;
        store.set_meta("main:generation", "3")?;
        store.set_meta("head:model-settings:same", r#"{"settings":{},"clearedRoles":["advisor"]}"#)?;
        store.set_meta("gateway:head", &original.to_string())?;
        store.begin_effect("group-reply", "sendGroup", &[])?;
        assert!(!store.begin_rotation(None, None, &stopping)?);
        store.finish_effect("group-reply", &json!({"ok":true}))?;
        assert!(store.begin_rotation(None, None, &stopping)?);
        assert!(store.begin_effect("late-send", "send", &[]).is_err());
        assert!(store.admit(&json!({"kind":"reconnect"}))?);
        assert!(!store.has_wake_input()?);
        for id in ["first", "second"] {
            assert!(store.admit(&json!({"kind":"message","input":{"id":id}}))?);
        }
        assert!(store.has_wake_input()?);
        assert!(store.next(None)?.is_none());
        plan["stage"] = json!("sleeping");
        store.commit_hibernation(&stopping, &plan.to_string(), HibernationChange::Park)?;
    }
    let store = Store::open(&root.0)?;
    let sleeping = plan.to_string();
    assert_eq!(store.get_meta("gateway:head")?.as_deref(), Some("null"));
    assert_eq!(store.get_meta(HEAD_SESSION_FILE)?.as_deref(), Some(journal));
    assert_eq!(store.get_meta("main:sessionId")?.as_deref(), Some("same"));
    assert_eq!(store.get_meta("main:generation")?.as_deref(), Some("3"));
    let saved: serde_json::Value = serde_json::from_str(
        &store.get_meta("head:model-settings:same")?.context("Missing preserved HEAD selection")?,
    )?;
    assert_eq!(saved, json!({"settings":settings,"clearedRoles":["advisor"]}));
    assert!(store.next(None)?.is_none());
    plan["stage"] = json!("launching");
    plan["replacementSessionId"] = json!("same");
    let launching = plan.to_string();
    store.commit_hibernation(&sleeping, &launching, HibernationChange::ReserveWake)?;
    assert!(store.commit_hibernation(&sleeping, &launching, HibernationChange::ReserveWake).is_err());
    plan["replacementOwnerPid"] = json!(202);
    let owned = plan.to_string();
    store.commit_hibernation(&launching, &owned, HibernationChange::RecordOwner)?;
    assert!(store.next(None)?.is_none());

    let mut awake = original;
    awake["pid"] = json!(201);
    awake["ownerPid"] = json!(202);
    plan["stage"] = json!("complete");
    let complete = plan.to_string();
    let mut wrong = awake.clone();
    wrong["sessionId"] = json!("other");
    assert!(store.commit_hibernation(&owned, &complete, HibernationChange::Publish(&wrong)).is_err());
    store.set_meta("gateway:operator-stop", "stop")?;
    assert!(store.commit_hibernation(&owned, &complete, HibernationChange::Publish(&awake)).is_err());
    assert_eq!(store.get_meta(HEAD_ROTATION)?.as_deref(), Some(owned.as_str()));
    assert!(store.next(None)?.is_none());

    // The unchanged stop boundary is the successful publication control.
    store.db()?.execute("DELETE FROM metadata WHERE key='gateway:operator-stop'", [])?;
    store.commit_hibernation(&owned, &complete, HibernationChange::Publish(&awake))?;
    let reconnect = store.next(None)?.context("Original transport notice missing")?;
    assert_eq!(reconnect.event["kind"], "reconnect");
    store.receipt(reconnect.sequence, GatewayReceipt::Accepted)?;
    for id in ["first", "second"] {
        let frame = store.next(None)?.context("Durably buffered input missing")?;
        assert_eq!(frame.event["input"]["id"], id);
        store.receipt(frame.sequence, GatewayReceipt::Accepted)?;
    }
    assert!(store.next(None)?.is_none());
    assert_eq!(store.get_meta("main:generation")?.as_deref(), Some("3"));
    Ok(())
}

#[test]
fn operator_stop_retires_only_the_exact_parked_hibernation() -> Result<()> {
    let root = StateDir::new()?;
    let store = Store::open(&root.0)?;
    let journal = "/saved/sessions/main/rotated/current/session.jsonl";
    let original = json!({"sessionId":"same","sessionFile":journal,"pid":101,"ownerPid":102});
    let mut plan = json!({"id":"sleep","mode":"hibernate","stage":"stopping","original":original,
        "sessionFile":journal,"stopBoundary":null,"resumeProfileHash":"old-profile",
        "attestation":{"generation":3,"selection":{"modelSettings":{"modelRoles":{"default":"provider/model"}}}}});
    store.set_meta(HEAD_SESSION_FILE, journal)?;
    store.set_meta("main:sessionId", "same")?;
    store.set_meta("main:generation", "3")?;
    store.set_meta("gateway:head", &original.to_string())?;
    let stopping = plan.to_string();
    assert!(store.begin_rotation(None, None, &stopping)?);

    plan["stage"] = json!("sleeping");
    // A failed spawn must restore the exact checkpoint bytes, not a
    // reserialized approximation or a checkpoint at the new stop fence.
    let sleeping = serde_json::to_string_pretty(&plan)?;
    store.commit_hibernation(&stopping, &sleeping, HibernationChange::Park)?;
    let mut wake = plan.clone();
    wake["stage"] = json!("launching");
    wake["configHash"] = json!("wake-config");
    wake["replacementSessionId"] = json!("same");
    let reserved = wake.to_string();
    store.commit_hibernation(&sleeping, &reserved, HibernationChange::ReserveWake)?;
    store.set_meta("gateway:operator-stop", "current-stop")?;
    let mut incorrectly_rebased = plan.clone();
    incorrectly_rebased["stopBoundary"] = json!("current-stop");
    assert!(store.commit_hibernation(&reserved, &incorrectly_rebased.to_string(),
        HibernationChange::ReleaseUnspawnedWake).is_err());
    store.commit_hibernation(&reserved, &sleeping, HibernationChange::ReleaseUnspawnedWake)?;
    assert_eq!(store.get_meta(HEAD_ROTATION)?.as_deref(), Some(sleeping.as_str()));
    assert!(store.commit_hibernation(&sleeping, &wake.to_string(), HibernationChange::ReserveWake).is_err());
    wake["stopBoundary"] = json!("current-stop");
    assert!(store.commit_hibernation(&sleeping, &wake.to_string(), HibernationChange::ReserveWake).is_err());

    let settings = store.get_meta("head:model-settings:same")?.context("Missing parked HEAD settings")?;
    plan["stage"] = json!("complete");
    plan["resumeProfileHash"] = json!(null);
    plan["stopBoundary"] = json!("stale-stop");
    assert!(store.commit_hibernation(&sleeping, &plan.to_string(), HibernationChange::OperatorStopped).is_err());
    plan["stopBoundary"] = json!("current-stop");
    let retired = serde_json::to_string_pretty(&plan)?;
    store.set_meta("gateway:head", &original.to_string())?;
    assert!(store.commit_hibernation(&sleeping, &retired, HibernationChange::OperatorStopped).is_err());
    assert_eq!(store.get_meta(HEAD_ROTATION)?.as_deref(), Some(sleeping.as_str()));

    store.set_meta("gateway:head", "null")?;
    store.commit_hibernation(&sleeping, &retired, HibernationChange::OperatorStopped)?;
    assert_eq!(store.get_meta(HEAD_ROTATION)?.as_deref(), Some(retired.as_str()));
    assert!(store.commit_hibernation(&sleeping, &wake.to_string(), HibernationChange::ReserveWake).is_err());

    let started = json!({"sessionId":"same","sessionFile":journal,"pid":201,"ownerPid":202});
    plan["stage"] = json!("launching");
    plan["configHash"] = json!("new-config");
    plan["resumeProfileHash"] = json!("new-profile");
    plan["replacementSessionId"] = json!("same");
    store.set_meta("gateway:operator-stop", "later-stop")?;
    assert!(store.commit_hibernation(&retired, &plan.to_string(), HibernationChange::ReserveOperatorStart).is_err());
    assert_eq!(store.get_meta("gateway:head")?.as_deref(), Some("null"));
    plan["stopBoundary"] = json!("later-stop");
    let reserved = plan.to_string();
    store.commit_hibernation(&retired, &reserved, HibernationChange::ReserveOperatorStart)?;
    assert!(store.commit_hibernation(&retired, &reserved, HibernationChange::ReserveOperatorStart).is_err());
    store.set_meta("gateway:operator-stop", "newer-stop")?;
    store.commit_hibernation(&reserved, &retired, HibernationChange::ReleaseUnspawnedWake)?;
    assert_eq!(store.get_meta(HEAD_ROTATION)?.as_deref(), Some(retired.as_str()));
    assert_eq!(store.get_meta("gateway:operator-stop")?.as_deref(), Some("newer-stop"));
    assert!(store.commit_hibernation(&retired, &reserved, HibernationChange::ReserveOperatorStart).is_err());
    plan["stopBoundary"] = json!("newer-stop");
    let reserved = plan.to_string();
    store.commit_hibernation(&retired, &reserved, HibernationChange::ReserveOperatorStart)?;
    plan["replacementOwnerPid"] = json!(202);
    let owned = plan.to_string();
    store.commit_hibernation(&reserved, &owned, HibernationChange::RecordOwner)?;
    assert!(store.commit_hibernation(&reserved, &retired, HibernationChange::ReleaseUnspawnedWake).is_err());
    assert!(store.commit_hibernation(&owned, &retired, HibernationChange::ReleaseUnspawnedWake).is_err());
    drop(store);
    let store = Store::open(&root.0)?;
    assert_eq!(store.get_meta(HEAD_ROTATION)?.as_deref(), Some(owned.as_str()));
    assert_eq!(store.get_meta("gateway:head")?.as_deref(), Some("null"));
    plan["stage"] = json!("complete");
    let published = plan.to_string();
    store.commit_hibernation(&owned, &published, HibernationChange::Publish(&started))?;
    assert_eq!(store.get_meta("gateway:head")?, Some(started.to_string()));
    assert_eq!(store.get_meta(HEAD_ROTATION)?.as_deref(), Some(published.as_str()));
    store.set_meta("gateway:head", "null")?;
    assert!(store.commit_hibernation(&published, &reserved, HibernationChange::ReserveOperatorStart).is_err());
    for (key, expected) in [
        (HEAD_SESSION_FILE, journal),
        ("main:sessionId", "same"),
        ("main:generation", "3"),
        ("head:model-settings:same", settings.as_str()),
    ] {
        assert_eq!(store.get_meta(key)?.as_deref(), Some(expected));
    }
    Ok(())
}

#[test]
fn legacy_pending_and_generic_error_callbacks_require_original_state_reconciliation() -> Result<()>
{
    let root = StateDir::new()?;
    let legacy = Connection::open(root.0.join("coordination.sqlite"))?;
    legacy.execute_batch(
        "CREATE TABLE gateway_events (
            sequence INTEGER PRIMARY KEY AUTOINCREMENT, identity TEXT NOT NULL UNIQUE,
            data TEXT NOT NULL, received_at INTEGER NOT NULL, delivered_at INTEGER, delivery_error TEXT
         );",
    )?;
    let route = json!({"platform":"telegram","accountId":"bot","authorityId":"owner",
        "guildId":null,"channelId":"chat","threadId":null});
    for (id, delivered, error) in [
        ("pending", None, None),
        (
            "generic-error",
            Some(2),
            Some("Head rejected admitted event"),
        ),
    ] {
        let event =
            json!({"kind":"answer","approvalId":id,"route":route,"response":{"confirmed":true}});
        legacy.execute(
            "INSERT INTO gateway_events(identity,data,received_at,delivered_at,delivery_error)
             VALUES(?,?,1,?,?)",
            params![format!("answer:{id}"), event.to_string(), delivered, error],
        )?;
    }
    drop(legacy);

    {
        let store = Store::open(&root.0)?;
        let first = store
            .next(None)?
            .context("Original pending callback missing")?;
        assert_eq!(first.event["approvalId"], "pending");
        assert_eq!(first.reconciliation, Some(true));
        store.receipt(first.sequence, GatewayReceipt::Rejected)?;
    }
    let store = Store::open(&root.0)?;
    let old_error = store
        .next(None)?
        .context("Legacy failure was not recovered")?;
    assert_eq!(old_error.event["approvalId"], "generic-error");
    assert_eq!(old_error.reconciliation, Some(true));
    assert_eq!(store.unresolved()?, 1);
    Ok(())
}

#[test]
fn callback_admission_proof_survives_head_receipt_without_proving_foreign_answers() -> Result<()> {
    let root = StateDir::new()?;
    let route = json!({"platform":"telegram","accountId":"bot","authorityId":"owner",
        "guildId":null,"channelId":"chat","threadId":null,"topicId":"original"});
    let response =
        json!({"answers":[{"id":"question","selectedOptions":["one","two"],"customInput":"text"}]});
    {
        let store = Store::open(&root.0)?;
        assert!(store.admit(
            &json!({"kind":"answer","approvalId":"card","route":route,"response":response})
        )?);
        let frame = store.next(None)?.context("Committed answer missing")?;
        store.receipt(frame.sequence, GatewayReceipt::Accepted)?;
    }
    let store = Store::open(&root.0)?;
    assert!(!store.has_pending_answer("card", &route)?);
    let reordered_keys =
        json!({"answers":[{"customInput":"text","selectedOptions":["one","two"],"id":"question"}]});
    let digest = answer_digest(&reordered_keys)?;
    assert!(store.has_durable_answer("card", &route, &digest)?);
    assert!(!store.has_durable_answer("different-card", &route, &digest)?);
    for (field, different) in [
        ("topicId", "different-topic"),
        ("accountId", "different-bot"),
        ("authorityId", "different-owner"),
    ] {
        let mut foreign = route.clone();
        foreign[field] = json!(different);
        assert!(!store.has_durable_answer("card", &foreign, &digest)?);
    }
    let reordered_choices =
        json!({"answers":[{"id":"question","selectedOptions":["two","one"],"customInput":"text"}]});
    assert!(!store.has_durable_answer("card", &route, &answer_digest(&reordered_choices)?)?);
    Ok(())
}

#[test]
fn restart_authority_retains_exact_source_route_and_historical_receipt() -> Result<()> {
    let root = StateDir::new()?;
    let store = Store::open(&root.0)?;
    let head = Connection::open(root.0.join("coordination.sqlite"))?;
    head.execute_batch(
        "CREATE TABLE inputs (id TEXT PRIMARY KEY, data TEXT NOT NULL, target TEXT, state TEXT);
         CREATE TABLE outputs (id TEXT PRIMARY KEY, source_id TEXT NOT NULL, route TEXT NOT NULL, state TEXT, remote_id TEXT);",
    )?;
    for id in ["first", "latest"] {
        let route = json!({"platform":"telegram","accountId":"bot","authorityId":"owner",
            "guildId":null,"channelId":"chat","threadId":null,"topicId":id});
        let input = json!({"id":id,"text":" /restart\n","route":route});
        head.execute(
            "INSERT INTO inputs VALUES(?,?,'main','done')",
            params![id, input.to_string()],
        )?;
        let mut wrong_route = route.clone();
        wrong_route["topicId"] = json!("another-topic");
        let ack = format!("{id}-ack");
        head.execute(
            "INSERT INTO outputs VALUES(?,?,?,'sent','sent-message')",
            params![ack, id, wrong_route.to_string()],
        )?;
        store.set_meta(&format!("user-source:{id}"), "true")?;
        let record = json!({"requestId":id,"inputId":id,"ackOutputId":ack,"gatewayPid":2,
            "headPid":3,"sessionId":"head","sessionFile":"/head.jsonl","state":"accepted"});
        assert!(
            store.set_restart(&record).is_err(),
            "a different topic must not grant restart authority"
        );
        assert!(store.get_restart(Some(id))?.is_none());
        head.execute(
            "UPDATE outputs SET route=? WHERE id=?",
            params![route.to_string(), ack],
        )?;
        for (field, value) in [("telegramProtectedCommand", json!(true)), ("routingText", json!(""))] {
            let mut example = input.clone();
            example[field] = value;
            head.execute("UPDATE inputs SET data=? WHERE id=?", params![example.to_string(), id])?;
            assert!(store.set_restart(&record).is_err(), "an example with a sent reply must not authorize restart");
        }
        head.execute("UPDATE inputs SET data=? WHERE id=?", params![input.to_string(), id])?;
        store.set_restart(&record)?;
    }
    let mut old = store
        .get_restart(Some("first"))?
        .context("Missing accepted restart")?;
    old["state"] = json!("refused");
    store.set_restart(&old)?;
    drop(store);
    let reopened = Store::open(&root.0)?;
    assert_eq!(
        reopened
            .get_restart(None)?
            .context("Missing latest restart")?["requestId"],
        "latest"
    );
    assert_eq!(reopened.get_restart(Some("first"))?, Some(old));
    Ok(())
}

#[test]
fn release_restart_requires_exact_selection_and_replacement_readiness_before_activation() -> Result<()> {
    let root = StateDir::new()?;
    let store = Store::open(&root.0)?;
    let head = Connection::open(root.0.join("coordination.sqlite"))?;
    head.execute_batch(
        "CREATE TABLE inputs (id TEXT PRIMARY KEY, data TEXT NOT NULL, target TEXT, state TEXT);
         CREATE TABLE outputs (id TEXT PRIMARY KEY, source_id TEXT NOT NULL, route TEXT NOT NULL, state TEXT, remote_id TEXT);",
    )?;
    let route = json!({"platform":"discord","accountId":"2","authorityId":"1",
        "guildId":null,"channelId":"3","threadId":null});
    let id = "discord:2:interaction:1750000000000000789";
    let target = json!({"version":"9.10.11","sha256":"a".repeat(64)});
    let original = json!({"id":id,"text":crate::release::COMMAND,"route":route,
        "messageId":null,"interactionId":"1750000000000000789","releaseUpdate":target});
    let mut input = original.clone();
    input["route"]["topicId"] = json!("main");
    head.execute("INSERT INTO inputs VALUES(?,?,'main','done')", params![id, input.to_string()])?;
    head.execute("INSERT INTO outputs VALUES('ack',?,?,'sent','remote')", params![id, input["route"].to_string()])?;
    store.set_meta(&format!("user-source:{id}"), "true")?;
    let mut record = json!({"requestId":"release","inputId":id,"ackOutputId":"ack","gatewayPid":2,
        "headPid":3,"sessionId":"head","sessionFile":"/head.jsonl","state":"accepted","releaseUpdate":target});
    assert!(store.set_restart(&record).is_err());
    assert!(store.admit(&json!({"kind":"message","input":original}))?);
    let mut swapped = input.clone();
    swapped["releaseUpdate"]["sha256"] = json!("b".repeat(64));
    head.execute("UPDATE inputs SET data=? WHERE id=?", params![swapped.to_string(), id])?;
    assert!(store.set_restart(&record).is_err());
    head.execute("UPDATE inputs SET data=? WHERE id=?", params![input.to_string(), id])?;
    store.set_restart(&record)?;
    let prior = json!({"requestId":"previous", "target":{"version":"9.10.10","sha256":"c".repeat(64)},"ulwRoot":null});
    store.set_meta(crate::release::ACTIVE_RELEASE, &prior.to_string())?;
    let active = json!({"requestId":"release","target":target,"ulwRoot":null});
    record["state"] = json!("started");
    record["successorPid"] = json!(4);
    record["replacementPid"] = json!(5);
    store.set_restart(&record)?;
    let fence = json!({"requestId":"release","inputId":id,"ackOutputId":"ack","ownerPid":3,
        "sessionId":"head","sessionFile":"/head.jsonl","releaseUpdate":target,"state":"accepted",
        "stopBoundary":"old-stop","checkpoint":{"goalActive":false,"model":null,"residents":[]}});
    store.set_meta("head:restart-fence", &fence.to_string())?;
    store.set_meta(&format!("head:restart:{id}"), &fence.to_string())?;
    store.set_meta("gateway:operator-stop", "old-stop")?;
    let verify_previous = || -> Result<()> {
        store.confirm_release_restart(&record, &active)?;
        assert_eq!(store.get_meta(crate::release::ACTIVE_RELEASE)?, Some(prior.to_string()));
        Ok(())
    };
    store.set_meta("head:preset-bootstrap", r#"{"sessionId":"head","state":"complete"}"#)?;
    verify_previous()?; // Existing preset evidence is not replacement proof.
    store.set_meta("head:release-ready:release", r#"{"gatewayPid":4,"headPid":7}"#)?;
    verify_previous()?; // A different HEAD cannot complete the cutover.
    store.set_meta("head:release-ready:release", r#"{"gatewayPid":4,"headPid":5}"#)?;
    store.set_meta("head:preset-bootstrap", r#"{"sessionId":"head","state":"blocked"}"#)?;
    verify_previous()?;
    store.set_meta("head:preset-bootstrap", r#"{"sessionId":"head","state":"complete"}"#)?;
    store.set_meta("gateway:operator-stop", "new-stop")?;
    verify_previous()?;
    store.set_meta("gateway:operator-stop", "old-stop")?;
    store.confirm_release_restart(&record, &active)?;
    store.confirm_release_restart(&record, &active)?;
    assert_eq!(store.get_restart(Some("release"))?, Some(record));
    assert_eq!(store.get_meta(crate::release::ACTIVE_RELEASE)?.as_deref(), Some(active.to_string().as_str()));
    Ok(())
}
