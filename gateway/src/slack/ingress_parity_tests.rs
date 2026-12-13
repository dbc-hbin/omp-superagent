use serde_json::{Value, json};

use crate::store::GatewayReceipt;

use super::{Fixture, Peer, ack, message, send};

#[path = "ingress_workspace_tests.rs"]
mod workspace;

async fn deliver(peer: &mut Peer, frame: Value) {
    let envelope = frame["envelope_id"].clone();
    send(peer, frame).await;
    assert_eq!(ack(peer).await, json!({"envelope_id":envelope,"payload":{}}));
}

#[tokio::test]
async fn required_addressing_uses_real_mentions_identically_in_socket_and_thread_history() -> anyhow::Result<()> {
    let fixture = Fixture::with_config(json!({"slack":{"requireAddressing":true}})).await;
    let (mut peer, started) = fixture.start("ALOCAL").await;
    started?;
    fixture.hub.ready.send_replace(true);
    let thread = json!({"platform":"slack","accountId":"TLOCAL:UBOT","authorityId":"UOWNER",
        "guildId":"TLOCAL","channelId":"CALLOWED","threadId":"1000.000001"});
    let rich_text = |kind, id, style| json!([{"type":"rich_text","elements":[
        {"type":kind,"elements":[{"type":"user","user_id":id,"style":style}]}
    ]}]);
    for (index, (text, blocks, edited, expected)) in [
        ("please help", None, false, None),
        ("<@UOTHER> please help", None, false, None),
        ("<@UBOTX> please help", None, false, None),
        ("> <@UBOT> quoted\nplease help", None, false, None),
        ("&gt;&gt;&gt; quoted\n<@UBOT> on a following quote line", None, false, None),
        ("example `<@UBOT>`", None, false, None),
        ("```\n<@UBOT>\n```", None, false, None),
        ("<https://example.invalid|<@UBOT>>", None, false, None),
        ("<@UBOT> please help", None, false, Some("<@UBOT> please help")),
        ("<@UBOT>", Some(rich_text("rich_text_quote", "UBOT", json!({}))), false, None),
        ("<@UBOT>", Some(rich_text("rich_text_section", "UBOT", json!({"code":true}))), false, None),
        ("please help", Some(rich_text("rich_text_section", "UBOT", json!({}))), false, Some("please help")),
        ("!status", None, false, Some("/status")),
        ("!statusish", None, false, None),
        ("/status", None, false, None),
        ("!choose 1000.000009 2", None, false, Some("!choose 1000.000009 2")),
        ("!choose 1000.000009 2", None, true, None),
        ("unaddressed edit", None, true, None),
        ("<@UBOT> addressed edit", None, true, Some("<@UBOT> addressed edit")),
    ].into_iter().enumerate() {
        let ts = format!("1000.{:06}", index + 2);
        let mut frame = message(&ts, "CALLOWED", text);
        let source = &mut frame["payload"]["event"];
        source["thread_ts"] = json!("1000.000001");
        source["ts"] = json!(ts);
        if let Some(blocks) = blocks {
            source["blocks"] = blocks;
        }
        if edited {
            source["edited"] = json!({"user":"UOWNER","ts":"1001.000000"});
        }
        *fixture.state.card.lock().await = source.clone();
        let history = fixture.hub.effect("fetchAfter", &[thread.clone(), json!("1000.000001")]).await?;
        let inputs = history.as_array().expect("history result");
        assert_eq!(inputs.len(), usize::from(expected.is_some()), "{text:?} ({ts})");
        if let Some(expected) = expected {
            assert_eq!(inputs[0]["text"], expected, "history projection ({ts})");
        }
        if edited {
            frame["payload"]["event"] = json!({"type":"message","subtype":"message_changed",
                "channel":"CALLOWED","message":source.clone()});
        }
        deliver(&mut peer, frame.clone()).await;
        let row = fixture.store.next(None)?;
        assert_eq!(row.is_some(), expected.is_some(), "socket admission {text:?} ({ts})");
        if let (Some(row), Some(expected)) = (row, expected) {
            assert_eq!(row.event["input"]["text"], expected, "socket projection ({ts})");
            assert_eq!(row.event["input"], inputs[0], "source parity ({ts})");
            fixture.store.receipt(row.sequence, GatewayReceipt::Accepted)?;
            if ts == "1000.000013" {
                frame["envelope_id"] = json!("exact-fractional-replay");
                frame["retry_attempt"] = json!(1);
                deliver(&mut peer, frame).await;
                assert_eq!(fixture.store.pending()?, 0, "exact fractional source replay");
            }
        }
    }
    deliver(&mut peer, message("unmentioned-dm", "DOWNER", "Please work")).await;
    let row = fixture.store.next(None)?.expect("owner DM is exempt");
    assert_eq!(row.event["input"]["text"], "Please work");
    fixture.hub.stop().await
}
