use std::time::Duration;

use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use tokio::time::{Instant, timeout_at};
#[cfg(test)]
use tokio_util::task::TaskTracker;
use twilight_http::{
    Client, Error, api_error::ApiError, error::ErrorType,
    request::{Method, RequestBuilder},
};

use super::{Effect, EffectError, model::Interaction, snowflake};

pub(super) const FILE_LIMIT: usize = 8 * 1024 * 1024;

pub(super) fn broken(message: &str) -> EffectError { EffectError::uncertain(message) }

pub(super) fn no_mentions() -> Value { json!({ "parse": [], "replied_user": false }) }

pub(super) struct Rest {
    pub client: reqwest::Client,
    sdk: Client,
    token: String,
    #[cfg(test)]
    pub(super) api: String,
    #[cfg(test)]
    detached: TaskTracker,
}

pub(super) enum Lookup<T> { Found(T), Missing }

impl Rest {
    pub fn new(client: reqwest::Client, token: String) -> anyhow::Result<Self> {
        anyhow::ensure!(!token.trim().is_empty(), "Configured Discord credential is empty");
        Ok(Self {
            client,
            sdk: Client::builder().token(token.clone()).timeout(Duration::from_secs(15)).build(),
            token,
            #[cfg(test)]
            api: "https://discord.com/api/v10".into(),
            #[cfg(test)]
            detached: TaskTracker::new(),
        })
    }

    #[cfg(test)]
    pub(super) fn set_api(&mut self, api: String) {
        self.sdk = Client::builder().token(self.token.clone())
            .proxy(api.trim_start_matches("http://").to_owned(), true)
            .timeout(Duration::from_secs(15)).build();
        self.api = api;
    }

    pub(super) fn detach<F>(&self, task: F)
    where F: Future<Output = ()> + Send + 'static {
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

    pub fn token(&self) -> &str { &self.token }

    pub fn request(&self, method: Method, path: &str) -> RequestBuilder {
        RequestBuilder::raw(method, path.trim_start_matches('/').to_owned())
    }

    pub async fn get<T: DeserializeOwned + Unpin>(&self, path: &str) -> Effect<T> {
        self.response(self.request(Method::Get, path)).await
    }

    pub async fn lookup<T: DeserializeOwned + Unpin>(&self, path: &str) -> Effect<Lookup<T>> {
        self.optional(path, &[10003, 10008], false).await
            .map(|value| value.map_or(Lookup::Missing, Lookup::Found))
    }

    pub async fn history_lookup<T: DeserializeOwned + Unpin>(&self, path: &str) -> Effect<Option<T>> {
        self.optional(path, &[10003], false).await
    }

    pub async fn evidence<T: DeserializeOwned + Unpin>(&self, path: &str) -> Effect<Option<T>> {
        self.optional(path, &[10003, 10008], true).await
    }

    async fn optional<T: DeserializeOwned + Unpin>(&self, path: &str, missing: &[u64], denied: bool) -> Effect<Option<T>> {
        let request = self.request(Method::Get, path).build().map_err(failure)?;
        let read = async {
            match self.sdk.request::<T>(request).await {
                Ok(response) => response.model().await.map(Some)
                    .map_err(|_| broken("Discord REST response could not be verified")),
                Err(error) => {
                    if let ErrorType::Response { status, error: ApiError::General(details), .. } = error.kind()
                        && (status.get() == 404 && missing.contains(&details.code)
                            || denied && status.get() == 403 && matches!(details.code, 50001 | 50013))
                    { return Ok(None); }
                    Err(failure(error))
                }
            }
        };
        timeout_at(Instant::now() + Duration::from_secs(15), read).await
            .map_err(|_| broken("Discord REST read timed out"))?
    }

    pub async fn response<T: DeserializeOwned + Unpin>(&self, request: RequestBuilder) -> Effect<T> {
        self.response_before(request, Instant::now() + Duration::from_secs(15)).await
    }

    pub async fn response_before<T: DeserializeOwned + Unpin>(&self, request: RequestBuilder, deadline: Instant) -> Effect<T> {
        let request = request.build().map_err(failure)?;
        timeout_at(deadline, async {
            self.sdk.request::<T>(request).await.map_err(failure)?
                .model().await.map_err(|_| broken("Discord REST response could not be verified"))
        }).await.map_err(|_| broken("Discord output deadline expired awaiting a message receipt"))?
    }

    pub async fn empty(&self, request: RequestBuilder) -> Effect<()> {
        self.empty_before(request, Instant::now() + Duration::from_secs(15)).await
    }

    pub async fn typing(&self, channel_id: &str) -> Effect<()> {
        self.empty(self.request(Method::Post, &format!("channels/{channel_id}/typing"))).await
    }

    async fn empty_before(&self, request: RequestBuilder, deadline: Instant) -> Effect<()> {
        let request = request.build().map_err(failure)?;
        timeout_at(deadline, self.sdk.request::<()>(request)).await
            .map_err(|_| broken("Discord REST transport outcome is uncertain"))?
            .map(|_| ()).map_err(failure)
    }

    pub(super) fn valid_receipt(interaction: &Interaction) -> bool {
        snowflake(&interaction.id) && !interaction.token.is_empty() && interaction.token.len() <= 512
            && interaction.token.bytes().all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'_' | b'-'))
    }

    pub async fn callback(&self, interaction: &Interaction, body: Value) -> Effect<()> {
        if !Self::valid_receipt(interaction) {
            return Err(EffectError::rejected("Invalid Discord interaction receipt"));
        }
        self.empty_before(self.request(Method::Post, &format!(
            "interactions/{}/{}/callback", interaction.id, interaction.token,
        )).use_authorization_token(false).json(&body), Instant::now() + Duration::from_secs(3)).await
    }

    pub async fn ephemeral(&self, interaction: &Interaction, text: &str) -> Effect<()> {
        self.callback(interaction, json!({
            "type": 4, "data": { "content": text, "flags": 64, "allowed_mentions": no_mentions() }
        })).await
    }

    pub(super) async fn finish_ephemeral(&self, interaction: &Interaction, text: &str) -> Effect<()> {
        self.edit_original(interaction, json!({"content": text, "allowed_mentions": no_mentions()})).await
    }

    pub(super) async fn edit_original(&self, interaction: &Interaction, data: Value) -> Effect<()> {
        if !Self::valid_receipt(interaction) || !snowflake(&interaction.application_id) {
            return Err(EffectError::rejected("Invalid Discord interaction receipt"));
        }
        self.empty_before(self.request(Method::Patch, &format!(
            "webhooks/{}/{}/messages/@original", interaction.application_id, interaction.token,
        )).use_authorization_token(false).json(&data), Instant::now() + Duration::from_secs(5)).await
    }
}

fn failure(error: Error) -> EffectError {
    match error.kind() {
        ErrorType::BuildingRequest | ErrorType::CreatingHeader { .. } | ErrorType::Json
        | ErrorType::Validation | ErrorType::RequestCanceled => EffectError::rejected("Discord REST request could not be sent"),
        ErrorType::Unauthorized => EffectError::rejected("Discord credential is no longer authorized"),
        ErrorType::Response { status, error, .. } if status.is_client_error() && status.get() != 408 => {
            let detail = match error { ApiError::General(value) => format!(", code {}", value.code), _ => String::new() };
            EffectError::rejected(format!("Discord REST request rejected ({}{detail})", status.get()))
        }
        _ => broken("Discord REST transport outcome is uncertain"),
    }
}
