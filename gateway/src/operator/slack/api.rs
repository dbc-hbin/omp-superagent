use serde::{Deserialize, Serialize};
use serde_json::{Value, json, value::RawValue};

use super::{Api, Manifest};

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "lowercase")]
pub(super) enum CommandsGrant { Granted, Missing, Unknown }

pub(super) struct Slack<'a> {
    api: &'a Api,
    configuration_token: &'a str,
    sdk: crate::sdk::Client,
}

pub(super) enum Method<'a> {
    Auth { team: &'a str },
    Bot { team: &'a str, bot: &'a str },
    Validate { app: &'a str, manifest: &'a str },
    Update { app: &'a str, manifest: &'a str },
}

pub(super) struct Reply {
    pub(super) body: Value,
    pub(super) commands_grant: Option<CommandsGrant>,
}

#[derive(Deserialize)]
struct Export { manifest: Box<RawValue> }

fn commands_grant(body: &Value) -> Option<CommandsGrant> {
    let scopes = body.pointer("/response_metadata/scopes").filter(|value| !value.is_null())?;
    Some(match scopes.as_array() {
        Some(scopes) if scopes.iter().all(Value::is_string) => {
            if scopes.iter().any(|scope| scope.as_str() == Some("commands")) { CommandsGrant::Granted }
            else { CommandsGrant::Missing }
        }
        _ => CommandsGrant::Unknown,
    })
}

impl<'a> Slack<'a> {
    pub(super) async fn new(api: &'a Api, configuration_token: &'a str) -> Result<Self, ()> {
        let local = api.slack.strip_suffix("/api").filter(|url| url.starts_with("http://127.0.0.1:"));
        let sdk = crate::sdk::Client::start("slack", json!({"bot":api.bot,"testRoot":local})).await.map_err(|_| ())?;
        Ok(Self { api, configuration_token, sdk })
    }

    pub(super) async fn call(&self, method: Method<'_>) -> Result<Reply, ()> {
        if nix::unistd::getppid() != self.api.parent { return Err(()); }
        let (name, token, args) = match method {
            Method::Auth { team } => ("auth.test", self.api.bot.as_str(), json!({"team_id":team})),
            Method::Bot { team, bot } => ("bots.info", self.api.bot.as_str(), json!({"team_id":team,"bot":bot})),
            Method::Validate { app, manifest } => ("apps.manifest.validate", self.configuration_token, json!({"app_id":app,"manifest":manifest})),
            Method::Update { app, manifest } => ("apps.manifest.update", self.configuration_token, json!({"app_id":app,"manifest":manifest})),
        };
        let body = self.sdk.call("api", json!({"method":name,"token":token,"args":args})).await.map_err(|_| ())?;
        Ok(Reply { commands_grant: commands_grant(&body), body })
    }

    pub(super) async fn export(&self, app: &str) -> Result<Manifest, ()> {
        if nix::unistd::getppid() != self.api.parent { return Err(()); }
        let raw = self.sdk.call("exportManifest", json!({"token":self.configuration_token,"appId":app})).await.map_err(|_| ())?;
        let reply: Export = serde_json::from_str(raw.as_str().ok_or(())?).map_err(|_| ())?;
        Manifest::parse(reply.manifest)
    }
}
