use std::time::Duration;

use base64::{Engine, prelude::BASE64_STANDARD};
use reqwest::{Client, Response};
use serde::de::DeserializeOwned;
use serde_json::{Value, json};

use crate::adapter::EffectError;

use super::model::{Identity, SAFE_INTEGER};

const API_TIMEOUT: Duration = Duration::from_secs(45);

#[derive(Clone, Copy, Debug)]
enum EditError {
    Unchanged,
    Missing,
    Other,
}

#[derive(Clone, Debug)]
pub(super) struct ApiError {
    code: Option<u16>,
    retry_after_ms: Option<u64>,
    message: Option<&'static str>,
    edit: EditError,
}

impl ApiError {
    pub(super) fn is_transient(&self) -> bool {
        matches!(self.code, None | Some(408 | 429 | 500..=599))
    }

    pub(super) fn from_sdk(error: Value) -> Self {
        let mut outcome = Self::uncertain("Telegram SDK could not confirm the API outcome");
        if error["kind"] == "platform" {
            outcome.code = error["code"].as_u64().and_then(|code| u16::try_from(code).ok());
            outcome.retry_after_ms = error["retryAfterMs"].as_u64();
            outcome.edit = match error["edit"].as_str() {
                Some("unchanged") => EditError::Unchanged,
                Some("missing") => EditError::Missing,
                _ => EditError::Other,
            };
        }
        outcome
    }

    const fn uncertain(message: &'static str) -> Self {
        Self {
            code: None,
            retry_after_ms: None,
            message: Some(message),
            edit: EditError::Other,
        }
    }

    fn remote(code: u16, description: &str, retry: Option<u64>) -> Self {
        let edit = if code == 400 && description.contains("message is not modified") {
            EditError::Unchanged
        } else if code == 400 && description.contains("message to edit not found") {
            EditError::Missing
        } else {
            EditError::Other
        };
        Self {
            code: Some(code),
            retry_after_ms: retry
                .filter(|_| code == 429)
                .map(|seconds| seconds.saturating_mul(1000)),
            message: None,
            edit,
        }
    }

    pub const fn unchanged(&self) -> bool {
        matches!(self.edit, EditError::Unchanged)
    }

    pub const fn missing(&self) -> bool {
        matches!(self.edit, EditError::Missing)
    }

    pub const fn is_rejected(&self) -> bool {
        matches!(self.code, Some(400..=407 | 409..=499))
    }

    fn safe_message(&self) -> String {
        match self.code {
            Some(status) if self.is_rejected() => {
                format!("Telegram API rejected operation ({status})")
            }
            Some(status) => format!("Telegram operation outcome is unknown ({status})"),
            None => self
                .message
                .unwrap_or("Telegram operation outcome is unknown")
                .to_owned(),
        }
    }

    pub fn into_anyhow(self) -> anyhow::Error {
        self.into()
    }
}

impl std::fmt::Display for ApiError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result { f.write_str(&self.safe_message()) }
}
impl std::error::Error for ApiError {}

impl From<ApiError> for EffectError {
    fn from(error: ApiError) -> Self {
        let mut safe = if error.is_rejected() {
            Self::rejected(error.safe_message())
        } else {
            Self::uncertain(error.safe_message())
        };
        safe.retry_after_ms = error.retry_after_ms;
        safe
    }
}

#[derive(Clone)]
pub(super) struct Api {
    token: String,
    file_base: String,
    http: Client,
    worker: std::sync::Arc<tokio::sync::Mutex<Option<crate::sdk::Client>>>,
    test_root: Option<String>,
}

impl Api {
    pub fn new(http: Client, token: String) -> anyhow::Result<Self> {
        Ok(Self {
            file_base: format!("https://api.telegram.org/file/bot{token}/"),
            token, http, worker: Default::default(), test_root: None,
        })
    }

    pub async fn bot_user(&self) -> Result<Identity, ApiError> {
        let me: Identity = self.call("getMe", &json!({})).await?;
        if !me.is_bot || me.id == 0 || me.id > SAFE_INTEGER {
            return Err(ApiError::uncertain("Telegram getMe did not identify a bot"));
        }
        Ok(me)
    }

    pub(super) async fn restore_user(&self) -> Result<Identity, ApiError> {
        self.execute("getMe", &json!({}), None, true).await
    }

    #[cfg(test)]
    pub fn test_instance(http: Client, base: &str) -> Self {
        Self {
            token: "900:LOCAL_TEST_ONLY".to_owned(),
            file_base: format!("{base}/file/bot900:LOCAL_TEST_ONLY/"),
            http, worker: Default::default(), test_root: Some(base.to_owned()),
        }
    }

    pub(super) async fn sdk(&self) -> Result<crate::sdk::Client, ApiError> {
        let mut worker = self.worker.lock().await;
        if let Some(client) = worker.as_ref() { return Ok(client.clone()); }
        let client = self.open_sdk().await?;
        *worker = Some(client.clone());
        Ok(client)
    }

    async fn open_sdk(&self) -> Result<crate::sdk::Client, ApiError> {
        let config = json!({"token":self.token,"testRoot":self.test_root});
        crate::sdk::Client::start("telegram", config).await
            .map_err(|_| ApiError::uncertain("Cannot start Telegram SDK"))
    }

    pub(super) async fn replace_sdk(&self) -> Result<(), ApiError> {
        let mut worker = self.worker.lock().await;
        if let Some(old) = worker.as_ref() { old.close().await; }
        *worker = Some(self.open_sdk().await?);
        Ok(())
    }

    pub(super) async fn close(&self) {
        if let Some(worker) = self.worker.lock().await.take() { worker.close().await; }
    }

    pub async fn call<T: DeserializeOwned>(&self, method: &'static str, body: &Value) -> Result<T, ApiError> {
        self.execute(method, body, None, false).await
    }

    pub async fn send_document<T: DeserializeOwned>(&self, body: &Value, name: &str, bytes: &[u8]) -> Result<T, ApiError> {
        self.execute("sendDocument", body, Some(json!({"field":"document","name":name,"data":BASE64_STANDARD.encode(bytes)})), false).await
    }

    async fn execute<T: DeserializeOwned>(&self, method: &str, body: &Value, file: Option<Value>, read_retry: bool) -> Result<T, ApiError> {
        let value = self.sdk().await?.call("api", json!({"method":method,"args":body,"file":file,"readRetry":read_retry}))
            .await.map_err(ApiError::from_sdk)?;
        serde_json::from_value(value).map_err(|_| ApiError::uncertain("Telegram SDK returned an invalid result"))
    }

    pub async fn download(&self, path: &str) -> Result<Response, EffectError> {
        let url = format!("{}{path}", self.file_base);
        let response = self
            .http
            .get(&url)
            .timeout(API_TIMEOUT)
            .send()
            .await
            .map_err(|_| EffectError::uncertain("Telegram file request did not complete"))?;
        if response.status().is_redirection() || response.url().as_str() != url {
            return Err(EffectError::rejected(
                "Telegram file redirects or origin substitutions are forbidden",
            ));
        }
        if !response.status().is_success() {
            return Err(ApiError::remote(response.status().as_u16(), "", None).into());
        }
        Ok(response)
    }
}
