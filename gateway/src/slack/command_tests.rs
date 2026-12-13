use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::time::timeout;
use tokio_tungstenite::tungstenite::Message;

use super::{Fixture, ack, message, send};

fn slash(command: &str, text: &str, envelope: &str) -> Value {
    json!({
        "type":"slash_commands", "envelope_id":envelope, "accepts_response_payload":true,
        "payload":{
            "api_app_id":"ALOCAL", "team_id":"TLOCAL", "channel_id":"CALLOWED", "user_id":"UOWNER",
            "command":command, "text":text, "trigger_id":format!("private-trigger-{envelope}"),
        },
    })
}

#[tokio::test]
async fn slack_repair_claims_only_original_text_and_authorized_slash() {
    let mut fixture = Fixture::new().await;
    let (mut peer, started) = fixture.start("ALOCAL").await;
    started.expect("authenticated Slack adapter");
    let seconds = crate::store::now().unwrap() / 1000;
    let command = |envelope, suffix, text| {
        let mut original = message(envelope, "CALLOWED", text);
        original["payload"]["event"]["ts"] = json!(format!("{seconds}.{suffix:06}"));
        original
    };
    send(&mut peer, slash("/superagent-repair", "close", "before-ready")).await;
    // A pong after the envelope proves the adapter already read it while
    // the worker was blocked on the readiness barrier.
    let ping = b"repair-before-ready".as_slice();
    peer.send(Message::Ping(ping.to_vec().into())).await.unwrap();
    timeout(super::LIMIT, async {
        loop {
            match peer.next().await.unwrap().unwrap() {
                Message::Pong(body) if body.as_ref() == ping => break,
                Message::Ping(_) => peer.flush().await.unwrap(),
                frame => panic!("unexpected pre-readiness Slack frame: {frame:?}"),
            }
        }
    }).await.unwrap();
    fixture.hub.ready.send_replace(true);
    assert_eq!(ack(&mut peer).await, json!({"envelope_id":"before-ready","payload":{}}));
    assert!(fixture.store.claim_repair().unwrap().is_none());

    let mut replay = command("replay", 1, "!repair close");
    replay["retry_attempt"] = json!(1);
    let mut quoted = command("quote", 2, "!repair close");
    quoted["payload"]["event"]["blocks"] = json!([{"type":"rich_text","elements":[
        {"type":"rich_text_quote","elements":[{"type":"text","text":"!repair close"}]}
    ]}]);
    let mut mixed = command("mixed", 4, "!repair close\n");
    mixed["payload"]["event"]["blocks"] = json!([{"type":"rich_text","elements":[
        {"type":"rich_text_section","elements":[{"type":"text","text":"!repair close\n"}]},
        {"type":"rich_text_quote","elements":[{"type":"text","text":"quoted content omitted from fallback"}]}
    ]}]);
    let mut forged = slash("/superagent-repair", "close", "wrong-owner");
    forged["payload"]["user_id"] = json!("UOTHER");
    let mut replayed_slash = slash("/superagent-repair", "answer ticket yes", "slash-replay");
    replayed_slash["retry_attempt"] = json!(1);
    for envelope in [replay, quoted, mixed, forged, replayed_slash] {
        send(&mut peer, envelope).await;
        ack(&mut peer).await;
        assert!(fixture.store.claim_repair().unwrap().is_none());
    }
    for expected in ["!repair close", "!repair close\n"] {
        let quoted = fixture.store.next(None).unwrap().expect("ordinary quoted message");
        assert_eq!(quoted.event["input"]["text"], expected);
        fixture.store.receipt(quoted.sequence, crate::store::GatewayReceipt::Accepted).unwrap();
    }
    let mut text = command("live", 3, "!repair\tCompare  😀 lines\n  exactly");
    let root = "1000.000001";
    text["payload"]["event"]["thread_ts"] = json!(root);
    *fixture.state.history.lock().await = vec![text["payload"]["event"].clone()];
    let mut mirror = text.clone();
    mirror["envelope_id"] = json!("mirror");
    mirror["payload"]["event"]["subtype"] = json!("thread_broadcast");
    send(&mut peer, mirror).await;
    assert_eq!(ack(&mut peer).await, json!({"envelope_id":"mirror","payload":{}}));
    let lookup = fixture.called("conversations.replies").await;
    assert_eq!(lookup["ts"], root);
    assert_eq!(lookup["oldest"], text["payload"]["event"]["ts"]);
    assert!(fixture.store.claim_repair().unwrap().is_none());
    for envelope in [text.clone(), text, slash("/superagent-repair", "answer ticket two  words", "native")] {
        send(&mut peer, envelope).await;
        ack(&mut peer).await;
    }
    assert!(fixture.store.next(None).unwrap().is_none());
    let text = fixture.store.claim_repair().unwrap().expect("fresh text command");
    assert_eq!(text["text"], "/repair Compare  😀 lines\n  exactly");
    assert_eq!(text["messageId"], format!("{seconds}.000003"));
    assert_eq!(text["route"]["threadId"], root);
    let native = fixture.store.claim_repair().unwrap().expect("native slash command");
    assert_eq!(native["text"], "/repair answer ticket two  words");
    assert!(native["messageId"].is_null());
    assert_eq!(native["route"]["channelId"], text["route"]["channelId"]);
    assert!(native["route"]["threadId"].is_null());
    assert!(fixture.store.claim_repair().unwrap().is_none());
    fixture.hub.stop().await.expect("stop Slack adapter");
}

#[tokio::test]
async fn native_and_thread_commands_preserve_arguments_and_distinct_sources() {
    let fixture = Fixture::new().await;
    let (mut peer, started) = fixture.start("ALOCAL").await;
    started.expect("authenticated Slack adapter");
    fixture.hub.ready.send(true).expect("open native readiness");

    let native = "cwd: \"/tmp/First & Second\"\nAsk @owner about https://example.test/?a=1&b=2 and the literal &lt;.";
    send(
        &mut peer,
        slash("/superagent-new", &format!("  {native}  "), "native"),
    )
    .await;
    let accepted = ack(&mut peer).await;
    assert_eq!(accepted["envelope_id"], "native");
    assert_eq!(accepted["payload"]["response_type"], "ephemeral");
    let native_row = fixture
        .store
        .next(None)
        .expect("read durable intake")
        .expect("native command");
    let input = &native_row.event["input"];
    assert_eq!(input["text"], format!("/new {native}"));
    assert!(input["messageId"].is_null());
    assert!(input["route"]["threadId"].is_null());
    assert_eq!(input["invocationId"].as_str().map(str::len), Some(64));

    let threaded = "cwd: \"/tmp/First &amp; Second\"\nAsk <@UOWNER> about <https://example.test/?a=1&amp;b=2> and the literal &amp;lt;.";
    let mut event = message("thread", "CALLOWED", &format!("!new\t {threaded}"));
    event["payload"]["event"]["ts"] = json!("1000.000002");
    event["payload"]["event"]["thread_ts"] = json!("1000.000001");
    send(&mut peer, event).await;
    assert_eq!(ack(&mut peer).await, json!({"envelope_id":"thread","payload":{}}));
    let thread_row = fixture
        .store
        .next(Some(native_row.sequence + 1))
        .expect("read durable intake")
        .expect("thread command");
    let input = &thread_row.event["input"];
    assert_eq!(input["text"], format!("/new\t {threaded}"));
    assert_eq!(input["messageId"], "1000.000002");
    assert_eq!(input["route"]["threadId"], "1000.000001");
    assert_eq!(input["route"]["authorityId"], "UOWNER");
    assert!(input["invocationId"].is_null());
    fixture.hub.stop().await.expect("stop Slack adapter");
}

#[tokio::test]
async fn slack_slash_syntax_refusal_is_only_for_an_authorized_route() {
    let fixture = Fixture::new().await;
    let (mut peer, started) = fixture.start("ALOCAL").await;
    started.expect("authenticated Slack adapter");
    fixture.hub.ready.send(true).expect("open native readiness");

    let bad_argument = slash("/superagent-status", "do not echo this", "bad-argument");
    for (id, field, value, syntax) in [
        ("bad-argument", "channel_id", "CALLOWED", true),
        ("wrong-channel", "channel_id", "CDENIED", false),
        ("wrong-owner", "user_id", "UOTHER", false),
        ("thread-claim", "thread_ts", "1000.000001", false),
    ] {
        let mut event = bad_argument.clone();
        event["envelope_id"] = json!(id);
        event["payload"][field] = json!(value);
        send(&mut peer, event).await;
        let refused = ack(&mut peer).await;
        assert_eq!(refused["envelope_id"], id);
        assert_eq!(refused["payload"]["response_type"], "ephemeral");
        let text = refused["payload"]["text"].as_str().expect("refusal text");
        assert!(text.contains("refused"));
        assert_eq!(
            text.contains("/superagent-status does not take arguments"),
            syntax
        );
        assert!(!text.contains("do not echo this"));
    }
    assert_eq!(fixture.store.pending().expect("read pending count"), 0);
    fixture.hub.stop().await.expect("stop Slack adapter");
}
