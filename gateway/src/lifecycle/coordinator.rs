use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{process::{Child, Command, Stdio}, time::Duration};
use tokio::time::{Instant, sleep};

use crate::adapter::EffectError;

use super::{Lifecycle, Phase, fs, restart_record::{self, AgyHead, Engine, Fence, Stage}};

pub(super) const ENGINE: &str = "head:engine";
pub(super) const TRANSITION: &str = "gateway:head-engine-transition";

pub(super) struct Coordinator {
    child: Child,
    health: Value,
}

impl Lifecycle {
    pub(super) fn head_engine(&self) -> Result<String> {
        let engine = self.0.store.get_meta(ENGINE)?.unwrap_or_else(|| "omp".into());
        ensure!(matches!(engine.as_str(), "omp" | "agy"), "Invalid saved HEAD engine");
        Ok(engine)
    }

    pub(super) fn authorize_coordinator(&self, pid: u32) -> Result<()> {
        let mut owned = self.0.coordinator.lock().map_err(|_| anyhow::anyhow!("Coordinator ownership is unavailable"))?;
        ensure!(owned.as_mut().is_some_and(|owner| owner.child.id() == pid
            && owner.child.try_wait().is_ok_and(|exit| exit.is_none())),
            EffectError::rejected("Gateway client is not its owned coordinator"));
        Ok(())
    }

    pub(super) fn coordinator_status(&self) -> Result<Value> {
        let owned = self.0.coordinator.lock().map_err(|_| anyhow::anyhow!("Coordinator ownership is unavailable"))?;
        Ok(owned.as_ref().map_or_else(|| json!({"pid": null, "ready": false}), |owner| {
            let mut value = owner.health.clone();
            value["coordinatorPid"] = json!(owner.child.id());
            value
        }))
    }

    fn unconfirmed_agy_replacement(&self) -> Result<bool> {
        let store = &self.0.store;
        let Some(raw) = store.get_meta(restart_record::FENCE)?.filter(|raw| !raw.is_empty()) else {
            return Ok(false);
        };
        let fence: Fence = serde_json::from_str(&raw)?;
        if fence.engine != Engine::Agy { return Ok(false); }
        // Before acceptance the latest restart can still be the previous update.
        let id = &fence.request.request_id;
        let Some(record) = restart_record::record(store, Some(id))? else { return Ok(false) };
        if record.successor_pid != Some(std::process::id())
            || !matches!(record.state, Stage::HeadStopped | Stage::Started | Stage::Failed)
            || !fence.identifies(&record)
            || record.session_file != fence.session_file || record.release_update != fence.release_update
        {
            return Ok(false);
        }
        if record.release_update.is_none() {
            // Started binds the replacement ACP PID. Until that coordinator
            // clears the fence, a new child cannot confirm the original handoff.
            return Ok(true);
        }
        // Started proves the original replacement, not release activation.
        let active: Option<Value> = restart_record::meta(store.get_meta(crate::release::ACTIVE_RELEASE)?)?;
        Ok(record.state != Stage::Started || !active.is_some_and(|selected|
            selected["requestId"] == *id && selected["target"] == json!(record.release_update)))
    }

    pub(super) fn ensure_coordinator(&self) -> Result<()> {
        let mut state = self.state()?;
        let mut owned = self.0.coordinator.lock().map_err(|_| anyhow::anyhow!("Coordinator ownership is unavailable"))?;
        if let Some(owner) = owned.as_mut() {
            if owner.child.try_wait()?.is_none() { return Ok(()); }
            if let Some(hub) = self.0.controller.get().and_then(std::sync::Weak::upgrade) {
                hub.retire_head(owner.child.id())?;
            }
        }
        if (state.phase == Phase::Held || state.phase == Phase::Running && owned.is_some())
            && self.head_engine()? == "agy"
            && (self.unconfirmed_agy_replacement()?
                || state.phase == Phase::Held && restart_record::active_record(&self.0.store)?
                    .is_some_and(|record| record.state == Stage::Uncertain))
        {
            if state.phase == Phase::Running {
                state.phase = Phase::Held;
                state.head_error = Some("AGY coordinator exited before restart confirmation");
            }
            *owned = None;
            return Ok(());
        }
        *owned = None;
        if !matches!(state.phase, Phase::Running | Phase::Held) || *self.0.closing.borrow() { return Ok(()); }
        let config = &self.0.config;
        ensure!(config.matches_config_hash(&config.source_hash), "Gateway configuration changed before coordinator startup");
        let log = fs::log(&config.state_dir.join("logs/coordinator.log"))?;
        let mut environment = config.head_environment();
        // The coordinator changes cwd. Pass the same absolute fixture root
        // that maintenance supplies to the installer with --root.
        if let Some(root) = self.0.superkit.get().and_then(|superkit| superkit.fixture_root()) {
            environment.insert(super::managed_super::FIXTURE_ROOT.into(), root.into());
        }
        environment.insert("OMP_SUPERAGENT_GATEWAY_TOKEN".into(), self.0.store.token()?.into());
        environment.insert("OMP_SUPERAGENT_COORDINATOR_PARENT_PID".into(), std::process::id().to_string().into());
        environment.insert("OMP_SUPERAGENT_COORDINATOR_CONFIG_SHA256".into(), config.source_hash.clone().into());
        let child = Command::new(&config.bun)
            .args(["--no-env-file", "--no-install"]).arg(config.root.join("src/coordinator.ts"))
            .arg("--config").arg(&config.path).current_dir(&config.cwd)
            .env_clear().envs(environment).stdin(Stdio::piped())
            .stdout(Stdio::from(log.try_clone()?)).stderr(Stdio::from(log)).spawn()
            .context("Could not start the Gateway coordinator")?;
        *owned = Some(Coordinator { child, health: json!({"ready": false, "busy": true}) });
        Ok(())
    }

    async fn coordinator_request(
        &self, method: reqwest::Method, endpoint: &str, release: Option<(&AgyHead, &str)>,
    ) -> Result<Value> {
        let pid = self.0.coordinator.lock().map_err(|_| anyhow::anyhow!("Coordinator ownership is unavailable"))?
            .as_ref().map(|owner| owner.child.id()).context(EffectError::rejected("Gateway coordinator is unavailable"))?;
        let socket = self.0.config.state_dir.join("run/coordinator.sock");
        // A stop can arrive between child spawn and listen/chmod. Wait only
        // for endpoint publication, never replay a health or shutdown request.
        let deadline = Instant::now() + super::host_rpc::PROBE_TIMEOUT;
        loop {
            self.authorize_coordinator(pid)?;
            let endpoint = fs::socket_stat(&socket, true);
            if endpoint.is_ok() || method != reqwest::Method::POST || release.is_some() || Instant::now() >= deadline {
                endpoint.context(EffectError::rejected("Coordinator socket is unavailable"))?;
                break;
            }
            sleep(fs::WAIT_SLICE).await;
        }
        let client = reqwest::Client::builder().unix_socket(socket).no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(30)).build()?;
        let token = self.0.store.token()?;
        let mut body = json!({});
        if method == reqwest::Method::POST {
            let health: Value = client.get("http://coordinator/health").bearer_auth(&token)
                .send().await.and_then(reqwest::Response::error_for_status)
                .map_err(|_| EffectError::rejected("Coordinator health is unavailable"))?
                .json().await.map_err(|_| EffectError::rejected("Coordinator health is invalid"))?;
            ensure!(health["ok"] == true && health["value"]["coordinatorPid"].as_u64() == Some(u64::from(pid)),
                EffectError::rejected("Coordinator endpoint belongs to another process; no shutdown was sent"));
            if let Some((head, id)) = release {
                ensure!(self.agy_identity(&health["value"]).is_ok_and(|actual| actual == *head),
                    EffectError::rejected("AGY HEAD changed or is busy; no shutdown was sent"));
                body = serde_json::to_value(head)?;
                body["engine"] = json!("agy");
                body["requestId"] = json!(id);
            }
            self.authorize_coordinator(pid)?;
        }
        let request = client.request(method.clone(), format!("http://coordinator{endpoint}")).bearer_auth(token);
        let request = if method == reqwest::Method::POST { request.json(&body) } else { request };
        let response = request.send().await?;
        let success = response.status().is_success();
        let response: Value = response.json().await?;
        if response["ok"] != true {
            let message = response["error"].as_str().unwrap_or("Coordinator operation failed");
            return Err(if response["certainty"] == "rejected" {
                EffectError::rejected(message)
            } else { EffectError::uncertain(message) }.into());
        }
        ensure!(success, "Unconfirmed coordinator response");
        Ok(response["value"].clone())
    }

    pub(super) fn agy_identity(&self, health: &Value) -> Result<AgyHead> {
        let head: AgyHead = serde_json::from_value(health.clone())?;
        ensure!(health["engine"] == "agy" && health["ready"] == true && health["busy"] == false
            && head.valid() && head.pid != std::process::id() && fs::alive(head.pid)?,
            "AGY HEAD is not ready and idle");
        self.authorize_coordinator(head.coordinator_pid)?;
        Ok(head)
    }

    pub(super) async fn refresh_coordinator(&self) -> Result<Value> {
        let health = self.coordinator_request(reqwest::Method::GET, "/health", None).await?;
        let mut owned = self.0.coordinator.lock().map_err(|_| anyhow::anyhow!("Coordinator ownership is unavailable"))?;
        let owner = owned.as_mut().context("Coordinator exited during its health read")?;
        ensure!(health["coordinatorPid"].as_u64() == Some(u64::from(owner.child.id()))
            && owner.child.try_wait()?.is_none(), "Coordinator health belongs to another process");
        owner.health = health.clone();
        Ok(health)
    }

    pub(super) async fn shutdown_coordinator(&self, release: Option<(&AgyHead, &str)>) -> Result<()> {
        {
            let mut owned = self.0.coordinator.lock().map_err(|_| anyhow::anyhow!("Coordinator ownership is unavailable"))?;
            if let Some((head, _)) = release {
                ensure!(owned.as_mut().is_some_and(|owner| owner.child.id() == head.coordinator_pid
                    && owner.child.try_wait().is_ok_and(|exit| exit.is_none())),
                    EffectError::rejected("AGY coordinator ownership changed; no shutdown was sent"));
            }
            let Some(owner) = owned.as_mut() else { return Ok(()) };
            if release.is_none() && owner.child.try_wait()?.is_some() { *owned = None; return Ok(()); }
        }
        self.coordinator_request(reqwest::Method::POST, "/shutdown", release).await?;
        self.wait_coordinator_exit().await?;
        if let Some((head, _)) = release {
            ensure!(!fs::alive(head.pid)? && !fs::alive(head.coordinator_pid)?,
                "AGY HEAD or its coordinator has not exited");
        }
        Ok(())
    }

    pub(crate) async fn finish_coordinator(&self) -> Result<()> {
        if let Some(owner) = self.0.coordinator.lock().map_err(|_| anyhow::anyhow!("Coordinator ownership is unavailable"))?.as_mut() {
            // Closing the parent lease is an ownership loss, not confirmation
            // that pending engine effects were cancelled or completed.
            owner.child.stdin.take();
        }
        self.wait_coordinator_exit().await
    }

    async fn wait_coordinator_exit(&self) -> Result<()> {
        let deadline = Instant::now() + Duration::from_secs(30);
        loop {
            {
                let mut owned = self.0.coordinator.lock().map_err(|_| anyhow::anyhow!("Coordinator ownership is unavailable"))?;
                let Some(owner) = owned.as_mut() else { return Ok(()) };
                if owner.child.try_wait()?.is_some() {
                    if let Some(hub) = self.0.controller.get().and_then(std::sync::Weak::upgrade) {
                        hub.retire_head(owner.child.id())?;
                    }
                    *owned = None;
                    return Ok(());
                }
            }
            ensure!(Instant::now() < deadline, "Coordinator's exact process has not exited");
            sleep(Duration::from_millis(25)).await;
        }
    }

    pub(super) async fn select_head_engine(&self, engine: &str) -> Result<Value> {
        ensure!(matches!(engine, "omp" | "agy"), EffectError::rejected("HEAD engine must be omp or agy"));
        let generation = {
            let mut state = self.state()?;
            ensure!(state.phase == Phase::Running && !*self.0.closing.borrow(),
                EffectError::rejected("Gateway HEAD lifecycle is busy"));
            ensure!(!self.rotation()?.is_some_and(|plan| plan.stage.active() || plan.stopped_hibernation()),
                EffectError::rejected("HEAD lifecycle must settle before changing engine"));
            if self.head_engine()? == engine { return self.engine_receipt(engine, &state); }
            self.0.store.set_meta(TRANSITION, &json!({
                "id": uuid::Uuid::new_v4().to_string(), "from": self.head_engine()?, "to": engine,
                "generation": self.0.store.get_meta("main:generation")?, "nativeHead": state.head,
            }).to_string())?;
            state.phase = Phase::Switching;
            state.stop_generation
        };
        let mut changed = false;
        let outcome: Result<Value> = async {
            if self.head_engine()? == "omp" {
                self.shutdown_owned_head(None).await?;
                changed = true;
            }
            {
                let mut state = self.state()?;
                ensure!(state.phase == Phase::Switching && state.stop_generation == generation,
                    EffectError::rejected("Operator stop superseded HEAD engine selection"));
                self.0.store.set_meta(crate::store::HEAD_ROTATION, "null")?;
                self.0.store.set_meta(ENGINE, engine)?;
                changed = true;
                state.phase = Phase::Running;
                state.head_error = None;
            }
            if engine == "omp" { self.ensure_head(None, true).await?; }
            let state = self.state()?;
            ensure!(state.phase == Phase::Running && state.stop_generation == generation,
                EffectError::rejected("Operator stop superseded HEAD engine selection"));
            let receipt = self.engine_receipt(engine, &state)?;
            self.0.store.set_meta(TRANSITION, "null")?;
            Ok(receipt)
        }.await;
        let outcome = outcome.map_err(|error| if changed {
            EffectError::uncertain(&format!("HEAD engine selection changed native state: {error:#}")).into()
        } else { error });
        if let Err(error) = &outcome {
            let mut state = self.state()?;
            if state.stop_generation == generation && matches!(state.phase, Phase::Switching | Phase::Running) {
                state.phase = if super::supervision::is_refusal(error) {
                    self.0.store.set_meta(TRANSITION, "null")?;
                    Phase::Running
                } else { Phase::Held };
                state.head_error = Some("HEAD engine selection requires reconciliation");
            }
        }
        outcome
    }

    fn engine_receipt(&self, engine: &str, state: &super::State) -> Result<Value> {
        ensure!(self.head_engine()? == engine, "HEAD engine selection changed");
        let mut receipt = json!({"engine": engine});
        if engine == "omp" {
            let head = state.head.as_ref().context("Selected OMP HEAD has not reached readiness")?;
            receipt["pid"] = json!(head.pid);
            receipt["sessionId"] = json!(head.session_id);
            receipt["sessionFile"] = json!(head.session_file);
            receipt["socketPath"] = json!(self.0.config.head_socket);
        } else {
            ensure!(state.head.is_none() && self.0.store.get_meta(restart_record::HEAD)?.is_none_or(|head| head == "null"),
                "OMP HEAD ownership must settle before AGY is selected");
        }
        Ok(receipt)
    }
}
