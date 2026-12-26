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
