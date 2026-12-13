use std::sync::Arc;

use futures_util::FutureExt;
use reqwest::{Client, StatusCode, Url};
use serde::Deserialize;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};

use crate::adapter::EffectError;

use super::Inner;
use super::wire::{Route, slack_id};

#[derive(Clone)]
pub(super) struct Api {
    client: Client,
    credentials: Arc<Credentials>,
    worker: Arc<tokio::sync::Mutex<Option<crate::sdk::Client>>>,
    #[cfg(test)]
    local: Option<Url>,
}

pub(super) struct Credentials {
    pub(super) bot: String,
    pub(super) app: String,
    pub(super) team: String,
}

#[derive(Clone, Debug)]
pub(super) enum ApiError {
    Status(StatusCode),
    RateLimited(Option<u64>),
    Platform(String),
    InvalidReply,
    Transport,
    Truncated,
}

impl ApiError {
    pub(super) fn is_transient(&self) -> bool {
        match self {
            Self::Status(status) => status.is_server_error() || matches!(*status, StatusCode::REQUEST_TIMEOUT | StatusCode::TOO_MANY_REQUESTS),
            Self::Platform(code) => matches!(code.as_str(), "internal_error" | "fatal_error" | "request_timeout" | "service_unavailable"),
            Self::RateLimited(_) | Self::InvalidReply | Self::Transport | Self::Truncated => true,
        }
    }

    pub(super) fn from_sdk(error: Value) -> Self {
        match error["kind"].as_str() {
            Some("platform") => error["code"].as_str().map(|code| Self::Platform(code.to_owned())).unwrap_or(Self::InvalidReply),
            Some("status") => error["status"].as_u64().and_then(|code| u16::try_from(code).ok())
                .and_then(|code| StatusCode::from_u16(code).ok()).map(Self::Status).unwrap_or(Self::InvalidReply),
            Some("rateLimited") => Self::RateLimited(error["retryAfterMs"].as_u64()),
            Some("truncated") => Self::Truncated,
            Some("invalid") => Self::InvalidReply,
            _ => Self::Transport,
        }
    }

    pub(super) fn is_code(&self, code: &str) -> bool {
        matches!(self, Self::Platform(actual) if actual == code)
    }

    pub(super) fn is_definitive_history_denial(&self) -> bool {
        match self {
            Self::Status(status) => {
                matches!(*status, StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN)
            }
            Self::Platform(code) => matches!(
                code.as_str(),
                "access_denied"
                    | "account_inactive"
                    | "channel_not_found"
                    | "invalid_auth"
                    | "message_not_found"
                    | "missing_scope"
                    | "no_permission"
                    | "not_allowed_token_type"
                    | "not_authed"
                    | "not_in_channel"
                    | "team_access_not_granted"
                    | "thread_not_found"
                    | "token_expired"
                    | "token_revoked"
            ),
            Self::RateLimited(_) | Self::InvalidReply | Self::Transport | Self::Truncated => false,
        }
    }
}

impl std::fmt::Display for ApiError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        std::fmt::Display::fmt(&EffectError::from(self.clone()), f)
    }
}
impl std::error::Error for ApiError {}

impl From<ApiError> for EffectError {
    fn from(error: ApiError) -> Self {
        match error {
            ApiError::Status(status)
                if status.is_client_error() && status != StatusCode::REQUEST_TIMEOUT =>
            {
                Self::rejected(format!("Slack rejected request (HTTP {})", status.as_u16()))
            }
            ApiError::RateLimited(retry) => {
                let mut error = Self::rejected("Slack request rate limited");
                error.retry_after_ms = retry;
                error
            }
            ApiError::Platform(code) => {
                let message = format!("Slack API rejected request: {code}");
                if matches!(
                    code.as_str(),
                    "internal_error" | "fatal_error" | "request_timeout" | "service_unavailable"
                ) {
                    Self::uncertain(message)
                } else {
                    Self::rejected(message)
                }
            }
            ApiError::InvalidReply => Self::uncertain("Slack returned no authoritative API result"),
            ApiError::Truncated => {
                Self::uncertain("Slack reports that published content was truncated")
            }
            ApiError::Status(_) | ApiError::Transport => Self::uncertain("Slack transport failed"),
        }
    }
}

impl Api {
    pub(super) fn new(client: Client, credentials: Credentials) -> Self {
        Self {
            client,
            credentials: Arc::new(credentials),
            worker: Arc::default(),
            #[cfg(test)]
            local: None,
        }
    }

    #[cfg(test)]
    pub(super) fn local(client: Client, addr: std::net::SocketAddr) -> Self {
        assert!(addr.ip().is_loopback());
        Self {
            local: Some(Url::parse(&format!("http://{addr}/api/")).expect("fixture API URL")),
            ..Self::new(
                client,
                Credentials {
                    bot: "xoxb-fixture".into(),
                    app: "xapp-fixture".into(),
                    team: "TLOCAL".into(),
                },
            )
        }
    }

    pub(super) async fn call<T: DeserializeOwned>(
        &self,
        method: &'static str,
        args: Value,
    ) -> Result<T, ApiError> {
        self.execute(method, args, false).await
    }

    async fn execute<T: DeserializeOwned>(&self, method: &'static str, args: Value, read_retry: bool) -> Result<T, ApiError> {
        let value = self.sdk().await?.call("api", json!({"method":method,"args":args,"readRetry":read_retry}))
            .await.map_err(ApiError::from_sdk)?;
        serde_json::from_value(value).map_err(|_| ApiError::InvalidReply)
    }

    pub(super) async fn sdk(&self) -> Result<crate::sdk::Client, ApiError> {
        let mut worker = self.worker.lock().await;
        if let Some(client) = worker.as_ref() { return Ok(client.clone()); }
        let client = self.open_sdk().await?;
        *worker = Some(client.clone());
        Ok(client)
    }

    async fn open_sdk(&self) -> Result<crate::sdk::Client, ApiError> {
        #[allow(unused_mut)]
        let mut config = json!({"bot":self.credentials.bot,"app":self.credentials.app,"team":self.credentials.team});
        #[cfg(test)]
        if let Some(url) = &self.local { config["testRoot"] = json!(url.origin().ascii_serialization()); }
        crate::sdk::Client::start("slack", config).await.map_err(|_| ApiError::Transport)
    }

    pub(super) async fn replace_sdk(&self) -> Result<(), ApiError> {
        let mut worker = self.worker.lock().await;
        if let Some(old) = worker.as_ref() { old.close().await; }
        *worker = Some(self.open_sdk().await?);
        Ok(())
    }

    pub(super) async fn close(&self) {
        if let Some(worker) = self.worker.lock().await.take() {
            worker.close().await;
        }
    }

    pub(super) fn private_download(&self, url: Url) -> reqwest::RequestBuilder {
        #[cfg(test)]
        let url = self.local_file_url(url);
        self.client.get(url).bearer_auth(&self.credentials.bot)
    }

    #[cfg(test)]
    fn local_file_url(&self, url: Url) -> Url {
        self.local.as_ref().map_or_else(|| url.clone(), |base| {
            let mut target = base.clone();
            target.set_path(url.path());
            target.set_query(url.query());
            target
        })
    }
}

pub(super) fn secure_url(url: &Url, scheme: &str) -> bool {
    url.scheme() == scheme
        && url.username().is_empty()
        && url.password().is_none()
        && url.port().is_none_or(|port| port == 443)
}

pub(super) struct Identity {
    pub(super) bot_user: String,
    pub(super) bot_id: String,
    pub(super) app_id: String,
    pub(super) account: String,
}

#[derive(Deserialize)]
struct Auth {
    team_id: String,
    user_id: String,
    bot_id: String,
}

#[derive(Deserialize)]
struct BotResult {
    bot: Bot,
}
#[derive(Deserialize)]
struct Bot {
    id: String,
    user_id: String,
    app_id: String,
    team_id: Option<String>,
}

#[derive(Deserialize)]
struct UserResult {
    user: User,
}
#[derive(Deserialize)]
struct User {
    id: String,
    team_id: String,
    is_bot: bool,
    deleted: Option<bool>,
    is_app_user: Option<bool>,
}

#[derive(Deserialize)]
struct ChannelResult {
    channel: Channel,
}
#[derive(Clone, Deserialize)]
pub(super) struct Channel {
    id: String,
    is_im: Option<bool>,
    is_mpim: Option<bool>,
    is_archived: Option<bool>,
    is_member: Option<bool>,
    user: Option<String>,
    context_team_id: Option<String>,
    // Optional presentation data must not affect authorization or intake.
    #[serde(default)]
    pub(super) name: Value,
    #[serde(default)]
    pub(super) topic: Value,
    #[serde(default)]
    pub(super) purpose: Value,
}

impl Inner {
    pub(super) async fn authenticate(&self, read_retry: bool) -> anyhow::Result<Identity> {
        let auth: Auth = self
            .api
            .execute("auth.test", json!({}), read_retry)
            .await?;
        anyhow::ensure!(
            auth.team_id == self.team && slack_id(&auth.user_id) && slack_id(&auth.bot_id),
            "Slack bot authentication does not match the configured workspace"
        );
        let BotResult { bot } = self
            .api
            .execute("bots.info", json!({ "bot": auth.bot_id }), read_retry)
            .await?;
        anyhow::ensure!(
            bot.id == auth.bot_id
                && bot.user_id == auth.user_id
                && slack_id(&bot.app_id)
                && bot.team_id.as_deref().is_none_or(|team| team == self.team),
            "Slack bot application identity could not be verified"
        );
        let UserResult { user } = self
            .api
            .execute("users.info", json!({ "user": self.owner }), read_retry)
            .await?;
        anyhow::ensure!(
            user.id == self.owner
                && user.team_id == self.team
                && !user.is_bot
                && user.deleted != Some(true)
                && user.is_app_user != Some(true),
            "Slack owner must be an active human in the configured workspace"
        );
        Ok(Identity {
            account: format!("{}:{}", self.team, auth.user_id),
            bot_user: auth.user_id,
            bot_id: auth.bot_id,
            app_id: bot.app_id,
        })
    }

    pub(super) async fn identity(&self) -> Result<Arc<Identity>, EffectError> {
        self.identity
            .read()
            .await
            .clone()
            .ok_or_else(|| EffectError::rejected("Slack adapter is not started"))
    }

    pub(super) async fn assert_route(&self, route: &Route) -> Result<(), EffectError> {
        let identity = self.identity().await?;
        if route.platform != "slack"
            || route.account_id != identity.account
            || route.authority_id != self.owner
            || !slack_id(&route.channel_id)
            || route.guild_id.as_ref().is_some_and(|team| {
                team != &self.team || !self.channels.contains(&route.channel_id)
            })
        {
            return Err(EffectError::rejected(
                "Slack route is not authorized for this workspace, bot, and owner",
            ));
        }
        Ok(())
    }

    pub(super) async fn destination(&self, route: &Route) -> Result<Channel, EffectError> {
        self.assert_route(route).await?;
        let key = route.physical();
        let flight = {
            let mut flights = self.destinations.lock().await;
            flights.retain(|_, flight| flight.peek().is_none());
            flights
                .entry(key)
                .or_insert_with(|| {
                    let api = self.api.clone();
                    let channel_id = route.channel_id.clone();
                    async move {
                        let ChannelResult { channel } = api
                            .call("conversations.info", json!({ "channel": channel_id }))
                            .await?;
                        Ok(channel)
                    }
                    .boxed()
                    .shared()
                })
                .clone()
        };
        let channel = flight.await?;
        if channel.id != route.channel_id
            || channel.is_mpim == Some(true)
            || channel.is_archived == Some(true)
            || channel
                .context_team_id
                .as_deref()
                .is_some_and(|team| team != self.team)
        {
            return Err(EffectError::rejected(
                "Slack destination identity is not authorized",
            ));
        }
        if route.guild_id.is_none() {
            if channel.is_im != Some(true) || channel.user.as_deref() != Some(self.owner.as_str()) {
                return Err(EffectError::rejected(
                    "Slack direct message is not the configured owner's one-to-one DM",
                ));
            }
        } else if channel.is_im == Some(true) || channel.is_member != Some(true) {
            return Err(EffectError::rejected(
                "Slack bot must be a member of the configured channel",
            ));
        }
        Ok(channel)
    }
}
