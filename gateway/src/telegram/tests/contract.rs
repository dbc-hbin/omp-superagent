use anyhow::{Context as _, Result};
use serde_json::{Value, json};

use crate::store::GatewayReceipt;

use super::super::{
    ingress,
    model::Policy,
};
use super::{Fixture, group, route};

#[tokio::test]
async fn telegram_repair_claims_only_live_owner_text_without_changing_poll_offsets() -> Result<()> {
    let mut fixture = Fixture::start().await?;
    fixture.hub.ready.send_replace(true);
    let (_, reply) = fixture.poll().await?;
    let now = crate::store::now()? / 1000;
    let message = |id, text| json!({"message_id":id,"date":now,"chat":group(),"message_thread_id":7,
        "from":{"id":42,"is_bot":false},"text":text});
    let live = message(20, "/repair");
    let qualified = "/repair@room_bot\tCompare  first 😀\n   second";
    let mut suffixed = message(21, qualified);
    suffixed["entities"] = json!([{"type":"bot_command","offset":0,"length":"/repair@room_bot".len()}]);
    let mut quote = message(22, "/repair close");
    quote["entities"] = json!([{"type":"blockquote","offset":0,"length":7}]);
    let mut forwarded = message(23, "/repair answer ticket yes");
    forwarded["forward_origin"] = json!({"type":"hidden_user"});
    let mut stale = message(24, "/repair close");
    stale["date"] = json!(now - 600);
    let mut edited = message(25, "/repair close");
    edited["edit_date"] = json!(now);
    let mut wrong_bot = message(26, "/repair@other_bot close");
    wrong_bot["entities"] = json!([{"type":"bot_command","offset":0,"length":"/repair@other_bot".len()}]);
    let mut plain_entity = message(27, "/repair answer ticket two  words");
    plain_entity["entities"] = json!([{"type":"bot_command","offset":0,"length":7}]);
    reply.send(json!([
        {"update_id":4,"message":live},
        {"update_id":5,"message":live},
        {"update_id":6,"message":suffixed},
        {"update_id":7,"message":quote},
        {"update_id":8,"message":forwarded},
        {"update_id":9,"message":stale},
        {"update_id":10,"edited_message":edited},
        {"update_id":11,"message":wrong_bot},
        {"update_id":12,"message":suffixed},
        {"update_id":13,"message":plain_entity},
    ])).expect("poll receiver");
    let (next, _outstanding) = fixture.poll().await?;
    assert_eq!(next["offset"], 14);
    let raw = fixture.store.claim_repair()?.context("ordinary owner command")?;
    assert_eq!(raw["messageId"], "20");
    assert_eq!(raw["route"], route());
    assert_eq!(raw["routingText"], "/repair");
    let native = fixture.store.claim_repair()?.context("qualified owner command")?;
    assert_eq!(native["messageId"], "21");
    assert_eq!(native["text"], qualified);
    assert_eq!(native["routingText"], "/repair Compare  first 😀\n   second");
    let plain = fixture.store.claim_repair()?.context("unqualified native text")?;
    assert_eq!(plain["messageId"], "27");
    assert_eq!(plain["routingText"], "/repair answer ticket two  words");
    assert!(fixture.store.claim_repair()?.is_none());
    for id in ["22", "25"] {
        let delivered = fixture.store.next(None)?.context("unrelated HEAD input")?;
        assert_eq!(delivered.event["input"]["messageId"], id);
        fixture.store.receipt(delivered.sequence, GatewayReceipt::Accepted)?;
    }
    assert!(fixture.store.next(None)?.is_none());
    fixture.hub.stop().await
}

#[tokio::test]
async fn poll_ack_only_follows_durable_identity_bound_admission() -> Result<()> {
    let mut fixture = Fixture::start().await?;
    assert!(fixture.calls.try_recv().is_err());
    fixture.hub.ready.send_replace(true);
    let (first, reply) = fixture.poll().await?;
    assert!(first.get("offset").is_none());
    let inbound = json!({"message_id":10,"date":100,"chat":group(),"message_thread_id":7,
        "from":{"id":42,"is_bot":false},"text":"/status@ROOM_bot  keep 😀",
        "entities":[{"type":"bot_command","offset":0,"length":16}]});
    reply
        .send(json!([{"update_id":4,"message":inbound}]))
        .expect("poll receiver");

    let (second, reply) = fixture.poll().await?;
    let original = fixture
        .store
        .next(None)?
        .context("Cursor advanced before durable message")?;
    assert_eq!(
        original.event,
        json!({
            "kind":"message","input":{"id":"telegram:900:-100:10:original","route":route(),
                "messageId":"10","receivedAt":100000,"text":"/status  keep 😀",
                "routingText":"/status  keep 😀","attachments":[],
                "telegramOriginalText":"/status@ROOM_bot  keep 😀","telegramProtectedCommand":false}
        })
    );
    assert_eq!(
        fixture.store.get_meta("telegram:900:offset")?.as_deref(),
        Some("5")
    );
    assert_eq!(second["offset"], 5);
    fixture
        .store
        .receipt(original.sequence, GatewayReceipt::Accepted)?;

    let approval = json!({"id":"a-original","target":"main","generation":3,"requestId":"native-request",
        "route":route(),"request":{"method":"confirm","title":"Original","message":"Proceed?"},
        "state":"pending","remoteId":null});
    assert_eq!(
        fixture
            .hub
            .effect("showApproval", &[approval.clone()])
            .await?,
        "123"
    );
    let card = fixture
        .remote
        .card
        .lock()
        .expect("card state")
        .clone()
        .context("Telegram approval card not sent")?;
    let mut wrong = card.clone();
    wrong["message_thread_id"] = json!(8);
    let action = &card["reply_markup"]["inline_keyboard"][0][0]["callback_data"];
    let callback = |id: &str, message: Value| {
        json!({
            "id":id,"from":{"id":42,"is_bot":false},"data":action,"message":message
        })
    };
    reply
        .send(json!([
            {"update_id":5,"callback_query":callback("wrong-thread",wrong)},
            {"update_id":6,"callback_query":callback("exact-original",card.clone())},
            {"update_id":7,"callback_query":callback("exact-original",card.clone())},
        ]))
        .expect("poll receiver");
    fixture.feedback("wrong-thread", true).await?;
    fixture.feedback("exact-original", false).await?;
    let (last, _outstanding) = fixture.poll().await?;
    assert_eq!(last["offset"], 8);
    assert_eq!(
        fixture.store.get_meta("telegram:900:offset")?.as_deref(),
        Some("8")
    );
    assert_eq!(fixture.store.pending()?, 1);
    assert_eq!(
        fixture
            .remote
            .card
            .lock()
            .expect("card state")
            .as_ref()
            .context("card")?["reply_markup"]["inline_keyboard"],
        json!([])
    );
    let mut approval = approval;
    approval["remoteId"] = json!("123");
    assert_eq!(
        fixture.hub.effect("showApproval", &[approval]).await?,
        "123"
    );
    assert_eq!(
        fixture
            .remote
            .card
            .lock()
            .expect("card state")
            .as_ref()
            .context("card")?["reply_markup"]["inline_keyboard"],
        json!([]),
        "queued answer must not reopen closed controls"
    );
    fixture.hub.stop().await?;
    Ok(())
}

#[test]
fn telegram_routing_view_uses_utf16_text_entities_without_changing_the_message() -> Result<()> {
    let me = serde_json::from_value(json!({"id":900,"is_bot":true,"username":"room_bot"}))?;
    let policy = Policy::new("42", &["-100".to_owned()])?;
    let text = "😀 Retry callback\ncopied plan\nmore history\nline two\nfirst();\nsecond();\nchecktokenresult";
    let entity = |kind, span: &str| -> Result<Value> {
        let offset = text.find(span).context("entity fixture missing")?;
        Ok(json!({"type":kind,"offset":text[..offset].encode_utf16().count(),
            "length":span.encode_utf16().count()}))
    };
    let message = serde_json::from_value(json!({
        "message_id":10,"date":100,"chat":group(),"message_thread_id":7,
        "from":{"id":42,"is_bot":false},"text":text,
        "entities":[entity("code", "token")?,entity("bold", "callback")?,
            entity("blockquote", "copied plan")?,entity("pre", "first();\nsecond();")?,
            entity("expandable_blockquote", "more history\nline two")?],
        "caption_entities":[{"type":"code","offset":1,"length":2}]
    }))?;
    let input = ingress::normalize(&policy, &me, &message).context("owner message rejected")?;
    let input = serde_json::to_value(input)?;
    assert_eq!(input["id"], "telegram:900:-100:10:original");
    assert_eq!(input["messageId"], "10");
    assert_eq!(input["text"], text);
    assert_eq!(input["routingText"], "😀 Retry callback\n\n\n\n\n\ncheck result");
    Ok(())
}
