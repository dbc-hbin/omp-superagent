use anyhow::{Context, Result, ensure};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{os::unix::fs::MetadataExt, process};
use tokio::time::{Instant, sleep};

use crate::{adapter::EffectError, release::Target, store::AuthorityError};

use super::{
    Lifecycle, LifecycleConfig, Phase,
    fs::{Endpoint, WAIT_SLICE, alive, socket_stat},
    handoff::{preparation_timeout, spawn_runner},
    restart_record::{
        self as restart, ACTIVE, Engine, FENCE, Fence, Plan, Record, Request, RestartHead, SOCKET,
        STOP, Stage, plan_key,
    },
    supervision::is_refusal,
};

const OWNERSHIP_PROBE: &str =
    "Native idle or ownership probe was unavailable; no shutdown was requested.";
const STOP_SUPERSEDED: &str = "An explicit operator stop superseded this original restart intent; no successor is authorized.";
const CONFIG_INVALID: &str =
    "The current Gateway configuration could not be validated; no process was stopped.";
const CONFIG_INCOMPATIBLE: &str =
    "Gateway configuration changed the instance, native HEAD profile, or messenger authorization; no process was stopped.";
const CONFIG_CHANGED: &str =
    "Gateway configuration changed after restart acceptance; no process was stopped.";
const RUNNER_REJECTED: &str =
    "Successor configuration, credentials, native profile, or ownership could not be prepared; no process was stopped.";

impl Lifecycle {
    pub(super) fn confirm_release_restart(&self, agy_health: Option<&Value>) -> Result<()> {
        let store = &self.0.store;
        let Some(record) = restart::record(store, None)? else { return Ok(()) };
        let Some(target) = &record.release_update else { return Ok(()) };
        let pid = process::id();
        if record.state != Stage::Started || record.successor_pid != Some(pid) {
            return Ok(());
        }
        let state = self.state()?;
        if state.phase != Phase::Running || !state.transport_ready || *self.0.closing.borrow()
        {
            return Ok(());
        }
        let id = &record.request.request_id;
        let current: Option<Value> = restart::meta(store.get_meta(crate::release::ACTIVE_RELEASE)?)?;
        if current.as_ref().is_some_and(|selected| selected["requestId"] == *id)
            || store.get_meta(&format!("head:release-ready:{id}"))?.is_none()
        {
            return Ok(());
        }
        let plan = restart::plan(store, id)?.context("Missing release restart plan")?;
        restart::validate_config(&self.0.config, &plan)?;
        restart::validate_runtime(&self.0.config, &record, &plan)?;
        let selection = match (&plan.head, record.engine, agy_health) {
            (RestartHead::Omp(_), Engine::Omp, None) => {
                let Some(head) = &state.head else { return Ok(()) };
                if Some(head.pid) != record.replacement_pid
                    || head.session_id != record.session_id || head.session_file != record.session_file
                    || head.loaded_superkit_path.is_none() || !alive(head.pid)?
                {
                    return Ok(());
                }
                None
            }
            (RestartHead::Agy(previous), Engine::Agy, Some(health)) => {
                restart::validate_identity(&self.0.config, &record, &plan, |key| store.get_meta(key))?;
                let head = self.agy_identity(health)?;
                if Some(head.pid) != record.replacement_pid || head.pid == previous.pid
                    || head.session_id != previous.session_id || head.agy_selection != previous.agy_selection
                    || state.head.is_some() || plan.launch_pid != Some(pid)
                {
                    return Ok(());
                }
                Some(previous.agy_selection.as_str())
            }
            _ => return Ok(()),
        };
        store.confirm_release_restart(
            &serde_json::to_value(&record)?,
            &json!({"requestId": id, "target": target, "superkitRoot": plan.release_superkit_root}),
            selection,
        )
    }

    pub(super) async fn validate_replacement(&self, id: &str) -> Result<()> {
        let store = &self.0.store;
        let record = restart::record(store, Some(id))?.context("Missing durable restart record")?;
        let plan = restart::plan(store, id)?.context("Missing durable restart plan")?;
        restart::validate_plan(&self.0.config, &record, &plan, |key| store.get_meta(key)).await?;
        restart::validate_runtime(&self.0.config, &record, &plan)?;
        let pid = Some(process::id());
        ensure!(
            record.state == Stage::HeadStopped
                && plan.launch_pid == pid
                && record.successor_pid == pid
                && store.get_meta(ACTIVE)?.as_deref() == Some(id)
                && !alive(record.gateway_pid)?
                && !alive(record.head_pid)?
                && !alive(plan.head.owner_pid())?,
            "Replacement Gateway has no exact durable launch authority"
        );
        Ok(())
    }

    pub(super) async fn accept_restart(
        &self,
        value: Value,
    ) -> std::result::Result<Value, EffectError> {
        let request = Request::deserialize(&value)
            .map_err(|_| EffectError::rejected("Invalid Gateway restart request"))?;
        let source = self.0.store.validate_restart(&value).map_err(wire_error)?;
        let update = if let Some(target) = source.get("releaseUpdate") {
            let target = Target::deserialize(target)
                .map_err(|_| EffectError::rejected("Invalid release selection"))?;
            if !self.0.config.release_updates || !target.is_newer(env!("OMP_SUPERAGENT_VERSION")) {
                return Err(EffectError::rejected("Release updates are disabled or this release is no longer newer"));
            }
            Some(target)
        } else {
            None
        };
        let agy = if self.head_engine().map_err(wire_error)? == "agy" {
            if update.is_none() {
                return Err(EffectError::rejected("Gateway restart requires OMP HEAD; stop and start safely to resume AGY"));
            }
            let health = self.refresh_coordinator().await.map_err(|_| EffectError::rejected(OWNERSHIP_PROBE))?;
            Some(self.agy_identity(&health).map_err(|_| EffectError::rejected(OWNERSHIP_PROBE))?)
        } else {
            None
        };
        let (record, head, generation) = {
            let store = &self.0.store;
            let mut state = self.state().map_err(wire_error)?;
            if let Some(existing) =
                restart::record(store, Some(&request.request_id)).map_err(wire_error)?
            {
                if !existing.request.same(&request) || existing.release_update != update {
                    return Err(EffectError::rejected("Restart request identity conflict"));
                }
                return serde_json::to_value(existing)
                    .map_err(|_| EffectError::uncertain("Restart record is unavailable"));
            }
            let head = match (&state.head, agy) {
                (Some(head), None) => RestartHead::Omp(head.clone()),
                (None, Some(head)) => RestartHead::Agy(head),
                _ => return Err(EffectError::rejected("Owned HEAD is unavailable; restart was not authorized")),
            };
            let record = Record::accept(request, &head, update);
            if *self.0.closing.borrow()
                || state.phase != Phase::Running
                || restart::active_record(store)
                    .map_err(wire_error)?
                    .is_some_and(|active| active.state.blocks_start())
            {
                return self.outcome(record, Stage::Refused,
                    "Gateway already has an active or unresolved lifecycle operation; no process was stopped.")
                    .map_err(wire_error);
            }
            state.phase = Phase::Accepting;
            (record, head, state.stop_generation)
        };
        let probe = self.inspect_restart(&record, &head).await;
        let store = &self.0.store;
        let mut state = self.state().map_err(wire_error)?;
        let decision = (|| -> Result<Value> {
            let (plan, fence) = match probe {
                Ok(pair) => pair,
                Err(error) => {
                    let reason = error
                        .downcast_ref::<Refusal>()
                        .map_or(OWNERSHIP_PROBE, |refusal| refusal.0);
                    return self.outcome(record, Stage::Refused, reason);
                }
            };
            let current: Option<Fence> = restart::meta(store.get_meta(FENCE)?)?;
            if generation != state.stop_generation
                || state.phase != Phase::Accepting
                || store.get_meta(STOP)? != fence.stop_boundary
                || !current.is_some_and(|current| {
                    current.matches(&record, &head)
                        && current.stop_boundary == fence.stop_boundary
                })
            {
                return self.outcome(record, Stage::Refused,
                    "An explicit operator stop superseded restart acceptance; no successor was authorized.");
            }
            if !self.0.config.matches_config_hash(&plan.config_hash) {
                return self.outcome(record, Stage::Refused, CONFIG_CHANGED);
            }
            if record.engine == Engine::Agy && restart::validate_identity(
                &self.0.config, &record, &plan, |key| store.get_meta(key),
            ).is_err() {
                return self.outcome(record, Stage::Refused, OWNERSHIP_PROBE);
            }
            // A partially persisted acceptance cannot later be retried.
            store.set_meta(
                &plan_key(&record.request.request_id),
                &serde_json::to_string(&plan)?,
            )?;
            let value = restart::save(store, &record)?;
            state.phase = Phase::Held;
            store.set_meta(ACTIVE, &record.request.request_id)?;
            state.phase = Phase::Accepted;
            Ok(value)
        })();
        if state.phase == Phase::Accepting && state.stop_generation == generation {
            state.phase = Phase::Running;
        }
        decision.map_err(wire_error)
    }

    async fn inspect_restart(&self, record: &Record, head: &RestartHead) -> Result<(Plan, Fence)> {
        let _supervising = self.0.supervision.lock().await;
        let config = &self.0.config;
        let store = &self.0.store;
        let fence: Fence = restart::meta(store.get_meta(FENCE)?)?.context(Refusal(
            "HEAD restart fence does not match the owned request; no process was stopped.",
        ))?;
        ensure!(
            fence.matches(record, head),
            Refusal("HEAD restart fence does not match the owned request; no process was stopped.")
        );
        ensure!(
            store.get_meta(STOP)? == fence.stop_boundary,
            Refusal(STOP_SUPERSEDED)
        );
        if let RestartHead::Omp(head) = head {
            let actual = self.probe().await?;
            ensure!(
                actual.head.same(head),
                Refusal("Native HEAD ownership changed; no process was stopped.")
            );
            ensure!(
                actual.idle_for_restart(),
                Refusal(
                    "Native HEAD is busy or its idle ownership state is incomplete; no process was stopped."
                )
            );
        }
        let socket: Endpoint = restart::meta(store.get_meta(SOCKET)?)?.context(Refusal(
            "Gateway endpoint ownership could not be verified; no process was stopped.",
        ))?;
        let stat = socket_stat(&config.gateway_socket, false)?;
        ensure!(
            socket.pid == process::id() && socket.dev == stat.dev() && socket.ino == stat.ino(),
            Refusal("Gateway endpoint ownership could not be verified; no process was stopped.")
        );
        let (_, candidate) = LifecycleConfig::load(&config.path)
            .await
            .map_err(|_| Refusal(CONFIG_INVALID))?;
        ensure!(
            config.restart_compatible(&candidate),
            Refusal(CONFIG_INCOMPATIBLE)
        );
        Ok((
            Plan {
                config_path: config.path.clone(),
                state_dir: config.state_dir.clone(),
                config_hash: candidate.source_hash,
                normalized_config_hash: candidate.normalized_hash,
                socket,
                head: head.clone(),
                release_superkit_root: if record.release_update.is_some() {
                    self.0.superkit.get().context("Managed Superkit root is unavailable")?
                        .release_root().map(ToOwned::to_owned)
                } else {
                    None
                },
                runner_pid: None,
                runner_ready: None,
                launch_pid: None,
            },
            fence,
        ))
    }

    fn outcome(&self, mut record: Record, stage: Stage, reason: &str) -> Result<Value> {
        let store = &self.0.store;
        record.state = stage;
        record.reason = Some(reason.into());
        let value = restart::save(store, &record)?;
        store.admit(
            &json!({"kind": "restart", "requestId": record.request.request_id,
            "outcome": stage, "reason": reason}),
        )?;
        if let Some(notify) = self.0.notify.get() {
            notify.notify_one();
        }
        Ok(value)
    }

    pub(super) fn schedule_restart(&self, id: &str) -> Result<()> {
        let mut state = self.state()?;
        if state.restarting || state.phase != Phase::Accepted || *self.0.closing.borrow() {
            return Ok(());
        }
        let Some(record) = restart::record(&self.0.store, Some(id))? else {
            return Ok(());
        };
        if record.state != Stage::Accepted
            || record.gateway_pid != process::id()
            || self.0.store.get_meta(ACTIVE)?.as_deref() != Some(id)
        {
            return Ok(());
        }
        state.restarting = true;
        let service = self.clone();
        tokio::spawn(async move {
            if let Err(error) = service.execute_restart(&record).await
                && service.failed_restart(&record, &error).is_err()
            {
                eprintln!("Gateway could not persist its restart outcome");
            }
            match service.state() {
                Ok(mut state) => state.restarting = false,
                Err(error) => eprintln!("{error}"),
            }
        });
        Ok(())
    }

    async fn execute_restart(&self, record: &Record) -> Result<()> {
        let config = &self.0.config;
        let store = &self.0.store;
        let id = &record.request.request_id;
        let Some(mut plan) = restart::plan(store, id)? else {
            return Err(EffectError::rejected(
                "Native HEAD ownership changed; restart was refused without a shutdown",
            )
            .into());
        };
        let owns_head = match &plan.head {
            RestartHead::Omp(head) => self.probe().await?.head.same(head),
            RestartHead::Agy(head) => self.refresh_coordinator().await
                .and_then(|health| self.agy_identity(&health)).is_ok_and(|actual| actual == *head),
        };
        ensure!(
            owns_head,
            EffectError::rejected(
                "Native HEAD ownership changed; restart was refused without a shutdown"
            )
        );
        let mut runner = {
            let state = self.state()?;
            if state.phase != Phase::Accepted || !self.is_accepted(id)? {
                return Ok(());
            }
            self.check_accepted_config(&plan)?;
            let runner = spawn_runner(config, record, &plan).map_err(|_| {
                EffectError::rejected(
                    "Successor could not be spawned; native shutdown was not requested",
                )
            })?;
            let pid = runner
                .id()
                .context("Successor runner has no process identity")?;
            plan.runner_pid = Some(pid);
            store.set_meta(&plan_key(id), &serde_json::to_string(&plan)?)?;
            runner
        };
        let deadline = Instant::now() + preparation_timeout(record);
        loop {
            let saved =
                restart::record(store, Some(id))?.context("Successor lost its durable request")?;
            if saved.state == Stage::Refused {
                return Ok(());
            }
            self.check_accepted_config(&plan)?;
            if saved.state == Stage::Failed {
                return Err(Refusal(RUNNER_REJECTED).into());
            }
            ensure!(
                saved.state == Stage::Accepted,
                "Successor preparation failed or lost its durable request"
            );
            let prepared =
                restart::plan(store, id)?.context("Successor preparation plan was lost")?;
            ensure!(
                plan.matches_preparation(&prepared),
                "Successor preparation authority changed"
            );
            ensure!(runner.try_wait()?.is_none(), Refusal(RUNNER_REJECTED));
            if prepared.runner_ready == Some(true) {
                let identity = restart::validate_identity(config, &saved, &prepared, |key| store.get_meta(key));
                if record.engine == Engine::Agy && identity.is_err() {
                    return Err(Refusal(RUNNER_REJECTED).into());
                }
                identity?;
                break;
            }
            ensure!(
                Instant::now() < deadline,
                "Successor preparation outcome is unresolved"
            );
            sleep(WAIT_SLICE).await;
        }
        self.shutdown_owned_head(Some((&plan, record))).await?;
        let state = self.state()?;
        if state.phase != Phase::Accepted || !self.is_accepted(id)? {
            return Ok(());
        }
        let mut saved = restart::record(store, Some(id))?.context("Restart acceptance was lost")?;
        saved.state = Stage::HeadStopped;
        restart::save(store, &saved)?;
        self.request_shutdown();
        Ok(())
    }

    pub(super) fn is_accepted(&self, id: &str) -> Result<bool> {
        let store = &self.0.store;
        Ok(store.get_meta(ACTIVE)?.as_deref() == Some(id)
            && restart::record(store, Some(id))?.is_some_and(|record| {
                record.state == Stage::Accepted && record.gateway_pid == process::id()
            }))
    }

    pub(super) fn check_accepted_config(&self, plan: &Plan) -> Result<()> {
        ensure!(
            self.0.config.matches_config_hash(&plan.config_hash),
            Refusal(CONFIG_CHANGED)
        );
        Ok(())
    }

    pub(super) fn check_runner_rejection(&self, record: &Record) -> Result<()> {
        ensure!(
            !restart::record(&self.0.store, Some(&record.request.request_id))?
                .is_some_and(|record| record.state == Stage::Failed),
            Refusal(RUNNER_REJECTED)
        );
        Ok(())
    }

    fn failed_restart(&self, original: &Record, error: &anyhow::Error) -> Result<()> {
        let mut state = self.state()?;
        if *self.0.closing.borrow() {
            return Ok(());
        }
        let store = &self.0.store;
        let Some(saved) = restart::record(store, Some(&original.request.request_id))? else {
            return Ok(());
        };
        if saved.state == Stage::Refused {
            return Ok(());
        }
        let refusal = error.downcast_ref::<Refusal>().map(|refusal| refusal.0);
        if refusal.is_some() || is_refusal(error) {
            self.outcome(
                saved,
                Stage::Refused,
                refusal.unwrap_or(
                    "Restart preparation or native shutdown was refused; no replacement Gateway was launched.",
                ),
            )?;
            store.set_meta(ACTIVE, "")?;
            if state.phase == Phase::Accepted {
                state.phase = Phase::Running;
            }
        } else {
            self.outcome(saved, Stage::Uncertain,
                "Restart shutdown or successor spawn outcome is uncertain; no automatic retry or forced kill is authorized.")?;
            if state.phase == Phase::Accepted {
                state.phase = Phase::Held;
            }
        }
        Ok(())
    }
}

#[derive(Debug)]
struct Refusal(&'static str);

impl std::fmt::Display for Refusal {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(self.0)
    }
}
impl std::error::Error for Refusal {}

fn wire_error(error: anyhow::Error) -> EffectError {
    if let Some(authority) = error.downcast_ref::<AuthorityError>() {
        EffectError::rejected(authority.0)
    } else {
        EffectError::uncertain("Gateway restart request failed")
    }
}
