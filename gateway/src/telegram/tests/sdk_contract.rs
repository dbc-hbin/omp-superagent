use super::super::api::Api;
use crate::adapter::EffectError;
use axum::{Router, http::StatusCode, routing::post};
use serde::Deserialize;
use serde_json::{Value, json};
use std::sync::{
    Arc,
    atomic::{AtomicUsize, Ordering},
};
use tokio::net::TcpListener;
use tokio_util::task::AbortOnDropHandle;

#[derive(Deserialize)]
struct Case {
    name: String,
    status: u16,
    body: String,
    expected: Value,
}

#[tokio::test]
async fn transport_substitutions_preserve_api_outcome_certainty() -> anyhow::Result<()> {
    let mut cases: Vec<Case> = serde_json::from_str(include_str!(
        "../../../../test/fixtures/telegram-api-contract.json"
    ))?;
    cases.push(Case {
        name: "bodyless HTTP response has no authoritative mutation result".into(), status: 204,
        body: String::new(), expected: json!({"certainty":"uncertain","retryAfterMs":null}),
    });
    cases.push(Case {
        name: "oversized error body cannot authorize a mutation retry".into(), status: 429,
        body: json!({"ok":false,"error_code":429,"parameters":{"retry_after":2},
            "description":"x".repeat(16 * 1024 * 1024)}).to_string(),
        expected: json!({"certainty":"uncertain","retryAfterMs":null}),
    });
    for retry in ["18446744073709551615", "18446744073709551616"] {
        cases.push(Case {
            name: format!("SDK does not schedule an unrepresentable retry delay: {retry}"), status: 429,
            body: format!(r#"{{"ok":false,"error_code":429,"parameters":{{"retry_after":{retry}}}}}"#),
            expected: json!({"certainty":"rejected","retryAfterMs":null}),
        });
    }
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .build()?;
    for case in cases {
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let base = format!("http://{}", listener.local_addr()?);
        let count = Arc::new(AtomicUsize::new(0));
        let recorded = count.clone();
        let status = StatusCode::from_u16(case.status)?;
        let body = case.body.clone();
        let app = Router::new().route(
            "/bot900:LOCAL_TEST_ONLY/sendMessage",
            post(move || {
                let body = body.clone();
                recorded.fetch_add(1, Ordering::Relaxed);
                async move { (status, body) }
            }),
        );
        let _server =
            AbortOnDropHandle::new(tokio::spawn(
                async move { axum::serve(listener, app).await },
            ));
        let api = Api::test_instance(client.clone(), &base);
        let observed = match api
            .call::<Value>("sendMessage", &json!({"chat_id":42,"text":"fixture"}))
            .await
        {
            Ok(result) => json!({"certainty":"confirmed","retryAfterMs":null,"result":result}),
            Err(error) => {
                let error = EffectError::from(error);
                json!({"certainty":error.certainty,"retryAfterMs":error.retry_after_ms})
            }
        };
        assert_eq!(observed, case.expected, "{}", case.name);
        assert_eq!(count.load(Ordering::Relaxed), 1, "{}", case.name);
    }
    Ok(())
}
