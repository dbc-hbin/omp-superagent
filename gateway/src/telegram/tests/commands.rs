use anyhow::{Context as _, Result};
use serde_json::{Value, json};

use crate::store::GatewayReceipt;

use super::{Fixture, group, route};

#[tokio::test]
async fn telegram_poll_removes_only_a_confirmed_leading_bot_suffix_and_keeps_arguments() -> Result<()> {
    let mut fixture = Fixture::start().await?;
    fixture.hub.ready.send_replace(true);
    let (_, poll) = fixture.poll().await?;
    let dm = json!({"id":42,"type":"private"});
    let mut dm_route = route();
    dm_route["channelId"] = json!("42");
    dm_route["guildId"] = Value::Null;
    let mut main_dm = dm_route.clone();
    main_dm["threadId"] = Value::Null;
    let mut group_parent = route();
    group_parent["threadId"] = Value::Null;
    let basic_group = json!({"id":-100,"type":"group"});
    let message = |id, chat: Value, thread: Option<u64>, text: &str, entities: Value| {
        json!({
            "message_id":id,"date":100,"chat":chat,"message_thread_id":thread,
            "from":{"id":42,"is_bot":false},"text":text,"entities":entities,
        })
    };
    let bot_command = |offset, length| {
        json!({"type":"bot_command","offset":offset,"length":length})
    };
    let token = "/new@ROOM_BOT";
    let prefix = "\u{3000}\t";
    let argument = "\n😀  cwd: \"/tmp/work space\"\nKeep @other_bot as text.";
    let addressed_text = format!("{prefix}{token}{argument}");
    let plain = "/model\t  --lane provider/model";
    let qualified_dm = "/compact@room_bot";
    let dm_argument = "\u{a0}Keep this  text.\nSecond line.";
    let dm_text = format!("{qualified_dm}{dm_argument}");
    let expected_dm = format!("/compact{dm_argument}");
    let not_ours = "/stop@other_bot";
    let foreign_text = format!("{prefix}{not_ours}\nhead");
    let quoted_token = "/restart@room_bot";
    let quoted_text = format!("{quoted_token}\nThis is ordinary prose.");
    let body = "😀 /stop@room_bot is an example.";
    let coded = "\t/stop head\n/restart";
    let prelude = "sample\n/new";
    let updates = [
        message(1, group(), Some(7), &addressed_text, json!([
            bot_command(prefix.encode_utf16().count(), token.len()),
            {"type":"code","offset":format!("{prefix}{token}\n😀  cwd: ").encode_utf16().count(),
                "length":"\"/tmp/work space\"".len()},
        ])),
        message(2, basic_group.clone(), None, plain, json!([])),
        message(3, dm.clone(), Some(7), &dm_text, json!([bot_command(0, qualified_dm.len())])),
        message(4, dm.clone(), None, &foreign_text, json!([bot_command(prefix.encode_utf16().count(), not_ours.len())])),
        message(5, dm.clone(), None, &quoted_text, json!([
            bot_command(0, quoted_token.len()),
            {"type":"blockquote","offset":0,"length":quoted_token.len()},
        ])),
        message(6, dm, None, body, json!([bot_command("😀 ".encode_utf16().count(), "/stop@room_bot".len())])),
        message(7, basic_group.clone(), None, coded, json!([
            {"type":"code","offset":1,"length":5},
        ])),
        message(8, basic_group.clone(), None, prelude, json!([
            {"type":"pre","offset":0,"length":7},
        ])),
        message(9, basic_group, None, plain, json!([
            {"type":"code","offset":9,"length":21},
        ])),
    ];
    let updates: Vec<_> = updates
        .into_iter()
        .enumerate()
        .map(|(index, message)| json!({"update_id":index + 1,"message":message}))
        .collect();
    poll.send(json!(updates))
        .expect("Telegram fixture update response");

    let (ack, _next_poll) = fixture.poll().await?;
    assert_eq!(ack["offset"], 10);
    let expected = [
        (
            "1",
            route(),
            format!("{prefix}/new{argument}"),
            format!("{prefix}/new\n😀  cwd: \nKeep @other_bot as text."),
            false,
        ),
        ("2", group_parent.clone(), plain.into(), plain.into(), false),
        ("3", dm_route, expected_dm.clone(), expected_dm, false),
        (
            "5",
            main_dm.clone(),
            quoted_text,
            "\nThis is ordinary prose.".into(),
            true,
        ),
        ("6", main_dm, body.into(), body.into(), false),
        ("7", group_parent.clone(), coded.into(), "\t head\n/restart".into(), true),
        ("8", group_parent.clone(), prelude.into(), "\n/new".into(), true),
        ("9", group_parent, plain.into(), "/model\t  ".into(), false),
    ];
    assert_eq!(fixture.store.pending()?, u64::try_from(expected.len())?);
    for (id, route, text, routing_text, blocked) in expected {
        let event = fixture
            .store
            .next(None)?
            .context("Owner input missing after poll ACK")?;
        assert_eq!(event.event["kind"], "message");
        let input = &event.event["input"];
        assert_eq!(input["messageId"], id);
        assert_eq!(input["route"], route);
        assert_eq!(input["text"], text);
        assert_eq!(input["routingText"], routing_text);
        assert_eq!(input["telegramProtectedCommand"], blocked);
        fixture
            .store
            .receipt(event.sequence, GatewayReceipt::Accepted)?;
    }
    fixture.hub.stop().await
}
