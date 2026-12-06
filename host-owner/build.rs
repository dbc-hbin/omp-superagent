use std::{env, path::PathBuf, process::Command};

fn main() {
    println!("cargo:rerun-if-changed=src/topic_string.zig");
    if env::var_os("CARGO_FEATURE_ZIG_SCAN").is_none() {
        return;
    }
    let out = PathBuf::from(env::var_os("OUT_DIR").unwrap());
    let arch = env::var("CARGO_CFG_TARGET_ARCH").unwrap();
    let os = env::var("CARGO_CFG_TARGET_OS").unwrap();
    let status = Command::new("zig")
        .args(["build-lib", "src/topic_string.zig", "-O", "ReleaseFast", "-target"])
        .arg(format!("{arch}-{os}"))
        .args(["-mcpu", "baseline", "-fPIC", "-fno-compiler-rt", "-fstrip"])
        .arg(format!("-femit-bin={}", out.join("libtopic_string.a").display()))
        .status()
        .expect("zig-scan requires the Zig compiler on PATH");
    assert!(status.success(), "building the Zig journal scanner failed");
    println!("cargo:rustc-link-search=native={}", out.display());
    println!("cargo:rustc-link-lib=static=topic_string");
}
