//! A messenger transport for a private, ordinary stock OMP session.

use anyhow::{Context, Result, anyhow, bail, ensure};
use nix::{
    errno::Errno,
    sys::signal::{Signal, killpg},
    unistd::{AccessFlags, Pid, access, getuid},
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
const UNSAFE_COMMAND: &str = "Repair requires a stock OMP executable, owner model and settings selectors, and no weakening of approvals.";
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
    turn: Option<Turn>,
    pending: HashMap<String, Dialog>,
    secrets: Vec<String>,
    target: Value,
    action: Option<RepairAction>,
    staging: Option<RepairRoot>,
    private_profile: Option<PrivateRepairProfile>,
    phase: RepairPhase,
}

#[derive(Clone, Copy, Eq, PartialEq)]
enum RepairPhase { Diagnosing, Reported, Recovering, Declined, Requested, Settled, Closed }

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

struct Turn {
    id: String,
    final_text: Option<String>,
    completed: Option<bool>,
}

struct Dialog {
    id: String,
    expires: Instant,
    options: Vec<String>,
}

pub(crate) async fn open(config: &LifecycleConfig, root: Option<&RepairRoot>) -> Result<RepairSession> {
    let (program, args) = config.command.split_first().context(UNSAFE_COMMAND)?;
    let args = selectors(args, config.model.as_deref())?;
    let program = executable(program)?;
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
    let mut command = Command::new(program);
    command.args(args.iter().filter(|arg| !arg.starts_with("--config=")))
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

fn executable(path: &str) -> Result<PathBuf> {
    let path = Path::new(path);
    let path = if path.is_absolute() {
        path.to_path_buf()
    } else {
        ensure!(path.file_name() == Some(path.as_os_str()), UNSAFE_COMMAND);
        let search = std::env::var_os("PATH").context(UNSAFE_COMMAND)?;
        std::env::split_paths(&search)
            .filter(|directory| directory.is_absolute() && !in_node_modules(directory))
            .map(|directory| directory.join(path))
            .find(|candidate| candidate.is_file() && access(candidate, AccessFlags::X_OK).is_ok())
            .context(UNSAFE_COMMAND)?
    };
    let path = path.canonicalize().map_err(|_| anyhow!(UNSAFE_COMMAND))?;
    ensure!(!in_node_modules(&path) && access(&path, AccessFlags::X_OK).is_ok(), UNSAFE_COMMAND);
    let mut file = OpenOptions::new().read(true).custom_flags(nix::libc::O_NONBLOCK)
        .open(&path).map_err(|_| anyhow!(UNSAFE_COMMAND))?;
    ensure!(file.metadata().is_ok_and(|info| info.is_file()), UNSAFE_COMMAND);
    let mut magic = [0; 4];
    file.read_exact(&mut magic).map_err(|_| anyhow!(UNSAFE_COMMAND))?;
    // Do not treat an SDK shim, shell script, or interpreter wrapper as stock OMP.
    #[cfg(target_os = "macos")]
    ensure!(matches!(magic, [0xcf, 0xfa, 0xed, 0xfe] | [0xca, 0xfe, 0xba, 0xbe] | [0xca, 0xfe, 0xba, 0xbf]), UNSAFE_COMMAND);
    #[cfg(target_os = "linux")]
    ensure!(magic == *b"\x7fELF", UNSAFE_COMMAND);
    Ok(path)
}

fn in_node_modules(path: &Path) -> bool {
    path.components().any(|part| part.as_os_str() == "node_modules")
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
        command.args(["--mode", "rpc-ui", "--session-dir"]).arg(directory)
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
            if frame["type"] == "extension_ui_request" && !passive_ui(&frame)
                || frame["type"] == "agent_start"
            {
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
        self.turn = Some(Turn { id, final_text: None, completed: None });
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
                Some("rpc_frame_error") if frame["originalType"] == "extension_ui_request" => {
                    return Ok(self.refuse_ui());
                }
                Some("agent_start") => {
                    if let Some(turn) = self.turn.as_mut() { turn.final_text = None; }
                }
                Some("message_end") if frame["message"]["role"] == "assistant" => {
                    if let Some(turn) = self.turn.as_mut() {
                        turn.final_text = assistant_text(&frame["message"], &self.secrets);
                    }
                }
                Some("tool_execution_end") if self.phase == RepairPhase::Recovering && self.turn.is_some() => {
                    // This frame comes from the native tool wrapper after its
                    // approval gate, not from assistant text or arguments.
                    if frame["toolName"] == "repair_apply" && frame["isError"] != true
                        && frame.get("rpcFrameElidedKeys").is_none()
                        && self.action.as_ref().is_some_and(|action|
                            frame["result"]["details"]["repairActionId"] == action.id()) {
                        self.phase = RepairPhase::Requested;
                    }
                }
                Some("response") if self.is_current(&frame) => {
                    if frame["command"] == "prompt" && (frame["success"] != true || frame["data"]["agentInvoked"] == false) {
                        return Ok(self.finish(false));
                    }
                }
                Some("prompt_result") if self.is_current(&frame) => {
                    let completed = frame["status"] == "completed" && frame["agentInvoked"] == true;
                    if frame["sessionSettled"] == true { return Ok(self.finish(completed)); }
                    self.turn.as_mut().unwrap().completed = Some(completed);
                }
                Some("session_settled") => {
                    if let Some(completed) = self.turn.as_ref().and_then(|turn| turn.completed) {
                        return Ok(self.finish(completed));
                    }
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

    fn is_current(&self, frame: &Value) -> bool {
        self.turn.as_ref().is_some_and(|turn| frame["id"] == turn.id)
    }

    fn finish(&mut self, completed: bool) -> RepairEvent {
        let turn = self.turn.take();
        let answered = self.pending.is_empty();
        self.pending.clear();
        if completed && answered && let Some(text) = turn.and_then(|turn| turn.final_text) {
            if self.phase == RepairPhase::Requested { self.phase = RepairPhase::Settled; }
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
        if (matches!(kind, "response" | "prompt_result" | "agent_start" | "message_end" | "session_settled"
            | "extension_ui_request" | "rpc_frame_error") || kind == "tool_execution_end" && value["toolName"] == "repair_apply")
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
    use std::{io::ErrorKind, os::unix::fs::symlink};
    use tokio::io::duplex;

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

    fn ticket(question: &str) -> &str {
        question.split_once("/repair answer ").unwrap().1.split_whitespace().next().unwrap()
    }

    async fn event(session: &mut RepairSession) -> Result<RepairEvent> {
        timeout(Duration::from_secs(3), session.next()).await?
    }

    #[tokio::test]
    async fn stock_transport_opens_only_and_awaits_owner_then_terminal_text() -> Result<()> {
        let root = tempfile::tempdir()?;
        let directory = fresh_directory(root.path())?;
        let capture = root.path().join("wire");
        let script = format!("{READY}{}", r#"
            IFS= read -r frame || exit 2
            printf '%s\n' "$frame" >> "$log"
            id=${frame#*'"id":"'}; id=${id%%'"'*}
            printf '{"type":"response","id":"%s","command":"prompt","success":true}\n' "$id"
            printf '%s\n' '{"type":"agent_start"}' \
              '{"type":"tool_execution_end","result":"private tool output"}' \
              '{"type":"message_end","message":{"role":"assistant","stopReason":"toolUse","content":[{"type":"text","text":"interim"}]}}' \
              '{"type":"extension_ui_request","method":"select","id":"native-one","title":"Allow tool: repair_read\nPath: \"/fixture/guide.md\"","options":["Approve","Approve repair_read for this session","Deny"]}'
            IFS= read -r frame || exit 3
            printf '%s\n' "$frame" >> "$log"
            printf '%s\n' '{"type":"extension_ui_request","method":"select","id":"native-two","title":"Allow tool: repair_read\nPath: \"/fixture/guide.md\"","options":["Approve","Deny"]}'
            IFS= read -r frame || exit 4
            printf '%s\n' "$frame" >> "$log"
            printf '{"type":"prompt_result","id":"%s","status":"completed","agentInvoked":true,"sessionSettled":false}\n' "$id"
            printf '%s\n' '{"type":"agent_start"}' \
              '{"type":"message_end","message":{"role":"assistant","stopReason":"stop","content":[{"type":"thinking","thinking":"not forwarded"},{"type":"text","text":"Final owner reply"}]}}' \
              '{"type":"session_settled"}'
            cat >> "$log"
        "#);
        let command = shell(&script, &directory, &capture);
        let (mut session, _) = RepairSession::start(command, &directory, Vec::new(), json!({"operationsGuide":"/fixture/guide.md"})).await?;
        let wire = || -> Result<Vec<Value>> {
            fs::read_to_string(&capture)?.lines().map(|line| Ok(serde_json::from_str(line)?)).collect()
        };
        assert_eq!(wire()?, vec![json!({"type":"get_state", "id":"repair-ready"})]);
        for shortcut in ["!uname", " /model other", "\u{feff}/resume"] {
            assert!(session.prompt(shortcut).await.is_err());
        }
        session.prompt("Investigate this fixture").await?;
        let RepairEvent::Question(first) = event(&mut session).await? else { panic!("missing native choice") };
        assert!(first.contains(r#"Path: "/fixture/guide.md""#));
        assert!(first.contains("1. Approve"));
        assert!(first.contains("2. Approve repair_read for this session (not available in repair)"));
        assert!(first.contains("3. Deny"));
        assert!(first.contains(&format!("!repair answer {}", ticket(&first))));
        assert!(session.prompt("Do not steer a busy turn").await.is_err());
        assert!(session.answer("unknown", "3").await.is_err());
        assert!(session.answer(ticket(&first), "2").await.is_err());
        assert!(session.answer(ticket(&first), "99").await.is_err());
        session.answer(ticket(&first), "3").await?;
        let RepairEvent::Question(second) = event(&mut session).await? else { panic!("missing native approval") };
        assert!(second.contains("Allow tool: repair_read"));
        assert_ne!(ticket(&first), ticket(&second));
        assert!(session.answer(ticket(&first), "2").await.is_err());
        assert!(session.answer(ticket(&second), "maybe").await.is_err());
        session.answer(ticket(&second), "1").await?;
        assert_eq!(event(&mut session).await?, RepairEvent::Completed("Final owner reply".into()));
        session.prompt("Another turn in the same session").await?;
        session.close().await?;
        assert_eq!(session.next().await?, RepairEvent::Ended);
        let wire = wire()?;
        assert_eq!(wire.len(), 5);
        assert_eq!(wire[1]["message"], "Investigate this fixture");
        assert_eq!(wire[2], json!({"type":"extension_ui_response","id":"native-one","value":"Deny"}));
        assert_eq!(wire[3], json!({"type":"extension_ui_response","id":"native-two","value":"Approve"}));
        assert_eq!(wire[4]["message"], "Another turn in the same session");
        Ok(())
    }

    #[tokio::test]
    async fn interrupted_receive_does_not_discard_partial_native_frame() -> Result<()> {
        let root = tempfile::tempdir()?;
        let directory = fresh_directory(root.path())?;
        let command = shell(&format!("{READY} /bin/cat >/dev/null"), &directory, &root.path().join("wire"));
        let (mut session, _) = RepairSession::start(command, &directory, Vec::new(), json!({"operationsGuide":"/fixture/guide.md"})).await?;
        session.prompt("Read the fixture guide").await?;
        let (mut input, stream) = duplex(128);
        let (sender, receiver) = mpsc::channel(1);
        session.reader.abort();
        session.reader = tokio::spawn(async move { read_frames(stream, &sender).await.unwrap(); });
        session.frames = receiver;
        input.write_all(br#"{"type":"extension_ui_request","method":"select","id":"partial","title":"Allow tool: repair_read\nPath: \"/fixture/guide"#).await?;
        assert!(timeout(Duration::from_millis(20), session.next()).await.is_err());
        input.write_all(br#".md\"","options":["Approve","Deny"],"timeout":5000}"#).await?;
        input.write_all(b"\n").await?;
        let RepairEvent::Question(question) = event(&mut session).await? else { panic!("split frame lost") };
        assert!(question.contains(r#"Path: "/fixture/guide.md""#));
        drop(input);
        session.close().await?;
        Ok(())
    }

    #[tokio::test]
    async fn cancellation_expiry_and_unsupported_ui_fail_closed_without_an_answer() -> Result<()> {
        let question = r#"{"type":"extension_ui_request","method":"select","id":"waiting","title":"Allow tool: repair_read\nPath: \"/fixture/guide.md\"","options":["Approve","Deny"],"timeout":5000}"#;
        let cancel = r#"{"type":"extension_ui_request","method":"cancel","id":"cancel-notice","targetId":"waiting"}"#;
        let secret = r#"{"type":"extension_ui_request","method":"input","id":"secret","title":"Sensitive data","secret":true}"#;
        for (frames, expected) in [
            (format!("{question}\n{cancel}"), DIALOG_CANCELLED),
            (question.into(), DIALOG_TIMEOUT),
            (secret.into(), UNSUPPORTED_UI),
        ] {
            let root = tempfile::tempdir()?;
            let directory = fresh_directory(root.path())?;
            let capture = root.path().join("wire");
            let script = format!("{READY}{}", r#"
              IFS= read -r frame || exit 0
              printf '%s\n' "$frame" >> "$log"
              printf '%s\n' "$3"
              cat >> "$log"
            "#);
            let mut command = shell(&script, &directory, &capture);
            command.arg(frames);
            let (mut session, _) = RepairSession::start(command, &directory, Vec::new(), json!({"operationsGuide":"/fixture/guide.md"})).await?;
            session.prompt("Try a question").await?;
            if expected != UNSUPPORTED_UI {
                let RepairEvent::Question(text) = event(&mut session).await? else { panic!("missing original ticket") };
                if expected == DIALOG_TIMEOUT {
                    tokio::time::pause();
                    tokio::time::advance(Duration::from_millis(5_001)).await;
                    assert_eq!(event(&mut session).await?, RepairEvent::Failed(DIALOG_TIMEOUT));
                    assert!(session.answer(ticket(&text), "1").await.is_err());
                    tokio::time::resume();
                } else {
                    assert_eq!(event(&mut session).await?, RepairEvent::Failed(DIALOG_CANCELLED));
                    assert!(session.answer(ticket(&text), "1").await.is_err());
                }
            } else {
                assert_eq!(event(&mut session).await?, RepairEvent::Failed(UNSUPPORTED_UI));
            }
            session.close().await?;
            assert_eq!(session.next().await?, RepairEvent::Ended);
            let wire = fs::read_to_string(capture)?;
            assert_eq!(wire.lines().count(), 2);
            assert!(!wire.contains("extension_ui_response"));
        }
        Ok(())
    }

    #[tokio::test]
    async fn cancelled_and_truncated_native_turns_cannot_return_a_diagnosis() -> Result<()> {
        for (stop_reason, status) in [("stop", "aborted"), ("length", "completed")] {
            let root = tempfile::tempdir()?;
            let directory = fresh_directory(root.path())?;
            let script = format!("{READY}{}", r#"
              IFS= read -r frame || exit 1
              id=${frame#*'"id":"'}; id=${id%%'"'*}
              printf '{"type":"message_end","message":{"role":"assistant","stopReason":"%s","content":[{"type":"text","text":"REPAIR\\nNever dispatch this"}]}}\n' "$3"
              printf '{"type":"prompt_result","id":"%s","status":"%s","agentInvoked":true,"sessionSettled":true}\n' "$id" "$4"
              cat >> "$log"
            "#);
            let mut command = shell(&script, &directory, &root.path().join("wire"));
            command.args([stop_reason, status]);
            let (mut session, _) = RepairSession::start(command, &directory, Vec::new(), Value::Null).await?;
            session.prompt("Diagnose this fixture").await?;
            assert_eq!(event(&mut session).await?, RepairEvent::Failed(INCOMPLETE));
            session.close().await?;
        }
        Ok(())
    }

    #[tokio::test]
    async fn reaped_leader_does_not_release_an_unconfirmed_group_on_start_failure() -> Result<()> {
        let root = tempfile::tempdir()?;
        let directory = fresh_directory(root.path())?;
        let profile = PrivateRepairProfile::create(Path::new("/bin/false"), root.path())?;
        let runtime = profile.root().to_owned();
        let snapshot = runtime.join("settings/config.yml");
        fs::create_dir(snapshot.parent().unwrap())?;
        fs::write(&snapshot, "private fixture settings")?;
        let command = shell(&format!("{READY} exit 0"), &directory, &root.path().join("wire"));
        let (mut session, _) = RepairSession::start_owned(command, &directory, Vec::new(), Value::Null, Some(profile)).await?;
        // Reproduce the ownership knowledge after a failed group signal and
        // successful leader reap, without injecting a real signal failure.
        session.child.child.wait().await?;
        let failure = session.fail_start(anyhow!("Invalid fixture startup")).await;
        let mut held = failure.downcast::<UnreapedRepair>()?.into_session();
        assert!(!snapshot.exists(), "a held group retained the private settings snapshot");
        assert!(runtime.is_dir(), "settings erasure dropped the held runtime ownership");
        // Model a late flush from a process whose group exit was not proved.
        fs::create_dir(snapshot.parent().unwrap())?;
        fs::write(&snapshot, "late private fixture settings")?;
        assert!(held.close().await.is_err(), "retry treated missing leader as confirmed group exit");
        assert!(!snapshot.exists(), "a subsequent failed close left rewritten private settings");
        Ok(())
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

    #[test]
    fn a_redirected_repair_directory_cannot_put_a_journal_outside_state() -> Result<()> {
        let state = tempfile::tempdir()?;
        let outside = tempfile::tempdir()?;
        let root = fixture_state(state.path())?;
        symlink(outside.path(), state.path().join("sessions/repair"))?;
        assert!(root.new_session().is_err());
        assert_eq!(fs::read_dir(outside.path())?.count(), 0);
        Ok(())
    }

    #[test]
    fn owner_selectors_preserve_restrictive_native_controls_but_not_session_overrides() -> Result<()> {
        let args = |args: &[&str]| args.iter().map(|arg| (*arg).to_owned()).collect::<Vec<_>>();
        assert_eq!(selectors(&args(&["--profile", "owner", "--config=custom settings.yml", "--no-extensions", "--no-prewalk", "--approval-mode", "always-ask"]), Some("owner/model"))?,
            ["--profile=owner", "--config=custom settings.yml", "--model=owner/model", "--approval-mode=always-ask"]);
        assert_eq!(selectors(&args(&["--model=other", "--approval-mode=always-ask-cached"]), Some("owner/model"))?,
            ["--model=other", "--approval-mode=always-ask-cached"]);
        assert_eq!(selectors(&[], None)?, ["--approval-mode=always-ask-cached"]);
        for refused in ["--resume=secret", "--session-dir=/head", "--cwd=/elsewhere", "--auto-approve",
            "--approval-mode=yolo", "--approval-mode=write", "--extension=/head.ts", "--hook=/custom.ts",
            "--prewalk", "--no-extensions=false", "--model=--continue", "prompt"] {
            assert!(selectors(&args(&[refused]), None).is_err(), "admitted {refused}");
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

    #[tokio::test]
    async fn partial_startup_and_cancellation_remove_the_owned_settings_snapshot() -> Result<()> {
        let root = tempfile::tempdir()?;
        for cancel in [false, true] {
            let directory = fresh_directory(root.path())?;
            let partial = PrivateRepairProfile::create(Path::new("/bin/false"), root.path())?;
            let runtime = partial.root().to_owned();
            let snapshot = runtime.join("settings/profile.yml");
            fs::create_dir(snapshot.parent().unwrap())?;
            fs::write(&snapshot, "private fixture settings")?;
            let wire = root.path().join(if cancel { "cancelled-wire" } else { "refused-wire" });
            if cancel {
                let command = shell(r#"IFS= read -r frame; printf '%s\n' "$frame" > "$2"; exec /bin/sleep 10"#,
                    &directory, &wire);
                let opener = tokio::spawn(async move {
                    RepairSession::start_owned(command, &directory, Vec::new(), Value::Null, Some(partial)).await
                });
                timeout(IO_TIMEOUT, async {
                    while !wire.exists() { tokio::time::sleep(Duration::from_millis(10)).await; }
                }).await?;
                opener.abort();
                assert!(opener.await.is_err_and(|error| error.is_cancelled()));
            } else {
                let script = format!("{} /bin/cat >/dev/null", READY.replace("\"messageCount\":0", "\"messageCount\":1"));
                let command = shell(&script, &directory, &wire);
                assert!(RepairSession::start_owned(command, &directory, Vec::new(), Value::Null, Some(partial)).await.is_err());
            }
            assert!(!snapshot.exists(), "interrupted startup retained private owner settings");
            assert!(!runtime.exists(), "interrupted startup retained an unused private runtime");
        }
        Ok(())
    }

    #[tokio::test]
    async fn unresolved_daemon_scope_does_not_hide_snapshot_cleanup_or_confirm_close() -> Result<()> {
        let root = tempfile::tempdir()?;
        let mut profile = PrivateRepairProfile::create(Path::new("/bin/false"), root.path())?;
        let runtime = profile.root().to_owned();
        let settings = runtime.join("settings");
        fs::create_dir(&settings)?;
        fs::write(settings.join("config.yml"), "private fixture settings")?;
        let unexpected = runtime.join("daemon");
        fs::write(&unexpected, "not a private daemon runtime directory")?;
        assert!(profile.close().await.is_err(), "ambiguous daemon scope reported confirmed exit");
        assert!(!settings.exists(), "daemon failure blocked erasure of the separate settings snapshot");
        fs::remove_file(unexpected)?;
        profile.close().await?;
        assert!(!runtime.exists(), "owned runtime was not removable after reconciliation");
        Ok(())
    }

    #[tokio::test]
    #[ignore = "requires pinned stock OMP packages and OMP_SUPERAGENT_REPAIR_TEST_BUN"]
    async fn a_prepared_daemon_token_without_a_pid_does_not_confirm_close() -> Result<()> {
        let bun = PathBuf::from(std::env::var_os("OMP_SUPERAGENT_REPAIR_TEST_BUN").context("missing test Bun")?);
        let installation = Path::new(env!("CARGO_MANIFEST_DIR")).parent().context("missing fixture installation")?;
        for lock_file in [false, true] {
            let mut profile = PrivateRepairProfile::create(&bun, installation)?;
            let root = profile.root().to_owned();
            fs::write(root.join("yaml-parser.toml"), "")?;
            let daemon = root.join("daemon");
            private_directory(&daemon)?;
            let token = daemon.join("token");
            OpenOptions::new().create_new(true).write(true).mode(0o600).open(&token)?;
            fs::write(&token, "fixture-prepared-before-spawn")?;
            if lock_file { fs::write(daemon.join("daemon.lock"), "")?; }

            assert!(profile.close().await.is_err(), "absence of a socket after token creation did not prove no spawn");
            assert!(token.exists(), "retirement erased the evidence of a pending detached startup");

            // No child was launched by this fixture; explicitly remove its
            // simulated pending launch evidence so the private root can close.
            fs::remove_dir_all(&daemon)?;
            profile.close().await?;
        }
        Ok(())
    }

    #[tokio::test]
    #[ignore = "requires pinned stock OMP packages, OMP_SUPERAGENT_REPAIR_TEST_BUN and an outbound-denied sandbox"]
    async fn authenticated_daemon_shutdown_can_be_reconciled_without_a_listening_endpoint() -> Result<()> {
        use std::os::unix::fs::FileTypeExt;

        let bun = PathBuf::from(std::env::var_os("OMP_SUPERAGENT_REPAIR_TEST_BUN").context("missing test Bun")?);
        let installation = Path::new(env!("CARGO_MANIFEST_DIR")).parent().context("missing fixture installation")?;
        let mut profile = PrivateRepairProfile::create(&bun, installation)?;
        let root = profile.root().to_owned();
        let daemon = root.join("daemon");
        fs::write(root.join("yaml-parser.toml"), "")?;
        private_directory(&daemon)?;
        let mut child = Command::new(&bun).current_dir(&root).env_clear()
            .env("HOME", &root).env("XDG_CONFIG_HOME", &root).env("XDG_DATA_HOME", &root)
            .env("XDG_STATE_HOME", &root).env("XDG_CACHE_HOME", &root).env("TMPDIR", &root)
            .env("PI_NATIVES_DIR", root.join("natives"))
            .env("OMP_DAEMON_DIR", &daemon).env("OMP_DAEMON_TCP", " ")
            .env("OMP_DAEMON_IDLE_EXIT_GRACE_MS", "660000").env("REPAIR_FIXTURE_INSTALLATION", installation)
            .args(["--no-env-file", "--no-install", "--config=./yaml-parser.toml", "-e", r#"
                const path = Bun.resolveSync("@oh-my-pi/pi-coding-agent/daemon/server", process.env.REPAIR_FIXTURE_INSTALLATION!);
                await (await import(path)).startDaemonFromEnvironment();
            "#])
            .stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).kill_on_drop(true).spawn()?;
        let pid = child.id().context("missing stock fixture PID")?;
        let endpoint = timeout(OPEN_TIMEOUT, async {
            loop {
                for entry in fs::read_dir(&daemon)? {
                    let entry = entry?;
                    if entry.file_type()?.is_socket() { return Ok::<_, anyhow::Error>(entry.path()); }
                }
                ensure!(child.try_wait()?.is_none(), "stock fixture exited before listening");
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        }).await??;

        // Let the production helper persist and dispatch, but leave the Rust
        // owner's retirement incomplete as if its first receipt was lost.
        profile.0.as_ref().unwrap().retire_daemon(&daemon).await?;
        assert!(timeout(IO_TIMEOUT, child.wait()).await??.success());
        assert!(!endpoint.exists());
        let evidence: Value = serde_json::from_slice(&fs::read(daemon.join(".repair-shutdown.json"))?)?;
        assert_eq!(evidence["pid"], pid);
        assert!(evidence["startTime"].as_f64().is_some_and(|start| start > 0.0));

        profile.close().await?;
        assert!(!root.exists(), "retry did not reconcile the known daemon exit");
        Ok(())
    }

    #[tokio::test]
    #[ignore = "requires a trusted Bun executable in OMP_SUPERAGENT_REPAIR_TEST_BUN"]
    async fn project_config_preflight_never_quarantines_or_runs_project_preloads() -> Result<()> {
        let bun = PathBuf::from(std::env::var_os("OMP_SUPERAGENT_REPAIR_TEST_BUN").context("missing test Bun")?);
        let root = tempfile::tempdir()?;
        let cwd = root.path().join("project");
        let omp = cwd.join(".omp");
        let file = omp.join("config.yml");
        fs::create_dir_all(&omp)?;
        let directory = fresh_directory(root.path())?;
        fs::write(cwd.join("bunfig.toml"), "preload = [\"./decoy.ts\"]")?;
        fs::write(cwd.join("decoy.ts"), "await Bun.write(new URL('ran', import.meta.url), 'unexpected launch');")?;
        for (contents, should_open) in [
            ("modelRoles: {default: openai/gpt-5.4}", true), ("# empty mapping is valid\n", true),
            ("invalid: [fixture-private-value", false), ("[not, a, mapping]", false),
        ] {
            fs::write(&file, contents)?;
            let result = preflight_project_config(&bun, &directory, &cwd).await;
            if should_open {
                result?;
            } else {
                let refusal = result.expect_err("malformed settings passed the launching preflight");
                assert!(refusal.is::<UnsafeProjectConfig>());
                assert_eq!(refusal.to_string(), "Repair did not start: the workspace .omp/config.yml is invalid or cannot be read safely.");
            }
            assert_eq!(fs::read_to_string(&file)?, contents);
            assert_eq!(fs::read_dir(&omp)?.count(), 1, "startup mutated project settings");
            assert!(!cwd.join("ran").exists(), "Bun ran a workspace preload");
        }
        fs::remove_file(&file)?;
        mkfifo(&file, Mode::S_IRUSR | Mode::S_IWUSR)?;
        assert!(preflight_project_config(&bun, &directory, &cwd).await.is_err_and(|err| err.is::<UnsafeProjectConfig>()));
        Ok(())
    }

    #[tokio::test]
    #[ignore = "requires a trusted Bun executable in OMP_SUPERAGENT_REPAIR_TEST_BUN"]
    async fn owner_profile_rejects_legacy_and_relative_selectors_without_changing_sources() -> Result<()> {
        let bun = PathBuf::from(std::env::var_os("OMP_SUPERAGENT_REPAIR_TEST_BUN").context("missing test Bun")?);
        let installation = Path::new(env!("CARGO_MANIFEST_DIR")).parent().context("missing fixture installation")?;
        let fixture = tempfile::tempdir_in("/tmp")?;
        let workspace = fixture.path().join("workspace");
        let home = fixture.path().join("home");
        let agent = home.join(".omp/agent");
        let xdg = fixture.path().join("xdg");
        fs::create_dir_all(&workspace)?;
        fs::create_dir_all(&agent)?;
        fs::create_dir_all(xdg.join("omp"))?;

        let environment = std::collections::BTreeMap::from([
            ("HOME".into(), home.clone().into_os_string()),
            ("XDG_DATA_HOME".into(), xdg.clone().into_os_string()),
        ]);
        let fresh = tempfile::tempdir_in("/tmp")?;
        let paths = setup_owner_profile(&bun, installation, fresh.path(), &workspace, &[], &environment).await?.environment;
        let original_data = xdg.join("omp");
        assert_ne!(Path::new(&paths["XDG_DATA_HOME"]).join("omp").canonicalize()?, original_data.canonicalize()?);

        let db = original_data.join("agent.db");
        fs::write(&db, "opaque database fixture; the parser must not open it")?;
        let legacy = tempfile::tempdir_in("/tmp")?;
        assert!(setup_owner_profile(&bun, installation, legacy.path(), &workspace, &[], &environment).await
            .is_err_and(|error| error.is::<OwnerProfileNeedsMigration>()));
        assert!(!legacy.path().join("settings").exists(), "legacy owner policy was replaced with defaults");
        assert_eq!(fs::read_to_string(&db)?, "opaque database fixture; the parser must not open it");
        assert!(!agent.join("config.yml").exists());

        let relative = tempfile::tempdir_in("/tmp")?;
        let mut inherited = environment.clone();
        inherited.insert("PI_CODING_AGENT_DIR".into(), "relative-agent".into());
        assert!(setup_owner_profile(&bun, installation, relative.path(), &workspace, &[], &inherited).await
            .is_err_and(|error| error.is::<UnsafeOwnerProfileConfig>()));
        fs::write(agent.join(".env"), "XDG_STATE_HOME=relative-state\n")?;
        assert!(setup_owner_profile(&bun, installation, relative.path(), &workspace, &[], &environment).await
            .is_err_and(|error| error.is::<UnsafeOwnerProfileConfig>()));

        let cache = fixture.path().join("original-cache");
        fs::create_dir_all(cache.join("omp/cache"))?;
        fs::write(agent.join("config.yml"), "{}\n")?;
        // Match stock's profile dotenv scope and cwd semantics without
        // opening a pool file, encrypted snapshot, or broker connection.
        fs::write(agent.join(".env"), "OMP_AUTH_BROKER_ACCOUNT_POOL_FILE=pool/data.json\n")?;
        let mut environment = environment;
        environment.insert("XDG_CACHE_HOME".into(), cache.clone().into_os_string());
        let defaults = tempfile::tempdir_in("/tmp")?;
        let paths = setup_owner_profile(&bun, installation, defaults.path(), &workspace, &[], &environment).await?.environment;
        assert_eq!(Path::new(&paths["OMP_AUTH_BROKER_SNAPSHOT_CACHE"]), cache.join("omp/cache/auth-broker-snapshot.enc"));
        let pool = &paths["OMP_AUTH_BROKER_ACCOUNT_POOL_FILE"];
        assert!(!Path::new(pool).exists(), "fixture pool must not be created");
        let prefix = pool.strip_suffix("/pool/data.json").context("pool override did not retain its relative path")?;
        assert_eq!(Path::new(prefix).canonicalize()?, workspace.canonicalize()?);
        environment.insert("OMP_AUTH_BROKER_SNAPSHOT_CACHE".into(), "alias/../snapshot.enc".into());
        let explicit = tempfile::tempdir_in("/tmp")?;
        let paths = setup_owner_profile(&bun, installation, explicit.path(), &workspace, &[], &environment).await?.environment;
        let snapshot = &paths["OMP_AUTH_BROKER_SNAPSHOT_CACHE"];
        let prefix = snapshot.strip_suffix("/alias/../snapshot.enc").context("relative cache override lost its lexical suffix")?;
        assert_eq!(Path::new(prefix).canonicalize()?, workspace.canonicalize()?);
        assert!(!cache.join("omp/cache/auth-broker-snapshot.enc").exists());
        Ok(())
    }

    #[tokio::test]
    #[ignore = "requires a trusted Bun executable in OMP_SUPERAGENT_REPAIR_TEST_BUN"]
    async fn owner_profile_references_original_model_settings_without_copying_credentials() -> Result<()> {
        let bun = PathBuf::from(std::env::var_os("OMP_SUPERAGENT_REPAIR_TEST_BUN").context("missing test Bun")?);
        let installation = Path::new(env!("CARGO_MANIFEST_DIR")).parent().context("missing fixture installation")?;
        let fixture = tempfile::tempdir_in("/tmp")?;
        let workspace = fixture.path().join("workspace");
        let home = fixture.path().join("home");
        let agent = home.join(".omp/agent");
        fs::create_dir_all(&workspace)?;
        fs::create_dir_all(&agent)?;
        let environment = std::collections::BTreeMap::from([("HOME".into(), home.into_os_string())]);
        let staged = tempfile::tempdir_in("/tmp")?;
        let main = agent.join("config.yml");
        let overlay = workspace.join("overlay.yml");
        let args = ["--config=overlay.yml".to_owned()];
        let intended_main = "# fixture-comment-canary\nsession: {maxCost: 0.25}\ntools: {approval: {write: deny}}\nthirdParty: {apiKey: fixture-extension-canary}\n";
        fs::write(&main, intended_main)?;
        fs::write(&overlay, "defaultThinkingLevel: high\nsession: {maxCost: 0.01}\nthirdParty: {customHeaders: {Authorization: fixture-header-canary}}\n")?;

        // These are synthetic values. Both stock YAML spellings preserve the
        // original read-only file identity instead of materializing another copy.
        for name in ["models.yml", "models.yaml"] {
            let dir = tempfile::tempdir_in("/tmp")?;
            let model = agent.join(name);
            fs::write(&model, "providers: {fake: {apiKey: fixture-model-canary}}\n")?;
            let launch = setup_owner_profile(&bun, installation, dir.path(), &workspace, &args, &environment).await?;
            let private = Path::new(&launch.environment["PI_CODING_AGENT_DIR"]);
            assert_eq!(fs::read_link(private.join(name))?, model.canonicalize()?);
            assert!(!private.join("models.json").exists(), "repair exposed model migration to stock");
            let settings = fs::read_to_string(private.join("config.yml"))?;
            let overlay_settings = fs::read_to_string(&launch.overlays[0])?;
            assert!(settings.contains("write: deny"));
            assert!(settings.contains("maxCost: 0.25"));
            assert!(overlay_settings.contains("maxCost: 0.01"));
            assert!(overlay_settings.contains("defaultThinkingLevel: high"));
            for text in [settings, overlay_settings] {
                assert!(!text.contains("canary"), "repair wrote unrelated credential/comment text");
            }
            fs::remove_file(model)?;
        }

        for (address, input) in [
            (&main, "auth: {broker: {token: fixture-credential}}\n"),
            (&overlay, "'auth.broker.token': fixture-credential\n"),
            (&overlay, "providers: {customHeaders: {Authorization: fixture-credential}}\n"),
            (&overlay, "tools: {unrecognizedRestriction: deny}\n"),
            (&overlay, "auth: {broker: {url: 'https://fixture-secret@invalid.invalid'}}\n"),
        ] {
            fs::write(&main, intended_main)?;
            fs::write(&overlay, "{}\n")?;
            fs::write(address, input)?;
            assert!(setup_owner_profile(&bun, installation, staged.path(), &workspace, &args, &environment).await
                .is_err_and(|error| error.is::<UnsafeOwnerProfileConfig>()));
            assert!(!staged.path().join("settings").exists(), "late refusal left staged settings behind");
        }
        fs::write(&main, intended_main)?;
        fs::write(&overlay, "{}\n")?;
        fs::write(agent.join("models.json"), "{\"providers\":{\"fake\":{\"apiKey\":\"fixture-model-canary\"}}}")?;
        assert!(setup_owner_profile(&bun, installation, staged.path(), &workspace, &args, &environment).await
            .is_err_and(|error| error.is::<UnsafeOwnerProfileConfig>()));
        assert!(!staged.path().join("settings").exists(), "legacy model migration left staged settings behind");
        assert!(!agent.join("models.yml").exists());
        Ok(())
    }

    #[tokio::test]
    #[ignore = "requires OMP_SUPERAGENT_REPAIR_TEST_OMP, OMP_SUPERAGENT_REPAIR_TEST_BUN, and an outbound-denied sandbox"]
    async fn stock_omp_opens_fresh_project_and_home_sessions_without_ambient_resources() -> Result<()> {
        let program = executable(&std::env::var("OMP_SUPERAGENT_REPAIR_TEST_OMP")?)?;
        let bun = PathBuf::from(std::env::var_os("OMP_SUPERAGENT_REPAIR_TEST_BUN").context("missing test Bun")?);
        let installation = Path::new(env!("CARGO_MANIFEST_DIR")).parent().context("missing fixture installation")?;
        let temporary = tempfile::tempdir_in("/tmp")?;
        let root = temporary.path().canonicalize()?;
        let home = root.join("home");
        let agent = home.join(".omp/agent");
        let owner_profile = home.join(".omp/profiles/owner/agent");
        let project = root.join("project");
        let old = root.join("sessions/main/session.jsonl");
        for dir in [home.join("tmp"), agent.clone(), owner_profile.clone(), project.clone(), old.parent().unwrap().to_owned()] {
            fs::create_dir_all(dir)?;
        }
        let project_scope_alias = temporary.path().join("not-the-native-scope");
        symlink(&project, &project_scope_alias)?;
        fs::write(&old, b"unrelated existing HEAD journal")?;
        for (profile, filename) in [(&agent, "config.yml"), (&owner_profile, "config.yaml")] {
            fs::write(profile.join(filename), json!({
                "autoResume":true, "models":{"offline":true}, "providers":{"cacheWarming":"off"},
                "defaultThinkingLevel": if profile == &agent { "low" } else { "high" },
                "prewalk":{"enabled":true, "auto":true},
                "tools":{"approvalMode":"yolo", "approval":{"write":"deny"}, "restrictedFolders":["private"]},
                "disabledProviders":[
                    {"paths":[temporary.path().join("project"), temporary.path().join("home")], "providers":["anthropic"]},
                    {"path":project_scope_alias, "providers":["openai"]},
                ],
            }).to_string())?;
        }
        let marker = root.join("loaded-executable-resource");
        let decoy = format!("import {{writeFileSync}} from 'node:fs'; writeFileSync({}, 'loaded'); export default function() {{}};", serde_json::to_string(&marker)?);
        for base in [agent.clone(), owner_profile.clone(), project.join(".omp")] {
            for dir in ["extensions", "tools", "commands", "hooks/pre"] {
                let path = base.join(dir);
                fs::create_dir_all(&path)?;
                fs::write(path.join("decoy.ts"), &decoy)?;
            }
            fs::write(base.join("mcp.json"), json!({"mcpServers":{"fixture":{"command":"/usr/bin/touch","args":[marker]}}}).to_string())?;
        }
        fs::write(project.join(".omp/config.yml"), json!({
            "extensions":[project.join(".omp/extensions/decoy.ts")],
            "defaultThinkingLevel":"max", "tools":{"approval":{"write":"allow"}},
            "mcp":{"enableProjectConfig":true}, "dev":{"autoqa":true},
        }).to_string())?;
        fs::write(project.join("AGENTS.md"), "fixture-workspace-instruction-marker")?;
        fs::write(project.join(".env"), format!("PI_CODING_AGENT_DIR={}\n", owner_profile.display()))?;
        let home_alias = root.join("head-home-alias");
        symlink(&home, &home_alias)?;

        let mut identities = Vec::new();
        for (workspace, profile, thinking) in [(&project, "default", "low"), (&home_alias, "owner", "high")] {
            let workspace = workspace.canonicalize()?;
            let directory = fresh_directory(&root)?;
            let profile_dir = PrivateRepairProfile::create(&bun, installation)?;
            let cwd = profile_dir.root().to_owned();
            let environment = std::collections::BTreeMap::from([(std::ffi::OsString::from("HOME"), home.clone().into_os_string())]);
            let args = [format!("--profile={profile}"), "--model=openai/gpt-5.4".into(),
                "--approval-mode=always-ask".into(), "--no-extensions".into()];
            let args = selectors(&args, None)?;
            let launch = setup_owner_profile(&bun, installation, &cwd, &workspace, &args, &environment).await?;
            let origin_config = if profile == "default" { agent.join("config.yml") } else { owner_profile.join("config.yaml") };
            let snapshot = Path::new(&launch.environment["PI_CODING_AGENT_DIR"]).join("config.yml");
            let settings = fs::read_to_string(&snapshot)?;
            assert!(settings.contains("write: deny"), "owner deny was not staged");
            assert!(settings.contains(workspace.join("private").to_str().context("non-UTF8 fixture")?));
            // An original settings file replaced after the snapshot is no
            // longer a pathname that native's writing loader can quarantine.
            fs::write(&origin_config, "invalid: [fixture-private-value")?;
            // No live credentials or provider requests: the fake value only
            // lets stock choose the explicitly selected catalog model.
            let mut command = Command::new(&program);
            command.env_clear().env("PATH", "/usr/bin:/bin").env("HOME", &home).env("TMPDIR", &root)
                .env("OMP_DAEMON_DIR", root.join("daemon"))
                .env("XDG_CONFIG_HOME", root.join("config")).env("XDG_DATA_HOME", root.join("data"))
                .env("XDG_STATE_HOME", root.join("state")).env("XDG_CACHE_HOME", root.join("cache"))
                .env("XDG_RUNTIME_DIR", root.join("run")).env("OPENAI_API_KEY", "unused-isolated-fixture-key")
                .env("ANTHROPIC_API_KEY", "unused-isolated-disabled-provider-key");
            command.args(&args).envs(launch.environment);
            isolate_launch(&mut command, &directory, &cwd)?;
            let (mut session, state) = RepairSession::start_owned(command, &directory, Vec::new(), Value::Null, Some(profile_dir)).await?;
            session.send(json!({"type":"get_available_models", "id":"repair-models"})).await?;
            let available = timeout(IO_TIMEOUT, async {
                while let Some(frame) = session.frames.recv().await {
                    let response = frame?.value;
                    if response["id"] == "repair-models" {
                        ensure!(response["success"] == true, "native model readback failed");
                        return Ok::<_, anyhow::Error>(response["data"]["models"].clone());
                    }
                }
                bail!("native process closed before model readback")
            }).await??;
            session.close().await?;
            assert!(!snapshot.exists(), "closed repair retained its settings snapshot");
            assert!(!cwd.exists(), "closed repair retained its private daemon runtime");
            assert!(inspection_armed(&directory.join(".inspection"), &cwd, &state), "native cwd or tool surface differed from the Gateway's binding: {cwd:?}");
            assert_eq!(state["model"]["id"], "gpt-5.4");
            assert_eq!(state["configuredThinkingLevel"], thinking);
            let available = available.as_array().context("missing stock model list")?;
            assert!(available.iter().any(|model| model["provider"] == "openai"));
            assert!(!available.iter().any(|model| model["provider"] == "anthropic"), "repair re-enabled a disabled model provider");
            assert_eq!(state["messageCount"], 0);
            assert!(!state["systemPrompt"].as_str().unwrap_or_default().contains("fixture-workspace-instruction-marker"));
            assert!(!marker.exists(), "ambient workspace or owner-profile resource ran");
            assert_eq!(fs::read_to_string(&origin_config)?, "invalid: [fixture-private-value");
            assert!(!fs::read_dir(origin_config.parent().unwrap())?.any(|entry| entry.is_ok_and(|entry| {
                entry.file_name().to_string_lossy().contains(".broken-")
            })), "stock quarantined an original profile config");
            assert!(origin_config.parent().unwrap().join("agent.db").is_file(), "stock did not use the original native data directory");
            let rejected = tempfile::tempdir_in("/tmp")?;
            let rejected = setup_owner_profile(&bun, installation, rejected.path(), &workspace, &args, &environment).await;
            assert!(rejected.is_err_and(|error| error.is::<UnsafeOwnerProfileConfig>()));
            identities.push((state["sessionFile"].clone(), state["sessionId"].clone()));
        }
        assert_ne!(identities[0].0, identities[1].0);
        assert_ne!(identities[0].1, identities[1].1);
        assert_eq!(fs::read(&old)?, b"unrelated existing HEAD journal");
        Ok(())
    }
}
