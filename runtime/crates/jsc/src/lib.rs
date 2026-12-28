//! JavaScript engine bindings for the desktop runtime.
//!
//! By default this re-exports PocketJS's JavaScriptCore guest (`pocket-guest-jsc`), which ships
//! with macOS/iOS at zero disk cost with full Apple ARM64 JIT tiers.
//! With `--features v8` it exposes the same handle/context API over V8 (`v8` crate) for Windows
//! and Linux A/B validation and deployment.
#[cfg(all(feature = "jsc", not(feature = "v8")))]
pub use pocket_guest_jsc::jsc::*;

#[cfg(feature = "v8")]
mod v8_backend;
#[cfg(feature = "v8")]
pub use v8_backend::*;
#[cfg(feature = "v8")]
pub use v8;

#[cfg(not(any(feature = "jsc", feature = "v8")))]
compile_error!("threert-jsc requires either the `jsc` or `v8` feature");

/// An ArrayBuffer that takes `bytes` over (freed by the engine's collector): no copy.
#[cfg(all(feature = "jsc", not(feature = "v8")))]
pub fn array_buffer(c: Ctx, bytes: Vec<u8>) -> Value {
    use std::ffi::c_void;
    unsafe extern "C" fn free(bytes: *mut c_void, len: *mut c_void) {
        unsafe { drop(Box::from_raw(std::ptr::slice_from_raw_parts_mut(bytes.cast::<u8>(), len as usize))) }
    }
    if bytes.is_empty() {
        return c.typed_array(TypedArrayType::Uint8, 0, &[]).get(c, "buffer");
    }
    let len = bytes.len();
    let p = Box::into_raw(bytes.into_boxed_slice()).cast::<u8>();
    let o = unsafe { JSObjectMakeArrayBufferWithBytesNoCopy(c.0, p.cast(), len, Some(free), len as *mut c_void, std::ptr::null_mut()) };
    if o.is_null() {
        unsafe { free(p.cast(), len as *mut c_void) };
        return c.undefined();
    }
    Value(o)
}

#[cfg(feature = "v8")]
pub fn array_buffer(c: Ctx, bytes: Vec<u8>) -> Value {
    c.array_buffer(bytes)
}

/// Has JavaScriptCore on Windows let the heap of a page grow to twice what the page keeps before it collects all of it, as
/// it does on a computer with less memory. With 16 GB or more its own rule is close to four times, and most of that is
/// garbage. A value in the environment stays. The engine reads its options once, so call this before the first context.
pub fn limit_heap() {
    #[cfg(all(windows, feature = "jsc", not(feature = "v8")))]
    {
        use std::ffi::{c_char, c_int};
        unsafe extern "C" {
            fn _putenv_s(name: *const c_char, value: *const c_char) -> c_int;
        }
        if std::env::var_os("JSC_aggressiveHeapThresholdInMB").is_none() {
            // The engine asks the C runtime, whose copy of the environment `set_var` does not reach. So many megabytes no
            // computer has.
            // SAFETY: two C strings. The runtime locks its environment.
            unsafe { _putenv_s(c"JSC_aggressiveHeapThresholdInMB".as_ptr(), c"1073741824".as_ptr()) };
        }
    }
}

/// Has what the page dropped collected. On Windows it is gone when this returns: JavaScriptCore frees large arrays from a
/// timer of a run loop, which hosts there do not have. Elsewhere the engine is told to do it soon.
pub fn collect(c: Ctx) {
    #[cfg(all(windows, feature = "jsc", not(feature = "v8")))]
    {
        unsafe extern "C" {
            fn JSSynchronousGarbageCollectForDebugging(c: JSContextRef);
        }
        // SAFETY: a live context on its own thread. The function takes the engine's lock itself.
        unsafe { JSSynchronousGarbageCollectForDebugging(c.0) };
    }
    #[cfg(not(all(windows, feature = "jsc", not(feature = "v8"))))]
    c.gc();
}
