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
