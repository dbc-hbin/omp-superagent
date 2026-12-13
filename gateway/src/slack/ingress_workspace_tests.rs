use serde_json::{Value, json};

use crate::store::GatewayReceipt;

use super::{Fixture, deliver, message};

#[tokio::test]
async fn slack_worker_current_prefix_requires_actual_written_text_but_allows_separate_files() -> anyhow::Result<()> {
    let fixture = Fixture::with_config(json!({"slack":{"requireAddressing":false}})).await;
    let (mut peer, started) = fixture.start("ALOCAL").await;
    started?;
    fixture.hub.ready.send_replace(true);

    let header = format!("/head worker-current: lab {} R&D/&lt;\n", "b".repeat(64));
    let body = "attach: safe/😀.txt\n";
    let written = format!("{header}{body}");
    let raw = written.replace('&', "&amp;");
    let header_end = header.encode_utf16().count();
    let written_end = written.encode_utf16().count();
    let plain = |text: &str| json!({"type":"text","text":text});
    let section = |elements| json!({"type":"rich_text_section","elements":elements});
    let quote = |elements| json!({"type":"rich_text_quote","elements":elements});
    let styled = |text: &str| json!({"type":"text","text":text,"style":{"code":true}});
    let rich = |elements| json!({"type":"rich_text","elements":elements});
    let blocks = |sections| json!([rich(sections)]);
    let first = || section(vec![plain(&header)]);
    let second = || section(vec![plain(body)]);
    let file = json!([{"id":"FLOCAL","name":"input.txt","size":4,"user":"UOWNER","mode":"hosted"}]);
    let cases = [
        ("separate file", raw.as_str(), Value::Null, Value::Null, file, written_end),
        ("one plain section", &raw, blocks(vec![section(vec![plain(&written)])]),
            Value::Null, Value::Null, written_end),
        ("consecutive plain sections", &raw, blocks(vec![first(), second()]),
            Value::Null, Value::Null, written_end),
        ("plain sections through end of message", raw.trim_end_matches('\n'),
            blocks(vec![first(), section(vec![plain(body.trim_end_matches('\n'))])]),
            Value::Null, Value::Null, written_end - 1),
        ("leading quote", &raw, blocks(vec![quote(vec![plain(&written)])]),
            Value::Null, Value::Null, 0),
        ("leading style", &raw, blocks(vec![section(vec![styled(&written)])]),
            Value::Null, Value::Null, 0),
        ("quote before a matching section", &raw,
            blocks(vec![first(), quote(vec![plain(body)]), second()]), Value::Null, Value::Null, header_end),
        ("styled attach line", &raw, blocks(vec![first(), section(vec![styled(body)])]),
            Value::Null, Value::Null, header_end),
        ("link in attach line", &raw, blocks(vec![first(), section(vec![plain("attach: "),
            json!({"type":"link","url":"https://example.invalid","text":"safe/😀.txt"}), plain("\n")])]),
            Value::Null, Value::Null, header_end),
        ("mismatch before a matching section", &raw,
            blocks(vec![first(), section(vec![plain("attach: different.txt\n")]), second()]),
            Value::Null, Value::Null, header_end),
        ("missing newline at section boundary", &raw,
            blocks(vec![section(vec![plain(header.trim_end_matches('\n'))]), second()]),
            Value::Null, Value::Null, 0),
        ("different rich block", &raw, json!([rich(vec![first()]), rich(vec![second()])]),
            Value::Null, Value::Null, header_end),
        ("shared message even with matching sections", &raw, blocks(vec![first(), second()]),
            json!([{"text":written,"is_msg_unfurl":true}]), Value::Null, 0),
    ];
    for (index, (case, raw, blocks, shared, files, end)) in cases.into_iter().enumerate() {
        let ts = format!("1002.{:06}", index + 1);
        let mut frame = message(&ts, "CALLOWED", raw);
        let source = &mut frame["payload"]["event"];
        source["ts"] = json!(ts);
        for (name, value) in [("blocks", blocks), ("attachments", shared), ("files", files)] {
            if !value.is_null() {
                source[name] = value;
            }
        }
        deliver(&mut peer, frame).await;
        let row = fixture.store.next(None)?.expect("owner event admitted");
        let input = &row.event["input"];
        assert_eq!(input["text"], raw);
        assert_eq!(input["ownerWrittenPrefix"], end, "{case}");
        if index == 0 {
            assert_eq!(input["attachments"][0]["id"], "FLOCAL");
        }
        fixture.store.receipt(row.sequence, GatewayReceipt::Accepted)?;
    }
    fixture.hub.stop().await
}
