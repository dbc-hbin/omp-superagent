use serde_json::{Value, json};

use crate::store::GatewayReceipt;

use super::{Fixture, deliver, message};

const ROOT: &str = "1000.000001";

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

enum Source {
    Original,
    Edit(&'static str),
    Attachment,
    FileShare,
}

#[tokio::test]
async fn addressed_workspace_routing_preserves_raw_slack_sources_in_socket_and_history() -> anyhow::Result<()> {
    use Source::{Attachment, Edit, FileShare, Original};

    let fixture = Fixture::with_config(json!({"slack":{"requireAddressing":true}})).await;
    let (mut peer, started) = fixture.start("ALOCAL").await;
    started?;
    fixture.hub.ready.send_replace(true);
    let thread = json!({"platform":"slack","accountId":"TLOCAL:UBOT","authorityId":"UOWNER",
        "guildId":"TLOCAL","channelId":"CALLOWED","threadId":ROOT});
    let user = || json!({"type":"user","user_id":"UBOT"});
    let plain = |text| json!({"type":"text","text":text});
    let section = |elements| json!({"type":"rich_text_section","elements":elements});
    let rich = |elements| json!([{"type":"rich_text","elements":elements}]);
    let cases = [
        ("<@UBOT> cwd: /srv/repo\nReview callback", Value::Null, Some("cwd: /srv/repo\nReview callback"), Original),
        ("<@UBOT>\nCWD: \"/srv/project space\"\nInspect source", rich(vec![
            section(vec![user(), json!({"type":"text","text":"\nCWD: \"/srv/project space\"\nInspect source"})])
        ]), Some("CWD: \"/srv/project space\"\nInspect source"), Original),
        ("<@UBOT>\nCWD: \"/srv/project space\"\nInspect source", rich(vec![
            section(vec![user(), plain("\n"), plain("CW"), plain("D: \"/srv/pro"),
                plain("ject space\""), plain("\n"),
                json!({"type":"text","text":"Inspect source","style":{"bold":true}})])
        ]), Some("CWD: \"/srv/project space\"\nInspect source"), Original),
        ("<@UBOT> cwd: /srv/repo", rich(vec![
            section(vec![user(), plain(" cwd: /srv/"), plain("repo"), plain("")])
        ]), Some("cwd: /srv/repo"), Original),
        ("<@UBOT> cwd: /srv/repo", rich(vec![
            section(vec![user(), plain(" cwd: /srv/"), plain("repo"), plain("-extra")])
        ]), None, Original),
        ("<@UBOT> cwd: /srv/repo\nInspect", rich(vec![
            section(vec![user(), plain(" cwd: /srv/"),
                json!({"type":"text","text":"repo","style":{"bold":true}}), plain("\nInspect")])
        ]), None, Original),
        ("<@UBOT> cwd: \"/srv/A &amp; B &lt;x&gt; &amp;lt;\"\nInspect", rich(vec![
            section(vec![user(), plain(" cwd: \"/srv/A &"), plain(" B <x> &lt;\"\nInspect")])
        ]), Some("cwd: \"/srv/A &amp; B &lt;x&gt; &amp;lt;\"\nInspect"), Original),
        ("<@UBOT> cwd: \"/srv/A &amp;lt;\"\nInspect", rich(vec![
            section(vec![user(), plain(" cwd: \"/srv/A <\"\nInspect")])
        ]), None, Original),
        ("<@UBOT> cwd: \"/srv/A &amp; B\"\nInspect", rich(vec![
            section(vec![user(), plain(" cwd: \"/srv/A &amp; B\"\nInspect")])
        ]), None, Original),
        ("<@UBOT> cwd: /srv/other\nCheck edited task", Value::Null,
            Some("cwd: /srv/other\nCheck edited task"), Edit("4e3e545e7aa152097dfff7d0")),
        // Another actual mention can admit the message without proving the
        // leading token or header came from ordinary owner text.
        ("<@UBOT> cwd: /srv/example\nCheck a later mention", rich(vec![
            json!({"type":"rich_text_quote","elements":[section(vec![user()])]}),
            section(vec![json!({"type":"text","text":"Check a later mention "}), user()])
        ]), None, Original),
        ("<@UBOT> cwd: /srv/example\nInspect", rich(vec![
            section(vec![user(), json!({"type":"text","text":" cwd: /srv/example\nInspect","style":{"code":true}})])
        ]), None, Original),
        ("<@UBOT> cwd: /srv/example\nInspect", rich(vec![
            section(vec![json!({"type":"user","user_id":"UBOT","style":{"strike":true}}),
                json!({"type":"text","text":" cwd: /srv/example\nInspect"})])
        ]), None, Original),
        ("<@UBOT> cwd: /srv/example\nInspect", rich(vec![
            section(vec![user(), json!({"type":"text","text":" cwd: /srv/example-other\nInspect"})])
        ]), None, Original),
        ("Ask <@UBOT> cwd: /srv/example\nInspect", Value::Null, None, Original),
        ("<@UBOT>cwd: /srv/example\nInspect", Value::Null, None, Original),
        ("<@UBOT> <@UBOT> cwd: /srv/example\nInspect", Value::Null, None, Original),
        ("<@UBOT> please check\ncwd: /srv/example\nInspect", Value::Null,
            Some("please check\ncwd: /srv/example\nInspect"), Original),
        ("<@UBOT> Continue work on the login callback", Value::Null,
            Some("Continue work on the login callback"), Original),
        ("<@UBOT> Continue work on the login callback", rich(vec![
            section(vec![user(), plain(" Continue work on "), plain("the login callback")])
        ]), Some("Continue work on the login callback"), Original),
        ("<@UBOT> Continue work on A &amp; B &lt;callback&gt; &amp;lt;", Value::Null,
            Some("Continue work on A & B <callback> &lt;"), Original),
        ("<@UBOT> Continue work on A &amp; B &lt;callback&gt; &amp;lt;", rich(vec![
            section(vec![user(), plain(" Continue work on A &"), plain(" B <callback> &lt;")])
        ]), Some("Continue work on A & B <callback> &lt;"), Original),
        ("<@UBOT> Continue work on A &amp; B &lt;callback&gt; &amp;lt;", rich(vec![
            section(vec![user(), plain(" Continue work on A & B <callback> <")])
        ]), None, Original),
        ("<@UBOT> Continue work on A &amp; B", rich(vec![
            section(vec![user(), plain(" Continue work on A &amp; B")])
        ]), None, Original),
        ("<@UBOT> Continue work on the login callback\nfrom where we left off", rich(vec![
            section(vec![user(), plain(" Continue work on the login callback\n"),
                plain("starting over")])
        ]), None, Original),
        ("<@UBOT> Continue work on the login callback", rich(vec![
            section(vec![user()]),
            json!({"type":"rich_text_quote","elements":[plain("Continue work on the login callback")]})
        ]), None, Original),
        ("<@UBOT> &gt;&gt;&gt; Example\nContinue work on the login callback", Value::Null, None, Original),
        ("<@UBOT> ```\nExample\n```\nContinue work on the login callback", Value::Null, None, Original),
        ("<@UBOT>\n    Continue work on the login callback", Value::Null, None, Original),
        ("<@UBOT> /new cwd: /srv/example\nInspect", Value::Null, None, Original),
        ("<@UBOT> !choose 1000.000001 2", Value::Null, None, Original),
        ("<@UBOT> \u{feff}!choose 1000.000001 2", Value::Null, None, Original),
        ("<@UBOT> !new cwd: /srv/example\nInspect", Value::Null, None, Edit("4e314af9b65374749cb28aab")),
        ("<@UBOT> cwd: /srv/example\nInspect attachment", Value::Null, None, Attachment),
        ("<@UBOT> cwd: /srv/example\nInspect file", Value::Null, None, FileShare),
    ];
    for (index, (text, blocks, routing, shape)) in cases.into_iter().enumerate() {
        let ts = format!("1000.{:06}", index + 2);
        let mut frame = message(&ts, "CALLOWED", text);
        let source = &mut frame["payload"]["event"];
        source["thread_ts"] = json!(ROOT);
        source["ts"] = json!(ts);
        if !blocks.is_null() {
            source["blocks"] = blocks;
        }
        let revision = match shape {
            Original => "original".to_owned(),
            Edit(hash) => {
                source["edited"] = json!({"user":"UOWNER","ts":"1001.000000"});
                format!("edit:1001.000000:{hash}")
            }
            Attachment => {
                source["attachments"] = json!([{"text":"Shared prose"}]);
                "original".to_owned()
            }
            FileShare => {
                source["subtype"] = json!("file_share");
                source["files"] = json!([{"id":"FOWNED","user":"UOWNER","name":"note.txt","size":4}]);
                "original".to_owned()
            }
        };
        *fixture.state.card.lock().await = source.clone();
        let history = fixture.hub.effect("fetchAfter", &[thread.clone(), json!(ROOT)]).await?;
        let [input] = history.as_array().expect("Slack history input").as_slice() else {
            panic!("expected one history input for {ts}: {history}");
        };
        assert_eq!(input["text"], text, "raw source text ({ts})");
        assert_eq!(input["route"], thread, "original Slack route ({ts})");
        assert_eq!(input["messageId"], ts, "physical message ID ({ts})");
        assert_eq!(input["id"], format!("slack:TLOCAL:UBOT:CALLOWED:{ts}:{revision}"));
        assert_eq!(input.get("routingText"), routing.map(Value::from).as_ref(), "routing ({ts}): {text}");
        if !matches!(shape, Original) {
            assert!(input.get("slackVerifiedRoutingBody").is_none(), "no split proof ({ts})");
        }
        if matches!(shape, Attachment | FileShare) {
            assert_eq!(input["unresolvedReply"], true, "attachment policy ({ts})");
        }
        if matches!(shape, FileShare) {
            assert_eq!(input["attachments"], json!([{
                "id":"FOWNED","name":"note.txt","url":"slack-file:FOWNED","size":4
            }]), "owned file metadata ({ts})");
        }
        if source.get("edited").is_some() {
            frame["payload"]["event"] = json!({"type":"message","subtype":"message_changed",
                "channel":"CALLOWED","message":source.clone()});
        }
        deliver(&mut peer, frame).await;
        let row = fixture.store.next(None)?.expect("Socket Mode admits the same source");
        assert_eq!(row.event["input"], *input, "history and Socket Mode parity ({ts})");
        fixture.store.receipt(row.sequence, GatewayReceipt::Accepted)?;
    }
    let dm_text = "<@UBOT> cwd: /srv/repo\nReview callback";
    deliver(&mut peer, message("addressed-dm", "DOWNER", dm_text)).await;
    let row = fixture.store.next(None)?.expect("owner DM remains exempt");
    assert_eq!(row.event["input"]["text"], dm_text);
    assert!(row.event["input"].get("routingText").is_none());
    assert!(row.event["input"].get("slackVerifiedRoutingBody").is_none());
    fixture.hub.stop().await
}

#[tokio::test]
async fn slack_addressed_channel_root_carries_proof_only_for_the_actual_workspace_body() -> anyhow::Result<()> {
    let fixture = Fixture::with_config(json!({"slack":{"requireAddressing":true}})).await;
    let (mut peer, started) = fixture.start("ALOCAL").await;
    started?;
    fixture.hub.ready.send_replace(true);
    let parent = json!({"platform":"slack","accountId":"TLOCAL:UBOT","authorityId":"UOWNER",
        "guildId":"TLOCAL","channelId":"CALLOWED","threadId":null});
    let body = "Read @README.md";
    let raw = format!("<@UBOT> cwd: /srv/repo\n{body}");
    for verified in [true, false] {
        let ts = if verified { "1000.000003" } else { "1000.000004" };
        let mut frame = message(ts, "CALLOWED", &raw);
        let source = &mut frame["payload"]["event"];
        source["ts"] = json!(ts);
        let task = if verified { json!({"type":"text","text":body}) }
            else { json!({"type":"text","text":body,"style":{"code":true}}) };
        source["blocks"] = json!([{"type":"rich_text","elements":[{"type":"rich_text_section","elements":[
            {"type":"user","user_id":"UBOT"},{"type":"text","text":" cwd: /srv/repo\n"},task
        ]}]}]);
        *fixture.state.card.lock().await = source.clone();
        let history = fixture.hub.effect("fetchAfter", &[parent.clone(), json!(ROOT)]).await?;
        deliver(&mut peer, frame).await;
        let row = fixture.store.next(None)?.expect("exact addressed root source");
        let input = &row.event["input"];
        assert_eq!(input["text"], raw);
        assert_eq!(input["routingText"], format!("cwd: /srv/repo\n{body}"));
        assert_eq!(input.get("slackVerifiedRoutingBody"), verified.then_some(&Value::Bool(true)));
        assert_eq!(history, json!([input]));
        fixture.store.receipt(row.sequence, GatewayReceipt::Accepted)?;
    }
    fixture.hub.stop().await
}

#[tokio::test]
async fn addressed_slack_split_preserves_inline_styles_and_requires_proof_beyond_cwd() -> anyhow::Result<()> {
    let fixture = Fixture::with_config(json!({"slack":{"requireAddressing":true}})).await;
    let (mut peer, started) = fixture.start("ALOCAL").await;
    started?;
    fixture.hub.ready.send_replace(true);
    let thread = json!({"platform":"slack","accountId":"TLOCAL:UBOT","authorityId":"UOWNER",
        "guildId":"TLOCAL","channelId":"CALLOWED","threadId":ROOT});
    let address = || json!({"type":"user","user_id":"UBOT"});
    let plain = |text| json!({"type":"text","text":text});
    let code = |text| json!({"type":"text","text":text,"style":{"code":true}});
    let section = |elements| json!({"type":"rich_text_section","elements":elements});
    let rich = |elements| json!([{"type":"rich_text","elements":elements}]);
    let cases = [
        ("<@UBOT> Split this into a new thread: check `A &amp; B &amp;lt;.rs`", rich(vec![
            section(vec![address(), plain(" Split this into a new"), plain(" thread: check "),
                code("A & B &lt;.rs")]),
        ]), Some("Split this into a new thread: check `A & B &lt;.rs`"), true),
        ("<@UBOT> Split this into a new thread: check `A &amp;lt;.rs`", rich(vec![
            section(vec![address(), plain(" Split this into a new thread: check "), code("A <.rs")]),
        ]), None, false),
        // A protected directive whose formatting is missing from raw text cannot become plain.
        ("<@UBOT> Split this into a new thread: check `callback.rs`", rich(vec![
            section(vec![address(), plain(" "), code("Split this into a new thread"),
                plain(": check "), code("callback.rs")]),
        ]), None, false),
        ("<@UBOT> Split this into a *new thread*: check `callback.rs`", rich(vec![
            section(vec![address(), plain(" Split this into a "),
                json!({"type":"text","text":"new thread","style":{"bold":true}}),
                plain(": check "), code("callback.rs")]),
        ]), Some("Split this into a *new thread*: check `callback.rs`"), true),
        ("<@UBOT> `!new` check callback.rs", rich(vec![
            section(vec![address(), plain(" "), code("!new"), plain(" check callback.rs")]),
        ]), None, false),
        ("<@UBOT> cwd: \"/srv/A &amp; B\"\nSplit this into a new thread: check `A &amp;lt;.rs`", rich(vec![
            section(vec![address(), plain(" cwd: \"/srv/A & B\"\n"),
                plain("Split this into a new thread: check "), code("A &lt;.rs")]),
        ]), Some("cwd: \"/srv/A &amp; B\"\nSplit this into a new thread: check `A &amp;lt;.rs`"), true),
        ("<@UBOT> cwd: /srv/repo\nSplit this into a new thread: check callback.rs", Value::Null,
            Some("cwd: /srv/repo\nSplit this into a new thread: check callback.rs"), true),
        // A matching workspace header alone is not a proof of the following instruction.
        ("<@UBOT> cwd: /srv/repo\nSplit this into a new thread: check callback.rs", rich(vec![
            section(vec![address(), plain(" cwd: /srv/repo\n")]),
            json!({"type":"rich_text_quote","elements":[plain("Split this into a new thread: check callback.rs")]}),
        ]), Some("cwd: /srv/repo\nSplit this into a new thread: check callback.rs"), false),
        ("<@UBOT> cwd: /srv/repo\nSplit this into a new thread: check callback.rs", rich(vec![
            section(vec![address(), plain(" cwd: /srv/repo\n"),
                code("Split this into a new thread"), plain(": check callback.rs")]),
        ]), Some("cwd: /srv/repo\nSplit this into a new thread: check callback.rs"), false),
        ("<@UBOT> cwd: /srv/repo\nSplit this into a new thread: check `callback.rs`", rich(vec![
            section(vec![address(), plain(" cwd: /srv/repo\nSplit this into a new thread: check "),
                code("different.rs")]),
        ]), Some("cwd: /srv/repo\nSplit this into a new thread: check `callback.rs`"), false),
        ("<@UBOT> cwd: /srv/repo\n    Split this into a new thread: check callback.rs", Value::Null,
            Some("cwd: /srv/repo\n    Split this into a new thread: check callback.rs"), false),
        ("<@UBOT> cwd: /srv/repo\n&gt; Split this into a new thread: check callback.rs", Value::Null,
            Some("cwd: /srv/repo\n&gt; Split this into a new thread: check callback.rs"), false),
        ("<@UBOT> cwd: /srv/repo\n!new check callback.rs", Value::Null,
            Some("cwd: /srv/repo\n!new check callback.rs"), false),
    ];
    for (index, (text, blocks, routing, verified_body)) in cases.into_iter().enumerate() {
        let ts = format!("1000.{:06}", index + 2);
        let mut frame = message(&ts, "CALLOWED", text);
        let source = &mut frame["payload"]["event"];
        source["thread_ts"] = json!(ROOT);
        source["ts"] = json!(ts);
        if !blocks.is_null() {
            source["blocks"] = blocks;
        }
        *fixture.state.card.lock().await = source.clone();
        let history = fixture.hub.effect("fetchAfter", &[thread.clone(), json!(ROOT)]).await?;
        let [input] = history.as_array().expect("Slack history input").as_slice() else {
            panic!("expected one history input for {ts}: {history}");
        };
        assert_eq!(input["text"], text, "raw source ({ts})");
        assert_eq!(input.get("routingText"), routing.map(Value::from).as_ref(), "routing ({ts}): {text}");
        assert_eq!(input.get("slackVerifiedRoutingBody"), verified_body.then_some(&Value::Bool(true)),
            "workspace body proof ({ts}): {text}");
        deliver(&mut peer, frame).await;
        let row = fixture.store.next(None)?.expect("Socket Mode admits the same source");
        assert_eq!(row.event["input"], *input, "history and Socket Mode parity ({ts})");
        fixture.store.receipt(row.sequence, GatewayReceipt::Accepted)?;
    }
    fixture.hub.stop().await
}

#[tokio::test]
async fn slack_unaddressed_routing_proof_requires_the_entire_original_in_socket_and_history() -> anyhow::Result<()> {
    let plain = |text| json!({"type":"text","text":text});
    let code = |text| json!({"type":"text","text":text,"style":{"code":true}});
    let rich = |kind, elements| json!([{"type":"rich_text","elements":[{"type":kind,"elements":elements}]}]);
    let section = |runs| rich("rich_text_section", runs);
    let split = "Split this into a new thread: check `A &amp;lt;.rs`";
    let choice = "  !choose 1000.000001\t/srv/A &amp; B";
    // Whether each source carries proof, and whether it bypasses required addressing.
    let cases = [
        (split, Value::Null, true, false),
        (split, section(vec![plain("Split this into a new thread: check "), code("A &lt;.rs")]), true, false),
        (split, section(vec![code("Split this into a new thread"), plain(": check "), code("A &lt;.rs")]), false, false),
        (split, section(vec![plain("Split this into a new thread: check "), code("A <.rs")]), false, false),
        (split, rich("rich_text_quote", vec![plain(split)]), false, false),
        (split, json!([{"type":"section","text":{"type":"mrkdwn","text":split}}]), false, false),
        ("<@UBOT> Split this into a new thread: Review",
            json!([{"type":"section","text":{"type":"plain_text","text":"Displayed as ordinary data"}}]), false, false),
        ("cwd: /srv/repo\nSplit this into a new thread: Review", Value::Null, true, false),
        ("cwd: /srv/repo\n/super-plan Review", section(vec![plain("cwd: /srv/repo\n/super-plan Review")]), true, false),
        ("cwd: /srv/repo\n/super-plan Review", section(vec![plain("cwd: /srv/repo\n"), code("/super-plan Review")]), false, false),
        ("!new cwd: /srv/repo\n/super-plan Review", section(vec![plain("!new cwd: /srv/repo\n/super-plan Review")]), true, true),
        ("!new cwd: /srv/repo\n/super-plan Review", section(vec![plain("!new cwd: /srv/repo\n"), code("/super-plan Review")]), false, true),
        ("cwd: /srv/repo\n    Split this into a new thread: Review", Value::Null, false, false),
        ("cwd: /srv/repo\nSplit this into a new thread: Review", json!([{"type":"rich_text","elements":[
            {"type":"rich_text_section","elements":[plain("cwd: /srv/repo\n")]},
            {"type":"rich_text_preformatted","elements":[plain("Split this into a new thread: Review")]}
        ]}]), false, false),
        ("2", section(vec![plain("2")]), true, false),
        ("2", section(vec![code("2")]), false, false),
        ("callback-repo", Value::Null, true, false),
        ("/srv/A &amp; B", section(vec![plain("/srv/A & B")]), true, false),
        ("/srv/A &amp; B", section(vec![code("/srv/A & B")]), false, false),
        ("cwd: /srv/repo\n", section(vec![plain("cwd: /srv/repo\n")]), true, false),
        ("!choose 1000.000001 2", Value::Null, true, true),
        (choice, section(vec![plain("  !choose "), plain("1000.000001\t/srv/A & B")]), true, true),
        (choice, section(vec![plain("  "), code("!choose 1000.000001\t/srv/A & B")]), false, false),
        (choice, rich("rich_text_quote", vec![plain("  !choose 1000.000001\t/srv/A & B")]), false, false),
        (choice, section(vec![plain("  !choose 1000.000001\t/srv/A "), plain("&amp; B")]), false, false),
        ("    !choose 1000.000001 2", Value::Null, false, false),
        ("/new Review", Value::Null, false, false),
    ];
    let thread = json!({"platform":"slack","accountId":"TLOCAL:UBOT","authorityId":"UOWNER",
        "guildId":"TLOCAL","channelId":"CALLOWED","threadId":ROOT});

    for require_addressing in [false, true] {
        let fixture = Fixture::with_config(json!({"slack":{"requireAddressing":require_addressing}})).await;
        let (mut peer, started) = fixture.start("ALOCAL").await;
        started?;
        fixture.hub.ready.send_replace(true);
        for (index, (text, blocks, proof, bypass)) in cases.iter().enumerate() {
            let ts = format!("1002.{:06}", index + 1);
            let mut frame = message(&ts, "CALLOWED", text);
            let source = &mut frame["payload"]["event"];
            source["thread_ts"] = json!(ROOT);
            source["ts"] = json!(ts);
            if !blocks.is_null() {
                source["blocks"] = blocks.clone();
            }
            *fixture.state.card.lock().await = source.clone();
            let history = fixture.hub.effect("fetchAfter", &[thread.clone(), json!(ROOT)]).await?;
            deliver(&mut peer, frame).await;
            let row = fixture.store.next(None)?;
            let witness = format!("{text:?} ({ts}, requires addressing: {require_addressing})");
            if !require_addressing || *bypass {
                let [input] = history.as_array().expect("Slack history input").as_slice() else {
                    panic!("expected one history input for {witness}: {history}");
                };
                let expected = text.strip_prefix("!new ").map_or_else(|| (*text).to_owned(), |args| format!("/new {args}"));
                assert_eq!(input["text"], expected, "canonical source: {witness}");
                assert_eq!(input["messageId"], ts, "same physical source: {witness}");
                assert!(input.get("routingText").is_none(), "no address projected: {witness}");
                assert_eq!(input.get("slackVerifiedRoutingBody"), proof.then_some(&Value::Bool(true)),
                    "entire original proof: {witness}");
                let row = row.expect("Socket Mode admits the same source");
                assert_eq!(row.event["input"], *input, "history and Socket Mode parity: {witness}");
                fixture.store.receipt(row.sequence, GatewayReceipt::Accepted)?;
            } else {
                assert_eq!(history, json!([]), "no history addressing bypass: {witness}");
                assert!(row.is_none(), "no socket addressing bypass: {witness}");
            }
        }
        fixture.hub.stop().await?;
    }
    Ok(())
}

#[tokio::test]
async fn slack_workspace_routing_does_not_backfill_a_retained_receipt() -> anyhow::Result<()> {
    let fixture = Fixture::with_config(json!({"slack":{"requireAddressing":false}})).await;
    let addressed = "<@UBOT> cwd: /srv/repo\nSplit this into a new thread: Review callback";
    let thread = json!({"platform":"slack","accountId":"TLOCAL:UBOT","authorityId":"UOWNER",
        "guildId":"TLOCAL","channelId":"CALLOWED","threadId":ROOT});
    let (mut peer, started) = fixture.start("ALOCAL").await;
    started?;
    fixture.hub.ready.send_replace(true);

    for (seconds, text, old_view) in [
        (1001, addressed, None),
        (1002, addressed, Some("cwd: /srv/repo\nSplit this into a new thread: Review callback")),
        (1003, "Split this into a new thread: Review callback", None),
        (1004, "!choose 1000.000001 2", None),
        (1005, "<@UBOT> Split this into a new thread: Review callback", Some("Split this into a new thread: Review callback")),
        (1006, "/head attach: fixture.txt", None),
    ] {
        let ts = format!("{seconds}.000000");
        let mut old = json!({"kind":"message","input":{
            "id":format!("slack:TLOCAL:UBOT:CALLOWED:{ts}:original"),
            "route":thread,"messageId":ts,
            "text":text,"attachments":[],"receivedAt":f64::from(seconds) * 1000.0
        }});
        if let Some(view) = old_view {
            old["input"]["routingText"] = json!(view);
        }
        assert!(fixture.store.admit(&old)?);
        let original = fixture.store.next(None)?.expect("pre-upgrade event");

        let mut frame = message(&ts, "CALLOWED", text);
        frame["retry_attempt"] = json!(1);
        let source = &mut frame["payload"]["event"];
        source["thread_ts"] = json!(ROOT);
        source["ts"] = json!(ts);
        *fixture.state.card.lock().await = source.clone();
        deliver(&mut peer, frame).await;
        let retained = fixture.store.next(None)?.expect("retained pre-upgrade event");
        assert_eq!(retained.sequence, original.sequence);
        assert_eq!(retained.event, old);
        fixture.store.receipt(retained.sequence, GatewayReceipt::Accepted)?;
        let history = fixture.hub.effect("fetchAfter", &[thread.clone(), json!(ROOT)]).await?;
        assert_eq!(history, json!([old["input"]]));
    }
    assert_eq!(fixture.store.pending()?, 0);
    fixture.hub.stop().await
}
