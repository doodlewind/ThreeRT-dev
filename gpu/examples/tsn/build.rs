use std::{env, path::PathBuf, process::Command};

fn main() {
    println!("cargo::rerun-if-env-changed=TSN");
    println!("cargo::rerun-if-changed=race.ts");
    println!("cargo::rerun-if-changed=tsconfig.json");
    assert_eq!(
        env::var("HOST"),
        env::var("TARGET"),
        "tsn builds for the host"
    );

    let out = PathBuf::from(env::var_os("OUT_DIR").unwrap())
        .canonicalize()
        .unwrap();
    let archive = out.join("librace.a");
    let build = Command::new(env::var_os("TSN").unwrap_or_else(|| "tsn".into()))
        .args(["build", "--staticlib", "-v", "race.ts", "-o"])
        .arg(&archive)
        .output()
        .expect("install tsn 0.6.0 or set TSN to its executable");
    let log = String::from_utf8_lossy(&build.stderr);
    assert!(build.status.success(), "tsn failed: {log}");
    // A changed TS signature can still link against an incompatible Rust
    // declaration. Check the generated interface before the first call.
    let header = std::fs::read_to_string(archive.with_extension("h")).unwrap();
    let host = "typedef struct tsn_host {
    void *userdata;
    int (*host_upload)(void *userdata, const float *a0, size_t n0);
} tsn_host;";
    assert!(
        header.contains(host) && header.contains("int tsn_export_advance(void);"),
        "check the Rust declarations in src/main.rs against librace.h"
    );

    println!("cargo::rustc-link-search=native={}", out.display());
    println!("cargo::rustc-link-lib=static=race");

    // Forward the host link arguments from the same compiler that produced
    // librace.h. On macOS these include the runtime's optional symbols.
    let prefix = format!("tsn: link the host with {} followed by ", archive.display());
    let flags = log
        .lines()
        .find_map(|s| s.strip_prefix(&prefix))
        .expect("missing tsn host linker flags");
    for flag in flags.split_ascii_whitespace() {
        println!("cargo::rustc-link-arg={flag}");
    }
}
