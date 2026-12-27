//! Starts, activates, and reaps the exact native Host process and its owned socket.

use std::{
    env,
    fs::Metadata,
    future::{Future, pending},
    os::unix::{fs::{MetadataExt, PermissionsExt}, process::ExitStatusExt},
    path::{Path, PathBuf},
    pin::pin,
    process::{ExitCode, ExitStatus, Stdio},
    sync::{Arc, Mutex, OnceLock},
    time::Duration,
};

use anyhow::{Context as _, ensure};
use serde_json::{Value, json};
use tokio::{
    fs,
    net::{UnixListener, UnixStream},
    process::Command,
    sync::oneshot,
    task::JoinHandle,
    time::timeout,
};

use super::{
    Helper, Identity, Manifest, Operation, Owner,
    NATIVE_PROFILE_ENV, data, native_exec, require_success,
};
use crate::{
    exit_receipt::{ExitProof, ExitVerification, ExitingHost},
    transport::{Channel, Link, REQUEST_TIMEOUT},
    worker_checkout::CheckoutPin,
    worker_reaped,
};

#[derive(Debug, PartialEq)]
pub(crate) enum Termination {
    Return(ExitCode),
    WorkerCleanupTimedOut,
}

pub(crate) async fn bound_worker_cleanup<T>(
    step: impl Future<Output = T>,
    budget: Duration,
) -> std::result::Result<T, Termination> {
    timeout(budget, step)
        .await
        .map_err(|_| Termination::WorkerCleanupTimedOut)
}

pub(crate) async fn report_worker_failure(message: String) -> std::result::Result<(), Termination> {
    // Worker stderr shares the state filesystem. Only the timed blocking task
    // may touch it; a timeout must be able to exit without writing anything.
    let reporter = tokio::task::spawn_blocking(move || {
        use std::io::Write as _;
        let _ = writeln!(std::io::stderr().lock(), "{message}");
    });
    let _ = bound_worker_cleanup(reporter, REQUEST_TIMEOUT).await?;
    Ok(())
}

pub(crate) async fn run(path: PathBuf) -> anyhow::Result<Termination> {
    let content = fs::read(&path)
        .await
        .context("Could not read owner manifest")?;
    let manifest: Manifest =
        serde_json::from_slice(&content).context("Invalid owner manifest")?;
    let options = &manifest.options;
    let worker_attempt = env::var("OMP_SUPERAGENT_WORKER_ATTEMPT").ok();
    ensure!(
        options.cwd.is_absolute()
            && (options.pr_review_only && options.managed_superkit_path.is_none()
                || !options.pr_review_only && options.managed_superkit_path.as_deref().is_some_and(Path::is_absolute))
            && Path::new(&options.session_file).is_absolute()
            && options.socket_path.is_absolute()
            && manifest.config_path.is_absolute()
            && manifest.native_socket.is_absolute()
            && manifest.helper_path.is_absolute(),
        "Owner manifest paths must be absolute"
    );
    if let Some(binding) = &manifest.native_profile_binding {
        let profile = &binding["profile"];
        ensure!(
            profile["version"] == 2
                && ["agentDir", "dataDir", "sessionsDir"].iter().all(|key| {
                    profile[*key].as_str().is_some_and(|path| Path::new(path).is_absolute())
                })
                && binding["discoveryEntry"].as_str().is_some_and(|path| Path::new(path).is_absolute()),
            "Owner manifest does not contain a valid native profile binding"
        );
    }
    ensure!(
        manifest.head_hibernation_session_id.as_ref().is_none_or(|id| {
            !id.is_empty() && manifest.native_profile_binding.is_some()
        }),
        "Cannot wake HEAD without a bound native profile"
    );
    ensure!(
        !options.pr_review_only
            || manifest.empty_tool_selection
                && !manifest.no_tools
                && manifest.tools_explicitly_selected
                && env::var_os("OMP_SUPERAGENT_WORKER_ATTEMPT").is_none()
                && options.model_preset.is_none()
                && options.model_settings.is_none(),
        "Static PR review must be local with an explicit empty tool selection"
    );
    if let Some(pin) = &options.worker_checkout_pin {
        ensure!(
            worker_attempt.as_ref().is_some_and(|attempt| !attempt.is_empty())
                && !options.pr_review_only && options.worker_result_workspace.is_none(),
            "Worker-current checkout requires an owned worker launch"
        );
        pin.verify_directories(Some(&options.cwd), worker_attempt.as_deref()).await?;
    }
    // The owner and SDK helpers always start privately for a worker. Only the
    // same-PID stock exec enters the opted-in project before eager dotenv loads.
    let bootstrap_cwd = if worker_attempt.is_some() {
        manifest
            .config_path
            .parent()
            .context("Missing worker launch directory")?
    } else {
        &options.cwd
    };
    let helper = Helper {
        bun: env::var_os("OMP_SUPERAGENT_BUN")
            .filter(|value| !value.is_empty())
            .context("Bun helper executable is unavailable")?,
        script: manifest.helper_path.clone(),
        manifest: path,
        cwd: bootstrap_cwd.to_path_buf(),
    };
    let mut command = if manifest.worker_native_profile {
        manifest.native_worker(worker_attempt.as_deref())?;
        ensure!(
            helper.manifest.parent() == Some(bootstrap_cwd),
            "Native worker manifest must be in the private launch directory"
        );
        let name = helper
            .manifest
            .file_name()
            .context("Missing native worker manifest name")?;
        let mut command =
            Command::new(env::current_exe().context("Host owner executable is unavailable")?);
        command.arg(native_exec::MODE).arg(name);
        command
    } else {
        let (program, prefix) = options
            .command
            .split_first()
            .context("Missing native OMP executable")?;
        let mut command = Command::new(program);
        command.args(prefix).args(&manifest.args);
        command
    };
    command.env_remove("OMP_SUPERAGENT_PR_REVIEW_CWD");
    const WORKER_RESULT_WORKSPACE: &str = "OMP_SUPERAGENT_WORKER_RESULT_WORKSPACE";
    command.env_remove(WORKER_RESULT_WORKSPACE);
    if worker_attempt.is_some()
        && let Some(workspace) = &options.worker_result_workspace
    {
        command.env(WORKER_RESULT_WORKSPACE, workspace);
    }
    if options.pr_review_only {
        command.env("OMP_SUPERAGENT_PR_REVIEW_CWD", &options.cwd);
    }
    let mut child = command
        .current_dir(bootstrap_cwd)
        .env("OMP_SUPERAGENT_HOST_SOCKET", &options.socket_path)
        .env("OMP_SUPERAGENT_NATIVE_SOCKET", &manifest.native_socket)
        .env("OMP_SUPERAGENT_HOST_CONFIG", &manifest.config_path)
        .env("OMP_SUPERAGENT_DEFAULT_DAEMON_DIR", &manifest.default_daemon_dir)
        .env("OMP_SUPERAGENT_DAEMON_CLIENT_MODULE", &manifest.daemon_client_module)
        .env(NATIVE_PROFILE_ENV, serde_json::to_string(&manifest.native_profile_binding)?)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .kill_on_drop(true)
        .spawn()
        .context("Could not start native OMP")?;
    let native_pid = child
        .id()
        .context("Native process identity is unavailable")?;
    let stdout = child
        .stdout
        .take()
        .context("Native stdout is unavailable")?;
    let stdin = child.stdin.take().context("Native stdin is unavailable")?;
    let (native, pump) = Channel::new(Link::Stdio);
    let owner = Arc::new(Owner {
        native,
        helper,
        native_pid,
        state: Mutex::default(),
        control: OnceLock::new(),
        identity: OnceLock::new(),
    });
    let drain = owner.start_native(pump, stdout, stdin);

    let publish_reaped = async |settled_session_id: Option<&str>| {
        if let Some(attempt) = worker_attempt.as_deref() {
            let publication = worker_reaped::publish(
                &options.socket_path,
                attempt,
                &options.session_file,
                native_pid,
                settled_session_id,
            );
            // On an ordinary publication error, still attempt the independent
            // journal proof. Missing reaping evidence cannot authorize release.
            let _ = bound_worker_cleanup(publication, REQUEST_TIMEOUT).await?;
        }
        Ok(())
    };
    let reap_failed_start = async |child: &mut tokio::process::Child| {
        if worker_attempt.is_none() {
            return Ok(false);
        }
        // Worker startup already tears down its child on error. Wait for that
        // exact child instead of treating kill-on-drop as exit proof.
        let exit = async {
            if child.try_wait()?.is_none() {
                child.kill().await?;
            }
            Ok::<(), std::io::Error>(())
        }
        .await;
        match exit {
            Ok(()) => publish_reaped(None).await.map(|()| true),
            Err(_) => Ok(false),
        }
    };
    let listener = async {
        tokio::select! {
            biased;
            status = child.wait() => {
                status.context("Could not establish native process exit")?;
                anyhow::bail!("Native OMP exited before readiness");
            }
            ready = owner.native.ready() => ready.context("Native RPC did not become ready")?,
        }
        initialize(&owner, &manifest).await?;
        if let Some(pin) = &options.worker_checkout_pin {
            // A pinned worker Host must not accept even a pipelined prompt
            // until its exact native session has confirmed the admitted pin.
            activate(&owner, &manifest).await?;
            pin.verify_directories(Some(&options.cwd), worker_attempt.as_deref()).await?;
        }
        BoundSocket::listen(&options.socket_path).await
    }
    .await;
    let (listener, socket) = match listener {
        Ok(bound) => bound,
        Err(error) => {
            return reap_failed_start(&mut child)
                .await
                .map_or_else(Ok, |_| Err(error));
        }
    };
    let mut connections = pin!(accept(&owner, &listener));
    let mut activation = pin!(activate(&owner, &manifest));
    let mut activating = options.worker_checkout_pin.is_none();
    let status = loop {
        tokio::select! {
            biased;
            result = child.wait() => break result.context("Could not establish native process exit")?,
            result = &mut activation, if activating => {
                if let Err(error) = result {
                    if let Some(status) = child.try_wait().context("Could not establish native process exit")? {
                        break status;
                    }
                    let reaped = reap_failed_start(&mut child).await;
                    if !matches!(reaped, Ok(false))
                        && let Err(timed_out) = socket.remove_for_reaped_worker().await
                    {
                        return Ok(timed_out);
                    }
                    return reaped.map_or_else(Ok, |_| Err(error));
                }
                activating = false;
            }
            result = &mut connections => return result,
        }
    };
    let shutdown_settled = {
        let mut state = owner.state()?;
        state.child_exited = true;
        state.shutdown_checkpoint.is_some()
    };
    let settled_session_id = owner
        .identity
        .get()
        .filter(|identity| shutdown_settled && identity.worker_attempt.is_some())
        .map(|identity| identity.session_id.as_str());
    let result = match publish_reaped(settled_session_id).await {
        Ok(()) => tokio::select! {
            result = &mut connections => result,
            result = exit(&owner, status, drain, &options.socket_path) => result,
        },
        // Incomplete reaping evidence is not permission to restore the session.
        Err(timed_out) => Ok(timed_out),
    };
    if worker_attempt.is_some()
        && let Err(timed_out) = socket.remove_for_reaped_worker().await
    {
        return Ok(timed_out);
    }
    result
}

async fn activate(owner: &Owner, manifest: &Manifest) -> anyhow::Result<()> {
    let mut command = json!({
        "type": "activate", "toolsExplicitlySelected": manifest.tools_explicitly_selected,
        "noTools": manifest.no_tools, "replayableArgvHash": manifest.replayable_argv_hash,
    });
    if manifest.options.pr_review_only {
        command["emptyToolSelection"] = json!(manifest.empty_tool_selection);
    }
    if manifest.head_hibernation_session_id.is_some() {
        command["waking"] = json!(true);
    }
    if let Some(pin) = &manifest.options.worker_checkout_pin {
        command["workerCheckoutPin"] = json!(pin);
    }
    let activated = owner
        .control()?
        .request(command)
        .await
        .context("Native lifecycle activation failed")?;
    require_success(&activated).context("Native lifecycle activation failed")?;
    if manifest.options.worker_checkout_pin.is_some() {
        owner
            .validate_control_identity(&activated["data"])
            .context("Native worker-current activation did not confirm the admitted checkout")?;
        // The result reader is created only after native activation attests the checkout.
        owner.state()?.worker_result_version = activated["data"]["workerResultControlVersion"] == 1;
    }
    Ok(())
}

async fn initialize(owner: &Arc<Owner>, manifest: &Manifest) -> anyhow::Result<()> {
    let negotiation = owner
        .native
        .request(json!({"type": "negotiate_protocol", "protocolVersion": 2}))
        .await
        .context("Native RPC protocol negotiation failed")?;
    ensure!(
        negotiation["success"] == true
            && negotiation["command"] == "negotiate_protocol"
            && negotiation["data"]["protocolVersion"].as_u64() == Some(2),
        "Native RPC protocol negotiation failed"
    );
    // Stock commands follow session_start, which opens the lifecycle socket.
    // Keep the native event stream in its full, unfiltered default.
    let state = owner
        .native
        .request(json!({"type": "get_state"}))
        .await
        .context("Native RPC state is unavailable")?;
    require_success(&state).context("Native RPC state is unavailable")?;
    owner.state()?.stock_thinking_levels = state["data"].get("thinkingLevels").is_some();
    let ask = owner
        .native
        .request(json!({"type": "set_ask_dialog", "enabled": true}))
        .await
        .context("Native RPC ask dialogs are unavailable")?;
    require_success(&ask).context("Native RPC ask dialogs are unavailable")?;
    let stream = UnixStream::connect(&manifest.native_socket)
        .await
        .context("Native lifecycle connection failed")?;
    let (input, output) = stream.into_split();
    let (control, pump) = Channel::new(Link::Control);
    let for_control = Arc::clone(owner);
    owner
        .control
        .set(control.clone())
        .map_err(|_| anyhow::anyhow!("Duplicate native lifecycle channel"))?;
    let _control_reader = control.start(
        pump,
        input,
        output,
        move |frame, control| {
            if for_control.control_request(frame, control).is_err() {
                control.close();
            }
        },
        |_| {},
    );
    control
        .ready()
        .await
        .context("Native lifecycle channel did not become ready")?;
    let identity = data(
        control
            .request(json!({"type": "snapshot"}))
            .await
            .context("Native launch identity is unavailable")?,
    )
    .context("Native launch identity or managed omp-superkit load verification failed")?;
    ensure!(
        identity["hostPid"].as_u64() == Some(u64::from(owner.native_pid))
            && identity["sessionFile"].as_str() == Some(&manifest.options.session_file),
        "Native launch identity mismatch"
    );
    if let Some(binding) = &manifest.native_profile_binding {
        ensure!(
            identity["nativeProfile"] == binding["profile"],
            "Native launch did not confirm the prepared agent, data and discovery roots"
        );
    }
    if let Some(expected) = &manifest.head_hibernation_session_id {
        ensure!(
            identity["sessionId"].as_str() == Some(expected.as_str()),
            "Native launch did not open the hibernated HEAD journal"
        );
    }
    if manifest.options.pr_review_only {
        ensure!(
            identity["prReviewPolicy"]["version"] == 1
                && identity["prReviewPolicy"]["cwd"].as_str().map(Path::new) == Some(manifest.options.cwd.as_path())
                && identity["loadedSuperkitPath"].is_null(),
            "Native session did not confirm the local static PR review policy"
        );
    } else {
        ensure!(
            identity["loadedSuperkitPath"].as_str().map(Path::new)
                == manifest.options.managed_superkit_path.as_deref()
                && identity["prReviewPolicy"].is_null(),
            "Native session did not confirm loading the selected omp-superkit package"
        );
    }
    let worker_attempt = env::var("OMP_SUPERAGENT_WORKER_ATTEMPT").ok();
    if worker_attempt.is_some() {
        ensure!(
            identity["workerCwd"].as_str().map(Path::new) == Some(manifest.options.cwd.as_path()),
            "Worker native session did not enter its reserved checkout"
        );
    }
    ensure!(
        identity["workerAttempt"].as_str() == worker_attempt.as_deref(),
        "Native worker launch attempt identity mismatch"
    );
    owner
        .identity
        .set(Identity {
            session_id: identity["sessionId"]
                .as_str()
                .context("Native session identity is unavailable")?
                .to_owned(),
            session_file: manifest.options.session_file.clone(),
            native_activation_id: identity["nativeActivationId"]
                .as_str().filter(|id| !id.is_empty())
                .context("Native session activation is unavailable")?.to_owned(),
            instance_key: identity.get("instanceKey").cloned(),
            generation: identity.get("generation").cloned(),
            worker_attempt,
            worker_checkout_proof: manifest.options.worker_checkout_pin.as_ref().map(CheckoutPin::proof),
            pr_review_only: manifest.options.pr_review_only,
            journal_cursor: identity["journalCursorControlVersion"].as_u64() == Some(1),
        })
        .map_err(|_| anyhow::anyhow!("Duplicate native launch identity"))?;
    owner.state()?.reply_voice_control = identity["replyVoiceControlVersion"]
        .as_u64()
        .filter(|version| !manifest.options.pr_review_only && matches!(version, 1 | 2));
    owner.state()?.worker_result_version = owner.is_worker() && identity["workerResultControlVersion"] == 1;
    let explicit = manifest.options.model_preset.as_ref();
    let preset = explicit
        .map(|value| &value.preset)
        .or(manifest.options.model_settings.as_ref());
    if let Some(preset) = preset {
        let mut preset = preset
            .as_object()
            .cloned()
            .context("Invalid initial model preset")?;
        if preset
            .get("defaultThinkingLevel")
            .is_none_or(Value::is_null)
        {
            if let Some(level) = identity["modelSettings"].get("defaultThinkingLevel") {
                preset.insert("defaultThinkingLevel".to_owned(), level.clone());
            } else {
                preset.remove("defaultThinkingLevel");
            }
        }
        let mut command = json!({
            "type": "set_model_preset",
            "preset": preset,
            "preserveActiveModel": explicit.is_none(),
        });
        if let Some(explicit) = explicit {
            command["name"] = json!(explicit.name);
        }
        let response = control
            .request(command)
            .await
            .context("Native initial model preset failed")?;
        require_success(&response).context("Native initial model preset failed")?;
    }
    Ok(())
}

async fn accept(owner: &Arc<Owner>, listener: &UnixListener) -> anyhow::Result<Termination> {
    loop {
        let (stream, _) = listener
            .accept()
            .await
            .context("Could not accept Host connection")?;
        // A saturated or closed owner drops the stream without tracking it.
        let _rejected_peer = owner.connect(stream).err();
    }
}

pub(super) async fn exit(
    owner: &Owner,
    status: ExitStatus,
    mut drain: JoinHandle<crate::transport::Drain>,
    socket_path: &Path,
) -> anyhow::Result<Termination> {
    // Reap and drain the real native process before verifying its SDK checkpoint.
    // Every reader error has a fixed top-level context without frame contents.
    let drained = timeout(REQUEST_TIMEOUT, &mut drain).await;
    let awaiting_eof = drained.is_err();
    let (drain_failure, stdout_eof) = match drained {
        Ok(Ok(Ok(()))) if !owner.state()?.native_failed => (None, true),
        Ok(Ok(Ok(()))) => (Some("native event handling failed".to_owned()), true),
        Ok(Ok(Err(failure))) => (Some(failure.cause.to_string()), failure.eof),
        Ok(Err(_)) => (Some("native reader stopped".to_owned()), false),
        Err(_) => (Some("native stdout is still open".to_owned()), false),
    };
    let native_drain_complete = drain_failure.is_none();
    if !native_drain_complete {
        owner.native.close();
    }
    let identity = owner
        .identity
        .get()
        .context("Native exit identity is unavailable")?;
    // The checkout can disappear while a Host is alive. Exit proof uses
    // only its captured identity and independent, absolute state paths.
    let verification = ExitVerification {
        host: ExitingHost {
            pid: owner.native_pid,
            owner_pid: std::process::id(),
            session_id: identity.session_id.clone(),
            session_file: identity.session_file.clone(),
            code: status.code(),
            worker_attempt: identity.worker_attempt.clone().filter(|attempt| !attempt.is_empty()),
            signal: signal(status).map(str::to_owned),
        },
        native_activation_id: identity.native_activation_id.clone(),
        journal_checkpoint: owner.state()?.shutdown_checkpoint.take(),
        native_drain_complete,
    };
    let mut verified_undrained = false;
    let (failure, timed_out) = match verification.verify_and_publish(socket_path, |input| async move {
        owner.helper.call(Operation::Exit, &input).await.map_err(Into::into)
    }).await {
        Ok(ExitProof::Verified) => (None, false),
        Ok(ExitProof::Reaped) if !owner.is_worker() => (None, false),
        Ok(ExitProof::Reaped) => (Some("native journal checkpoint unconfirmed".into()), false),
        Ok(ExitProof::Undrained) => {
            verified_undrained = true;
            (Some(format!("native channel drain unconfirmed: {}", drain_failure.unwrap_or_default())), false)
        }
        Ok(ExitProof::Unconfirmed(reason)) => (Some(reason.into()), false),
        Ok(ExitProof::TimedOut(reason)) => (Some(reason.into()), true),
        // Display only the fixed stage context, not the underlying I/O error.
        Err(error) => (Some(error.to_string()), false),
    };
    if let Some(reason) = &failure && !owner.is_worker() {
        eprintln!("Native exit persistence is unconfirmed ({reason}); adapter remains fenced");
        if !verified_undrained {
            return pending().await;
        }
        // A descendant may outlive the Host. Late EOF permits an operator release,
        // but never changes the failed drain or the published receipt.
        let eof = if awaiting_eof {
            match drain.await {
                Ok(Ok(())) => true,
                Ok(Err(failure)) => failure.eof,
                Err(_) => false,
            }
        } else {
            stdout_eof
        };
        if !eof { return pending().await; }
        // Lost events cannot arrive any more. Keep holding until an operator
        // stop retires this exact adapter; never release it automatically.
        let (release, released) = oneshot::channel();
        owner.state()?.reaped_release = Some(release);
        if released.await.is_err() {
            return pending().await;
        }
        eprintln!("Operator stop released the adapter of the reaped native Host");
    }
    for peer in owner.state()?.peers.values() {
        peer.close();
    }
    owner.control()?.close();
    if timed_out {
        return Ok(Termination::WorkerCleanupTimedOut);
    }
    // A failed receipt is never permission to restore the session. Report
    // ordinary remote failures only through the bounded stderr writer.
    if let Some(reason) = &failure
        && owner.is_worker()
        && let Err(timed_out) = report_worker_failure(format!(
            "Native exit persistence is unconfirmed ({reason}); remote adapter is exiting without verified persistence"
        ))
        .await
    {
        return Ok(timed_out);
    }
    Ok(Termination::Return(if status.success() && failure.is_none() {
        ExitCode::SUCCESS
    } else {
        ExitCode::FAILURE
    }))
}

fn signal(status: ExitStatus) -> Option<&'static str> {
    let platform = |macos, other| {
        if cfg!(target_os = "macos") {
            macos
        } else {
            other
        }
    };
    Some(match status.signal()? {
        1 => "SIGHUP",
        2 => "SIGINT",
        3 => "SIGQUIT",
        4 => "SIGILL",
        5 => "SIGTRAP",
        6 => "SIGABRT",
        7 => platform("SIGEMT", "SIGBUS"),
        8 => "SIGFPE",
        9 => "SIGKILL",
        10 => platform("SIGBUS", "SIGUSR1"),
        11 => "SIGSEGV",
        12 => platform("SIGSYS", "SIGUSR2"),
        13 => "SIGPIPE",
        14 => "SIGALRM",
        15 => "SIGTERM",
        16 => platform("SIGURG", "SIGSTKFLT"),
        17 => platform("SIGSTOP", "SIGCHLD"),
        18 => platform("SIGTSTP", "SIGCONT"),
        19 => platform("SIGCONT", "SIGSTOP"),
        20 => platform("SIGCHLD", "SIGTSTP"),
        21 => "SIGTTIN",
        22 => "SIGTTOU",
        23 => platform("SIGIO", "SIGURG"),
        24 => "SIGXCPU",
        25 => "SIGXFSZ",
        26 => "SIGVTALRM",
        27 => "SIGPROF",
        28 => "SIGWINCH",
        29 => platform("SIGINFO", "SIGIO"),
        30 => platform("SIGUSR1", "SIGPWR"),
        31 => platform("SIGUSR2", "SIGSYS"),
        _ => "SIGUNKNOWN",
    })
}

struct BoundSocket<'a> {
    path: &'a Path,
    identity: Option<Metadata>,
}

impl<'a> BoundSocket<'a> {
    async fn listen(path: &'a Path) -> anyhow::Result<(UnixListener, Self)> {
        let listener = UnixListener::bind(path).context("Could not bind Host socket")?;
        let identity = fs::symlink_metadata(path)
            .await
            .context("Host socket identity is unavailable")?;
        let bound = Self {
            path,
            identity: Some(identity),
        };
        fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))
            .await
            .context("Could not restrict Host socket permissions")?;
        Ok((listener, bound))
    }
    async fn remove_for_reaped_worker(mut self) -> std::result::Result<(), Termination> {
        // Disarm synchronous Drop: this state directory may be stalled too.
        let Some(identity) = self.identity.take() else {
            return Ok(());
        };
        let path = self.path.to_owned();
        let removal = tokio::task::spawn_blocking(move || Self::remove_owned(&path, &identity));
        let _ = bound_worker_cleanup(removal, REQUEST_TIMEOUT).await?;
        Ok(())
    }

    fn remove_owned(path: &Path, identity: &Metadata) {
        let current = std::fs::symlink_metadata(path);
        if current.is_ok_and(|stat| stat.dev() == identity.dev() && stat.ino() == identity.ino())
            && std::fs::remove_file(path).is_err()
        {
            eprintln!("Host socket cleanup failed");
        }
    }
}

impl Drop for BoundSocket<'_> {
    fn drop(&mut self) {
        if let Some(identity) = self.identity.as_ref() {
            Self::remove_owned(self.path, identity);
        }
    }
}

#[cfg(test)]
#[tokio::test]
async fn reaped_worker_socket_cleanup_keeps_a_replaced_path() {
    let root = std::env::temp_dir().join(format!("omp-reaped-socket-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir(&root).unwrap();
    // Exercise the inode guard without requiring permission to bind AF_UNIX.
    let path = root.join("owner");
    std::fs::write(&path, b"original").unwrap();
    let owned = BoundSocket {
        path: &path,
        identity: Some(std::fs::symlink_metadata(&path).unwrap()),
    };
    std::fs::rename(&path, root.join("original")).unwrap();
    std::fs::write(&path, b"replacement").unwrap();
    owned.remove_for_reaped_worker().await.unwrap();
    assert_eq!(std::fs::read(&path).unwrap(), b"replacement");

    let owned = BoundSocket {
        path: &path,
        identity: Some(std::fs::symlink_metadata(&path).unwrap()),
    };
    owned.remove_for_reaped_worker().await.unwrap();
    assert!(!path.exists());
    std::fs::remove_dir_all(root).unwrap();
}
