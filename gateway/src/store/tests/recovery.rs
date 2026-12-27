use anyhow::{Context, Result};
use serde_json::{Value, json};

use super::{GatewayReceipt, Store, Temp};

fn route() -> Value {
    json!({"platform":"telegram","accountId":"bot","authorityId":"owner",
        "guildId":null,"channelId":"chat","threadId":null,"topicId":"original"})
}

fn message(id: &str, text: &str) -> Value {
    json!({"kind":"message","input":{"id":id,"text":text,"route":route(),
        "messageId":id,"receivedAt":123,"attachments":[]}})
}

#[test]
fn overlapping_history_gaps_keep_distinct_durable_recovery_positions() -> Result<()> {
    let root = Temp::create("gateway-store")?;
    let store = Store::open(&root.0)?;
    let first_gap = json!({"kind":"reconnect","historyRecovery":true,
        "historyPlatform":"slack","historyBeforeUs":1_750_000_000_000_102_i64});
    let second_gap = json!({"kind":"reconnect","historyRecovery":true,
        "historyPlatform":"slack","historyBeforeUs":1_750_000_000_000_104_i64});
    let mut slash = message("slash", "/new");
    slash["input"]["messageId"] = Value::Null;
    let live = message("live", "live followup");
    let missed = message("missed", "offline");

    assert!(store.admit(&first_gap)?);
    let first = store.next(None)?.context("First gap was not queued")?;
    store.attempt(first.sequence)?;
    assert!(store.admit(&slash)?);
    assert!(store.admit(&second_gap)?);
    assert!(store.admit(&live)?);
    assert_eq!(store.history_fence(first.sequence, "slack")?, first_gap["historyBeforeUs"].as_i64());
    assert_eq!(store.history_fence(first.sequence, "discord")?, None);
    assert_eq!(
        store.ordered_history(&route(), None, vec![missed["input"].clone(), live["input"].clone()])?,
        [missed["input"].clone()],
    );
    store.receipt(first.sequence, GatewayReceipt::Accepted)?;
    let command = store.next(None)?.context("The intervening command was lost")?;
    assert_eq!(command.event, slash);
    store.receipt(command.sequence, GatewayReceipt::Accepted)?;
    let second = store.next(None)?.context("The second gap was lost")?;
    assert_eq!(second.event, second_gap);
    assert_ne!(second.sequence, first.sequence);
    assert_eq!(store.history_fence(second.sequence, "slack")?, second_gap["historyBeforeUs"].as_i64());
    assert_eq!(store.history_fence(first.sequence, "slack")?, None);
    assert_eq!(store.get_meta("gateway:history-sequence")?, Some(second.sequence.to_string()));
    store.receipt(second.sequence, GatewayReceipt::Accepted)?;
    assert_eq!(store.next(None)?.context("Live followup was lost")?.event, live);
    Ok(())
}

#[test]
fn quarantine_prioritizes_barriers_then_exact_whitespace_recovery_controls() -> Result<()> {
    let root = Temp::create("gateway-store")?;
    let store = Store::open(&root.0)?;
    let held_message = message("held", "unresolved ordinary input");
    assert!(store.admit(&held_message)?);
    let held = store.next(None)?.context("Original message was not queued")?;
    store.attempt(held.sequence)?;
    store.receipt(held.sequence, GatewayReceipt::Unresolved)?;

    let ordinary = message("ordinary", "ordinary input");
    assert!(store.admit(&ordinary)?);
    assert!(store.admit(&json!({"kind":"reconnect"}))?);
    assert!(store.admit(&json!({"kind":"reconnect","barrier":null}))?);
    let malformed = [
        "/restart now",
        "/stop head now",
        "/stop lane",
        "/stophead",
        "/stop Head",
        "/Stop head",
        "/stop\u{85}head",
        "\u{180e}/restart",
        "/stop\u{200b}head",
        "/stop \u{200b}head",
        "/stop\u{0} head",
        "/restart\u{0}",
        "/restart\u{0}now",
    ];
    for (index, text) in malformed.iter().enumerate() {
        assert!(store.admit(&message(&format!("malformed-{index}"), text))?);
    }
    for (index, text) in ["/restart", "/stop", "/stop \t head"].iter().enumerate() {
        let mut protected = message(&format!("protected-{index}"), text);
        protected["input"]["telegramProtectedCommand"] = json!(true);
        assert!(store.admit(&protected)?);
    }
    let mut legacy_masked = message("legacy-masked", "/stop head");
    legacy_masked["input"]["routingText"] = json!("");
    assert!(store.admit(&legacy_masked)?);
    let whitespace = "\t\n\u{b}\u{c}\r \u{a0}\u{1680}\u{2000}\u{2001}\u{2002}\u{2003}\u{2004}\
        \u{2005}\u{2006}\u{2007}\u{2008}\u{2009}\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}";
    let mut verified = message("verified-telegram", "/stop head");
    verified["input"]["telegramProtectedCommand"] = json!(false);
    verified["input"]["routingText"] = json!("");
    let mut slack = message("slack", "/stop head");
    slack["input"]["route"]["platform"] = json!("slack");
    slack["input"]["routingText"] = json!("");
    let controls = [
        message(
            "stop-head",
            &format!("{whitespace}/stop{whitespace}head{whitespace}"),
        ),
        message("restart", "\n\u{feff} /restart\u{3000}\t"),
        message("stop", "\u{a0} /stop\r "),
        verified,
        slack,
    ];
    let barrier = json!({"kind":"reconnect","barrier":"initial"});
    for event in controls.iter().chain([&barrier]) {
        assert!(store.admit(event)?);
    }
    drop(store);
    let store = Store::open(&root.0)?;
    let original = store
        .next(Some(held.sequence))?
        .context("Held message lookup failed")?;
    assert_eq!(original.event, held_message);
    for original in [&barrier].into_iter().chain(&controls) {
        let queued = store.next(None)?.context("Expected original recovery event")?;
        assert_eq!(&queued.event, original);
        store.receipt(queued.sequence, GatewayReceipt::Accepted)?;
    }
    let queued = store.next(None)?.context("Quarantine was lost")?;
    assert_eq!(queued.sequence, held.sequence);
    assert_eq!(queued.event, held_message);
    assert_eq!(queued.reconciliation, None);
    assert_eq!(store.pending()?, u64::try_from(malformed.len())? + 8);
    store.receipt(held.sequence, GatewayReceipt::Rejected)?;
    let next = store.next(None)?.context("Ordinary ordering was lost")?;
    assert_eq!(next.event, ordinary);
    Ok(())
}
