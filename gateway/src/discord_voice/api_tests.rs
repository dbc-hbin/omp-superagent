use super::*;
use super::super::{Backend, Provider};
use futures_util::{SinkExt, StreamExt};
use tokio_tungstenite::{WebSocketStream, tungstenite::{Message, http::header::AUTHORIZATION}};
use std::time::Duration;
use tokio::net::{TcpListener, TcpStream};
use tokio::time::{Instant, timeout};
use tokio_tungstenite::{accept_hdr_async, tungstenite::handshake::server::{Request, Response}};

type Peer = WebSocketStream<TcpStream>;
const KEY: &str = "offline-voice-secret";

async fn read(peer: &mut Peer) -> Result<Value> {
    let message = timeout(Duration::from_secs(2), peer.next()).await?
        .context("Voice fixture disconnected")??;
    Ok(serde_json::from_str(message.to_text()?)?)
}

async fn fixture(initial: Value) -> Result<(Result<Api>, Peer, Value)> {
    let socket = TcpListener::bind("127.0.0.1:0").await?;
    let endpoint = format!("ws://{}/v1/live/sessions", socket.local_addr()?);
    let settings = serde_json::from_value(json!({"channelId":"55", "textChannelId":"44",
        "voice":"noeul", "maxSessionSeconds":60, "model":"speech", "backendModel":"delegate"}))?;
    let accept = async {
        let mut peer = accept_hdr_async(socket.accept().await?.0, |request: &Request, response: Response| {
            assert_eq!(request.uri().path(), "/v1/live/sessions");
            assert_eq!(request.headers()[AUTHORIZATION], format!("Bearer {KEY}"));
            Ok(response)
        }).await?;
        let start = read(&mut peer).await?;
        peer.send(Message::Text(initial.to_string().into())).await?;
        Ok::<_, anyhow::Error>((peer, start))
    };
    let (api, accepted) = timeout(Duration::from_secs(3), async {
        tokio::join!(Api::connect(&settings, KEY, &endpoint), accept)
    }).await?;
    let (peer, start) = accepted?;
    Ok((api, peer, start))
}

async fn ready() -> Result<(Api, Peer, Value)> {
    let (api, peer, start) = fixture(json!({"type":"session.started","session":{"id":"live"}})).await?;
    Ok((api?, peer, start))
}

async fn push(api: &mut Api, peer: &mut Peer, event: Value) -> Result<Event> {
    peer.send(Message::Text(event.to_string().into())).await?;
    timeout(Duration::from_secs(2), api.recv()).await?
}

fn response(kind: &str, id: &str) -> Value {
    json!({"type":"response.event","delegation_id":"delegated","event":{"type":kind,"response":{"id":id}}})
}

fn call(arguments: Value) -> Value {
    json!({"type":"response.event","delegation_id":"delegated","event":{
        "type":"response.output_item.done", "item":{"type":"function_call","status":"completed",
            "call_id":"call","name":"forward_to_head","arguments":arguments.to_string()}}})
}

#[tokio::test]
async fn actual_api_negotiates_selected_models_and_transfers_pcm_without_recording() -> Result<()> {
    let (mut api, mut peer, start) = ready().await?;
    assert_eq!(start["type"], "session.start");
    let session = &start["session"];
    assert_eq!(session["model"], "speech");
    assert_eq!(session["store"], false);
    assert_eq!(session["audio"], json!({"format":{"type":"audio/pcm","rate":24000},"output":{"voice":"noeul"}}));
    assert_eq!(session["delegation"]["responses"]["model"], "delegate");
    assert_eq!(session["delegation"]["responses"]["parallel_tool_calls"], false);
    assert_eq!(session["delegation"]["responses"]["tools"][0]["name"], "forward_to_head");
    let pcm: Vec<u8> = [10, 25].repeat(FRAME / 2);
    api.input(&pcm[..317])?;
    api.input(&pcm[317..])?;
    for expected in [pcm, vec![0; FRAME]] {
        api.tick().await?;
        let frame = read(&mut peer).await?;
        assert_eq!(frame["type"], "session.input_audio.append");
        assert_eq!(STANDARD.decode(frame["audio"].as_str().unwrap())?, expected);
    }
    assert!(matches!(push(&mut api, &mut peer,
        json!({"type":"session.output_audio.delta","delta":"AQACAA=="})).await?,
        Event::Audio(bytes) if bytes == [1,0,2,0]));
    assert!(api.input(&vec![0; MAX_INPUT + 1]).is_err());
    for bad in ["AQ==", "not base64"] {
        assert!(push(&mut api, &mut peer,
            json!({"type":"session.output_audio.delta","delta":bad})).await.is_err());
    }
    Ok(())
}

#[tokio::test]
async fn completed_drafts_preserve_text_and_send_only_the_correlated_certain_result() -> Result<()> {
    let dictated = "src/GPUPath.ts에서 dispatch(\"keep_case\")를 확인해 줘.\n테스트는 2개만 추가하고 설정은 바꾸지 마.";
    for (arguments, posted, status) in [
        (json!({"text":dictated}), true, "draft_posted"),
        (json!({"text":dictated}), false, "draft_unconfirmed"),
        (json!({"text":"Request a change","approved":true}), false, "not_submitted"),
        (json!({"text":"x".repeat(1001)}), false, "not_submitted"),
    ] {
        let (mut api, mut peer, _) = ready().await?;
        assert!(matches!(push(&mut api, &mut peer, response("response.created", "spoken")).await?, Event::None));
        assert!(matches!(push(&mut api, &mut peer,
            json!({"type":"session.delegation.created","delegation":{"id":"delegated",
                "target":"responses","response_id":"spoken"}})).await?, Event::None));
        assert!(matches!(push(&mut api, &mut peer,
            json!({"type":"response.event","event":{"type":"response.function_call_arguments.done",
                "arguments":"partial"}})).await?, Event::None));
        assert!(matches!(push(&mut api, &mut peer, call(arguments)).await?, Event::None));
        assert!(matches!(push(&mut api, &mut peer, call(json!({"text":"duplicate"}))).await?, Event::None));
        let Event::Draft { id, text } =
            push(&mut api, &mut peer, response("response.completed", "spoken")).await?
            else { panic!("Only a completed call may propose a draft") };
        assert_eq!(id, "call");
        assert_eq!(text.as_deref(), if status == "not_submitted" { None } else { Some(dictated) });
        assert!(api.draft_result("foreign-call", true).await.is_err());
        api.draft_result(&id, posted).await?;
        let result = read(&mut peer).await?;
        assert_eq!(result["type"], "response.item.create");
        assert_eq!(result["item"]["call_id"], id);
        let output: Value = serde_json::from_str(result["item"]["output"].as_str().unwrap())?;
        assert_eq!(output["status"], status);
        for field in ["workSubmitted", "workExecuted", "voiceAuthorized"] { assert_eq!(output[field], false); }
        assert!(!output.to_string().contains(KEY));
        assert_eq!(read(&mut peer).await?, json!({"type":"response.create"}));
        assert!(api.draft_result(&id, posted).await.is_err());
        assert!(matches!(push(&mut api, &mut peer, response("response.created", "followup")).await?, Event::None));
        let mut again = call(json!({"text":"Never create more work"}));
        again["event"]["item"]["call_id"] = json!("second");
        assert!(push(&mut api, &mut peer, again).await.is_err());
    }
    Ok(())
}

#[tokio::test]
async fn failures_cancelled_calls_and_response_budget_never_forward_work() -> Result<()> {
    for terminal in ["response.cancelled", "response.failed", "response.incomplete"] {
        let (mut api, mut peer, _) = ready().await?;
        push(&mut api, &mut peer, response("response.created", "spoken")).await?;
        push(&mut api, &mut peer, call(json!({"text":"Do not forward"}))).await?;
        let result = push(&mut api, &mut peer, response(terminal, "spoken")).await;
        if terminal == "response.cancelled" { assert!(matches!(result?, Event::None)); }
        else { assert!(result.is_err()); }
        assert!(api.draft_result("call", true).await.is_err());
        assert!(timeout(Duration::from_millis(10), peer.next()).await.is_err());
    }
    let (mut api, mut peer, _) = ready().await?;
    for n in 1..=12 {
        let id = format!("response-{n}");
        push(&mut api, &mut peer, response("response.created", &id)).await?;
        let result = push(&mut api, &mut peer, response("response.completed", &id)).await;
        if n < 12 { assert!(matches!(result?, Event::None)); }
        else { assert!(result.is_err()); }
    }
    for initial in [json!({"type":"error","error":{"message":KEY}}),
        json!({"type":"session.started","session":{"id":""}})] {
        let (result, _, _) = fixture(initial).await?;
        let error = result.err().context("Invalid startup unexpectedly succeeded")?;
        assert!(!error.to_string().contains(KEY));
    }
    Ok(())
}

#[tokio::test]
async fn provider_close_is_bounded_and_drops_the_socket_without_a_late_result() -> Result<()> {
    for acknowledge in [true, false] {
        let (api, mut peer, _) = ready().await?;
        let provider = Provider(Backend::Api(Box::new(api)));
        let started = Instant::now();
        let close = tokio::spawn(async move { let mut provider = provider; provider.close().await; });
        assert_eq!(read(&mut peer).await?, json!({"type":"session.close"}));
        if acknowledge {
            peer.send(Message::Text(json!({"type":"session.closed"}).to_string().into())).await?;
        }
        timeout(Duration::from_secs(3), close).await??;
        if !acknowledge { assert!(started.elapsed() >= Duration::from_secs(2)); }
        assert!(matches!(timeout(Duration::from_secs(1), peer.next()).await?, None | Some(Err(_)) | Some(Ok(Message::Close(_)))));
    }
    Ok(())
}
