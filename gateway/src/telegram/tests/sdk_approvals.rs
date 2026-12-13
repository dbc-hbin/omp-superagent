use anyhow::{Context as _, Result};
use axum::http::StatusCode;
use rusqlite::Connection;
use serde_json::{Value, json};
use tokio::sync::oneshot;

use crate::store::GatewayReceipt;

use super::{CardFault, Fixture, group, route, test_hub};

type Poll = oneshot::Sender<Value>;

fn approval(id: &str, request: Value) -> Value {
    json!({"id":id,"target":"main","generation":3,"requestId":id,
        "route":route(),"request":request,"state":"pending","remoteId":null})
}

fn card(fixture: &Fixture) -> Value {
    fixture.remote.card.lock().unwrap().clone().expect("published card")
}

fn callback(fixture: &Fixture, action: &str, query: &str) -> Value {
    let card = card(fixture);
    let data = card["reply_markup"]["inline_keyboard"].as_array().unwrap().iter()
        .flat_map(|row| row.as_array().unwrap()).map(|button| button["callback_data"].as_str().unwrap())
        .find(|data| data.ends_with(&format!(":{action}"))).expect("rendered control");
    assert!(data.len() <= 64);
    json!({"callback_query":{"id":query,"from":{"id":42,"is_bot":false},"data":data,"message":card}})
}

fn message(id: u64, text: &str, reply: Option<Value>) -> Value {
    let mut message = json!({"message_id":id,"date":100,"chat":group(),"message_thread_id":7,
        "from":{"id":42,"is_bot":false},"text":text});
    if let Some(reply) = reply { message["reply_to_message"] = reply; }
    json!({"message":message})
}

async fn deliver(fixture: &mut Fixture, poll: Poll, id: u64, mut update: Value, notice: bool) -> Result<Poll> {
    update["update_id"] = json!(id);
    let query = update["callback_query"]["id"].as_str().map(str::to_owned);
    poll.send(json!([update])).expect("poll receiver");
    if let Some(query) = query {
        fixture.callback_feedback(&query, notice).await?.send(json!(true)).expect("feedback receiver");
    }
    let (next, poll) = fixture.poll().await?;
    assert_eq!(next["offset"], id + 1);
    Ok(poll)
}

fn take_event(fixture: &Fixture) -> Result<Value> {
    let event = fixture.store.next(None)?.context("durable event")?;
    fixture.store.receipt(event.sequence, GatewayReceipt::Accepted)?;
    Ok(event.event)
}

fn calls(fixture: &Fixture, method: &str) -> usize {
    fixture.remote.requests.lock().unwrap().iter().filter(|(name, _)| name == method).count()
}

#[tokio::test]
async fn exact_input_and_editor_replies_preserve_values_and_closed_receipts_across_restart() -> Result<()> {
    for method in ["input", "editor"] {
        let mut fixture = Fixture::start().await?;
        let mut initial = approval(method, json!({"method":method,"title":"Enter response","prefill":"existing"}));
        let original_route = json!({"platform":"telegram","accountId":"900","authorityId":"42",
            "guildId":null,"channelId":"42","threadId":null,"topicId":"original-topic"});
        initial["route"] = original_route.clone();
        let private = |id, text: &str, reply| {
            let mut update = message(id, text, reply);
            update["message"]["chat"] = json!({"id":42,"type":"private"});
            update["message"].as_object_mut().unwrap().remove("message_thread_id");
            update
        };
        fixture.hub.effect("showApproval", &[initial]).await?;
        assert!(card(&fixture)["text"].as_str().unwrap().contains("existing"));
        fixture.hub.ready.send_replace(true);
        let (_, poll) = fixture.poll().await?;
        let poll = deliver(&mut fixture, poll, 1, private(10, "/new different topic", None), false).await?;
        assert_eq!(take_event(&fixture)?["input"]["text"], "/new different topic");
        assert_eq!(fixture.store.pending()?, 0);
        let mut exact = private(11, "  exact\nvalue  ", Some(card(&fixture)));
        exact["message"]["quote"] = json!({"text":"Enter response","position":0});
        let poll = deliver(&mut fixture, poll, 2, exact, false).await?;
        assert_eq!(take_event(&fixture)?, json!({"kind":"answer","approvalId":method,
            "response":{"value":"  exact\nvalue  "},"route":original_route}));
        let closed = card(&fixture);
        assert_eq!(closed["reply_markup"]["inline_keyboard"], json!([]));
        let poll = deliver(&mut fixture, poll, 3, private(12, "late answer", Some(closed.clone())), false).await?;
        assert_eq!(fixture.store.pending()?, 0);
        fixture.hub.stop().await?;
        drop(poll);
        fixture.hub = test_hub(&fixture.store, &fixture.base).await?;
        fixture.hub.ready.send_replace(true);
        let (_, poll) = fixture.poll().await?;
        let poll = deliver(&mut fixture, poll, 4, private(13, "late after restart", Some(closed.clone())), false).await?;
        assert_eq!(fixture.store.pending()?, 0);
        let mut other = message(14, "different physical thread", Some(closed));
        other["message"]["reply_to_message"]["chat"] = group();
        other["message"]["reply_to_message"]["message_thread_id"] = json!(7);
        let poll = deliver(&mut fixture, poll, 5, other, false).await?;
        assert_eq!(take_event(&fixture)?["input"]["text"], "different physical thread");
        fixture.hub.effect("showApproval", &[approval("cancel", json!({"method":method,"title":"Cancel me"}))]).await?;
        let cancel = callback(&fixture, "cancel", "cancel-input");
        let _poll = deliver(&mut fixture, poll, 6, cancel, false).await?;
        assert_eq!(take_event(&fixture)?["response"], json!({"cancelled":true}));
        fixture.hub.stop().await?;
    }
    Ok(())
}

#[tokio::test]
async fn concurrent_select_publication_keeps_exact_marked_label_and_card_authority() -> Result<()> {
    let mut fixture = Fixture::start().await?;
    let args = [approval("select", json!({"method":"select","title":"Choose","options":["One","Two"],
        "selectionMarker":"checkbox","checkedIndices":[1],"markableCount":2}))];
    let (one, two, three) = tokio::join!(fixture.hub.effect("showApproval", &args),
        fixture.hub.effect("showApproval", &args), fixture.hub.effect("showApproval", &args));
    assert_eq!(one?, two?);
    assert_eq!(three?, card(&fixture)["message_id"].to_string());
    assert_eq!(calls(&fixture, "sendMessage"), 1);
    assert!(card(&fixture)["text"].as_str().unwrap().contains("[x] Two"));
    fixture.hub.ready.send_replace(true);
    let (_, mut poll) = fixture.poll().await?;
    for (index, pointer, value) in [
        ("/callback_query/from/id", json!(43)),
        ("/callback_query/message/message_id", json!(999)),
        ("/callback_query/message/chat/id", json!(-101)),
        ("/callback_query/message/message_thread_id", json!(8)),
        ("/callback_query/message/from/id", json!(901)),
        ("/callback_query/data", json!("omp:000000000000000000000000:pick-1")),
    ].into_iter().enumerate().map(|(i, (p, v))| (i, p, v)) {
        let mut wrong = callback(&fixture, "pick-1", &format!("wrong-{index}"));
        *wrong.pointer_mut(pointer).unwrap() = value;
        poll = deliver(&mut fixture, poll, index as u64 + 1, wrong, true).await?;
        assert_eq!(fixture.store.pending()?, 0);
    }
    let exact = callback(&fixture, "pick-1", "exact-select");
    let _poll = deliver(&mut fixture, poll, 7, exact, false).await?;
    assert_eq!(take_event(&fixture)?, json!({"kind":"answer","approvalId":"select","response":{"value":"Two"},"route":route()}));
    fixture.hub.stop().await
}

#[tokio::test]
async fn ask_drafts_restore_on_original_card_and_recycled_update_ids_keep_distinct_callbacks() -> Result<()> {
    let mut fixture = Fixture::start().await?;
    let mut approval = approval("ask", json!({"method":"ask","questions":[
        {"id":"q1","question":"Choose several","multi":true,"options":[{"label":"A"},{"label":"B"}]},
        {"id":"q2","question":"Choose or type","options":[]}]}));
    approval["ownerContext"] = json!(format!("The head needs this answer before continuing. {}", "🙂".repeat(2100)));
    approval["remoteId"] = fixture.hub.effect("showApproval", &[approval.clone()]).await?;
    let original = card(&fixture);
    let text = original["text"].as_str().unwrap();
    assert!(text.contains("The head needs this answer before continuing."));
    assert!(text.contains("Choose several") && text.encode_utf16().count() <= 4096);
    assert_eq!(original["reply_markup"]["inline_keyboard"].as_array().unwrap().iter()
        .flat_map(|row| row.as_array().unwrap()).map(|b| b["text"].clone()).collect::<Vec<_>>(),
        json!(["1. A","2. B","Next question","Cancel"]).as_array().unwrap().clone());
    let token = original["reply_markup"]["inline_keyboard"][0][0]["callback_data"].as_str().unwrap().split(':').nth(1).unwrap();
    let key = format!("telegram:900:approval:{token}");
    fixture.hub.ready.send_replace(true);
    let (_, poll) = fixture.poll().await?;
    let choice = callback(&fixture, "q0-0", "first-epoch");
    let poll = deliver(&mut fixture, poll, 7, choice, false).await?;
    let reply = message(10, "plus free text", Some(card(&fixture)));
    let poll = deliver(&mut fixture, poll, 8, reply, false).await?;
    assert!(fixture.store.get_meta(&key)?.unwrap().contains("plus free text"));
    fixture.hub.stop().await?;
    drop(poll);
    fixture.store.set_meta("telegram:900:observed-at", &(crate::store::now()? - 8 * 24 * 60 * 60 * 1000).to_string())?;
    fixture.hub = test_hub(&fixture.store, &fixture.base).await?;
    assert_eq!(fixture.hub.effect("showApproval", &[approval.clone()]).await?, approval["remoteId"]);
    fixture.hub.ready.send_replace(true);
    let (request, poll) = fixture.poll().await?;
    assert!(request.get("offset").is_none());
    let choice = callback(&fixture, "q0-1", "second-epoch");
    let poll = deliver(&mut fixture, poll, 7, choice, false).await?;
    let next = callback(&fixture, "next-0", "next-question");
    let poll = deliver(&mut fixture, poll, 8, next, false).await?;
    let reply = message(11, "second answer", Some(card(&fixture)));
    let poll = deliver(&mut fixture, poll, 9, reply, false).await?;
    let mut submit = callback(&fixture, "next-1", "submit-ask");
    submit["update_id"] = json!(10);
    poll.send(json!([submit])).expect("poll receiver");
    let ack = fixture.callback_feedback("submit-ask", false).await?;
    assert_eq!(fixture.store.get_meta("telegram:900:offset")?.as_deref(), Some("10"));
    assert_eq!(take_event(&fixture)?, json!({"kind":"answer","approvalId":"ask","route":route(),"response":{"answers":[
        {"id":"q1","selectedOptions":["A","B"],"customInput":"plus free text"},
        {"id":"q2","selectedOptions":[],"customInput":"second answer"}]}}));
    ack.send(json!(true)).expect("feedback receiver");
    let (next, _poll) = fixture.poll().await?;
    assert_eq!(next["offset"], 11);
    assert_eq!(card(&fixture)["reply_markup"]["inline_keyboard"], json!([]));
    let closed = fixture.store.get_meta(&key)?.unwrap();
    assert!(!closed.contains("plus free text") && !closed.contains("second answer"));
    assert_eq!(calls(&fixture, "sendMessage"), 1);
    assert!(calls(&fixture, "editMessageText") >= 5);
    fixture.hub.stop().await
}

#[tokio::test]
async fn tracked_questions_require_nonempty_choices_before_advancing() -> Result<()> {
    let mut fixture = Fixture::start().await?;
    let mut approval = approval("tracked", json!({"method":"ask","questions":[
        {"id":"d:0","question":"Which scope?","options":[{"label":"Local"}],"recommended":0},
        {"id":"d:1","question":"Which check?","options":[{"label":"Native"}]}]}));
    approval["decision"] = json!({"id":"d","sourceId":null,"sessionId":"native-session"});
    fixture.hub.effect("showApproval", &[approval]).await?;
    fixture.hub.ready.send_replace(true);
    let (_, mut poll) = fixture.poll().await?;
    for (index, (action, notice)) in [("next-0",true),("q0-0",false),("next-0",false),
        ("next-1",true),("q1-0",false),("next-1",false)].into_iter().enumerate() {
        let update = callback(&fixture, action, &format!("step-{index}"));
        poll = deliver(&mut fixture, poll, index as u64 + 1, update, notice).await?;
        if index < 5 { assert_eq!(fixture.store.pending()?, 0); }
    }
    assert_eq!(take_event(&fixture)?["response"], json!({"answers":[
        {"id":"d:0","selectedOptions":["Local"]},{"id":"d:1","selectedOptions":["Native"]}]}));
    fixture.hub.stop().await
}

#[tokio::test]
async fn final_ask_failures_never_replay_answers_or_replace_closed_cards() -> Result<()> {
    for failure in ["admission", "answerCallbackQuery", "editMessageReplyMarkup"] {
        let mut fixture = Fixture::start().await?;
        let mut approval = approval("fault", json!({"method":"ask","questions":[
            {"id":"scope","question":"Which scope?","options":[{"label":"Local"}]}]}));
        approval["remoteId"] = fixture.hub.effect("showApproval", &[approval.clone()]).await?;
        fixture.hub.ready.send_replace(true);
        let (_, poll) = fixture.poll().await?;
        let choice = callback(&fixture, "q0-0", "choose");
        let poll = deliver(&mut fixture, poll, 1, choice, false).await?;
        let original = card(&fixture);
        let database = Connection::open(fixture._scratch.0.join("coordination.sqlite"))?;
        if failure == "admission" {
            database.execute_batch("CREATE TRIGGER fail_answer BEFORE INSERT ON gateway_events BEGIN SELECT RAISE(ABORT, 'private admission failure'); END;")?;
        } else {
            fixture.remote.responses.lock().unwrap().insert(failure.into(), json!({"ok":false,"error_code":503,"description":"uncertain response"}));
        }
        let mut submit = callback(&fixture, "next-0", "final-fault");
        submit["update_id"] = json!(2);
        poll.send(json!([submit])).expect("poll receiver");
        if failure == "editMessageReplyMarkup" {
            fixture.callback_feedback("final-fault", false).await?.send(json!(true)).expect("feedback receiver");
        }
        let (retry, poll) = fixture.poll().await?;
        assert_eq!(retry["offset"], if failure == "answerCallbackQuery" { 3 } else { 2 });
        if failure == "admission" {
            assert_eq!(fixture.store.pending()?, 0);
        } else {
            assert_eq!(take_event(&fixture)?["response"], json!({"answers":[{"id":"scope","selectedOptions":["Local"]}]}));
        }
        fixture.hub.stop().await?;
        drop(poll);
        database.execute_batch("DROP TRIGGER IF EXISTS fail_answer;")?;
        fixture.remote.responses.lock().unwrap().clear();
        fixture.hub = test_hub(&fixture.store, &fixture.base).await?;
        let error = fixture.hub.effect("showApproval", &[approval]).await.expect_err("no new card after final admission attempt");
        assert_eq!(error.certainty, "uncertain");
        assert!(!error.to_string().contains("private admission failure"));
        fixture.hub.ready.send_replace(true);
        let (_, poll) = fixture.poll().await?;
        let data = original["reply_markup"]["inline_keyboard"].as_array().unwrap().iter()
            .flat_map(|row| row.as_array().unwrap()).find(|b| b["callback_data"].as_str().unwrap().ends_with(":next-0")).unwrap()["callback_data"].clone();
        let stale = json!({"callback_query":{"id":"expired-submit","from":{"id":42,"is_bot":false},"data":data,"message":original}});
        let poll = deliver(&mut fixture, poll, 3, stale, true).await?;
        let mut closed = card(&fixture);
        closed.as_object_mut().unwrap().remove("reply_markup");
        let _poll = deliver(&mut fixture, poll, 4, message(20, "late answer", Some(closed)), false).await?;
        assert_eq!(fixture.store.pending()?, 0);
        assert_eq!(calls(&fixture, "sendMessage"), 1);
        assert_eq!(calls(&fixture, "editMessageText"), 1);
        assert_eq!(calls(&fixture, "editMessageReplyMarkup"), 1);
        assert_eq!(fixture.remote.requests.lock().unwrap().iter().filter(|(method, payload)|
            method == "answerCallbackQuery" && payload["callback_query_id"] == "final-fault").count(), usize::from(failure != "admission"));
        fixture.hub.stop().await?;
    }
    Ok(())
}

#[tokio::test]
async fn uncertain_restart_edit_and_missing_receipt_cannot_publish_replacements() -> Result<()> {
    let mut fixture = Fixture::start().await?;
    let mut missing = approval("missing", json!({"method":"confirm","title":"Missing","message":"Proceed?"}));
    missing["remoteId"] = json!("999");
    fixture.remote.responses.lock().unwrap().insert("editMessageText".into(),
        json!({"ok":false,"error_code":400,"description":"Bad Request: message to edit not found"}));
    fixture.hub.effect("showApproval", &[missing]).await.expect_err("cannot recreate a missing receipt");
    assert_eq!(calls(&fixture, "sendMessage"), 0);
    fixture.remote.responses.lock().unwrap().clear();
    let mut original = approval("original", json!({"method":"confirm","title":"Original","message":"Proceed?"}));
    original["remoteId"] = fixture.hub.effect("showApproval", &[original.clone()]).await?;
    fixture.hub.stop().await?;
    fixture.hub = test_hub(&fixture.store, &fixture.base).await?;
    *fixture.remote.card_fault.lock().unwrap() = Some(CardFault { status: StatusCode::BAD_GATEWAY, body: "lost edit receipt", apply: true });
    for _ in 0..2 {
        assert_eq!(fixture.hub.effect("showApproval", &[original.clone()]).await.expect_err("unresolved edit").certainty, "uncertain");
    }
    assert_eq!(calls(&fixture, "sendMessage"), 1);
    assert_eq!(calls(&fixture, "editMessageText"), 2);
    fixture.hub.stop().await
}

#[tokio::test]
async fn secret_and_oversized_dialogs_cancel_without_exposing_request_values() -> Result<()> {
    let fixture = Fixture::start().await?;
    for (id, request) in [
        ("secret", json!({"method":"input","title":"TOP SECRET TITLE","prefill":"sensitive value","secret":true})),
        ("large", json!({"method":"confirm","title":"Huge","message":"x".repeat(4097)})),
    ] {
        fixture.hub.effect("showApproval", &[approval(id, request)]).await?;
        assert_eq!(take_event(&fixture)?, json!({"kind":"answer","approvalId":id,"response":{"cancelled":true},"route":route()}));
        assert_eq!(card(&fixture)["reply_markup"]["inline_keyboard"], json!([]));
    }
    for (_, payload) in fixture.remote.requests.lock().unwrap().iter().filter(|(name, _)| name == "sendMessage") {
        let wire = payload.to_string();
        assert!(!wire.contains("sensitive value") && !wire.contains("TOP SECRET TITLE") && !wire.contains(&"x".repeat(4097)));
    }
    fixture.hub.stop().await
}
