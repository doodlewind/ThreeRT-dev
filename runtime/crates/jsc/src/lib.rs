//! JavaScriptCore for the desktop runtime: the C API and handle layer of PocketJS's JavaScriptCore
//! guest (`pocket-guest-jsc`), so every native binding (net, Canvas 2D, WebGPU) and the PocketJS
//! `ui` namespace share one realm and one value type.
//!
//! JavaScriptCore ships with macOS, so the engine costs nothing on disk; with the
//! `com.apple.security.cs.allow-jit` entitlement it runs with its full JIT tiers.
pub use pocket_guest_jsc::jsc::*;
