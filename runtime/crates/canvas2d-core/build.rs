//! Checks the Skia that is about to be linked. skia-bindings downloads it, built, from its project's releases, and
//! checks nothing of what it gets; its own version is in Cargo.lock with a checksum, and this is the same for that
//! download: a build with any other file stops here, before anything of it is linked.
//!
//! `FORCE_SKIA_BUILD=1` (skia-bindings') compiles Skia from its sources instead, and this then has nothing to check.
use std::path::{Path, PathBuf};
use std::{env, fs};

use sha2::{Digest, Sha256};

/// The release's key (the revision and the features built in), in `key.txt` beside the files.
const KEY: (&str, &str) = ("3efd44b091e3bab76a56", "jpegd-jpege-pdf");

/// SHA-256 of the bindings, the library behind them and Skia itself, one after the other.
const SKIA: [(&str, &str); 8] = [
    ("aarch64-apple-darwin", "5c766bafe791fedfc80a4a00c36887127baff2a49a9997322e81b6d9e67b9c68"),
    ("aarch64-apple-ios", "c1f446a412be592ce9b3904f9e09d5a014c14ad754aa59a1b56cff96d54d011b"),
    ("aarch64-apple-ios-sim", "e0e8fcd9a65344534c7684e9f99eeacf2e0219d5307c06b7b23b9f3e2effa51d"),
    ("aarch64-linux-android", "4dda0a708c5ca44bd7c202a08e594644859c0c0b7539e7902e1a34fd7c4ae5dc"),
    ("aarch64-unknown-linux-gnu", "e8bb99657879ee9e8a98cc9667658b45268f0c0bd4291362db1a1c8b96adfce5"),
    ("x86_64-apple-darwin", "6911d9d827bd59f5a01acb2831a5ec47c07febb162ac25100c92bc934482778b"),
    ("x86_64-pc-windows-msvc", "54fd280296f77f578f471f38d39d78e9ff1568a14cb9f851f8daa9565b3a80aa"),
    ("x86_64-unknown-linux-gnu", "0e2a9dad3ee68331ebd91b7e222bcce54a23b6a684df72f05629422f0de4f54f"),
];

/// Where skia-bindings may have put its files: its build directories beside this crate's own.
fn unpacked() -> Vec<PathBuf> {
    let out = PathBuf::from(env::var_os("OUT_DIR").unwrap());
    let build = out.ancestors().find(|d| d.file_name().is_some_and(|n| n == "build")).expect("OUT_DIR is in a build directory");
    let inside = |d: &Path| fs::read_dir(d).into_iter().flatten().flatten().map(|e| e.path()).collect::<Vec<_>>();
    let mut found = Vec::new();
    for dir in inside(build).into_iter().filter(|d| d.file_name().is_some_and(|n| n.to_string_lossy().starts_with("skia-bindings"))) {
        // (build/skia-bindings-<hash>/out, or build/skia-bindings/<hash>/out: cargo has both.)
        found.extend(inside(&dir).into_iter().chain([dir]).map(|d| d.join("out/skia")).filter(|d| d.is_dir()));
    }
    found
}

fn main() {
    println!("cargo:rerun-if-changed=build.rs");
    println!("cargo:rerun-if-env-changed=FORCE_SKIA_BUILD");
    if env::var_os("FORCE_SKIA_BUILD").is_some() {
        return;
    }
    let target = env::var("TARGET").unwrap();
    let Some((_, expected)) = SKIA.iter().find(|(t, _)| *t == target) else {
        panic!("no checksum of the built Skia for {target} is known here: add it, or build it from its sources (FORCE_SKIA_BUILD=1)");
    };
    let key = format!("{}-{target}-{}", KEY.0, KEY.1);
    let libraries = if target.contains("windows") { ["skia-bindings.lib", "skia.lib"] } else { ["libskia-bindings.a", "libskia.a"] };
    let mut checked = 0;
    // (Others in the same directory are other targets' or other versions'.)
    for dir in unpacked().iter().filter(|d| fs::read_to_string(d.join("key.txt")).is_ok_and(|k| k.trim() == key)) {
        let mut sum = Sha256::new();
        for file in ["bindings.rs"].into_iter().chain(libraries) {
            let path = dir.join(file);
            println!("cargo:rerun-if-changed={}", path.display());
            sum.update(fs::read(&path).unwrap_or_else(|e| panic!("{}: {e}", path.display())));
        }
        let sum: String = sum.finalize().iter().map(|b| format!("{b:02x}")).collect();
        assert_eq!(&sum, expected, "the Skia downloaded to {} is not the one this was written with: do not use it", dir.display());
        checked += 1;
    }
    assert!(checked > 0, "no Skia with the key {key} was found to check");
}
