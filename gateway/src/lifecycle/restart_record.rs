use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::path::PathBuf;

use crate::{release::{Target, SUPERKIT_ROOT_ENV}, store::Store};

use super::{
    LifecycleConfig, config::same_path, fs::Endpoint, host_rpc::Head, stock_ops::session_id,
};

pub(super) const ACTIVE: &str = "gateway:restart-active";
pub(super) const HEAD: &str = "gateway:head";
pub(super) const SOCKET: &str = "gateway:socket";
pub(super) const STOP: &str = "gateway:operator-stop";
pub(super) const FENCE: &str = "head:restart-fence";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub(super) enum Stage {
    Accepted,
    HeadStopped,
    Started,
    Refused,
    Uncertain,
    Failed,
}

impl Stage {
    pub fn pending(self) -> bool {
        matches!(self, Self::Accepted | Self::HeadStopped)
    }

    pub fn blocks_start(self) -> bool {
        self.pending() || self == Self::Uncertain
    }
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Request {
    pub request_id: String,
    pub input_id: String,
    pub ack_output_id: String,
}

impl Request {
    pub fn same(&self, other: &Self) -> bool {
        self.request_id == other.request_id
            && self.input_id == other.input_id
            && self.ack_output_id == other.ack_output_id
    }
}

#[derive(Default, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(super) enum Engine {
    #[default]
    Omp,
    Agy,
}

impl Engine {
    fn is_omp(&self) -> bool {
        *self == Self::Omp
    }
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct AgyHead {
    pub coordinator_pid: u32,
    pub pid: u32,
    pub session_id: String,
    pub agy_selection: String,
}

impl AgyHead {
    pub fn valid(&self) -> bool {
        self.pid > 0 && self.coordinator_pid > 0 && self.pid != self.coordinator_pid
            && !self.session_id.trim().is_empty() && !self.agy_selection.trim().is_empty()
    }
}

// Existing OMP plans contain the native Host identity directly.
#[derive(Clone, Serialize, Deserialize)]
#[serde(untagged)]
pub(super) enum RestartHead {
    Omp(Head),
    Agy(AgyHead),
}

impl RestartHead {
    pub fn owner_pid(&self) -> u32 {
        match self {
            Self::Omp(head) => head.owner_pid,
            Self::Agy(head) => head.coordinator_pid,
        }
    }

    fn same(&self, other: &Self) -> bool {
        match (self, other) {
            (Self::Omp(a), Self::Omp(b)) => a.same(b),
            (Self::Agy(a), Self::Agy(b)) => a == b,
            _ => false,
        }
    }
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Record {
    #[serde(flatten)]
    pub request: Request,
    pub gateway_pid: u32,
    #[serde(default, skip_serializing_if = "Engine::is_omp")]
    pub engine: Engine,
    pub head_pid: u32,
    pub session_id: String,
    pub session_file: PathBuf,
    pub state: Stage,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub release_update: Option<Target>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub successor_pid: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub replacement_pid: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

impl Record {
    pub fn accept(request: Request, head: &RestartHead, release_update: Option<Target>) -> Self {
        let (engine, head_pid, session_id, session_file) = match head {
            RestartHead::Omp(head) => (Engine::Omp, head.pid, head.session_id.clone(), head.session_file.clone()),
            RestartHead::Agy(head) => (Engine::Agy, head.pid, head.session_id.clone(), PathBuf::new()),
        };
        Self {
            request,
            gateway_pid: std::process::id(),
            engine,
            head_pid,
            session_id,
            session_file,
            state: Stage::Accepted,
            release_update,
            successor_pid: None,
            replacement_pid: None,
            reason: None,
        }
    }
}

// An unrecognized release root must never become an absent root at handoff.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Plan {
    pub config_path: PathBuf,
    pub state_dir: PathBuf,
    pub config_hash: String,
    pub normalized_config_hash: String,
    pub socket: Endpoint,
    pub head: RestartHead,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub release_superkit_root: Option<PathBuf>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub runner_pid: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub runner_ready: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub launch_pid: Option<u32>,
}

pub(super) fn plan_key(id: &str) -> String {
    format!("gateway:restart-plan:{id}")
}

impl Plan {
    pub fn matches_preparation(&self, prepared: &Self) -> bool {
        self.runner_pid == prepared.runner_pid
            && self.head.same(&prepared.head)
            && self.socket == prepared.socket
            && self.config_path == prepared.config_path
            && self.state_dir == prepared.state_dir
            && self.config_hash == prepared.config_hash
            && self.normalized_config_hash == prepared.normalized_config_hash
            && self.release_superkit_root == prepared.release_superkit_root
    }
}

pub(super) fn validate_runtime(config: &LifecycleConfig, record: &Record, plan: &Plan) -> Result<()> {
    if let Some(target) = &record.release_update {
        let superkit_root = std::env::var_os(SUPERKIT_ROOT_ENV).map(PathBuf::from);
        ensure!(
            config.release_updates
                && target.version == env!("OMP_SUPERAGENT_VERSION")
                && same_path(&target.root(&config.state_dir), &config.root)
                && plan.release_superkit_root == superkit_root,
            "Release process does not match the exact authorized staged installation"
        );
    }
    Ok(())
}

pub(super) fn meta<T: serde::de::DeserializeOwned>(value: Option<String>) -> Result<Option<T>> {
    match value {
        Some(value) => Ok(serde_json::from_str::<Option<T>>(&value)?),
        None => Ok(None),
    }
}

pub(super) fn plan(store: &Store, id: &str) -> Result<Option<Plan>> {
    meta(store.get_meta(&plan_key(id))?)
}

pub(super) fn record(store: &Store, id: Option<&str>) -> Result<Option<Record>> {
    store
        .get_restart(id)?
        .map(serde_json::from_value)
        .transpose()
        .context("Invalid durable restart record")
}

pub(super) fn active_record(store: &Store) -> Result<Option<Record>> {
    let id = store.get_meta(ACTIVE)?;
    record(store, id.as_deref().filter(|id| !id.is_empty()))
}

pub(super) async fn validate_plan(
    config: &LifecycleConfig,
    record: &Record,
    plan: &Plan,
    get: impl Fn(&str) -> Result<Option<String>>,
) -> Result<()> {
    validate_identity(config, record, plan, get)?;
    validate_config(config, plan)?;
    if record.engine == Engine::Omp {
        ensure!(
            session_id(config, &record.session_file).await?.as_deref()
                == Some(record.session_id.as_str()),
            "Restart session identity changed; no replacement is authorized"
        );
    }
    validate_config(config, plan)
}

pub(super) fn validate_identity(
    config: &LifecycleConfig,
    record: &Record,
    plan: &Plan,
    get: impl Fn(&str) -> Result<Option<String>>,
) -> Result<()> {
    let engine = get(super::coordinator::ENGINE)?;
    let owns_session = match &plan.head {
        RestartHead::Omp(head) => {
            let file = super::rotation::session_file_from_meta(config, get(crate::store::HEAD_SESSION_FILE)?)?;
            record.engine == Engine::Omp && engine.as_deref().unwrap_or("omp") == "omp"
                && record.head_pid == head.pid && head.owner_pid > 0
                && record.session_id == head.session_id
                && same_path(&record.session_file, &head.session_file)
                && same_path(&record.session_file, &file)
        }
        RestartHead::Agy(head) => {
            let raw = get(FENCE)?.context("Missing AGY release fence")?;
            let fence: Fence = serde_json::from_str(&raw)?;
            record.engine == Engine::Agy && engine.as_deref() == Some("agy")
                && record.head_pid == head.pid && head.valid()
                && head.pid != record.gateway_pid && head.coordinator_pid != record.gateway_pid
                && record.session_id == head.session_id && record.session_file.as_os_str().is_empty()
                && get("head:agy:sessionId")?.as_deref() == Some(&head.session_id)
                && get("main:sessionId")?.as_deref() == Some(&head.session_id)
                && get(HEAD)?.is_none_or(|value| value == "null")
                && get(&format!("head:restart:{}", record.request.input_id))?.as_ref() == Some(&raw)
                && fence.matches(record, &plan.head) && fence.stop_boundary == get(STOP)?
        }
    };
    ensure!(
        same_path(&plan.config_path, &config.path)
            && same_path(&plan.state_dir, &config.state_dir)
            && record.gateway_pid == plan.socket.pid
            && record.head_pid > 0
            && plan.socket.pid > 0
            && !record.session_id.is_empty()
            && owns_session,
        "Restart durable ownership does not match the original configuration and session"
    );
    Ok(())
}

pub(super) fn validate_config(config: &LifecycleConfig, plan: &Plan) -> Result<()> {
    ensure!(
        config.source_hash == plan.config_hash
            && config.normalized_hash == plan.normalized_config_hash
            && config.matches_config_hash(&plan.config_hash),
        "Restart configuration changed; no replacement is authorized"
    );
    Ok(())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Fence {
    #[serde(flatten)]
    pub request: Request,
    #[serde(default)]
    pub engine: Engine,
    pub release_update: Option<Target>,
    pub state: Option<String>,
    #[serde(default)]
    pub checkpoint: Value,
    pub owner_pid: u32,
    pub session_id: String,
    pub session_file: PathBuf,
    pub stop_boundary: Option<String>,
}

impl Fence {
    pub fn matches(&self, record: &Record, head: &RestartHead) -> bool {
        self.request.same(&record.request)
            && self.engine == record.engine
            && self.owner_pid == record.head_pid
            && self.session_id == record.session_id
            && match head {
                RestartHead::Omp(head) => same_path(&self.session_file, &head.session_file),
                RestartHead::Agy(head) => self.session_file.as_os_str().is_empty()
                    && self.release_update.is_some() && self.release_update == record.release_update
                    && matches!(self.state.as_deref(), Some("handoff" | "accepted" | "uncertain"))
                    && self.checkpoint["agySelection"] == head.agy_selection,
            }
    }
}

pub(super) fn save(store: &Store, record: &Record) -> Result<Value> {
    let value = serde_json::to_value(record)?;
    store.set_restart(&value)?;
    Ok(value)
}
