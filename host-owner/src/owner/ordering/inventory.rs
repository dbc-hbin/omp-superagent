use std::{
    fs::{self, DirBuilder, OpenOptions},
    io::Write as _,
    os::unix::fs::{DirBuilderExt as _, OpenOptionsExt as _},
};

use super::*;

struct PrivateDirectory(PathBuf);

impl Drop for PrivateDirectory {
    fn drop(&mut self) {
        if let Err(error) = fs::remove_dir_all(&self.0) {
            eprintln!("Could not remove inventory fixture: {error}");
        }
    }
}

#[tokio::test]
async fn late_sdk_inventory_response_fits_within_the_host_deadline() {
    let root = std::env::temp_dir().join(format!("sa-inventory-{}", new_id()));
    DirBuilder::new().mode(0o700).create(&root).unwrap();
    let _cleanup = PrivateDirectory(root.clone());
    let executable = root.join("helper");
    // Model a helper that starts Bun and then waits for cold daemon ownership.
    // The reply must arrive after the obsolete inner cutoff but before the
    // existing outer Host deadline. No readiness is inferred from elapsed time.
    OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o700)
        .open(&executable)
        .unwrap()
        .write_all(
            b"#!/bin/sh\nset -eu\ntest \"$3\" = inventory\ncat >/dev/null\nsleep 8.2\n\
              printf '%s\\n' '{\"units\":[{\"id\":\"late-service\"}]}'\n",
        )
        .unwrap();
    let mut fixture = Fixture::with_helper(
        OnceLock::new(),
        Some(Helper {
            bun: executable.into_os_string(),
            script: root.join("script"),
            manifest: root.join("manifest"),
            cwd: root,
            inventory: None,
        }),
    )
    .await;
    fixture
        .owner
        .control_request(
            json!({"type": "list_service_units", "id": "cold-inventory"}),
            fixture.owner.control().unwrap(),
        )
        .unwrap();
    let Wire { input, decoder, .. } = &mut fixture.control;
    let response = timeout(
        REQUEST_TIMEOUT + Duration::from_secs(1),
        wire::read_frame(input, decoder),
    )
    .await
    .expect("inventory did not return within the Host request budget")
    .unwrap()
    .unwrap();
    assert_eq!(
        response,
        json!({"type":"response","command":"list_service_units","id":"cold-inventory",
            "success":true,"data":{"units":[{"id":"late-service"}]}})
    );
}
