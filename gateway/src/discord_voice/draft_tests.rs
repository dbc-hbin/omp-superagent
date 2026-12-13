use super::*;
use serde_json::{Value, json};

fn route() -> Route {
    Route {
        account: Id::parse("11").unwrap(),
        owner: Id::parse("22").unwrap(),
        guild: Id::parse("33").unwrap(),
        text: Id::parse("44").unwrap(),
    }
}

fn card(offer: &Offer) -> Value {
    json!({"id":"505","author":{"id":"11","bot":true},"channel_id":"44",
        "content":offer.content,"timestamp":"2026-01-01T00:00:00.000Z"})
}

fn reply() -> Value {
    json!({"id":"606","author":{"id":"22"},"channel_id":"44","guild_id":"33",
        "content":"/voice confirm","timestamp":"2026-01-01T00:00:01Z","type":19,
        "message_reference":{"message_id":"505","channel_id":"44","guild_id":"33"}})
}

fn verified(offer: &Offer) -> Delivery {
    let receipt: Receipt = serde_json::from_value(card(offer)).unwrap();
    Delivery {
        id: offer.id,
        posted: Some(
            receipt
                .verify(offer.route, &offer.content, offer.text.clone())
                .unwrap(),
        ),
    }
}

#[test]
fn only_original_owner_reply_on_exact_card_can_submit_once() {
    let mut drafts = Drafts::default();
    let offer = drafts
        .begin(route(), "/restart is the term to find")
        .unwrap();
    assert!(
        drafts
            .consume(&serde_json::from_value(reply()).unwrap())
            .is_none()
    );
    assert!(drafts.finish(verified(&offer), None));
    for (key, change) in [
        ("author", json!({"id":"333"})),
        ("author", json!({"id":"22","bot":true})),
        ("guild_id", json!("55")),
        ("guild_id", Value::Null),
        ("channel_id", json!("55")),
        ("type", json!(0)),
        ("id", json!("505")),
        ("edited_timestamp", json!("2026-01-01T00:00:01Z")),
        ("webhook_id", json!("77")),
        ("timestamp", json!("2025-12-31T23:59:59Z")),
        (
            "message_reference",
            json!({"message_id":"505","channel_id":"99","guild_id":"33"}),
        ),
        (
            "message_reference",
            json!({"message_id":"999","channel_id":"44","guild_id":"33"}),
        ),
        (
            "message_reference",
            json!({"message_id":"505","channel_id":"44","guild_id":"99"}),
        ),
        (
            "message_reference",
            json!({"message_id":"505","channel_id":"44","guild_id":"33","type":1}),
        ),
        ("message_reference", Value::Null),
        ("message_snapshots", json!([{}])),
        ("attachments", json!([{}])),
        ("sticker_items", json!([{}])),
        ("content", json!(" /voice confirm ")),
        ("content", json!("/voice confirm\n")),
        ("content", json!("/VOICE confirm")),
        ("content", json!("/voice confirm and deploy")),
    ] {
        let mut message = reply();
        message[key] = change;
        assert!(
            drafts
                .consume(&serde_json::from_value(message).unwrap())
                .is_none(),
            "{key}"
        );
    }
    let confirmation = serde_json::from_value(reply()).unwrap();
    let work = drafts.consume(&confirmation).unwrap();
    assert!(work.starts_with(
        "Work proposed in a live Discord voice session and confirmed by the owner in writing."
    ));
    assert!(work.ends_with("\n\n/restart is the term to find"));
    assert!(work.contains("not a slash command, native control, or approval"));
    assert!(drafts.consume(&confirmation).is_none());
}

#[tokio::test]
async fn actual_rest_create_receipt_publishes_one_card_and_ignores_late_acks() {
    use axum::{Json, Router, extract::State as AxumState, routing::post};
    use tokio::{net::TcpListener, sync::mpsc, time::timeout};

    async fn discord(
        AxumState(deliver): AxumState<mpsc::Sender<(Value, oneshot::Sender<()>)>>,
        Json(body): Json<Value>,
    ) -> Json<Value> {
        let (accept, accepted) = oneshot::channel();
        deliver.send((body.clone(), accept)).await.unwrap();
        match accepted.await {
            Ok(()) | Err(_) => {}
        }
        Json(
            json!({"id":"505","author":{"id":"11","bot":true},"channel_id":"44",
            "content":body["content"],"timestamp":"2026-01-01T00:00:00.000Z"}),
        )
    }

    let socket = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let (deliver, mut delivered) = mpsc::channel(1);
    let http = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .retry(reqwest::retry::never())
        .build()
        .unwrap();
    let mut rest = Rest::new(http, "offline-only".into()).unwrap();
    rest.set_api(format!("http://{}", socket.local_addr().unwrap()));
    let server = tokio::spawn(async move {
        axum::serve(
            socket,
            Router::new()
                .route("/api/v10/channels/44/messages", post(discord))
                .with_state(deliver),
        )
        .await
        .unwrap();
    });

    timeout(Duration::from_secs(3), async {
        for outcome in ["clear", "deadline", "confirmed"] {
            let mut drafts = Drafts::default();
            let offer = drafts
                .begin(route(), "Review <@222> with no notification")
                .unwrap();
            assert!(drafts.begin(route(), "Do not replace pending work").is_err());
            let deadline = Instant::now() + Duration::from_secs(if outcome == "deadline" { 1 } else { 2 });
            let send = offer.publish(&rest, deadline);
            let observe = async {
                let (body, accept) = delivered.recv().await.unwrap();
                assert_eq!(
                    body["allowed_mentions"],
                    json!({"parse": [], "replied_user": false})
                );
                assert_eq!(body["flags"], 4);
                assert!(
                    body["content"]
                        .as_str()
                        .unwrap()
                        .contains("Review <@222> with no notification")
                );
                if outcome == "clear" {
                    drafts.clear();
                }
                if outcome == "deadline" {
                    tokio::time::sleep_until(deadline + Duration::from_millis(5)).await;
                }
                match accept.send(()) {
                    Ok(()) | Err(()) => {}
                }
            };
            let (receipt, ()) = tokio::join!(send, observe);
            assert_eq!(drafts.finish(receipt, None), outcome == "confirmed");
            let confirm = serde_json::from_value(reply()).unwrap();
            assert_eq!(drafts.consume(&confirm).is_some(), outcome == "confirmed");
            assert!(delivered.try_recv().is_err(), "Publication must not retry");
        }
    })
    .await
    .unwrap();
    server.abort();
}
