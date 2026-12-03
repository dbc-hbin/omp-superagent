use std::{
    env,
    ffi::OsString,
    fs::{self, File},
    io::BufReader,
    os::unix::{fs::MetadataExt, process::CommandExt},
    path::{Path, PathBuf},
    process::Command,
};

use anyhow::{Context, Result, ensure};
use rustix::{
    fs::{Mode, OFlags, open},
    process::{fchdir, getuid},
};

use super::{Manifest, Termination};
use crate::worker_checkout::{CheckoutPin, DirectoryPin};

pub(crate) const MODE: &str = "--worker-native-exec";

impl Manifest {
    pub(super) fn native_worker(&self, attempt: Option<&str>) -> Result<(&DirectoryPin, &str)> {
        let options = &self.options;
        ensure!(
            self.worker_native_profile
                && attempt.is_some_and(|attempt| !attempt.is_empty())
                && !options.pr_review_only
                && options.worker_result_workspace.is_none()
                && self.head_hibernation_session_id.is_none()
                && self.native_profile_binding.is_some(),
            "Native worker profile requires an owned directory and prepared profile"
        );
        let Some(CheckoutPin::Directory { directory }) = &options.worker_checkout_pin else {
            anyhow::bail!("Native worker profile requires a directory pin");
        };
        // Worker policy and stock inspection already validated this exact
        // executable outside the workspace. Never resolve it from project PATH.
        let [program] = options.command.as_slice() else {
            anyhow::bail!("Native worker profile requires one enrolled OMP executable");
        };
        ensure!(
            Path::new(program).is_absolute(),
            "Native worker OMP executable must be absolute"
        );
        ensure!(
            !self
                .args
                .iter()
                .any(|arg| arg == "--cwd" || arg.starts_with("--cwd=")),
            "Native worker OMP must inherit the admitted directory"
        );
        Ok((directory, program))
    }
}

// Invoked before the child starts any async work. It inherits the same
// environment and RPC stdio the owner would have given directly to stock OMP.
pub(crate) fn run(mut args: impl Iterator<Item = OsString>) -> Result<Termination> {
    let name = PathBuf::from(args.next().context("Missing native worker manifest name")?);
    ensure!(
        name.file_name() == Some(name.as_os_str()) && args.next().is_none(),
        "Native worker manifest must be local to the private launch directory"
    );
    let manifest = read_manifest(&name)?;
    let attempt = env::var("OMP_SUPERAGENT_WORKER_ATTEMPT").ok();
    let (directory, program) = manifest.native_worker(attempt.as_deref())?;
    let directory = directory.open_for_exec(&manifest.options.cwd)?;
    let mut command = Command::new(program);
    command.args(&manifest.args);
    exec_from_directory(&mut command, directory)
}

fn read_manifest(name: &Path) -> Result<Manifest> {
    let uid = getuid().as_raw();
    let directory = fs::metadata(".").context("Could not inspect the private launch directory")?;
    ensure!(
        directory.uid() == uid && directory.mode() & 0o077 == 0,
        "Native worker launch directory must be private and owned"
    );
    let manifest = File::from(
        open(
            name,
            OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::NONBLOCK | OFlags::CLOEXEC,
            Mode::empty(),
        )
        .context("Could not open the private owner manifest")?,
    );
    let stat = manifest.metadata().context("Could not inspect the private owner manifest")?;
    ensure!(
        stat.is_file() && stat.uid() == uid && stat.mode() & 0o077 == 0 && stat.nlink() == 1,
        "Native worker manifest must be a private owned file"
    );
    serde_json::from_reader(BufReader::new(manifest)).context("Invalid owner manifest")
}

fn exec_from_directory(command: &mut Command, directory: File) -> Result<Termination> {
    // Changing cwd by descriptor is the last operation before exec. In
    // particular there is no Command::current_dir or stock --cwd lookup.
    fchdir(&directory).context("Could not enter the admitted worker directory")?;
    Err(command.exec()).context("Could not exec native OMP")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::DirBuilderExt;

    struct Workspace(PathBuf);

    impl Workspace {
        fn new() -> Self {
            let root = env::temp_dir()
                .canonicalize()
                .unwrap()
                .join(format!("omp-native-cwd-{}", uuid::Uuid::new_v4()));
            fs::DirBuilder::new().mode(0o700).create(&root).unwrap();
            fs::create_dir(root.join("project")).unwrap();
            Self(root)
        }

        fn pin(&self) -> DirectoryPin {
            let cwd = self.0.join("project");
            let stat = fs::metadata(&cwd).unwrap();
            serde_json::from_value(serde_json::json!({
                "cwd": cwd,
                "identity": format!("{}:{}", stat.dev(), stat.ino()),
            }))
            .unwrap()
        }

        fn replace_project(&self) {
            let cwd = self.0.join("project");
            fs::rename(&cwd, self.0.join("admitted")).unwrap();
            fs::create_dir(cwd).unwrap();
        }
    }

    impl Drop for Workspace {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn native_exec_keeps_the_opened_directory_after_its_path_is_replaced() {
        const CHILD: &str = "OMP_SUPERAGENT_TEST_NATIVE_CWD_EXEC";
        if let Some(root) = env::var_os(CHILD) {
            let workspace = Workspace(PathBuf::from(root));
            let directory = workspace
                .pin()
                .open_for_exec(&workspace.0.join("project"))
                .unwrap();
            workspace.replace_project();
            let error =
                exec_from_directory(Command::new("/bin/pwd").arg("-P"), directory).unwrap_err();
            panic!("{error:#}");
        }

        let workspace = Workspace::new();
        let output = Command::new(env::current_exe().unwrap())
            .args([
                "--exact",
                "owner::native_exec::tests::native_exec_keeps_the_opened_directory_after_its_path_is_replaced",
                "--nocapture",
            ])
            .env(CHILD, &workspace.0)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        let expected = workspace.0.join("admitted");
        let stdout = String::from_utf8_lossy(&output.stdout);
        assert!(
            stdout.lines().any(|line| Path::new(line) == expected.as_path()),
            "{stdout}"
        );
    }

    #[test]
    fn native_exec_refuses_a_replacement_opened_at_the_admitted_path() {
        let workspace = Workspace::new();
        let pin = workspace.pin();
        workspace.replace_project();

        assert!(pin.open_for_exec(&workspace.0.join("project")).is_err());
    }
}
