use std::time::Duration;

use reqwest::header::{AUTHORIZATION, HeaderValue};
use reqwest::{Client, Method, RequestBuilder, StatusCode};
use serde::Deserialize;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use tokio::time::{Instant, timeout_at};
#[cfg(test)]
use tokio_util::task::TaskTracker;

use super::{Effect, EffectError, model::Interaction, snowflake};

const API: &str = "https://discord.com/api/v10";
pub(super) const FILE_LIMIT: usize = 8 * 1024 * 1024;

pub(super) fn broken(message: &str) -> EffectError {
    EffectError::uncertain(message)
}

pub(super) fn no_mentions() -> Value {
    json!({ "parse": [], "replied_user": false })
}

pub(super) struct Rest {
    pub client: Client,
    pub(super) api: String,
    token: String,
    authorization: HeaderValue,
    #[cfg(test)]
    detached: TaskTracker,
}

#[derive(Default, Deserialize)]
struct Failure {
    code: Option<u64>,
    retry_after: Option<f64>,
}

/// Optional release and thread failure details must be bounded.
const FAILURE_BODY_LIMIT: usize = 4 * 1024;
const FAILURE_BODY_WAIT: Duration = Duration::from_secs(5);

pub(super) enum Lookup<T> {
    Found(T),
    Missing,
}

impl Rest {
    pub fn new(client: Client, token: String) -> anyhow::Result<Self> {
        anyhow::ensure!(
            !token.trim().is_empty(),
            "Configured Discord credential is empty"
        );
        let mut authorization = HeaderValue::from_str(&format!("Bot {token}"))
            .map_err(|_| anyhow::anyhow!("Invalid Discord credential"))?;
        authorization.set_sensitive(true);
        Ok(Self {
            client,
            api: API.to_owned(),
            token,
            authorization,
            #[cfg(test)]
            detached: TaskTracker::new(),
        })
    }

    /// Runs a one-shot write whose latency or rejection must not change the
    /// result the caller already confirmed.
    pub(super) fn detach<F>(&self, task: F)
    where
        F: Future<Output = ()> + Send + 'static,
    {
        #[cfg(test)]
        let _ = self.detached.spawn(task);
        #[cfg(not(test))]
        let _ = tokio::spawn(task);
    }

    #[cfg(test)]
    pub(super) async fn settled(&self) {
        self.detached.close();
        self.detached.wait().await;
    }

    pub fn token(&self) -> &str {
        &self.token
    }

    pub fn request(&self, method: Method, path: &str) -> RequestBuilder {
        self.client
            .request(method, format!("{}/{path}", self.api))
            .header(AUTHORIZATION, self.authorization.clone())
            .timeout(Duration::from_secs(15))
    }

    pub async fn get<T: DeserializeOwned>(&self, path: &str) -> Effect<T> {
        Self::response(self.request(Method::GET, path)).await
    }

    pub async fn lookup<T: DeserializeOwned>(&self, path: &str) -> Effect<Lookup<T>> {
        Self::lookup_response(send(self.request(Method::GET, path)).await?, &[10003, 10008]).await
    }

    /// A history destination is gone only on Discord's Unknown Channel code.
    pub async fn history_lookup<T: DeserializeOwned>(&self, path: &str) -> Effect<Option<T>> {
        match Self::lookup_response(send(self.request(Method::GET, path)).await?, &[10003]).await? {
            Lookup::Found(value) => Ok(Some(value)),
            Lookup::Missing => Ok(None),
        }
    }

    /// Read-only intake retries an unproved read even when a request failed
    /// before it was sent. Only Discord's explicit absence/access errors are
    /// terminal evidence; a rate limit or transport error is not denial.
    pub async fn evidence<T: DeserializeOwned>(&self, path: &str) -> Effect<Option<T>> {
        let response = send(self.request(Method::GET, path)).await?;
        if response.status() == StatusCode::FORBIDDEN {
            let failure = response.json::<Failure>().await
                .map_err(|_| broken("Discord lookup authority could not be verified"))?;
            if matches!(failure.code, Some(50001 | 50013)) {
                return Ok(None);
            }
            return Err(broken("Discord lookup authority could not be verified"));
        }
        match Self::lookup_response(response, &[10003, 10008]).await? {
            Lookup::Found(value) => Ok(Some(value)),
            Lookup::Missing => Ok(None),
        }
    }

    async fn lookup_response<T: DeserializeOwned>(
        response: reqwest::Response,
        missing_codes: &[u64],
    ) -> Effect<Lookup<T>> {
        if response.status() == StatusCode::NOT_FOUND {
            let failure = response
                .json::<Failure>()
                .await
                .map_err(|_| broken("Discord lookup outcome is unknown"))?;
            if failure.code.is_some_and(|code| missing_codes.contains(&code)) {
                return Ok(Lookup::Missing);
            }
            return Err(EffectError::rejected("Discord lookup was rejected (404)"));
        }
        decode(check(response, None, false).await?)
            .await
            .map(Lookup::Found)
    }

    pub async fn response<T: DeserializeOwned>(request: RequestBuilder) -> Effect<T> {
        decode(check(send(request).await?, None, false).await?).await
    }

    /// Release traffic gates retries only on an actual 429 from the POST being made.
    pub(super) async fn release_post_response<T: DeserializeOwned>(
        request: RequestBuilder, fallback_ms: u64,
    ) -> Effect<T> {
        let response = send(request).await?;
        if response.status() != StatusCode::TOO_MANY_REQUESTS {
            return decode(check(response, None, false).await?).await;
        }
        let millis = |secs| Duration::try_from_secs_f64(secs).ok()
            .and_then(|duration| u64::try_from(duration.as_nanos().div_ceil(1_000_000)).ok());
        let header = retry_after_header(&response).and_then(millis);
        let body = timeout_at(Instant::now() + FAILURE_BODY_WAIT, failure_body(response)).await
            .ok().flatten().and_then(|value| value.retry_after).and_then(millis);
        let mut error = EffectError::rejected("Discord REST request rejected (429)");
        error.retry_after_ms = Some(body.max(header).unwrap_or(fallback_ms));
        Err(error)
    }

    /// Report Discord's numeric rejection code for a thread creation, not its free text.
    pub(super) async fn thread_creation_response<T: DeserializeOwned>(
        request: RequestBuilder,
    ) -> Effect<T> {
        decode(check(send(request).await?, None, true).await?).await
    }

    pub async fn response_before<T: DeserializeOwned>(
        request: RequestBuilder,
        deadline: Instant,
    ) -> Effect<T> {
        let expired = || broken("Discord output deadline expired awaiting a message receipt");
        let response = timeout_at(deadline, send(request))
            .await
            .map_err(|_| expired())??;
        let response = check(response, Some(deadline), false).await?;
        timeout_at(deadline, decode(response))
            .await
            .map_err(|_| expired())?
    }

    pub async fn empty(request: RequestBuilder) -> Effect<()> {
        check(send(request).await?, None, false).await.map(|_| ())
    }

    pub(super) fn valid_receipt(interaction: &Interaction) -> bool {
        snowflake(&interaction.id)
            && !interaction.token.is_empty()
            && interaction.token.len() <= 512
            && interaction.token.bytes()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'_' | b'-'))
    }

    pub async fn callback(&self, interaction: &Interaction, body: Value) -> Effect<()> {
        // The URL is a per-interaction credential; never put it in diagnostics.
        if !Self::valid_receipt(interaction) {
            return Err(EffectError::rejected("Invalid Discord interaction receipt"));
        }
        Self::empty(
            self.client
                .post(format!(
                    "{}/interactions/{}/{}/callback",
                    self.api, interaction.id, interaction.token
                ))
                .timeout(Duration::from_secs(3))
                .json(&body),
        )
        .await
    }

    pub async fn ephemeral(&self, interaction: &Interaction, text: &str) -> Effect<()> {
        self.callback(interaction, json!({
            "type": 4, "data": { "content": text, "flags": 64, "allowed_mentions": no_mentions() }
        })).await
    }

    pub(super) async fn finish_ephemeral(&self, interaction: &Interaction, text: &str) -> Effect<()> {
        if !Self::valid_receipt(interaction) || !snowflake(&interaction.application_id) {
            return Err(EffectError::rejected("Invalid Discord interaction receipt"));
        }
        Self::empty(self.client.patch(format!(
            "{}/webhooks/{}/{}/messages/@original", self.api, interaction.application_id, interaction.token,
        )).timeout(Duration::from_secs(5)).json(&json!({
            "content": text, "allowed_mentions": no_mentions(),
        }))).await
    }
}

async fn send(request: RequestBuilder) -> Effect<reqwest::Response> {
    request.send().await.map_err(|error| {
        if error.is_builder() || error.is_connect() {
            EffectError::rejected("Discord REST request could not be sent")
        } else {
            broken("Discord REST transport outcome is uncertain")
        }
    })
}

async fn decode<T: DeserializeOwned>(response: reqwest::Response) -> Effect<T> {
    response
        .json()
        .await
        .map_err(|_| broken("Discord REST response could not be verified"))
}

fn retry_after_header(response: &reqwest::Response) -> Option<f64> {
    response.headers().get("retry-after")?.to_str().ok()?.parse().ok()
}

async fn check(
    response: reqwest::Response,
    deadline: Option<Instant>,
    report_discord_code: bool,
) -> Effect<reqwest::Response> {
    let status = response.status();
    if status.is_success() {
        return Ok(response);
    }
    if status.is_client_error() && status != StatusCode::REQUEST_TIMEOUT {
        let retry = status == StatusCode::TOO_MANY_REQUESTS;
        let mut error = EffectError::rejected(format!(
            "Discord REST request rejected ({})",
            status.as_u16()
        ));
        if retry {
            let header = retry_after_header(&response);
            // The status confirms rejection even if the delay is unavailable.
            let retry_delay = async {
                response
                    .json::<Failure>()
                    .await
                    .map_or(header, |value| value.retry_after.or(header))
            };
            let delay = match deadline {
                Some(deadline) => timeout_at(deadline, retry_delay).await.unwrap_or(header),
                None => retry_delay.await,
            };
            error.retry_after_ms = delay
                .and_then(|secs| Duration::try_from_secs_f64(secs).ok())
                .and_then(|duration| u64::try_from(duration.as_millis()).ok());
        } else if report_discord_code {
            let body_deadline = Instant::now() + FAILURE_BODY_WAIT;
            let limit = deadline.map_or(body_deadline, |limit| limit.min(body_deadline));
            if let Ok(Some(Failure { code: Some(code), .. })) = timeout_at(limit, failure_body(response)).await {
                error.message =
                    format!("Discord REST request rejected ({}, code {code})", status.as_u16());
            }
        }
        return Err(error);
    }
    Err(EffectError::uncertain(format!(
        "Discord REST outcome is uncertain ({})",
        status.as_u16()
    )))
}

async fn failure_body(mut response: reqwest::Response) -> Option<Failure> {
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.ok()? {
        if body.len() + chunk.len() > FAILURE_BODY_LIMIT {
            return None;
        }
        body.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&body).ok()
}

#[cfg(test)]
mod tests {
    use axum::{Router, body::Body, response::IntoResponse};
    use tokio::net::TcpListener;

    use super::*;

    #[tokio::test]
    async fn release_429_keeps_the_header_when_optional_failure_body_is_oversized() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let router = Router::new().fallback(|request: axum::extract::Request| async move {
            let message = if request.uri().path() == "/oversized" {
                "x".repeat(FAILURE_BODY_LIMIT)
            } else {
                String::new()
            };
            (StatusCode::TOO_MANY_REQUESTS, [("retry-after", "2")],
                axum::Json(json!({"retry_after": 9, "message": message}))).into_response()
        });
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        for (path, expected) in [("valid", 9_000), ("oversized", 2_000)] {
            let request = Client::new().post(format!("{url}/{path}")).timeout(Duration::from_secs(10));
            let error = Rest::release_post_response::<Value>(request, 900_000).await.unwrap_err();
            assert_eq!((error.certainty, error.retry_after_ms), ("rejected", Some(expected)));
        }
        server.abort();
    }

    #[tokio::test]
    async fn rate_limit_remains_rejected_when_its_body_misses_the_deadline() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let router = Router::new().fallback(|| async {
            let body = Body::from_stream(futures_util::stream::pending::<
                Result<&'static str, std::io::Error>,
            >());
            (StatusCode::TOO_MANY_REQUESTS, [("retry-after", "2")], body).into_response()
        });
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let response = send(Client::new().post(url).timeout(Duration::from_secs(5)))
            .await
            .unwrap();
        tokio::time::pause();
        let error = tokio::time::timeout(
            Duration::from_secs(1),
            check(response, Some(Instant::now()), false),
        )
        .await
        .expect("the optional body cannot hold the rejected receipt past its deadline")
        .unwrap_err();
        assert_eq!(error.certainty, "rejected");
        assert_eq!(error.retry_after_ms, Some(2_000));
        server.abort();
    }

    async fn rejection(status: StatusCode, body: String) -> EffectError {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let router = Router::new().fallback(move || {
            let body = body.clone();
            async move { (status, [("content-type", "application/json")], body).into_response() }
        });
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let error = Rest::thread_creation_response::<Value>(
            Client::new().post(url).timeout(Duration::from_secs(5)),
        )
        .await
        .unwrap_err();
        server.abort();
        error
    }

    #[tokio::test]
    async fn unverified_thread_diagnostics_do_not_change_rejection_certainty() {
        for body in [
            "not json".to_owned(),
            json!({ "code": 50035, "message": "x".repeat(FAILURE_BODY_LIMIT) }).to_string(),
        ] {
            let error = rejection(StatusCode::BAD_REQUEST, body).await;
            assert_eq!(error.certainty, "rejected");
            assert_eq!(error.message, "Discord REST request rejected (400)");
        }
    }

    #[tokio::test]
    async fn thread_diagnostic_limit_does_not_drop_a_rate_limit_delay() {
        let body = json!({ "retry_after": 7.5, "message": "x".repeat(FAILURE_BODY_LIMIT) });
        let error = rejection(StatusCode::TOO_MANY_REQUESTS, body.to_string()).await;
        assert_eq!(error.certainty, "rejected");
        assert_eq!(error.retry_after_ms, Some(7_500));
    }
}
