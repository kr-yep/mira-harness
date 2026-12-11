use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

fn find_rc_exe() -> Option<PathBuf> {
    if let Some(paths) = env::var_os("PATH") {
        for dir in env::split_paths(&paths) {
            let candidate = dir.join("rc.exe");
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    let kits_bin = Path::new(r"C:\Program Files (x86)\Windows Kits\10\bin");
    let entries = fs::read_dir(kits_bin).ok()?;
    let mut candidates = Vec::new();
    for entry in entries.flatten() {
        let rc = entry.path().join("x64").join("rc.exe");
        if rc.is_file() {
            candidates.push(rc);
        }
    }
    candidates.sort();
    candidates.pop()
}

fn main() {
    println!("cargo:rerun-if-changed=assets/mira.ico");
    println!("cargo:rerun-if-changed=assets/mira.rc");

    if env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("windows") {
        return;
    }

    let manifest_dir = PathBuf::from(env::var("CARGO_MANIFEST_DIR").expect("CARGO_MANIFEST_DIR"));
    let out_dir = PathBuf::from(env::var("OUT_DIR").expect("OUT_DIR"));
    let assets_dir = manifest_dir.join("assets");
    let rc_file = assets_dir.join("mira.rc");
    let res_file = out_dir.join("mira.res");

    let rc_exe = find_rc_exe().expect("rc.exe not found in PATH or Windows Kits 10 bin");
    let status = Command::new(&rc_exe)
        .arg("/nologo")
        .arg("/fo")
        .arg(&res_file)
        .arg(&rc_file)
        .current_dir(&assets_dir)
        .status()
        .expect("failed to invoke rc.exe");

    assert!(status.success(), "rc.exe exited with status {status}");
    println!("cargo:rustc-link-arg-bin=Mira={}", res_file.display());
}
