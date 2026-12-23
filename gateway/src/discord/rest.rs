use std::time::Duration;

use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use tokio::time::{Instant, timeout_at};
#[cfg(test)]
use tokio_util::task::TaskTracker;
use twilight_http::{
    Client, Error, api_error::ApiError, error::ErrorType,
    request::{Request, RequestBuilder, TryIntoRequest},
    routing::Route,
};
use twilight_model::id::{Id, marker::{ApplicationMarker, ChannelMarker, InteractionMarker, MessageMarker}};

use super::{Effect, EffectError, model::Interaction, snowflake};

pub(super) const FILE_LIMIT: usize = 8 * 1024 * 1024;
const REST_TIMEOUT: Duration = Duration::from_secs(15);

pub(super) fn broken(message: &str) -> EffectError { EffectError::uncertain(message) }

pub(super) fn no_mentions() -> Value { json!({ "parse": [], "replied_user": false }) }

pub(super) fn discord_id<T>(value: &str) -> Effect<Id<T>> {
    // Parsing alone would normalize a different string identity, e.g. "001".
    value.parse::<Id<T>>().ok().filter(|_| !value.starts_with(['+', '0']))
        .ok_or_else(|| EffectError::rejected("Invalid Discord snowflake"))
}

pub(super) struct Rest {
    pub client: reqwest::Client,
    pub(super) sdk: Client,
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
            sdk: Client::builder().token(token.clone()).timeout(REST_TIMEOUT).build(),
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
            .timeout(REST_TIMEOUT).build();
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

    pub(super) fn message(&self, channel: Id<ChannelMarker>) -> RequestBuilder {
        RequestBuilder::new(&Route::CreateMessage { channel_id: channel.get() })
    }

    pub(super) fn edit_message(&self, channel: Id<ChannelMarker>, message: Id<MessageMarker>) -> RequestBuilder {
        RequestBuilder::new(&Route::UpdateMessage { channel_id: channel.get(), message_id: message.get() })
    }

    pub async fn lookup<T: DeserializeOwned + Unpin>(&self, request: impl TryIntoRequest) -> Effect<Lookup<T>> {
        self.optional(request.try_into_request().map_err(failure)?, &[10003, 10008], false).await
            .map(|value| value.map_or(Lookup::Missing, Lookup::Found))
    }

    pub async fn history_lookup<T: DeserializeOwned + Unpin>(&self, route: Route<'_>) -> Effect<Option<T>> {
        self.optional(Request::from_route(&route), &[10003], false).await
    }

    pub async fn evidence<T: DeserializeOwned + Unpin>(&self, request: impl TryIntoRequest) -> Effect<Option<T>> {
        self.optional(request.try_into_request().map_err(failure)?, &[10003, 10008], true).await
    }

    async fn optional<T: DeserializeOwned + Unpin>(&self, request: Request, missing: &[u64], denied: bool) -> Effect<Option<T>> {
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
        timeout_at(Instant::now() + REST_TIMEOUT, read).await
            .map_err(|_| broken("Discord REST read timed out"))?
    }

    pub async fn response<T: DeserializeOwned + Unpin>(&self, request: RequestBuilder) -> Effect<T> {
        self.response_before(request, Instant::now() + REST_TIMEOUT).await
    }

    pub async fn response_before<T: DeserializeOwned + Unpin>(&self, request: RequestBuilder, deadline: Instant) -> Effect<T> {
        self.receive(request.build(), deadline).await
    }

    pub(super) async fn model<T: DeserializeOwned + Unpin>(&self, request: impl TryIntoRequest) -> Effect<T> {
        self.receive(request.try_into_request(), Instant::now() + REST_TIMEOUT).await
    }

    async fn receive<T: DeserializeOwned + Unpin>(&self, request: Result<Request, Error>, deadline: Instant) -> Effect<T> {
        let request = request.map_err(failure)?;
        timeout_at(deadline, async {
            self.sdk.request::<T>(request).await.map_err(failure)?
                .model().await.map_err(|_| broken("Discord REST response could not be verified"))
        }).await.map_err(|_| broken("Discord output deadline expired awaiting a message receipt"))?
    }

    pub async fn empty(&self, request: RequestBuilder) -> Effect<()> {
        self.empty_before(request.build(), Instant::now() + REST_TIMEOUT).await
    }

    pub(super) async fn trigger(&self, request: impl TryIntoRequest) -> Effect<()> {
        self.empty_before(request.try_into_request(), Instant::now() + REST_TIMEOUT).await
    }

    async fn empty_before(&self, request: Result<Request, Error>, deadline: Instant) -> Effect<()> {
        let request = request.map_err(failure)?;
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
        let request = RequestBuilder::new(&Route::InteractionCallback {
            interaction_id: discord_id::<InteractionMarker>(&interaction.id)?.get(),
            interaction_token: &interaction.token,
            with_response: false,
        }).use_authorization_token(false).json(&body);
        self.empty_before(request.build(), Instant::now() + Duration::from_secs(3)).await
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
        let request = RequestBuilder::new(&Route::UpdateInteractionOriginal {
            application_id: discord_id::<ApplicationMarker>(&interaction.application_id)?.get(),
            interaction_token: &interaction.token,
        }).use_authorization_token(false).json(&data);
        self.empty_before(request.build(), Instant::now() + Duration::from_secs(5)).await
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
