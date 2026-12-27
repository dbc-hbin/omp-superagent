use anyhow::{Context, Result, bail, ensure};
use rusqlite::{Connection, ErrorCode, OpenFlags, OptionalExtension, TransactionBehavior, params};
use serde_json::Value;
use std::{os::unix::fs::MetadataExt, path::Path, time::Duration};
use tokio::{
    process::{Child, Command},
    time::{Instant, sleep},
};

use crate::{release::{TARGET_ENV, SUPERKIT_ROOT_ENV}, store::Store};

use super::{
    LifecycleConfig,
    config::{GATEWAY_START_CONFIG_ENV, RUNNER_CONFIG_ENV},
    fs::{EXIT_TIMEOUT, Endpoint, WAIT_SLICE, alive, log, metadata, socket_stat},
    host_launch::{ensure_launchable_memory, head_start_timeout},
    managed_super::{FIXTURE_ROOT, Superkit},
    process::{ChildKind, detached},
    restart_record::{
        self as restart, ACTIVE, Engine, FENCE, Fence, HEAD, Plan, Record, SOCKET, STOP, Stage, plan_key,
    },
    stock_ops::{INSPECT_TIMEOUT, OPERATION_TIMEOUT, bun, capture, inspect_omp},
};

// Budget for serial session, stock CLI and memory probes (130s combined),
// plus runner bootstrap/config loading. Predecessor exit has its own deadline.
const PREPARATION_TIMEOUT: Duration = Duration::from_secs(150);
// Local profile only: allow for the installation lock, the 30s native
// validation and cleanup. The following read-only check has a separate budget.
const AGY_PROFILE_TIMEOUT: Duration = Duration::from_secs(75);
const AGY_PREFLIGHT_TIMEOUT: Duration = Duration::from_secs(10);
pub(super) fn preparation_timeout(record: &Record) -> Duration {
    match (&record.release_update, &record.engine) {
        (Some(_), Engine::Agy) => PREPARATION_TIMEOUT * 2 + AGY_PROFILE_TIMEOUT,
        (Some(_), _) => PREPARATION_TIMEOUT * 2,
        (None, Engine::Agy) => PREPARATION_TIMEOUT + AGY_PREFLIGHT_TIMEOUT,
        _ => PREPARATION_TIMEOUT,
    }
}
const PREDECESSOR_EXIT_TIMEOUT: Duration = Duration::from_secs(90);
// Before /status: config/bootstrap, launch receipt, stock CLI inspection,
// memory preflight, session validation, memory readback, then adapters.
fn transport_start_timeout(config: &LifecycleConfig) -> Duration {
    Duration::from_secs(20) + EXIT_TIMEOUT + INSPECT_TIMEOUT + OPERATION_TIMEOUT * 3
        + config.adapter_start_timeout()
}
const STATUS_POLL: Duration = Duration::from_millis(50);
const FAILURE: &str = "One-shot restart handoff failed or timed out; no retry or forced kill was attempted. Inspect the exact durable request before recovery.";

fn database(dir: &Path, writable: bool) -> Result<Connection> {
    let flags = if writable {
        OpenFlags::SQLITE_OPEN_READ_WRITE
    } else {
        OpenFlags::SQLITE_OPEN_READ_ONLY
    };
    let db = Connection::open_with_flags(dir.join("coordination.sqlite"), flags)?;
    db.busy_timeout(Duration::from_secs(5))?;
    Ok(db)
}

fn get_meta(db: &Connection, key: &str) -> Result<Option<String>> {
    Ok(db
        .query_row("SELECT value FROM metadata WHERE key=?1", [key], |row| {
            row.get(0)
        })
        .optional()?)
}

fn read_pair(db: &Connection, id: &str) -> Result<(Record, Plan)> {
    let record: Record = restart::meta(get_meta(db, &format!("gateway:restart:{id}"))?)?
        .context("Missing durable restart record")?;
    let plan =
        restart::meta(get_meta(db, &plan_key(id))?)?.context("Missing durable restart plan")?;
    ensure!(
        record.request.request_id == id,
        "Restart metadata has conflicting request identity"
    );
    Ok((record, plan))
}

fn lock_busy(error: &anyhow::Error) -> bool {
    error.chain().any(|cause| {
        matches!(
            cause.downcast_ref::<rusqlite::Error>(),
            Some(rusqlite::Error::SqliteFailure(error, _)) if error.code == ErrorCode::DatabaseBusy
        )
    })
}

pub(super) async fn wait_launch_receipt(config: &LifecycleConfig, id: &str) -> Result<Store> {
    let deadline = Instant::now() + EXIT_TIMEOUT;
    let db = database(&config.state_dir, false)?;
    let pid = std::process::id();
    loop {
        let (record, plan) = read_pair(&db, id)?;
        restart::validate_config(config, &plan)?;
        ensure!(
            record.state == Stage::HeadStopped
                && get_meta(&db, ACTIVE)?.as_deref() == Some(id)
                && plan.launch_pid.is_none_or(|owner| owner == pid)
                && record.successor_pid.is_none_or(|owner| owner == pid),
            "Replacement launch receipt was cancelled or belongs to another process"
        );
        if plan.launch_pid == Some(pid) && record.successor_pid == Some(pid) {
            match Store::open(&config.state_dir) {
                Ok(store) => return Ok(store),
                Err(error) if lock_busy(&error) => {}
                Err(error) => return Err(error),
            }
        }
        ensure!(
            Instant::now() < deadline,
            "Exact restart launch receipt/lifetime lock was not released"
        );
        sleep(WAIT_SLICE).await;
    }
}

pub fn record_runner_failure(dir: &Path, id: &str) -> Result<()> {
    let mut db = database(dir, true)?;
    let transaction = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let key = format!("gateway:restart:{id}");
    let Some(mut record) = restart::meta::<Record>(get_meta(&transaction, &key)?)? else {
        return Ok(());
    };
    // A malformed HEAD identity (e.g. missing AGY selection) may be the
    // preparation failure. Only the exact runner may publish that failure.
    let plan = restart::meta::<Value>(get_meta(&transaction, &plan_key(id))?)?;
    if record.request.request_id != id
        || !record.state.pending()
        || plan.and_then(|plan| plan["runnerPid"].as_u64()) != Some(u64::from(std::process::id()))
    {
        return Ok(());
    }
    record.state = Stage::Failed;
    record.reason = Some(FAILURE.into());
    let encoded = serde_json::to_string(&record)?;
    transaction.execute(
        "UPDATE metadata SET value=?1 WHERE key=?2",
        params![&encoded, key],
    )?;
    if restart::meta::<Record>(get_meta(&transaction, "gateway:restart")?)?
        .is_some_and(|latest| latest.request.request_id == id)
    {
        transaction.execute(
            "UPDATE metadata SET value=?1 WHERE key='gateway:restart'",
            [&encoded],
        )?;
    }
    transaction.commit()?;
    Ok(())
}

fn validate_preparation(
    db: &Connection,
    config: &LifecycleConfig,
    id: &str,
    expected: &Plan,
) -> Result<Plan> {
    let (record, plan) = read_pair(db, id)?;
    ensure!(
        record.state == Stage::Accepted
            && get_meta(db, ACTIVE)?.as_deref() == Some(id)
            && plan.runner_pid == Some(std::process::id())
            && plan.runner_ready != Some(true)
            && plan.launch_pid.is_none()
            && record.successor_pid.is_none()
            && expected.matches_preparation(&plan),
        "Successor preparation lost request ownership"
    );
    restart::validate_config(config, &plan)?;
    restart::validate_identity(config, &record, &plan, |key| get_meta(db, key))?;
    let fence: Fence = restart::meta(get_meta(db, FENCE)?)?.context("Missing restart fence")?;
    ensure!(
        fence.matches(&record, &plan.head) && get_meta(db, STOP)? == fence.stop_boundary,
        "Successor preparation lost the original restart fence"
    );
    let predecessor: Option<Endpoint> = restart::meta(get_meta(db, SOCKET)?)?;
    let socket = socket_stat(&config.gateway_socket, false)?;
    ensure!(
        predecessor == Some(plan.socket)
            && plan.socket.matches(&socket)
            && alive(record.gateway_pid)?,
        "Predecessor Gateway endpoint changed during successor preparation"
    );
    Ok(plan)
}

fn mark_ready(db: &mut Connection, config: &LifecycleConfig, id: &str, expected: &Plan) -> Result<()> {
    let transaction = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let mut plan = validate_preparation(&transaction, config, id, expected)?;
    plan.runner_ready = Some(true);
    transaction.execute(
        "UPDATE metadata SET value=?1 WHERE key=?2",
        params![serde_json::to_string(&plan)?, plan_key(id)],
    )?;
    transaction.commit()?;
    Ok(())
}

pub async fn restart_runner(config: &LifecycleConfig, id: &str) -> Result<()> {
    config.require_credentials()?;
    let mut db = database(&config.state_dir, true)?;
    let mut deadline = Instant::now() + PREPARATION_TIMEOUT;
    let store = loop {
        let (record, plan) = read_pair(&db, id)?;
        if !record.state.pending() {
            return Ok(());
        }
        restart::validate_identity(config, &record, &plan, |key| get_meta(&db, key))?;
        restart::validate_config(config, &plan)?;
        restart::validate_runtime(config, &record, &plan)?;
        ensure!(
            get_meta(&db, ACTIVE)?.as_deref() == Some(id),
            "Restart is not the active owned intent"
        );
        ensure!(
            plan.runner_pid
                .is_none_or(|owner| owner == std::process::id()),
            "Restart runner identity changed"
        );
        if plan.runner_pid == Some(std::process::id()) && plan.runner_ready != Some(true) {
            restart::validate_plan(config, &record, &plan, |key| get_meta(&db, key)).await?;
            let superkit = Superkit::load(config)?;
            superkit.package()?;
            inspect_omp(config, &config.head_environment()).await?;
            // Predecessor stop and durable intake remain independent of native
            // settings writes. Publish only a read-only preflight, under the
            // same short transaction that verifies the request still owns it.
            config.preflight_memory().await?;
            if record.engine == Engine::Agy {
                // Match coordinator startup, including its absolute fixture override.
                let mut environment = config.head_environment();
                if let Some(root) = superkit.fixture_root() {
                    environment.insert(FIXTURE_ROOT.into(), root.into());
                }
                // Only a staged release needs a new profile. A plain restart
                // must verify the installed executable and profile without writing.
                let prepare = record.release_update.as_ref().map(|_| ("agy-prepare-profile", AGY_PROFILE_TIMEOUT));
                for (operation, timeout) in prepare.into_iter().chain([("agy-preflight", AGY_PREFLIGHT_TIMEOUT)]) {
                    validate_preparation(&db, config, id, &plan)?;
                    let mut helper = bun(config, &environment);
                    helper.arg(config.root.join("src/host-sdk-helper.ts")).arg(operation);
                    let result = capture(helper, None, timeout).await
                        .with_context(|| format!("AGY {operation} failed"))?;
                    ensure!(result == b"true", "AGY {operation} did not confirm readiness");
                }
            }
            mark_ready(&mut db, config, id, &plan)?;
            deadline = Instant::now() + PREDECESSOR_EXIT_TIMEOUT;
        }
        if record.state == Stage::HeadStopped {
            ensure!(
                !alive(record.head_pid)?,
                "Predecessor HEAD shutdown is not confirmed"
            );
            if plan.runner_pid == Some(std::process::id())
                && plan.runner_ready == Some(true)
                && !alive(record.gateway_pid)?
                && !alive(plan.head.owner_pid())?
            {
                match Store::open(&config.state_dir) {
                    Ok(store) => break store,
                    Err(error) if lock_busy(&error) => {}
                    Err(error) => return Err(error),
                }
            }
        }
        ensure!(
            Instant::now() < deadline,
            if plan.runner_ready == Some(true) {
                "Predecessor did not exit and release its lifetime lock"
            } else {
                "Runner preparation did not finish"
            }
        );
        sleep(WAIT_SLICE).await;
    };
    let record = restart::record(&store, Some(id))?.context("Missing durable restart record")?;
    let plan = restart::plan(&store, id)?.context("Missing durable restart plan")?;
    restart::validate_plan(config, &record, &plan, |key| store.get_meta(key)).await?;
    if record.state != Stage::HeadStopped
        || plan.runner_pid != Some(std::process::id())
        || plan.runner_ready != Some(true)
        || store.get_meta(ACTIVE)?.as_deref() != Some(id)
        || plan.launch_pid.is_some()
        || record.successor_pid.is_some()
        || alive(record.gateway_pid)?
        || alive(record.head_pid)?
        || alive(plan.head.owner_pid())?
    {
        return Ok(());
    }
    let socket: Option<Endpoint> = restart::meta(store.get_meta(SOCKET)?)?;
    ensure!(
        socket == Some(plan.socket) && (record.engine == Engine::Agy
            || store.get_meta(HEAD)?.as_deref() == Some("null")),
        "Predecessor endpoint ownership changed"
    );
    // Hold the same lifetime lock through launch and exact PID receipt, so an
    // ordinary start can never claim the gap or substitute another endpoint.
    let mut child = spawn_successor(config, &store, record, plan).await?;
    drop(store);
    let status = wait_start(config, &mut child, Some(id)).await?;
    let (result, _) = read_pair(&db, id)?;
    ensure!(
        result.state == Stage::Started
            && result.successor_pid == Some(child.id().context("Gateway PID lost")?)
            && result.replacement_pid.map(u64::from) == status["head"]["pid"].as_u64()
            && result.successor_pid != Some(result.gateway_pid)
            && result.replacement_pid != Some(result.head_pid),
        "Replacement ownership/readiness was not confirmed"
    );
    Ok(())
}

async fn spawn_successor(
    config: &LifecycleConfig,
    store: &Store,
    mut record: Record,
    mut plan: Plan,
) -> Result<Child> {
    ensure!(
        status_or_recorded_stale(config).await?.is_none(),
        "Restart cannot adopt an existing Gateway endpoint"
    );
    restart::validate_config(config, &plan)?;
    // Only the validated handoff owner may edit native settings. The
    // predecessor and its stop endpoint are gone, but the runner still holds
    // the lifetime lock, not a coordination.sqlite write transaction.
    ensure_launchable_memory(config, &Superkit::load(config)?).await?;
    restart::validate_config(config, &plan)?;
    restart::validate_identity(config, &record, &plan, |key| store.get_meta(key))?;
    let child = spawn_gateway(config, Some(&record.request.request_id))?;
    let pid = child.id().context("Restart successor PID is unavailable")?;
    plan.launch_pid = Some(pid);
    store.set_meta(
        &plan_key(&record.request.request_id),
        &serde_json::to_string(&plan)?,
    )?;
    record.successor_pid = Some(pid);
    restart::save(store, &record)?;
    Ok(child)
}

pub async fn launch(config: &LifecycleConfig) -> Result<Value> {
    config.validate_spawned_config()?;
    config.preflight_memory().await?;
    if let Some(status) = status_or_recorded_stale(config).await? {
        return Ok(status);
    }
    config.require_credentials()?;
    config.prepare_directories()?;
    let mut child = spawn_gateway(config, None)?;
    wait_start(config, &mut child, None).await
}

fn spawn_gateway(config: &LifecycleConfig, request: Option<&str>) -> Result<Child> {
    let mut command = detached(ChildKind::Gateway, &log(&config.gateway_log)?)?;
    command
        .arg("--config")
        .arg(&config.path)
        .env(GATEWAY_START_CONFIG_ENV, &config.source_hash)
        .current_dir(&config.cwd);
    if let Some(id) = request {
        command.arg("--restart-request").arg(id);
    }
    Ok(Command::from(command).spawn()?)
}

pub(super) fn spawn_runner(
    config: &LifecycleConfig,
    record: &Record,
    plan: &Plan,
) -> Result<Child> {
    let mut command = detached(ChildKind::RestartRunner, &log(&config.gateway_log)?)?;
    command
        .arg("--config")
        .arg(&config.path)
        .arg("--restart-request")
        .arg(&record.request.request_id)
        .arg("--state-dir")
        .arg(&config.state_dir)
        .env(RUNNER_CONFIG_ENV, &plan.config_hash)
        .env_remove(TARGET_ENV)
        .current_dir(&config.cwd);
    if let Some(target) = &record.release_update {
        command.env(TARGET_ENV, serde_json::to_string(target)?);
        if let Some(root) = &plan.release_superkit_root {
            command.env(SUPERKIT_ROOT_ENV, root);
        } else {
            command.env_remove(SUPERKIT_ROOT_ENV);
        }
    }
    Ok(Command::from(command).spawn()?)
}

async fn status_or_recorded_stale(config: &LifecycleConfig) -> Result<Option<Value>> {
    match gateway_status(config).await {
        Ok(value) => Ok(value),
        Err(error) => {
            let db = database(&config.state_dir, false)?;
            let previous: Option<Endpoint> = restart::meta(get_meta(&db, SOCKET)?)?;
            let stat = metadata(&config.gateway_socket)?;
            if let (Some(previous), Some(stat)) = (previous, stat)
                && !alive(previous.pid)?
                && previous.matches(&stat)
            {
                return Ok(None);
            }
            Err(error)
        }
    }
}

async fn gateway_status(config: &LifecycleConfig) -> Result<Option<Value>> {
    if metadata(&config.gateway_socket)?.is_none() {
        return Ok(None);
    }
    let before = socket_stat(&config.gateway_socket, false)?;
    let client = reqwest::Client::builder()
        .unix_socket(config.gateway_socket.clone())
        .timeout(Duration::from_secs(2))
        .redirect(reqwest::redirect::Policy::none())
        .build()?;
    let payload: Value = client
        .get("http://localhost/status")
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    let after = socket_stat(&config.gateway_socket, false)?;
    ensure!(
        (before.dev(), before.ino()) == (after.dev(), after.ino()),
        "Gateway socket changed during request"
    );
    ensure!(
        payload["ok"] == true && payload["value"].is_object(),
        "Gateway rejected status"
    );
    Ok(payload.get("value").cloned())
}

async fn wait_start(
    config: &LifecycleConfig,
    child: &mut Child,
    restart_id: Option<&str>,
) -> Result<Value> {
    let mut deadline = Instant::now() + transport_start_timeout(config);
    let mut waiting_for_transport = true;
    let pid = child.id().context("New Gateway PID is unavailable")?;
    let mut check_child = || -> Result<()> {
        ensure!(
            child.try_wait()?.is_none(),
            "Gateway exited during startup; inspect private service log"
        );
        Ok(())
    };
    while Instant::now() < deadline {
        check_child()?;
        if let Ok(Some(status)) = gateway_status(config).await
            && status["gateway"]["pid"].as_u64() == Some(u64::from(pid))
            && status["gateway"]["ready"] == true
        {
            // activate() follows transport startup. Only the first matching
            // observation starts this clock; polling must not renew it.
            if waiting_for_transport {
                deadline = Instant::now() + head_start_timeout();
                waiting_for_transport = false;
            }
            if status["head"]["pid"].as_u64().is_some_and(|pid| pid > 0)
                && restart_id.is_none_or(|id| {
                    status["restart"]["requestId"].as_str() == Some(id)
                        && status["restart"]["state"] == "started"
                })
            {
                check_child()?;
                return Ok(status);
            }
        }
        sleep(STATUS_POLL).await;
    }
    // A live service might already own HEAD; a lost readiness receipt never kills it.
    bail!("Gateway startup outcome unresolved; inspect status and private log before retrying")
}
