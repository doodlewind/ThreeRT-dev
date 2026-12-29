//! Links the compiled script (AOT_APP: the folder of libapp.a, from console/still/app/library.py) and takes in the USB
//! host of a Pocket Devkit checkout.
use std::{env, fs, path::PathBuf};

fn main() {
    if env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("vita") {
        return;
    }
    let get = |name: &str| {
        println!("cargo:rerun-if-env-changed={name}");
        env::var(name).unwrap_or_else(|_| panic!("{name} is not set: build with tools/still.ts"))
    };
    // The time of a picture is when libvita2d's display callback has waited for the panel (play.rs). The compiler has none.
    let own: &[&str] = if env::var_os("CARGO_FEATURE_COMPILER").is_some() { &[] } else { &["sceDisplayWaitVblankStart", "vita2d_init_advanced", "sceGxmInitialize"] };
    // The player of worlds in pieces also says when the panel takes a picture.
    let more: &[&str] = if env::var("CARGO_PKG_NAME").as_deref() == Ok("threert-vita-areas") { &["sceDisplaySetFrameBuf"] } else { &[] };
    for name in own.iter().chain(more) {
        println!("cargo:rustc-link-arg=-Wl,--wrap={name}");
    }
    let app = get("AOT_APP");
    println!("cargo:rerun-if-changed={app}/libapp.a");
    println!("cargo:rustc-link-search=native={app}");
    println!("cargo:rustc-link-lib=static:+whole-archive=app");
    println!("cargo:rustc-link-arg=-Wl,--no-gc-sections");

    // The host of the installed development container itself, with its checks of what it starts.
    let (out, dir) = (PathBuf::from(env::var_os("OUT_DIR").unwrap()), PathBuf::from(get("POCKET_DEVKIT_ROOT")).join("vita/program/src"));
    let mut modules = String::new();
    for name in ["dev", "dev_delivery", "dev_protocol", "devmenu"] {
        let file = dir.join(if name == "devmenu" { "devmenu/input.rs".to_string() } else { format!("{name}.rs") });
        println!("cargo:rerun-if-changed={}", file.display());
        modules += &format!("#[allow(dead_code)] #[path={file:?}] mod {name};\n");
    }
    fs::write(out.join("host.rs"), modules).unwrap();
    let (id, build) = (get("POCKETJS_VITA_TITLE_ID"), get("POCKETJS_NATIVE_BUILD"));
    let identity = format!("pub const PLAN: &str = \"null\";\npub const TITLE_ID: &str = {id:?};\npub const NATIVE_BUILD: &str = {build:?};\n");
    fs::write(out.join("dev_identity.rs"), identity).unwrap();
    for library in ["SceAppMgr_stub", "taihen_stub_weak", "ScePromoterUtil_stub_weak", "SceVshBridge_stub"] {
        println!("cargo:rustc-link-lib={library}");
    }
    println!("cargo:rustc-link-search=native={}", get("POCKETJS_VITA_USB_STUB_DIR"));
    println!("cargo:rustc-link-lib=static=PocketVitaUsb_stub_weak");
}
