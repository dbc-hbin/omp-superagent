use std::{collections::HashSet, time::Duration};

use base64::{Engine, engine::general_purpose::STANDARD};
use nix::unistd::getppid;
use serde::Deserialize;
use serde_json::{Map, Value, json};
use twilight_http::{Client, request::RequestBuilder, routing::Route};

use super::{Api, redact};
use crate::commands::discord_catalog as catalog;

const INSPECTION: &str = "Discord command inspection failed: identity, permissions, or response could not be verified. No mutation was attempted; raw SDK details suppressed.";
const WRITE: &str = "Discord global command overwrite is unresolved: the request failed and may have reached Discord. No uncertain mutation was replayed; raw SDK details suppressed. Inspect with discord-commands (without --apply) before deciding any further mutation.";
const READBACK: &str = "Discord global command overwrite is unresolved: authoritative GET did not verify the exact supported definitions. No uncertain mutation was replayed; raw SDK details suppressed. Inspect with discord-commands (without --apply) before deciding any further mutation.";
const PROFILE_INSPECTION: &str = "Profile inspection failed; no Discord profile update was attempted. Credential/API details suppressed.";
const PROFILE_UNRESOLVED: &str = "Profile update is unresolved; it may have reached Discord. No uncertain mutation was replayed; API details suppressed.";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CommandRequest<'a> {
    pub(crate) apply: bool,
    #[serde(skip)]
    pub(crate) startup: bool,
    #[serde(borrow)]
    pub(crate) allowed_guild_ids: Vec<&'a str>,
}

#[derive(Deserialize)]
struct Registration {
    id: String,
    application_id: String,
    #[serde(rename = "type")]
    kind: u8,
    name: String,
    description: String,
    #[serde(flatten)]
    fields: Map<String, Value>,
}

fn snowflake(value: &str) -> Option<u64> {
    value.parse().ok().filter(|_| !value.starts_with(['+', '0']))
}

fn parse_registrations(
    value: Value,
    application: &str,
    guild: Option<&str>,
) -> Option<Vec<Registration>> {
    let rows: Vec<Registration> = serde_json::from_value(value).ok()?;
    let mut ids = HashSet::new();
    let mut keys = HashSet::new();
    for row in &rows {
        if snowflake(&row.id).is_none()
            || row.application_id != application
            || match guild {
                Some(id) => row.fields.get("guild_id").and_then(Value::as_str) != Some(id),
                None => row.fields.contains_key("guild_id"),
            }
            || !(1..=4).contains(&row.kind)
            || row.name.is_empty()
            || row.name.encode_utf16().count() > 32
            || !row.fields.get("options").is_none_or(Value::is_array)
            || !ids.insert(&row.id)
            || !keys.insert((row.kind, &row.name))
        {
            return None;
        }
    }
    Some(rows)
}

fn supported(row: &Registration) -> bool {
    row.kind == 1 && catalog().iter().any(|command| command.name == row.name)
}

fn summary(row: &Registration, token: &str) -> Value {
    json!({ "id": row.id, "type": row.kind, "name": redact(&row.name, &[token], false) })
}

fn command_option(description: &str, engine: bool) -> Value {
    let mut option = json!({ "type": 3, "name": if engine { "engine" } else { "text" },
        "description": description, "required": engine });
    if engine { option["choices"] = json!([{ "name": "OMP", "value": "omp" }, { "name": "AGY", "value": "agy" }]); }
    option
}

pub(crate) fn definitions() -> Vec<Value> {
    catalog()
        .iter()
        .map(|command| {
            let mut row = json!({
                "type": 1, "name": command.name, "description": command.description,
                "contexts": [0, 1], "integration_types": [0],
            });
            if let Some(text) = command.text {
                row["options"] = json!([command_option(text, command.name == "head")]);
            }
            row
        })
        .collect()
}

fn empty_localizations(value: &Value) -> bool {
    value.is_null() || value.as_object().is_some_and(Map::is_empty)
}

fn exact_engine_choices(value: &Value) -> bool {
    value.as_array().is_some_and(|choices| choices.len() == 2
        && choices.iter().zip([("OMP", "omp"), ("AGY", "agy")]).all(|(choice, (name, engine))| {
            choice.as_object().is_some_and(|row| row.get("name").and_then(Value::as_str) == Some(name)
                && row.get("value").and_then(Value::as_str) == Some(engine)
                && row.iter().all(|(key, value)| match key.as_str() {
                    "name" | "value" => true,
                    "name_localizations" => empty_localizations(value),
                    _ => false,
                }))
        }))
}

fn exact_command_option(value: &Value, description: &str, engine: bool) -> bool {
    let Some(row) = value.as_object() else {
        return false;
    };
    row.get("type").and_then(Value::as_u64) == Some(3)
        && row.get("name").and_then(Value::as_str) == Some(if engine { "engine" } else { "text" })
        && row.get("description").and_then(Value::as_str) == Some(description)
        && row.get("required").map_or(!engine, |value| value.as_bool() == Some(engine))
        && row.get("choices").map_or(!engine, |value| if engine { exact_engine_choices(value) }
            else { value.as_array().is_some_and(Vec::is_empty) })
        && row.iter().all(|(key, value)| match key.as_str() {
            "type" | "name" | "description" | "required" | "choices" => true,
            "autocomplete" => value.as_bool() == Some(false),
            "name_localizations" | "description_localizations" => empty_localizations(value),
            "options" | "channel_types" => value.as_array().is_some_and(Vec::is_empty),
            _ => false,
        })
}

fn exact_definitions(rows: &[Registration]) -> bool {
    // Inspection already established uniqueness by (type, name).
    rows.len() == catalog().len()
        && rows.iter().all(|row| {
            let Some(command) = catalog().iter().find(|command| command.name == row.name) else {
                return false;
            };
            let fields = &row.fields;
            let options = fields.get("options").and_then(Value::as_array);
            row.kind == 1
                && row.description == command.description
                && match command.text {
                    None => options.is_none_or(Vec::is_empty),
                    Some(description) => options.is_some_and(|items| {
                        matches!(items.as_slice(), [option] if exact_command_option(option, description, command.name == "head"))
                    }),
                }
                && fields.get("contexts").and_then(Value::as_array).is_some_and(|items| {
                    matches!(items.as_slice(), [a, b]
                        if matches!((a.as_u64(), b.as_u64()), (Some(0), Some(1)) | (Some(1), Some(0))))
                })
                && fields.get("integration_types").is_none_or(|value| {
                    matches!(value.as_array().map(Vec::as_slice), Some([item]) if item.as_u64() == Some(0))
                })
                && fields.get("name_localizations").is_none_or(empty_localizations)
                && fields.get("description_localizations").is_none_or(empty_localizations)
                && fields.get("default_member_permissions").is_none_or(Value::is_null)
                && fields.get("default_permission").is_none_or(|v| v.is_null() || v.as_bool() == Some(true))
                && fields.get("nsfw").is_none_or(|v| v.is_null() || v.as_bool() == Some(false))
        })
}

struct Discord<'a> {
    api: &'a Api,
    client: Client,
}

impl<'a> Discord<'a> {
    fn new(api: &'a Api) -> Self {
        let mut builder = Client::builder().token(api.bot.clone()).timeout(Duration::from_secs(45));
        if let Some(proxy) = api.discord.strip_prefix("http://") {
            builder = builder.proxy(proxy.trim_end_matches("/api/v10").to_owned(), true);
        }
        Self { api, client: builder.build() }
    }

    async fn response(&self, request: RequestBuilder) -> Option<Value> {
        let parent = self.api.parent;
        if getppid() != parent { return None; }
        let mut response = self.client.request::<Value>(request.build().ok()?);
        response.set_pre_flight(move || getppid() == parent);
        tokio::time::timeout(Duration::from_secs(45), async {
            response.await.ok()?.model().await.ok()
        }).await.ok()?
    }

    async fn current_user(&self) -> Option<Value> {
        self.response(RequestBuilder::new(&Route::GetCurrentUser)).await
    }
}

fn bot_id(value: &Value) -> Option<&str> {
    if value["bot"].as_bool() != Some(true) {
        return None;
    }
    value["id"].as_str().filter(|id| snowflake(id).is_some())
}

async fn commands(req: &Value, api: &Api) -> Result<Value, &'static str> {
    let request = CommandRequest::deserialize(req).map_err(|_| INSPECTION)?;
    if request.allowed_guild_ids.iter().any(|id| snowflake(id).is_none()) {
        return Err(INSPECTION);
    }
    let discord = Discord::new(api);
    let bot = discord.current_user().await.ok_or(INSPECTION)?;
    let id = bot_id(&bot).ok_or(INSPECTION)?;
    let application = discord.response(RequestBuilder::new(&Route::GetCurrentUserApplicationInfo))
        .await.ok_or(INSPECTION)?;
    if application["id"].as_str() != Some(id)
        || application.get("bot").is_some_and(|bot| bot["id"].as_str() != Some(id))
    {
        return Err(INSPECTION);
    }
    reconcile_commands(request, id, &api.bot, |request| discord.response(request)).await
}

pub(crate) async fn reconcile_commands<F, Fut>(
    request: CommandRequest<'_>, id: &str, token: &str, send: F,
) -> Result<Value, &'static str>
where
    F: Fn(RequestBuilder) -> Fut,
    Fut: std::future::Future<Output = Option<Value>>,
{
    let application_id = snowflake(id).ok_or(INSPECTION)?;
    let global = Route::GetGlobalCommands { application_id, with_localizations: None };
    let current = send(RequestBuilder::new(&global)).await
        .and_then(|value| parse_registrations(value, id, None))
        .ok_or(INSPECTION)?;
    let mut guilds = Vec::with_capacity(request.allowed_guild_ids.len());
    let mut shadowed = false;
    for guild in request.allowed_guild_ids {
        let route = Route::GetGuildCommands {
            application_id,
            guild_id: snowflake(guild).ok_or(INSPECTION)?,
            with_localizations: None,
        };
        let rows = send(RequestBuilder::new(&route)).await
            .and_then(|value| parse_registrations(value, id, Some(guild)))
            .ok_or(INSPECTION)?;
        let shadowing: Vec<_> = rows.iter().filter(|row| supported(row)).map(|row| summary(row, token)).collect();
        shadowed |= !shadowing.is_empty();
        guilds.push(json!({
            "guildId": guild, "registrations": rows.iter().map(|row| summary(row, token)).collect::<Vec<_>>(),
            "shadowing": shadowing,
        }));
    }
    let planned = definitions();
    // Names alone cannot tell an operator why Discord offers no argument field.
    let text_option_drift: Vec<_> = catalog().iter().filter_map(|command| {
        let description = command.text?;
        let options = current.iter().find(|row| row.kind == 1 && row.name == command.name)
            .and_then(|row| row.fields.get("options")?.as_array());
        (!options.is_some_and(|items| matches!(items.as_slice(), [item] if exact_command_option(item, description, command.name == "head"))))
            .then_some(command.name)
    }).collect();
    let (status, note) = if !request.apply {
        ("dry-run", "Read-only plan. --apply takes exclusive ownership of this dedicated bot's GLOBAL command list, replacing it with supported Superagent definitions and deleting all other global registrations (including Hermes). Guild registrations are preserved; supported-name guild shadows block apply. No Gateway or native runtime was started.")
    } else if shadowed {
        ("blocked", "Apply refused: allowed-guild registrations shadow supported global commands. No mutation was attempted; all guild registrations are preserved. Resolve guild conflicts explicitly before applying.")
    } else if request.startup && current.iter().any(|row| !supported(row) && !(row.kind == 1 && row.name == "dashboard")) {
        ("blocked", "Startup command reconciliation refused: this application has unrelated global commands. No registrations were changed. Inspect discord-commands; explicit --apply is required to replace the dedicated application's entire global list.")
    } else if exact_definitions(&current) {
        ("unchanged", "Authoritative GET already matches the supported Superagent command definitions. No mutation was needed; guild registrations were preserved.")
    } else {
        let request = RequestBuilder::new(&Route::SetGlobalCommands { application_id }).json(&planned);
        send(request).await.ok_or(WRITE)?;
        let readback = send(RequestBuilder::new(&global)).await
            .and_then(|value| parse_registrations(value, id, None))
            .ok_or(READBACK)?;
        if !exact_definitions(&readback) {
            return Err(READBACK);
        }
        ("applied", "Global command overwrite verified by authoritative GET: exact supported Superagent names, types, descriptions, options, contexts, and guild-only installation. Obsolete global registrations were removed; guild registrations were not changed. No Gateway or native runtime was started.")
    };
    Ok(json!({
        "status": status, "applicationId": id, "botId": id, "plannedGlobal": planned,
        "preApplyTextOptionDrift": text_option_drift,
        "currentGlobal": current.iter().map(|row| summary(row, token)).collect::<Vec<_>>(),
        "obsoleteGlobal": current.iter().filter(|row| !supported(row)).map(|row| summary(row, token)).collect::<Vec<_>>(),
        "guilds": guilds, "note": note,
    }))
}

async fn avatar(req: &Value, api: &Api) -> Result<Value, &'static str> {
    let owner = req["ownerId"].as_str().ok_or(PROFILE_INSPECTION)?;
    let discord = Discord::new(api);
    let bot = discord.current_user().await.ok_or(PROFILE_INSPECTION)?;
    let id = bot_id(&bot).filter(|id| *id != owner).ok_or(PROFILE_INSPECTION)?;
    let jpeg = STANDARD.encode(include_bytes!("../../../assets/superagent-avatar.jpg"));
    let request = RequestBuilder::new(&Route::UpdateCurrentUser)
        .json(&json!({ "avatar": format!("data:image/jpeg;base64,{jpeg}") }));
    let updated = discord.response(request).await.ok_or(PROFILE_UNRESOLVED)?;
    let receipt = updated["avatar"].as_str().filter(|hash| !hash.is_empty()).ok_or(PROFILE_UNRESOLVED)?;
    if updated["id"].as_str() != Some(id) {
        return Err(PROFILE_UNRESOLVED);
    }
    let current = discord.current_user().await.ok_or(PROFILE_UNRESOLVED)?;
    if bot_id(&current) != Some(id) || current["avatar"].as_str() != Some(receipt) {
        return Err(PROFILE_UNRESOLVED);
    }
    Ok(json!({
        "platform": "discord", "status": "applied",
        "message": "Mascot profile picture applied and verified by Discord profile readback.",
    }))
}

pub(super) async fn run(op: &str, req: &Value, api: &Api) -> Result<Value, &'static str> {
    match op {
        "discord-commands" => commands(req, api).await,
        "discord-avatar" => avatar(req, api).await,
        _ => Err("Unsupported Discord operator operation"),
    }
}
