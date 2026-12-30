//! The Android VM requires the group API for safe destruction. Link these symbols explicitly to reject incomplete builds.
use jsc::{JSContextRef, JSGlobalContextRef};
use std::ffi::c_void;

type Group = *mut c_void;
unsafe extern "C" {
    fn JSContextGetGroup(c: JSContextRef) -> Group;
    fn JSContextGroupRetain(group: Group) -> Group;
    fn JSContextGroupRelease(group: Group);

    // Resolved by --wrap=JSGlobalContextRelease, including for PocketJS's
    // Context::drop, so plain pages, the launcher and workers use one policy.
    fn __real_JSGlobalContextRelease(ctx: JSGlobalContextRef);
}

#[unsafe(no_mangle)]
unsafe extern "C" fn __wrap_JSGlobalContextRelease(ctx: JSGlobalContextRef) {
    // Oven's JSGlobalContextRelease can destroy the last VM without holding
    // its API lock. JSContextGroupRelease acquires that lock. Retain the group
    // across the ordinary context release, then drop the final reference under
    // the lock. This doesn't keep the old global object or VM alive across pages.
    // SAFETY: ctx is an owned global context, released exactly once here.
    unsafe {
        let group = JSContextGroupRetain(JSContextGetGroup(ctx));
        __real_JSGlobalContextRelease(ctx);
        JSContextGroupRelease(group);
    }
}

/// What a new page or worker needs before its first script.
pub fn prepare(c: jsc::Ctx) -> Result<(), String> {
    c.eval(include_str!("hypot.js"), "hypot.js").map(drop)
}
