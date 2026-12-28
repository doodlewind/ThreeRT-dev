use std::{env, fs, path::PathBuf};

fn main() {
    if env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("vita") {
        return;
    }
    // Sample from libvita2d's display callback, after its actual vsync wait.
    println!("cargo:rustc-link-arg=-Wl,--wrap=sceDisplayWaitVblankStart");
    println!("cargo:rustc-link-arg=-Wl,--wrap=vita2d_init_advanced");
    println!("cargo:rustc-link-arg=-Wl,--wrap=sceGxmInitialize");
    let aot = PathBuf::from(env::var_os("CARGO_MANIFEST_DIR").unwrap()).join("../out/vita/aot");
    println!("cargo:rerun-if-changed={}", aot.join("libwalk.a").display());
    println!("cargo:rustc-link-search=native={}", aot.display());
    println!("cargo:rustc-link-lib=static:+whole-archive=walk");
    println!("cargo:rustc-link-arg=-Wl,--no-gc-sections");
    let out = PathBuf::from(env::var_os("OUT_DIR").unwrap());
    if env::var_os("CARGO_FEATURE_USB").is_none() {
        return;
    }
    // Import the exact host used by the installed development container.
    // In particular, keep its A/B slot validation and kernel recovery paths.
    let get = |name: &str| {
        println!("cargo:rerun-if-env-changed={name}");
        env::var(name).unwrap()
    };
    let dir = PathBuf::from(get("POCKET_DEVKIT_ROOT")).join("vita/program/src");
    let mut modules = String::new();
    for name in ["dev", "dev_delivery", "dev_protocol", "devmenu"] {
        let file = if name == "devmenu" {
            dir.join("devmenu/input.rs")
        } else {
            dir.join(format!("{name}.rs"))
        };
        println!("cargo:rerun-if-changed={}", file.display());
        modules += &format!("#[allow(dead_code)] #[path={file:?}] mod {name};\n");
    }
    fs::write(out.join("host.rs"), modules).unwrap();
    let id = get("POCKETJS_VITA_TITLE_ID");
    let build = get("POCKETJS_NATIVE_BUILD");
    fs::write(out.join("dev_identity.rs"),format!(
        "pub const PLAN: &str = \"null\";\npub const TITLE_ID: &str = {id:?};\npub const NATIVE_BUILD: &str = {build:?};\n"
    )).unwrap();
    println!("cargo:rustc-link-lib=SceAppMgr_stub");
    println!("cargo:rustc-link-lib=taihen_stub_weak");
    println!("cargo:rustc-link-lib=ScePromoterUtil_stub_weak");
    println!("cargo:rustc-link-lib=SceVshBridge_stub");
    println!(
        "cargo:rustc-link-search=native={}",
        get("POCKETJS_VITA_USB_STUB_DIR")
    );
    println!("cargo:rustc-link-lib=static=PocketVitaUsb_stub_weak");
}
