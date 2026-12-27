//! Prepares and retires the private profile used by a repair session.

use anyhow::{Context, Result, ensure};
use nix::unistd::getuid;
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    ffi::OsStr,
    fmt,
    fs::{self, OpenOptions},
    io::Read,
    os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt},
    path::{Path, PathBuf},
    time::Duration,
};
use tokio::process::Command;
use uuid::Uuid;

use super::{IO_TIMEOUT, OPEN_TIMEOUT};
use super::super::stock_ops::capture;

const DAEMON_CLOSE_TIMEOUT: Duration = Duration::from_secs(8);
const MAX_PROJECT_CONFIG: u64 = 1024 * 1024;
pub(super) const UNSAFE_COMMAND: &str = "Repair accepts owner model and settings selectors without weakening approvals.";
const INSPECTION_GUARD: &str = include_str!("../../../src/omp/repair-inspection.ts");
const REPAIR_TOOLS: &str = "repair_read,repair_apply";
const ISOLATION_FLAGS: &[&str] = &[
    "--no-extensions", "--no-skills", "--no-rules", "--no-context-files",
    "--no-prewalk", "--no-lsp", "--no-pty", "--no-judge", "--no-spotlight",
];

#[derive(Debug)]
pub(crate) enum RepairStartupError {
    ProjectConfig,
    OwnerProfileConfig,
    OwnerProfileNeedsMigration,
}

impl fmt::Display for RepairStartupError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(match self {
            Self::ProjectConfig => "Repair did not start: the workspace .omp/config.yml is invalid or cannot be read safely.",
            Self::OwnerProfileConfig => "Repair did not start: the selected OMP profile settings are invalid or could not be isolated safely.",
            Self::OwnerProfileNeedsMigration => "Repair did not start: finish migrating the selected profile settings in stock OMP locally, then retry.",
        })
    }
}

impl std::error::Error for RepairStartupError {}

#[derive(serde::Deserialize)]
pub(super) struct PrivateProfileLaunch {
    pub(super) environment: HashMap<String, String>,
    pub(super) overlays: Vec<PathBuf>,
}

#[cfg_attr(test, derive(Default))]
pub(super) struct PrivateRepairProfile(Option<PrivateRepairRoot>);

struct PrivateRepairRoot {
    path: PathBuf,
    device: u64,
    inode: u64,
    bun: PathBuf,
    installation: PathBuf,
}

impl PrivateRepairProfile {
    pub(super) fn create(bun: &Path, installation: &Path) -> Result<Self> {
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

    pub(super) fn root(&self) -> &Path {
        &self.0.as_ref().expect("a staged repair profile has a root").path
    }

    pub(super) fn erase_settings(&self) -> Result<()> {
        self.0.as_ref().map_or(Ok(()), PrivateRepairRoot::erase_settings)
    }

    pub(super) async fn close(&mut self) -> Result<()> {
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

pub(super) async fn setup_owner_profile(
    bun: &Path, installation: &Path, private: &Path, workspace: &Path, args: &[String],
    environment: &std::collections::BTreeMap<std::ffi::OsString, std::ffi::OsString>,
) -> Result<PrivateProfileLaunch> {
    let mut selectors = serde_json::Map::new();
    for name in ["OMP_PROFILE", "PI_PROFILE", "PI_CONFIG_DIR", "PI_CODING_AGENT_DIR", "PI_CONFIG_FILES",
        "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME", "OMP_AUTH_BROKER_ACCOUNT_POOL_FILE",
        "OMP_AUTH_BROKER_SNAPSHOT_CACHE"] {
        if let Some(value) = environment.get(OsStr::new(name)) {
            selectors.insert(name.to_owned(), json!(value.to_str().ok_or(RepairStartupError::OwnerProfileConfig)?));
        }
    }
    let input = serde_json::to_vec(&json!({
        "installation": installation, "workspace": workspace, "selectors": selectors, "limit": MAX_PROJECT_CONFIG,
        "profile": args.iter().rev().find_map(|arg| arg.strip_prefix("--profile=")),
        "files": args.iter().filter_map(|arg| arg.strip_prefix("--config=")).collect::<Vec<_>>(),
    })).map_err(|_| RepairStartupError::OwnerProfileConfig)?;
    fs::write(private.join("yaml-parser.toml"), "").map_err(|_| RepairStartupError::OwnerProfileConfig)?;
    let mut command = Command::new(bun);
    command.current_dir(private).env_clear().env("XDG_CONFIG_HOME", private);
    // Bun caches os.homedir() at bootstrap. Pass only the owner's HOME there;
    // an isolated XDG config root and explicit empty bunfig prevent preloads.
    if let Some(home) = environment.get(OsStr::new("HOME")) {
        command.env("HOME", home);
    }
    command.args(["--no-env-file", "--no-install", "--config=./yaml-parser.toml", "-e",
            include_str!("../../../src/omp/repair-profile-preflight.ts")]);
    let output = capture(command, Some(&input), OPEN_TIMEOUT).await.map_err(|_| RepairStartupError::OwnerProfileConfig)?;
    if output == b"owner-settings-migration-required\n" {
        return Err(RepairStartupError::OwnerProfileNeedsMigration.into());
    }
    serde_json::from_slice(&output).map_err(|_| RepairStartupError::OwnerProfileConfig.into())
}

pub(super) async fn preflight_project_config(bun: &Path, directory: &Path, cwd: &Path) -> Result<()> {
    let path = cwd.join(".omp/config.yml");
    match fs::symlink_metadata(&path) {
        Ok(entry) if entry.is_file() && entry.len() <= MAX_PROJECT_CONFIG => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        _ => return Err(RepairStartupError::ProjectConfig.into()),
    }
    let file = OpenOptions::new().read(true)
        .custom_flags(nix::libc::O_NOFOLLOW | nix::libc::O_NONBLOCK)
        .open(&path).map_err(|_| RepairStartupError::ProjectConfig)?;
    ensure!(file.metadata().is_ok_and(|entry| entry.is_file()), RepairStartupError::ProjectConfig);
    let mut input = Vec::new();
    file.take(MAX_PROJECT_CONFIG + 1).read_to_end(&mut input).map_err(|_| RepairStartupError::ProjectConfig)?;
    ensure!(input.len() as u64 <= MAX_PROJECT_CONFIG, RepairStartupError::ProjectConfig);

    // OMP's persistent settings loader quarantines invalid project YAML before
    // it applies the repair overlay. Use its Bun YAML grammar and root shape
    // without invoking that loader. Pass only bytes, never a workspace path.
    // The bootstrap sees neither project nor owner Bun config/preloads.
    fs::write(directory.join("yaml-parser.toml"), "").map_err(|_| RepairStartupError::ProjectConfig)?;
    let mut command = Command::new(bun);
    command.current_dir(directory).env_clear()
        .env("HOME", directory).env("XDG_CONFIG_HOME", directory)
        .args(["--no-env-file", "--no-install", "--config=./yaml-parser.toml"])
        .args(["-e", r#"
            const value = Bun.YAML.parse(Buffer.from(await Bun.stdin.arrayBuffer()).toString("utf8"));
            if (value != null && (typeof value !== "object" || Array.isArray(value))) process.exit(1);
            process.stdout.write("valid\n");
        "#]);
    let output = capture(command, Some(&input), IO_TIMEOUT).await.map_err(|_| RepairStartupError::ProjectConfig)?;
    ensure!(output == b"valid\n", RepairStartupError::ProjectConfig);
    Ok(())
}

pub(super) fn isolate_launch(command: &mut Command, directory: &Path, cwd: &Path) -> Result<()> {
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

pub(super) fn inspection_armed(gate: &Path, cwd: &Path, state: &Value) -> bool {
    let Some(cwd) = cwd.to_str() else { return false; };
    fs::read_to_string(gate).is_ok_and(|text| text == format!("inspection\n{cwd}\n"))
        && state["dumpTools"].as_array().is_some_and(|tools| {
            tools.len() == 2 && REPAIR_TOOLS.split(',').all(|name| tools.iter().any(|tool| tool["name"] == name))
        })
}

pub(super) fn selectors(args: &[String], default_model: Option<&str>) -> Result<Vec<String>> {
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
