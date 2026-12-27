use anyhow::{Context, Result, ensure};
use serde::Deserialize;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    env,
    ffi::{OsStr, OsString},
    fs,
    os::unix::ffi::OsStrExt,
    path::{Component, Path, PathBuf},
    time::Duration,
};
use tokio::process::Command;

use super::{fs::private_directory, stock_ops::capture};

pub(super) const RESTART_CONFIG_ENV: &str = "OMP_SUPERAGENT_RESTART_CONFIG_SHA256";
pub(super) const RUNNER_CONFIG_ENV: &str = "OMP_SUPERAGENT_RUNNER_CONFIG_SHA256";
pub(super) const GATEWAY_START_CONFIG_ENV: &str = "OMP_SUPERAGENT_GATEWAY_START_CONFIG_SHA256";

const GATEWAY_TOKEN_ENV: &str = "OMP_SUPERAGENT_GATEWAY_TOKEN";
const LEGACY_REPAIR_KEY_ENV: &str = "OMP_SUPERAGENT_REPAIR_API_KEY";

const fn default_head_idle_ms() -> u64 {
    30 * 60 * 1000
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Snapshot {
    config: Value,
    source_hash: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Normalized {
    path: PathBuf,
    state_dir: PathBuf,
    head_cwd: PathBuf,
    command: Vec<String>,
    max_hosts: u64,
    max_subagents: u64,
    #[serde(default = "default_head_idle_ms")]
    head_idle_ms: u64,
    model: Option<String>,
    discord: Option<Discord>,
    telegram: Option<Token>,
    slack: Option<Slack>,
    kakao: Option<Token>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Token {
    token_env: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Discord {
    token_env: String,
    voice: Option<Voice>,
    #[serde(default)]
    release_updates: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Voice {
    api_key_env: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Slack {
    bot_token_env: String,
    app_token_env: String,
}

pub struct LifecycleConfig {
    pub path: PathBuf,
    pub state_dir: PathBuf,
    pub(super) cwd: PathBuf,
    pub(super) command: Vec<String>,
    pub(super) model: Option<String>,
    pub(super) concurrency: u64,
    pub(super) head_idle_ms: u64,
    pub(super) bun: PathBuf,
    pub(super) root: PathBuf,
    pub(super) head_socket: PathBuf,
    pub(super) head_session: PathBuf,
    pub(super) head_log: PathBuf,
    pub gateway_socket: PathBuf,
    pub(super) gateway_log: PathBuf,
    messenger_credentials: Vec<String>,
    voice_credential: Option<String>,
    pub(super) source_hash: String,
    pub(super) normalized_hash: String,
    pub(super) resume_profile_hash: String,
    pub(super) release_updates: bool,
    restart_context: Value,
}

impl LifecycleConfig {
    /// Parse and hash the same on-disk bytes using the operator config parser.
    pub async fn load(file: &Path) -> Result<(Value, Self)> {
        let root = launcher_path("OMP_SUPERAGENT_ROOT")?;
        let bun = launcher_path("OMP_SUPERAGENT_BUN")?;
        let mut command = Command::new(bun);
        command
            .args(["--no-env-file", "--no-install"])
            .arg(root.join("src/gateway-config.ts"))
            .arg(std::path::absolute(file)?)
            .current_dir(root)
            .env_clear()
            .env("PATH", env::var_os("PATH").unwrap_or_default());
        let Snapshot { config, source_hash } = serde_json::from_slice(
            &capture(command, None, Duration::from_secs(10)).await?,
        )?;
        let lifecycle = Self::from_normalized(&config, source_hash)?;
        Ok((config, lifecycle))
    }

    /// Construct from an already normalized fixture configuration.
    pub fn new(config: &Value) -> Result<Self> {
        let path = Path::new(config["path"].as_str().context("Missing config path")?);
        Self::from_normalized(config, hash_file(path)?)
    }

    fn from_normalized(config: &Value, source_hash: String) -> Result<Self> {
        let raw =
            Normalized::deserialize(config).context("Invalid normalized Gateway configuration")?;
        let bun = launcher_path("OMP_SUPERAGENT_BUN")?;
        let root = launcher_path("OMP_SUPERAGENT_ROOT")?;
        ensure!(
            raw.path.is_absolute() && raw.state_dir.is_absolute() && raw.head_cwd.is_absolute(),
            "Lifecycle paths must be absolute"
        );
        let head_socket = raw.state_dir.join("run/main.sock");
        let gateway_socket = raw.state_dir.join("run/gateway.sock");
        ensure!(
            gateway_socket.as_os_str().as_bytes().len() <= 100,
            "stateDir is too long for the Gateway socket"
        );
        let concurrency = raw
            .max_subagents
            .checked_div(raw.max_hosts)
            .filter(|value| *value > 0)
            .context("Invalid native subagent concurrency")?;
        let mut credentials = Vec::new();
        let mut voice_credential = None;
        let mut release_updates = false;
        if let Some(discord) = raw.discord {
            credentials.push(discord.token_env);
            voice_credential = discord.voice.and_then(|voice| voice.api_key_env);
            release_updates = discord.release_updates;
        }
        if let Some(telegram) = raw.telegram {
            credentials.push(telegram.token_env);
        }
        if let Some(slack) = raw.slack {
            credentials.extend([slack.bot_token_env, slack.app_token_env]);
        }
        if let Some(kakao) = raw.kakao {
            credentials.push(kakao.token_env);
        }
        ensure!(
            credentials
                .iter()
                .chain(voice_credential.iter())
                .all(|name| ![GATEWAY_START_CONFIG_ENV, crate::release::TARGET_ENV, crate::release::SUPERKIT_ROOT_ENV].contains(&name.as_str())),
            "Gateway lifecycle markers cannot be used as credentials"
        );
        let mut restart_context = config.clone();
        restart_context.sort_all_objects();
        let normalized_hash = format!("{:x}", Sha256::digest(serde_json::to_vec(&restart_context)?));
        let context = restart_context
            .as_object_mut()
            .context("Invalid normalized Gateway configuration")?;
        // Only these settings can change without changing the identity, native
        // launch profile or authority of a resumed session. The model default
        // is only a bootstrap selector; the resumed session keeps its own model.
        for field in ["maxHosts", "maxSubagents", "idleMs", "headIdleMs", "model"] {
            context.remove(field);
        }
        // Release opt-in changes lifecycle authorization, not the saved native profile.
        let mut resume_context = restart_context.clone();
        if let Some(discord) = resume_context.get_mut("discord").and_then(Value::as_object_mut) {
            discord.remove("releaseUpdates");
        }
        let resume_profile_hash = format!("{:x}", Sha256::digest(serde_json::to_vec(&resume_context)?));
        Ok(Self {
            path: raw.path,
            cwd: raw.head_cwd,
            command: raw.command,
            model: raw.model,
            concurrency,
            head_idle_ms: raw.head_idle_ms,
            bun,
            root,
            head_socket,
            gateway_socket,
            head_session: raw.state_dir.join("sessions/main/session.jsonl"),
            head_log: raw.state_dir.join("logs/main.log"),
            gateway_log: raw.state_dir.join("logs/gateway.log"),
            state_dir: raw.state_dir,
            messenger_credentials: credentials,
            voice_credential,
            source_hash,
            normalized_hash,
            resume_profile_hash,
            release_updates,
            restart_context,
        })
    }

    pub(super) fn restart_compatible(&self, candidate: &Self) -> bool {
        self.restart_context == candidate.restart_context
    }

    // Adapter startup is serial. Count only the configured SDK handshakes
    // (90s per call) and Discord discovery plus the initial connection.
    pub(super) fn adapter_start_timeout(&self) -> Duration {
        [("telegram", 2 * 90), ("slack", 4 * 90), ("discord", 15 + 45)]
            .into_iter()
            .filter(|(name, _)| self.restart_context[*name].is_object())
            .map(|(_, seconds)| Duration::from_secs(seconds))
            .sum()
    }

    /// Reject a detached child's changed config before running any helper with inherited credentials.
    pub(super) fn validate_spawned_config(&self) -> Result<()> {
        if let Some(expected) = env::var_os(GATEWAY_START_CONFIG_ENV) {
            ensure!(
                expected.as_os_str() == OsStr::new(&self.source_hash)
                    && self.matches_config_hash(&self.source_hash),
                "Gateway configuration changed between launch and serve"
            );
        }
        Ok(())
    }

    pub(super) fn prepare_directories(&self) -> Result<()> {
        private_directory(&self.state_dir)?;
        for directory in ["run", "logs", "sessions"] {
            private_directory(&self.state_dir.join(directory))?;
        }
        Ok(())
    }

    pub(super) fn require_credentials(&self) -> Result<()> {
        for name in &self.messenger_credentials {
            ensure!(
                env::var(name).is_ok_and(|value| !value.is_empty() && !value.contains(['\r', '\n'])),
                "Missing or invalid messenger credential environment variable {name}"
            );
        }
        Ok(())
    }

    pub(super) fn head_environment(&self) -> BTreeMap<OsString, OsString> {
        head_environment_from(env::vars_os().collect(), self.messenger_environment_keys())
    }

    fn messenger_environment_keys(&self) -> impl Iterator<Item = &str> + Clone {
        self.messenger_credentials.iter().chain(self.voice_credential.iter()).map(String::as_str)
    }

    pub(super) fn repair_environment(&self) -> (BTreeMap<OsString, OsString>, Vec<String>) {
        repair_environment_from(env::vars_os().collect(), self.messenger_environment_keys())
    }

    pub(super) fn config_hash(&self) -> Result<String> {
        hash_file(&self.path)
    }

    pub(super) fn matches_config_hash(&self, expected: &str) -> bool {
        self.config_hash().is_ok_and(|actual| actual == expected)
    }
}

fn head_environment_from<'a>(
    mut environment: BTreeMap<OsString, OsString>,
    messenger_keys: impl Iterator<Item = &'a str>,
) -> BTreeMap<OsString, OsString> {
    for name in messenger_keys.chain([
        "OMP_RPC_SOCKET", "OMP_SUPERAGENT_HOST_SOCKET", "OMP_SUPERAGENT_NATIVE_SOCKET",
        "OMP_SUPERAGENT_HOST_CONFIG", GATEWAY_TOKEN_ENV, RESTART_CONFIG_ENV, RUNNER_CONFIG_ENV,
        GATEWAY_START_CONFIG_ENV, LEGACY_REPAIR_KEY_ENV,
        crate::release::TARGET_ENV,
    ]) {
        environment.remove(OsStr::new(name));
    }
    environment
}

fn repair_environment_from<'a>(
    environment: BTreeMap<OsString, OsString>,
    messenger_keys: impl Iterator<Item = &'a str> + Clone,
) -> (BTreeMap<OsString, OsString>, Vec<String>) {
    let protected: Vec<OsString> = messenger_keys.clone().chain([GATEWAY_TOKEN_ENV, LEGACY_REPAIR_KEY_ENV])
        .filter_map(|name| environment.get(OsStr::new(name)).filter(|value| !value.is_empty()).cloned())
        .collect();
    let mut environment = head_environment_from(environment, messenger_keys);
    environment.retain(|name, value| {
        let name = name.as_bytes();
        // Keep the original stock profile, auth broker and provider environment,
        // not inherited loader, shell, tool bridge or service bootstrap controls.
        ![b"OMP_SUPERAGENT_".as_slice(), b"PI_SUPERAGENT_", b"OMP_SA_REPAIR_", b"PI_SA_REPAIR_",
            b"LD_", b"DYLD_", b"BUN_", b"GIT_", b"BASH_FUNC_", b"OMP_TOOL_BRIDGE_", b"PI_TOOL_BRIDGE_"]
            .iter().any(|prefix| name.starts_with(prefix))
            && !matches!(name, b"ENV" | b"BASH_ENV" | b"SHELLOPTS" | b"BASHOPTS" | b"PWD"
                | b"NODE_OPTIONS" | b"NODE_PATH" | b"PI_RPC_SOCKET" | b"OMP_BASH_SESSION" | b"PI_BASH_SESSION")
            && !protected.contains(value)
    });
    if let Some(search) = environment.get_mut(OsStr::new("PATH")) {
        // Relative entries are resolved anew after stock --cwd, and would
        // surrender helper lookup to the workspace being inspected.
        let directories = env::split_paths(search.as_os_str()).filter(|directory| directory.is_absolute());
        *search = env::join_paths(directories).unwrap_or_default();
        if search.is_empty() {
            *search = OsString::from("/usr/bin:/bin");
        }
    }
    // Native auth (including an unaliased broker token) follows the owner's
    // stock profile. Do not echo credential values already known to the adapter.
    let mut secrets: Vec<_> = protected.into_iter().filter_map(|value| value.into_string().ok()).collect();
    for (name, value) in &environment {
        if ["_TOKEN", "_API_KEY", "_SECRET", "_PASSWORD", "_ACCESS_KEY"].iter()
            .any(|suffix| name.as_bytes().ends_with(suffix.as_bytes()))
            && let Some(value) = value.to_str().filter(|value| !value.is_empty())
        {
            secrets.push(value.to_owned());
        }
    }
    (environment, secrets)
}

#[cfg(test)]
mod repair_credentials_tests {
    use super::*;

    #[test]
    fn repair_keeps_native_auth_but_strips_messenger_aliases_and_bootstrap() {
        let source = |broker| BTreeMap::from([
            ("BOT_TOKEN", "fixture-messenger"),
            ("VOICE_TOKEN", "fixture-voice"),
            (GATEWAY_TOKEN_ENV, "fixture-gateway"),
            (LEGACY_REPAIR_KEY_ENV, "fixture-obsolete"),
            ("OPENAI_API_KEY", "fixture-provider"),
            ("OMP_AUTH_BROKER_TOKEN", broker),
            ("OMP_PROFILE", "owner"),
            ("OMP_SUPERAGENT_ROLE", "head"),
            ("OMP_RPC_SOCKET", "/head.sock"),
            ("UNKNOWN_ALIAS", "fixture-gateway"),
            ("PATH", ".:/usr/bin:scripts::/opt/owner/bin"),
            ("BUN_BE_BUN", "1"),
            ("NODE_OPTIONS", "--require ./bootstrap.cjs"),
            ("DYLD_INSERT_LIBRARIES", "/fixture/loader"),
            ("GIT_CONFIG_PARAMETERS", "fixture-config"),
            ("PI_TOOL_BRIDGE_URL", "fixture-tool-bridge"),
            ("OMP_SA_REPAIR_GATE", "/fixture/old-attempt"),
        ].map(|(name, value)| (OsString::from(name), OsString::from(value))));
        let keys = ["BOT_TOKEN", "VOICE_TOKEN"].into_iter();
        let (repair, secrets) = repair_environment_from(source("fixture-broker"), keys.clone());
        assert_eq!(repair, BTreeMap::from([
            ("OPENAI_API_KEY", "fixture-provider"), ("OMP_AUTH_BROKER_TOKEN", "fixture-broker"),
            ("OMP_PROFILE", "owner"), ("PATH", "/usr/bin:/opt/owner/bin"),
        ].map(|(name, value)| (OsString::from(name), OsString::from(value)))));
        assert!(secrets.iter().any(|value| value == "fixture-messenger"));
        assert!(secrets.iter().any(|value| value == "fixture-broker"));
        for alias in ["fixture-messenger", "fixture-voice", "fixture-gateway", "fixture-obsolete"] {
            let (repair, _) = repair_environment_from(source(alias), keys.clone());
            assert!(!repair.contains_key(OsStr::new("OMP_AUTH_BROKER_TOKEN")));
            let head = head_environment_from(source(alias), keys.clone());
            assert_eq!(head.get(OsStr::new("OMP_AUTH_BROKER_TOKEN")).and_then(|value| value.to_str()), Some(alias));
            assert!(head.contains_key(OsStr::new("OMP_SUPERAGENT_ROLE")));
        }
    }
}

fn hash_file(path: &Path) -> Result<String> {
    Ok(format!("{:x}", Sha256::digest(fs::read(path)?)))
}

pub(crate) fn launcher_path(name: &str) -> Result<PathBuf> {
    let path = env::var_os(name)
        .map(PathBuf::from)
        .with_context(|| format!("Missing launcher path {name}"))?;
    ensure!(path.is_absolute(), "{name} must be an absolute path");
    Ok(path)
}

/// Node path.resolve uses lexical path equality, without following aliases.
pub(super) fn same_path(left: &Path, right: &Path) -> bool {
    fn normalize(path: &Path) -> PathBuf {
        let mut result = PathBuf::from("/");
        for part in path.components() {
            match part {
                Component::Normal(part) => result.push(part),
                Component::ParentDir => {
                    result.pop();
                }
                Component::RootDir | Component::CurDir | Component::Prefix(_) => {}
            }
        }
        result
    }
    left.is_absolute() && right.is_absolute() && normalize(left) == normalize(right)
}
