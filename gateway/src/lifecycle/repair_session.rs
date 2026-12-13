//! Messenger authority and process custody for a private OMP SDK repair session.

use anyhow::{Context, Result, anyhow, bail, ensure};
use nix::{
    errno::Errno,
    sys::signal::{Signal, killpg},
    unistd::{Pid, getuid},
};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, VecDeque},
    ffi::OsStr,
    fmt,
    fs::{self, OpenOptions},
    io::Read,
    os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt},
    path::{Path, PathBuf},
    process::Stdio,
    sync::{Mutex, PoisonError},
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncRead, AsyncWriteExt, BufReader},
    process::{Child, ChildStdin, Command},
    sync::mpsc,
    task::JoinHandle,
    time::{Instant, timeout, timeout_at},
};
use uuid::Uuid;

use super::{LifecycleConfig, rpc_wire, stock_ops::capture};

#[path = "repair_action.rs"]
mod action;
pub(crate) use action::RepairRoot;
use action::{RepairAction, guide_excerpt};

const OPEN_TIMEOUT: Duration = Duration::from_secs(15);
const IO_TIMEOUT: Duration = Duration::from_secs(2);
const DAEMON_CLOSE_TIMEOUT: Duration = Duration::from_secs(8);
const LOCAL_DIALOG_TIMEOUT: Duration = Duration::from_secs(300);
const MAX_INPUT: usize = 16 * 1024;
const MAX_PROJECT_CONFIG: u64 = 1024 * 1024;
const UNAVAILABLE: &str = "Could not start a fresh stock OMP repair session.";
const DISCONNECTED: &str = "The native repair connection ended; no input was replayed.";
const UNSAFE_COMMAND: &str = "Repair accepts owner model and settings selectors without weakening approvals.";
const INSPECTION_GUARD: &str = include_str!("../../../src/omp/repair-inspection.ts");
const REPAIR_TOOLS: &str = "repair_read,repair_apply";
const ISOLATION_FLAGS: &[&str] = &[
    "--no-extensions", "--no-skills", "--no-rules", "--no-context-files",
    "--no-prewalk", "--no-lsp", "--no-pty", "--no-judge", "--no-spotlight",
];
const INCOMPLETE: &str = "The native repair turn did not complete with a final text reply.";
const UNSUPPORTED_UI: &str = "OMP requested a dialog that cannot be answered safely in this messenger. The repair session is closing without an answer.";
const REPAIR_SKILL: &str = include_str!("../../../skills/repair/SKILL.md");
const RECOVERY_PROMPT: &str = "The Gateway confirmed delivery of the exact diagnosis. Call repair_apply once with the actionId on the first line. Honor a native denial; do not try another operation. End the turn without claiming that anything changed: only Gateway can apply and verify the correction after native settlement.";
pub(crate) const DIALOG_TIMEOUT: &str = "OMP did not receive an answer before its repair question expired.";
const DIALOG_CANCELLED: &str = "OMP cancelled a pending repair question; the repair session is closing.";

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum RepairEvent {
    Completed(String),
    Question(String),
    Failed(&'static str),
    Ended,
}

pub(crate) struct RepairSession {
    child: OwnedChild,
    input: Option<ChildStdin>,
    reader: JoinHandle<()>,
    frames: mpsc::Receiver<Result<Frame>>,
    buffered: VecDeque<Frame>,
    turn: Option<String>,
    pending: HashMap<String, Dialog>,
    secrets: Vec<String>,
    target: Value,
    action: Option<RepairAction>,
    staging: Option<RepairRoot>,
    private_profile: Option<PrivateRepairProfile>,
    phase: RepairPhase,
}

#[derive(Clone, Copy, Eq, PartialEq)]
enum RepairPhase { Diagnosing, Reported, Recovering, Declined, Settled, Closed }

// Failed startup is not proof that the spawned process has exited. Carry its
// owned handle back to the Gateway so that it can hold off replacements.
pub(crate) struct UnreapedRepair(Mutex<RepairSession>);

impl UnreapedRepair {
    pub(crate) fn into_session(self) -> RepairSession {
        self.0.into_inner().unwrap_or_else(PoisonError::into_inner)
    }
}

impl fmt::Debug for UnreapedRepair {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.debug_struct("UnreapedRepair").finish_non_exhaustive()
    }
}

impl fmt::Display for UnreapedRepair {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("Could not confirm that an unsuccessful repair startup exited")
    }
}

impl std::error::Error for UnreapedRepair {}

#[derive(Debug)]
pub(crate) struct UnsafeProjectConfig;

impl fmt::Display for UnsafeProjectConfig {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("Repair did not start: the workspace .omp/config.yml is invalid or cannot be read safely.")
    }
}

impl std::error::Error for UnsafeProjectConfig {}

#[derive(Debug)]
pub(crate) struct UnsafeOwnerProfileConfig;

impl fmt::Display for UnsafeOwnerProfileConfig {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("Repair did not start: the selected OMP profile settings are invalid or could not be isolated safely.")
    }
}

impl std::error::Error for UnsafeOwnerProfileConfig {}

#[derive(Debug)]
pub(crate) struct OwnerProfileNeedsMigration;

impl fmt::Display for OwnerProfileNeedsMigration {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("Repair did not start: finish migrating the selected profile settings in stock OMP locally, then retry.")
    }
}

impl std::error::Error for OwnerProfileNeedsMigration {}

struct Frame {
    value: Value,
    received: Instant,
}

struct Dialog {
    id: String,
    expires: Instant,
    options: Vec<String>,
}

pub(crate) async fn open(config: &LifecycleConfig, root: Option<&RepairRoot>) -> Result<RepairSession> {
    let (_, args) = config.command.split_first().context(UNSAFE_COMMAND)?;
    let args = selectors(args, config.model.as_deref())?;
    let cwd = config.cwd.canonicalize().map_err(|_| anyhow!(UNAVAILABLE))?;
    ensure!(cwd.is_dir() && cwd.to_str().is_some(), UNAVAILABLE);
    let root = root.context(UNAVAILABLE)?;
    let staging = root.new_session().map_err(|_| anyhow!(UNAVAILABLE))?;
    let directory = staging.path();
    preflight_project_config(&config.bun, directory, &cwd).await?;
    let (environment, secrets) = config.repair_environment();
    // Keep settings (which may themselves contain keys) apart from permanent
    // journals. /tmp is a stock project-discovery ceiling; do not bootstrap
    // under the configured workspace, stateDir, or the owner's HOME.
    let profile = PrivateRepairProfile::create(&config.bun, &config.root).map_err(|_| UnsafeOwnerProfileConfig)?;
    let private = profile.root().to_owned();
    let launch = setup_owner_profile(&config.bun, &config.root, &private, &cwd, &args, &environment).await?;
    let mut command = Command::new(&config.bun);
    command.args(["--no-env-file", "--no-install", "--config=./yaml-parser.toml"])
        .arg(config.root.join("src/omp/repair-session.ts"))
        .args(args.iter().filter(|arg| !arg.starts_with("--config=")))
        .env_clear().envs(environment).envs(launch.environment);
    for overlay in launch.overlays {
        command.arg("--config").arg(overlay);
    }
    for key in ["OMP_SA_REPAIR_GUIDE", "OMP_SA_REPAIR_GUIDE_TEXT", "OMP_SA_REPAIR_ACTION_ID", "OMP_SA_REPAIR_ACTION_TARGET"] {
        command.env_remove(key);
    }
    isolate_launch(&mut command, directory, &private).map_err(|_| anyhow!(UNAVAILABLE))?;
    let gate = directory.join(".inspection");
    let guide = config.root.join("docs/OPERATIONS.en.md");
    let guide_text = guide_excerpt(&guide).ok();
    if let Some(text) = &guide_text {
        command.env("OMP_SA_REPAIR_GUIDE", &guide).env("OMP_SA_REPAIR_GUIDE_TEXT", text);
    }
    let (logs, action) = root.observe_logs();
    if let Some(action) = &action {
        command.env("OMP_SA_REPAIR_ACTION_ID", action.id())
            .env("OMP_SA_REPAIR_ACTION_TARGET", action.target())
            .env("OMP_SA_REPAIR_ACTION_WORKSPACE", &cwd);
    }
    let target = json!({
        "configFile":config.path, "stateDir":config.state_dir, "cwd":cwd,
        "operationsGuide":guide_text.map(|_| guide),
        "privateRuntimeLogs":logs,
        "repairAction":action.as_ref().map(RepairAction::binding),
    });
    staging.recheck().and_then(|_| root.recheck()).map_err(|_| anyhow!(UNAVAILABLE))?;
    let (mut session, state) = RepairSession::start_owned(command, directory, secrets, target, Some(profile)).await?;
    if staging.recheck().is_err() || root.recheck().is_err() || !inspection_armed(&gate, &private, &state) {
        return Err(session.fail_start(anyhow!("Stock OMP did not arm the repair inspection guard")).await);
    }
    session.action = action;
    session.staging = Some(staging);
    Ok(session)
}

#[derive(serde::Deserialize)]
struct PrivateProfileLaunch {
    environment: HashMap<String, String>,
    overlays: Vec<PathBuf>,
}

struct PrivateRepairProfile(Option<PrivateRepairRoot>);

struct PrivateRepairRoot {
    path: PathBuf,
    device: u64,
    inode: u64,
    bun: PathBuf,
    installation: PathBuf,
}

impl PrivateRepairProfile {
    fn create(bun: &Path, installation: &Path) -> Result<Self> {
        let directory = tempfile::Builder::new().prefix("omp-repair-")
            .permissions(fs::Permissions::from_mode(0o700)).tempdir_in("/tmp")?;
        let path = directory.path().canonicalize()?;
        let identity = fs::symlink_metadata(&path)?;
        let _ = directory.keep();
        Ok(Self(Some(PrivateRepairRoot {
            path, device: identity.dev(), inode: identity.ino(),
            bun: bun.to_owned(), installation: installation.to_owned(),
        })))
    }

    fn root(&self) -> &Path {
        &self.0.as_ref().expect("a staged repair profile has a root").path
    }

    async fn close(&mut self) -> Result<()> {
        if let Some(root) = &self.0 {
            root.retire().await?;
            self.0.take();
        }
        Ok(())
    }
}

impl Drop for PrivateRepairProfile {
    fn drop(&mut self) {
        let Some(root) = self.0.take() else { return; };
        // Cancellation drops the native child owner first. Erase the exact
        // settings tree even if a detached runtime still needs retirement.
        if root.erase_settings().is_err() {
            eprintln!("Could not remove the private OMP repair settings snapshot");
        }
        if !root.path.join("daemon").exists() {
            if root.recheck().is_err() || remove_private_tree(&root.path).is_err() {
                eprintln!("Could not remove the private OMP repair runtime after cancellation");
            }
        } else if let Ok(handle) = tokio::runtime::Handle::try_current() {
            handle.spawn(async move {
                if root.retire().await.is_err() {
                    eprintln!("Could not verify the private OMP repair runtime was retired after cancellation");
                }
            });
        } else {
            eprintln!("Could not verify the private OMP repair runtime was retired after cancellation");
        }
    }
}

impl PrivateRepairRoot {
    fn recheck(&self) -> Result<()> {
        let current = fs::symlink_metadata(&self.path)?;
        ensure!(current.is_dir() && current.dev() == self.device && current.ino() == self.inode
            && current.uid() == getuid().as_raw() && current.mode() & 0o077 == 0,
            "The private OMP repair directory changed identity");
        Ok(())
    }

    fn erase_settings(&self) -> Result<()> {
        self.recheck()?;
        remove_private_tree(&self.path.join("settings")).context("Could not remove the private OMP repair settings snapshot")
    }

    async fn retire(&self) -> Result<()> {
        self.erase_settings()?;
        let daemon = self.path.join("daemon");
        match fs::symlink_metadata(&daemon) {
            Ok(info) => {
                ensure!(info.is_dir() && info.dev() == self.device && info.uid() == getuid().as_raw()
                    && info.mode() & 0o077 == 0, "The private OMP repair daemon directory changed identity");
                self.retire_daemon(&daemon).await?;
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error).context("Could not inspect the private OMP repair daemon directory"),
        }
        self.recheck()?;
        remove_private_tree(&self.path).context("Could not remove the retired private OMP repair runtime")
    }

    async fn retire_daemon(&self, daemon: &Path) -> Result<()> {
        let mut command = Command::new(&self.bun);
        command.current_dir(&self.path).env_clear()
            .env("HOME", &self.path).env("XDG_CONFIG_HOME", &self.path)
            .env("PI_NATIVES_DIR", self.path.join("natives"))
            .env("OMP_DAEMON_DIR", daemon).env("OMP_DAEMON_TCP", " ").env("TMPDIR", &self.path)
            .args(["--no-env-file", "--no-install", "--config=./yaml-parser.toml", "-e",
                include_str!("../../../src/omp/repair-daemon-close.ts")]);
        let input = serde_json::to_vec(&self.installation)?;
        let result = capture(command, Some(&input), DAEMON_CLOSE_TIMEOUT).await
            .context("Could not verify the private stock OMP daemon exited")?;
        ensure!(result == b"private-daemon-retired\n", "Could not verify the private stock OMP daemon exited");
        Ok(())
    }
}

fn remove_private_tree(path: &Path) -> std::io::Result<()> {
    fs::remove_dir_all(path).or_else(|error| {
        if error.kind() == std::io::ErrorKind::NotFound { Ok(()) } else { Err(error) }
    })
}

async fn setup_owner_profile(
    bun: &Path, installation: &Path, private: &Path, workspace: &Path, args: &[String],
    environment: &std::collections::BTreeMap<std::ffi::OsString, std::ffi::OsString>,
) -> Result<PrivateProfileLaunch> {
    let mut selectors = serde_json::Map::new();
    for name in ["OMP_PROFILE", "PI_PROFILE", "PI_CONFIG_DIR", "PI_CODING_AGENT_DIR", "PI_CONFIG_FILES",
        "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME", "OMP_AUTH_BROKER_ACCOUNT_POOL_FILE",
        "OMP_AUTH_BROKER_SNAPSHOT_CACHE"] {
        if let Some(value) = environment.get(OsStr::new(name)) {
            selectors.insert(name.to_owned(), json!(value.to_str().ok_or(UnsafeOwnerProfileConfig)?));
        }
    }
    let input = serde_json::to_vec(&json!({
        "installation": installation, "workspace": workspace, "selectors": selectors, "limit": MAX_PROJECT_CONFIG,
        "profile": args.iter().rev().find_map(|arg| arg.strip_prefix("--profile=")),
        "files": args.iter().filter_map(|arg| arg.strip_prefix("--config=")).collect::<Vec<_>>(),
    })).map_err(|_| UnsafeOwnerProfileConfig)?;
    fs::write(private.join("yaml-parser.toml"), "").map_err(|_| UnsafeOwnerProfileConfig)?;
    let mut command = Command::new(bun);
    command.current_dir(private).env_clear().env("XDG_CONFIG_HOME", private);
    // Bun caches os.homedir() at bootstrap. Pass only the owner's HOME there;
    // an isolated XDG config root and explicit empty bunfig prevent preloads.
    if let Some(home) = environment.get(OsStr::new("HOME")) {
        command.env("HOME", home);
    }
    command.args(["--no-env-file", "--no-install", "--config=./yaml-parser.toml", "-e",
            include_str!("../../../src/omp/repair-profile-preflight.ts")]);
    let output = capture(command, Some(&input), OPEN_TIMEOUT).await.map_err(|_| UnsafeOwnerProfileConfig)?;
    if output == b"owner-settings-migration-required\n" {
        return Err(OwnerProfileNeedsMigration.into());
    }
    serde_json::from_slice(&output).map_err(|_| UnsafeOwnerProfileConfig.into())
}

async fn preflight_project_config(bun: &Path, directory: &Path, cwd: &Path) -> Result<()> {
    let path = cwd.join(".omp/config.yml");
    match fs::symlink_metadata(&path) {
        Ok(entry) if entry.is_file() && entry.len() <= MAX_PROJECT_CONFIG => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        _ => return Err(UnsafeProjectConfig.into()),
    }
    let file = OpenOptions::new().read(true)
        .custom_flags(nix::libc::O_NOFOLLOW | nix::libc::O_NONBLOCK)
        .open(&path).map_err(|_| UnsafeProjectConfig)?;
    ensure!(file.metadata().is_ok_and(|entry| entry.is_file()), UnsafeProjectConfig);
    let mut input = Vec::new();
    file.take(MAX_PROJECT_CONFIG + 1).read_to_end(&mut input).map_err(|_| UnsafeProjectConfig)?;
    ensure!(input.len() as u64 <= MAX_PROJECT_CONFIG, UnsafeProjectConfig);

    // OMP's persistent settings loader quarantines invalid project YAML before
    // it applies the repair overlay. Use its Bun YAML grammar and root shape
    // without invoking that loader. Pass only bytes, never a workspace path.
    // The bootstrap sees neither project nor owner Bun config/preloads.
    fs::write(directory.join("yaml-parser.toml"), "").map_err(|_| UnsafeProjectConfig)?;
    let mut command = Command::new(bun);
    command.current_dir(directory).env_clear()
        .env("HOME", directory).env("XDG_CONFIG_HOME", directory)
        .args(["--no-env-file", "--no-install", "--config=./yaml-parser.toml"])
        .args(["-e", r#"
            const value = Bun.YAML.parse(Buffer.from(await Bun.stdin.arrayBuffer()).toString("utf8"));
            if (value != null && (typeof value !== "object" || Array.isArray(value))) process.exit(1);
            process.stdout.write("valid\n");
        "#]);
    let output = capture(command, Some(&input), IO_TIMEOUT).await.map_err(|_| UnsafeProjectConfig)?;
    ensure!(output == b"valid\n", UnsafeProjectConfig);
    Ok(())
}

fn isolate_launch(command: &mut Command, directory: &Path, cwd: &Path) -> Result<()> {
    let overlay = directory.join("startup.yml");
    // Appended after owner overlays. Keep provider selection untouched:
    // disabledProviders would replace the profile's model provider policy too.
    // Public exact-extension/MCP selectors limit executable discovery separately.
    fs::write(&overlay, serde_json::to_vec(&json!({
        "mcp": {"enableProjectConfig":false, "shared":false},
        "marketplace": {"autoUpdate":"off"},
        "memory": {"backend":"off"},
        "autolearn": {"enabled":false},
        "advisor": {"enabled":false},
        "plan": {"defaultOnStartup":false},
        "git": {"childRepoDiscovery":false},
        "dev": {"autoqa":false},
        "telemetry": {"otlpExportEnabled":false},
    }))?)?;
    let guard = directory.join("repair-inspection.ts");
    fs::write(&guard, INSPECTION_GUARD)?;
    // Gateway owns the diagnosed workspace; stock never opens it as a project.
    command.current_dir(cwd)
        .args(ISOLATION_FLAGS)
        .args(["--system-prompt=", "--append-system-prompt="])
        .arg("--cwd").arg(cwd)
        .arg("--config").arg(overlay)
        .arg("--trusted-extension").arg(guard)
        .arg("--tools").arg(REPAIR_TOOLS)
        // An empty list is not an allowlist in stock. A fresh unshared name
        // excludes ambient servers even outside the project discovery layer.
        .arg(format!("--only-mcp=repair-disabled-{}", Uuid::new_v4()))
        .env("OMP_SA_REPAIR_GATE", directory.join(".inspection"))
        .env("OMP_SA_REPAIR_CWD", cwd)
        // Keep the unique stock daemon available for authenticated retirement
        // throughout a bounded repair workflow; idle time is not exit evidence.
        .env("OMP_DAEMON_IDLE_EXIT_GRACE_MS", "660000")
        .env("OMP_AUTO_QA", "0").env("PI_AUTO_QA", "0")
        // Prevent ordinary startup Git reads from running project hooks or an
        // external filesystem monitor. Do not change the parent's Git config.
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_CONFIG_COUNT", "2")
        .env("GIT_CONFIG_KEY_0", "core.fsmonitor").env("GIT_CONFIG_VALUE_0", "false")
        .env("GIT_CONFIG_KEY_1", "core.hooksPath").env("GIT_CONFIG_VALUE_1", "/dev/null");
    Ok(())
}

fn inspection_armed(gate: &Path, cwd: &Path, state: &Value) -> bool {
    let Some(cwd) = cwd.to_str() else { return false; };
    fs::read_to_string(gate).is_ok_and(|text| text == format!("inspection\n{cwd}\n"))
        && state["dumpTools"].as_array().is_some_and(|tools| {
            tools.len() == 2 && REPAIR_TOOLS.split(',').all(|name| tools.iter().any(|tool| tool["name"] == name))
        })
}

fn selectors(args: &[String], default_model: Option<&str>) -> Result<Vec<String>> {
    let mut arguments = Vec::new();
    let mut args = args.iter();
    let mut explicit_model = false;
    let mut approval_mode = "always-ask-cached";
    while let Some(arg) = args.next() {
        if ISOLATION_FLAGS.contains(&arg.as_str()) || arg == "--allow-home" {
            // These limits are already enforced for this run.
            continue;
        }
        if arg == "--offline" {
            arguments.push(arg.to_owned());
            continue;
        }
        let (flag, value) = if let Some(pair) = arg.split_once('=') {
            pair
        } else {
            (arg.as_str(), args.next().map(String::as_str).context(UNSAFE_COMMAND)?)
        };
        if flag == "--approval-mode" {
            ensure!(matches!(value, "always-ask" | "always-ask-cached"), UNSAFE_COMMAND);
            approval_mode = value;
            continue;
        }
        ensure!(
            matches!(flag, "--model" | "--models" | "--provider" | "--profile" | "--preset"
                | "--config" | "--thinking" | "--service-tier" | "--smol" | "--slow" | "--plan"),
            UNSAFE_COMMAND
        );
        ensure!(!value.trim().is_empty() && !value.starts_with('-') && !value.chars().any(char::is_control), UNSAFE_COMMAND);
        explicit_model |= matches!(flag, "--model" | "--preset");
        arguments.push(format!("{flag}={value}"));
    }
    if let Some(model) = default_model.filter(|_| !explicit_model) {
        ensure!(!model.trim().is_empty() && !model.starts_with('-') && !model.chars().any(char::is_control), UNSAFE_COMMAND);
        arguments.push(format!("--model={model}"));
    }
    arguments.push(format!("--approval-mode={approval_mode}"));
    Ok(arguments)
}

impl RepairSession {
    #[cfg(test)]
    pub(crate) fn process_id(&self) -> Option<u32> {
        self.child.child.id()
    }

    pub(crate) fn diagnosis_prompt(&self, snapshot: &Value) -> String {
        // Do not turn a path containing an @ token into a stock file reference.
        let coordinates = self.target.to_string().replace('@', r"\u0040");
        format!("Diagnosis phase. Follow the packaged repair skill for the owner's /repair request; do not change anything.\n\n{REPAIR_SKILL}\n\nInstance coordinates and host-observed action (JSON data):\n{coordinates}\nLive Gateway observation (null means unknown): {snapshot}")
    }

    pub(crate) fn diagnosis_report(&mut self, text: &str) -> Option<(bool, &'static str, String)> {
        if self.phase != RepairPhase::Diagnosing || self.turn.is_some() { return None; }
        let (status, body) = text.split_once('\n')?;
        let body = body.trim();
        if body.is_empty() || !safe_text(body, &self.secrets) { return None; }
        let body = messenger_text(&body.chars().take(900).collect::<String>());
        match status {
            "HEALTHY" => Some((false, "정상", format!("OMP 진단 (Gateway 복구 검증 아님):\n{body}"))),
            "BLOCKED" => Some((false, "중단", format!("OMP 진단:\n{body}"))),
            status if status == "REPAIR" || status.starts_with("REPAIR ") => {
                if let Some(action) = self.action.as_ref().filter(|action| status.strip_prefix("REPAIR ") == Some(action.id())) {
                    self.phase = RepairPhase::Reported;
                    let binding = messenger_text(&action.binding().to_string());
                    Some((true, "복구 필요", format!("Gateway가 이 인스턴스의 비공개 로그 디렉터리 누락을 확인했습니다. 기존 개체를 덮어쓰지 않고 디렉터리만 만들고 검증합니다. HEAD나 이전 작업은 건드리지 않습니다.\n\nGateway 진단 및 작업 범위: {binding}")))
                } else {
                    Some((false, "중단", "Gateway가 이 인스턴스에서 확인한 작업과 일치하지 않아 복구하지 않았습니다.".into()))
                }
            }
            _ => None,
        }
    }

    pub(crate) async fn recover(&mut self) -> Result<()> {
        ensure!(self.phase == RepairPhase::Reported, "No delivered repair binding");
        let action = self.action.as_ref().context("No bound repair action")?;
        let prompt = format!("Recovery phase: {}\n{RECOVERY_PROMPT}", action.id());
        self.prompt(&prompt).await?;
        self.phase = RepairPhase::Recovering;
        Ok(())
    }

    pub(crate) fn finish_recovery(&mut self) -> String {
        let phase = std::mem::replace(&mut self.phase, RepairPhase::Closed);
        let action = self.action.take();
        if phase == RepairPhase::Settled && let (Some(action), Some(staging)) = (&action, &self.staging) {
            return messenger_text(&action.report(staging));
        }
        let mut report = "확인되지 않음: 승인된 복구 도구 실행이 확인되지 않아 Gateway는 변경하지 않았습니다.".to_owned();
        if let Some(action) = action {
            report.push_str("\n\nGateway action binding: ");
            report.push_str(&messenger_text(&action.binding().to_string()));
        }
        report
    }

    #[cfg(test)]
    pub(crate) async fn start_fixture(command: Command, directory: &Path) -> Result<Self> {
        Self::start(command, directory, Vec::new(), Value::Null).await.map(|(session, _)| session)
    }

    #[cfg(test)]
    async fn start(command: Command, directory: &Path, secrets: Vec<String>, target: Value) -> Result<(Self, Value)> {
        Self::start_owned(command, directory, secrets, target, None).await
    }

    async fn start_owned(mut command: Command, directory: &Path, secrets: Vec<String>, target: Value,
        private_profile: Option<PrivateRepairProfile>) -> Result<(Self, Value)> {
        // An explicit empty, private session directory bypasses stock auto-resume.
        // Never pass a supplied session ID or --session/--resume path.
        command.args(["--mode", "acp", "--session-dir"]).arg(directory)
            .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null())
            .process_group(0).kill_on_drop(true);
        let mut child = OwnedChild { child: command.spawn().map_err(|_| anyhow!(UNAVAILABLE))?, signalled: false };
        let input = child.child.stdin.take().context(UNAVAILABLE)?;
        let output = child.child.stdout.take().context(UNAVAILABLE)?;
        let (sender, frames) = mpsc::channel(16);
        let reader = tokio::spawn(async move {
            if read_frames(output, &sender).await.is_err() {
                let _ = sender.send(Err(anyhow!(DISCONNECTED))).await;
            }
        });
        let mut session = Self {
            child, input: Some(input), reader, frames, turn: None, pending: HashMap::new(), secrets,
            target, buffered: VecDeque::new(), action: None, staging: None, private_profile,
            phase: RepairPhase::Diagnosing,
        };
        let state = timeout(OPEN_TIMEOUT, session.ready(directory)).await
            .map_err(|_| anyhow!(UNAVAILABLE)).and_then(|state| state);
        match state {
            Ok(state) => Ok((session, state)),
            Err(error) => Err(session.fail_start(error).await),
        }
    }

    async fn fail_start(mut self, cause: anyhow::Error) -> anyhow::Error {
        if self.close().await.is_ok() { cause } else { UnreapedRepair(Mutex::new(self)).into() }
    }

    async fn ready(&mut self, directory: &Path) -> Result<Value> {
        self.send(json!({"type":"get_state", "id":"repair-ready"})).await?;
        while let Some(frame) = self.frames.recv().await {
            let frame = frame.map_err(|_| anyhow!(UNAVAILABLE))?.value;
            if frame["type"] == "response" && frame["id"] == "repair-ready" {
                ensure!(frame["command"] == "get_state" && frame["success"] == true, UNAVAILABLE);
                let state = &frame["data"];
                let file = Path::new(state["sessionFile"].as_str().context(UNAVAILABLE)?);
                ensure!(
                    file.parent() == Some(directory) && file.extension() == Some(OsStr::new("jsonl"))
                        && state["sessionId"].as_str().is_some_and(|id| Uuid::parse_str(id).is_ok())
                        && state["messageCount"] == 0 && state["isSettled"] == true,
                    UNAVAILABLE
                );
                return Ok(frame["data"].clone());
            }
            // Startup is open-only. If an extension tries to begin an interaction
            // before the session is ready, never satisfy it or leave it parked.
            if frame["type"] == "extension_ui_request" && !passive_ui(&frame) || frame["type"] == "repair_error" {
                bail!(UNAVAILABLE);
            }
        }
        bail!(UNAVAILABLE)
    }

    pub(crate) async fn prompt(&mut self, text: &str) -> Result<()> {
        ensure!(self.input.is_some(), DISCONNECTED);
        ensure!(self.turn.is_none() && self.pending.is_empty(), "The repair session is still working or waiting for an answer.");
        // This route admits chat, not RPC control commands or shell shortcuts.
        let text = text.trim_matches(|ch: char| ch.is_whitespace() || ch == '\u{feff}');
        ensure!(!text.is_empty() && text.len() <= MAX_INPUT && !text.starts_with(['/', '!']),
            "Send a text request, not a native command or shell shortcut.");
        let id = Uuid::new_v4().to_string();
        self.send(json!({"type":"prompt", "id":id, "message":text})).await?;
        self.turn = Some(id);
        Ok(())
    }

    pub(crate) async fn answer(&mut self, ticket: &str, value: &str) -> Result<()> {
        ensure!(self.input.is_some(), DISCONNECTED);
        ensure!(self.pending.contains_key(ticket), "This repair ticket is unknown, expired, or already answered.");
        // Route validation and ticket delivery can both await network I/O.
        // A native cancellation queued during either wait revokes the ticket
        // before any write to the child. Preserve unrelated frame order.
        if self.buffered.iter().any(|frame| approval_cancelled(&frame.value, &self.pending)) {
            self.refuse_ui();
            bail!(DIALOG_CANCELLED);
        }
        loop {
            match self.frames.try_recv() {
                Ok(Ok(frame)) if self.buffered.len() < 64 => {
                    if approval_cancelled(&frame.value, &self.pending) {
                        self.refuse_ui();
                        bail!(DIALOG_CANCELLED);
                    }
                    self.buffered.push_back(frame);
                }
                Err(mpsc::error::TryRecvError::Empty) => break,
                _ => {
                    self.refuse_ui();
                    bail!(DISCONNECTED);
                }
            }
        }
        let dialog = self.pending.get(ticket).filter(|dialog| dialog.expires > Instant::now())
            .context("This repair ticket is unknown, expired, or already answered.")?;
        let number = value.trim().parse::<usize>().ok().and_then(|n| n.checked_sub(1));
        let choice = number.and_then(|n| dialog.options.get(n)).context("Choose an exact option number shown on the repair ticket.")?;
        ensure!(one_call_choice(choice), "Only approval for this exact call or denial is supported here.");
        let response = json!({"type":"extension_ui_response", "id":dialog.id, "value":choice});
        if self.phase == RepairPhase::Recovering && choice == "Deny" {
            self.phase = RepairPhase::Declined;
        }
        // Consume before attempting delivery: a broken pipe cannot establish
        // whether stock received an answer. Do not retry or recycle a ticket.
        self.pending.remove(ticket);
        self.send(response).await
    }

    pub(crate) fn connected(&self) -> bool { self.input.is_some() }

    pub(crate) fn dialog_deadline(&self) -> Option<Instant> {
        self.pending.values().map(|dialog| dialog.expires).min()
    }

    pub(crate) async fn next(&mut self) -> Result<RepairEvent> {
        // recv is cancellation-safe. Each consumed frame is committed to session
        // state or returned synchronously before the next await.
        while self.input.is_some() {
            let frame = if let Some(frame) = self.buffered.pop_front() {
                Some(Ok(frame))
            } else if let Some(expires) = self.dialog_deadline() {
                match timeout_at(expires, self.frames.recv()).await {
                    Ok(frame) if Instant::now() < expires => frame,
                    _ => return Ok(RepairEvent::Failed(DIALOG_TIMEOUT)),
                }
            } else {
                self.frames.recv().await
            };
            let Some(frame) = frame else { break };
            let Frame { value: frame, received } = frame?;
            match frame["type"].as_str() {
                Some("extension_ui_request") => {
                    if let Some(event) = self.dialog(&frame, received) { return Ok(event); }
                }
                Some("repair_error") => {
                    return Ok(self.refuse_ui());
                }
                Some("repair_result") if self.turn.as_ref().is_some_and(|id| frame["id"] == *id) => {
                    return Ok(self.finish(&frame));
                }
                _ => (),
            }
        }
        Ok(RepairEvent::Ended)
    }

    pub(crate) async fn close(&mut self) -> Result<()> {
        self.input.take();
        self.pending.clear();
        self.buffered.clear();
        self.turn.take();
        if let Err(error) = self.close_group().await {
            // Retain process authority for a later exact close, but do not
            // retain copied owner settings while that ownership is held.
            if let Some(root) = self.private_profile.as_ref().and_then(|profile| profile.0.as_ref())
                && root.erase_settings().is_err()
            {
                eprintln!("Could not remove the private OMP repair settings snapshot");
            }
            return Err(error);
        }
        self.close_private_profile().await
    }

    async fn close_group(&mut self) -> Result<()> {
        let Some(group_id) = self.child.group().context(DISCONNECTED)? else {
            ensure!(self.child.signalled, DISCONNECTED);
            return Ok(());
        };
        // EOF is stock's normal close: it fails pending dialogs and flushes its
        // native journal. Drain stdout so that flush cannot block on our reader.
        let drained = timeout(IO_TIMEOUT, async {
            while let Some(frame) = self.frames.recv().await {
                if frame.is_err() { return false; }
            }
            true
        }).await.unwrap_or(false);
        // First signal the group while its unreaped leader pins its identity.
        // This also stops descendants which held the leased stdout past EOF.
        let group = self.child.stop();
        let status = timeout(IO_TIMEOUT, self.child.child.wait()).await
            .context(DISCONNECTED)?.context(DISCONNECTED)?;
        self.reader.abort();
        match group {
            Ok(()) => Ok(()),
            // Darwin may report EPERM for an unreaped zombie when there are no
            // live group members to signal. Require both a drained native EOF
            // and this exact child's clean reaped status, then verify absence.
            // Signal zero cannot kill a group that has recycled this ID.
            Err(Errno::EPERM) if cfg!(target_os = "macos") && drained && status.success()
                && matches!(killpg(group_id, None), Err(Errno::ESRCH)) => {
                self.child.signalled = true;
                Ok(())
            }
            Err(error) => Err(error).context(DISCONNECTED),
        }
    }

    async fn close_private_profile(&mut self) -> Result<()> {
        if let Some(profile) = &mut self.private_profile {
            profile.close().await?;
            self.private_profile.take();
        }
        Ok(())
    }

    async fn send(&mut self, frame: Value) -> Result<()> {
        let mut bytes = serde_json::to_vec(&frame)?;
        bytes.push(b'\n');
        let input = self.input.as_mut().context(DISCONNECTED)?;
        if timeout(IO_TIMEOUT, input.write_all(&bytes)).await.is_ok_and(|result| result.is_ok()) {
            return Ok(());
        }
        // A short or timed-out write can leave a partial JSON line in stdin.
        // Retire the connection rather than allowing another frame to follow it.
        self.input.take();
        let _ = self.child.stop();
        bail!(DISCONNECTED)
    }

    fn finish(&mut self, frame: &Value) -> RepairEvent {
        self.turn.take();
        let answered = self.pending.is_empty();
        self.pending.clear();
        if frame["completed"] == true && answered && let Some(text) = assistant_text(&frame["message"], &self.secrets) {
            // The SDK returns an action only after the native tool approval, run
            // settlement, and journal flush. Prose cannot authorize a correction.
            if self.phase == RepairPhase::Recovering && self.action.as_ref().is_some_and(|action|
                frame["repairActionId"] == action.id()) { self.phase = RepairPhase::Settled; }
            return RepairEvent::Completed(text);
        }
        RepairEvent::Failed(INCOMPLETE)
    }

    fn dialog(&mut self, frame: &Value, received: Instant) -> Option<RepairEvent> {
        if passive_ui(frame) { return None; }
        if frame["method"] == "cancel" {
            if self.pending.values().any(|dialog| frame["targetId"] == dialog.id) {
                self.pending.clear();
                return Some(RepairEvent::Failed(DIALOG_CANCELLED));
            }
            return None; // No outstanding question (e.g. already answered).
        }
        let (tool, expected) = match self.phase {
            RepairPhase::Diagnosing => ("repair_read", &self.target["operationsGuide"]),
            RepairPhase::Recovering => ("repair_apply", &self.target["repairAction"]["target"]),
            _ => return Some(self.refuse_ui()),
        };
        // The preview has to name the exact bound target before we can ask.
        let line = format!("Path: {expected}");
        if self.turn.is_none() || !expected.is_string()
            || !frame["title"].as_str().is_some_and(|title| title.lines().any(|actual| actual == line)) {
            return Some(self.refuse_ui());
        }
        let Some((options, description)) = describe_dialog(frame, tool, &self.secrets) else { return Some(self.refuse_ui()); };
        let Some(id) = frame["id"].as_str().filter(|id| !id.is_empty()) else { return Some(self.refuse_ui()); };
        let limit = frame["timeout"].as_u64().map(Duration::from_millis).unwrap_or(LOCAL_DIALOG_TIMEOUT);
        let expires = received + limit.min(LOCAL_DIALOG_TIMEOUT);
        if expires <= Instant::now() { return Some(RepairEvent::Failed(DIALOG_TIMEOUT)); }
        if self.pending.values().any(|dialog| dialog.id == id) { return None; }
        let ticket = Uuid::new_v4().to_string();
        self.pending.insert(ticket.clone(), Dialog { id: id.into(), expires, options });
        Some(RepairEvent::Question(format!(
            "Reply with `/repair answer {ticket} <value>` (Slack: `!repair answer {ticket} <value>`). One answer only; expires in at most {} seconds.\n\n{description}",
            expires.saturating_duration_since(Instant::now()).as_secs().max(1),
        )))
    }

    fn refuse_ui(&mut self) -> RepairEvent {
        self.input.take();
        self.pending.clear();
        let _ = self.child.stop();
        RepairEvent::Failed(UNSUPPORTED_UI)
    }
}

impl Drop for RepairSession {
    fn drop(&mut self) { self.reader.abort(); }
}

struct OwnedChild {
    child: Child,
    signalled: bool,
}

impl OwnedChild {
    fn group(&self) -> nix::Result<Option<Pid>> {
        self.child.id().map(|pid| i32::try_from(pid).map(Pid::from_raw).map_err(|_| Errno::EINVAL)).transpose()
    }

    fn stop(&mut self) -> nix::Result<()> {
        if !self.signalled && let Some(group) = self.group()? {
            match killpg(group, Signal::SIGKILL) {
                Ok(()) | Err(Errno::ESRCH) => self.signalled = true,
                Err(error) => return Err(error),
            }
        }
        Ok(())
    }
}

impl Drop for OwnedChild {
    fn drop(&mut self) { let _ = self.stop(); }
}

async fn read_frames(stdout: impl AsyncRead + Unpin, sender: &mpsc::Sender<Result<Frame>>) -> Result<()> {
    let mut output = BufReader::new(stdout);
    while !output.fill_buf().await?.is_empty() {
        let value = rpc_wire::frame(&mut output).await?;
        let kind = value["type"].as_str().context(DISCONNECTED)?;
        if matches!(kind, "response" | "repair_result" | "repair_error" | "extension_ui_request")
            && sender.send(Ok(Frame { value, received: Instant::now() })).await.is_err()
        {
            return Ok(());
        }
    }
    Ok(())
}

fn passive_ui(frame: &Value) -> bool {
    matches!(frame["method"].as_str(), Some("notify" | "setStatus" | "setWidget" | "setTitle" | "set_editor_text"))
}

fn one_call_choice(choice: &str) -> bool {
    matches!(choice, "Approve" | "Approve Once" | "Deny")
}

fn approval_cancelled(frame: &Value, pending: &HashMap<String, Dialog>) -> bool {
    frame["type"] == "extension_ui_request" && frame["method"] == "cancel"
        && pending.values().any(|dialog| frame["targetId"] == dialog.id)
}

fn safe_text(text: &str, secrets: &[String]) -> bool {
    !text.contains("elided for RPC frame]")
        && !text.chars().any(|ch| ch.is_control() && !matches!(ch, '\n' | '\t'))
        && !text.contains(['\u{202a}', '\u{202b}', '\u{202c}', '\u{202d}', '\u{202e}', '\u{2066}', '\u{2067}', '\u{2068}', '\u{2069}'])
        && !secrets.iter().any(|secret| text.contains(secret))
}

fn messenger_text(text: &str) -> String {
    text.replace('@', "@\u{200b}").replace("<!", "‹!").replace("<#", "‹#")
}

fn describe_dialog(frame: &Value, tool: &str, secrets: &[String]) -> Option<(Vec<String>, String)> {
    if frame.get("rpcFrameElidedKeys").is_some() || frame["method"] != "select" || frame["selectionMarker"] == "checkbox" {
        return None;
    }
    let title = frame["title"].as_str()?;
    if title.lines().next()? != format!("Allow tool: {tool}") { return None; }
    let options: Vec<String> = frame["options"].as_array()?.iter()
        .map(|choice| choice.as_str().map(ToOwned::to_owned)).collect::<Option<_>>()?;
    // Stock can offer directory + file grants for this session and across
    // sessions, plus once/session/deny. Only once and deny are actionable.
    if options.len() < 2 || options.len() > 7 || options.last()? != "Deny"
        || options.iter().filter(|choice| matches!(choice.as_str(), "Approve" | "Approve Once")).count() != 1 {
        return None;
    }
    let mut description = title.to_owned();
    let details = frame["optionDetails"].as_array();
    for (index, choice) in options.iter().enumerate() {
        description.push_str(&format!("\n{}. {choice}", index + 1));
        if let Some(detail) = details.and_then(|items| items.get(index)) {
            if !detail.is_object() || detail.get("rpcFrameElidedKeys").is_some() { return None; }
            if let Some(text) = detail["description"].as_str() { description.push_str(&format!(" — {text}")); }
        }
        if !one_call_choice(choice) { description.push_str(" (not available in repair)"); }
    }
    (description.chars().count() <= 1500 && safe_text(&description, secrets)).then(|| (options, messenger_text(&description)))
}

fn assistant_text(message: &Value, secrets: &[String]) -> Option<String> {
    if message["stopReason"] != "stop" { return None; }
    let blocks = message["content"].as_array()?;
    if blocks.iter().any(|block| block["type"] == "toolCall" || !block.is_object()) { return None; }
    let text = blocks.iter().filter_map(|block| {
        if block["type"] == "text" { block["text"].as_str() } else { None }
    }).collect::<Vec<_>>().join("\n");
    (!text.trim().is_empty() && safe_text(&text, secrets)).then_some(text)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::lifecycle::fs::private_directory;
    use nix::{sys::stat::Mode, unistd::mkfifo};
    use std::io::ErrorKind;

    const READY: &str = r#"
      dir="$1"
      log="$2"
      IFS= read -r frame || exit 1
      printf '%s\n' "$frame" >> "$log"
      printf '{"type":"response","id":"repair-ready","command":"get_state","success":true,"data":{"sessionFile":"%s/fresh.jsonl","sessionId":"01234567-89ab-4cde-8fab-0123456789ab","messageCount":0,"isSettled":true}}\n' "$dir"
    "#;

    fn shell(script: &str, directory: &Path, log: &Path) -> Command {
        let mut command = Command::new("/bin/sh");
        command.arg("-c").arg(script).arg("fixture").arg(directory).arg(log);
        command
    }

    fn fixture_state(state: &Path) -> Result<RepairRoot> {
        private_directory(state)?;
        private_directory(&state.join("sessions"))?;
        RepairRoot::capture(&state.canonicalize()?)
    }

    fn fresh_directory(state: &Path) -> Result<PathBuf> {
        Ok(fixture_state(state)?.new_session()?.path().to_owned())
    }

    #[tokio::test]
    async fn close_and_drop_stop_owned_descendants_after_leader_exit() -> Result<()> {
        for mode in ["close", "drop"] {
            let root = tempfile::tempdir()?;
            let directory = fresh_directory(root.path())?;
            let fifo = root.path().join("probe");
            mkfifo(&fifo, Mode::S_IRUSR | Mode::S_IWUSR)?;
            let mut fifo_input = OpenOptions::new().read(true).custom_flags(nix::libc::O_NONBLOCK).open(&fifo)?;
            let script = format!("{READY}{}", r#"
              IFS= read -r frame || exit 1
              (
                exec 3>"$3"
                # Even if the descendant gives us EOF, the group is not gone.
                if [ "$4" = close ]; then exec >/dev/null; fi
                printf x >&3
                exec /bin/sleep 20
              ) &
              exit 0
            "#);
            let mut command = shell(&script, &directory, &root.path().join("wire"));
            command.arg(fifo).arg(mode);
            let (mut session, _) = RepairSession::start(command, &directory, Vec::new(), Value::Null).await?;
            session.prompt("Use the fixture connection").await?;
            timeout(Duration::from_secs(2), async {
                while !matches!(fifo_input.read(&mut [0]), Ok(1)) {
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
            }).await?;
            assert!(fifo_input.read(&mut [0]).is_err_and(|error| error.kind() == ErrorKind::WouldBlock));
            if mode == "close" { session.close().await?; }
            drop(session);
            timeout(Duration::from_secs(2), async {
                while !matches!(fifo_input.read(&mut [0]), Ok(0)) {
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
            }).await?;
        }
        Ok(())
    }

    #[tokio::test]
    async fn startup_rejects_old_busy_or_unbound_native_journals() -> Result<()> {
        let root = tempfile::tempdir()?;
        let directory = fresh_directory(root.path())?;
        for (before, after) in [("%s/fresh.jsonl", "%s/../other.jsonl"), ("\"messageCount\":0", "\"messageCount\":1"),
            ("\"isSettled\":true", "\"isSettled\":false"), ("01234567-89ab-4cde-8fab-0123456789ab", "not-a-native-id")] {
            let script = format!("{} /bin/cat >/dev/null", READY.replace(before, after));
            let command = shell(&script, &directory, &root.path().join("wire"));
            assert!(RepairSession::start(command, &directory, Vec::new(), Value::Null).await.is_err(),
                "admitted native startup state with {after}");
        }
        Ok(())
    }

}
