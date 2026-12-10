//! macOS system `JavaScriptCore.framework` JIT script host (`#[cfg(target_os = "macos")]`).
//!
//! Links Apple's built-in `JavaScriptCore.framework` directly via its C API (`<JavaScriptCore/JavaScript.h>`), adding
//! zero third-party crates and keeping Linux / Windows / WebAssembly builds unaffected.
//!
//! The script's time budgets (script.rs: setup, event, frame) are kept with the framework's execution time limit,
//! `JSContextGroupSetExecutionTimeLimit`. That one is not in the public headers: it is declared in WebKit's
//! `JSContextRefPrivate.h` and exported by the system framework, and the public API has nothing that ends a running
//! script. The script's memory has QuickJS's cap too (`THREERT_SCRIPT_MB`, 1 GiB), kept less closely: the framework
//! has no limit to set, so the heap's size (`JSGetMemoryUsageStatistics`, JSBasePrivate.h) is read each time a slice
//! of the entry's time runs out, every tenth of a second of the script's running, and a script over the cap is ended
//! there. It can be over by what it allocates in a slice.

use crate::hostfn;
use crate::script::{EventOut, EVENT_MS, FRAME_MS, LEND_US, PRELUDE, SETUP_MS};
use crate::world::World;
use anyhow::{anyhow, Result};
use std::cell::{Cell, RefCell};
use std::ffi::{c_char, c_int, c_uint, c_void, CString};
use std::ptr;
use std::rc::Rc;
use std::time::Instant;

type JSContextGroupRef = *const c_void;
type JSGlobalContextRef = *mut c_void;
type JSContextRef = *const c_void;
type JSObjectRef = *mut c_void;
type JSValueRef = *const c_void;
type JSStringRef = *mut c_void;
type JSClassRef = *mut c_void;

type JSObjectFinalizeCallback = unsafe extern "C" fn(object: JSObjectRef);
type JSObjectCallAsFunctionCallback = unsafe extern "C" fn(
    ctx: JSContextRef,
    function: JSObjectRef,
    this_object: JSObjectRef,
    argument_count: usize,
    arguments: *const JSValueRef,
    exception: *mut JSValueRef,
) -> JSValueRef;
type JSTypedArrayBytesDeallocator = unsafe extern "C" fn(bytes: *mut c_void, deallocator_context: *mut c_void);
type JSShouldTerminateCallback = unsafe extern "C" fn(ctx: JSContextRef, context: *mut c_void) -> bool;

#[repr(C)]
#[derive(Clone, Copy)]
struct JSClassDefinition {
    version: c_int,
    attributes: c_uint,
    class_name: *const c_char,
    parent_class: JSClassRef,
    static_values: *const c_void,
    static_functions: *const c_void,
    initialize: *const c_void,
    finalize: Option<JSObjectFinalizeCallback>,
    has_property: *const c_void,
    get_property: *const c_void,
    set_property: *const c_void,
    delete_property: *const c_void,
    get_property_names: *const c_void,
    call_as_function: Option<JSObjectCallAsFunctionCallback>,
    call_as_constructor: *const c_void,
    has_instance: *const c_void,
    convert_to_type: *const c_void,
}

const JS_TYPE_UNDEFINED: u32 = 0;
const JS_TYPE_NULL: u32 = 1;
const JS_TYPE_BOOLEAN: u32 = 2;
const JS_TYPE_NUMBER: u32 = 3;
const JS_TYPE_STRING: u32 = 4;

const TYPED_UINT8: u32 = 3;
const TYPED_UINT8_CLAMPED: u32 = 4;
const TYPED_UINT32: u32 = 6;
const TYPED_FLOAT32: u32 = 7;

#[link(name = "JavaScriptCore", kind = "framework")]
extern "C" {
    static kJSClassDefinitionEmpty: JSClassDefinition;

    fn JSContextGroupCreate() -> JSContextGroupRef;
    fn JSContextGroupRelease(group: JSContextGroupRef);
    fn JSContextGroupSetExecutionTimeLimit(
        group: JSContextGroupRef,
        limit: f64,
        callback: Option<JSShouldTerminateCallback>,
        context: *mut c_void,
    );
    fn JSContextGroupClearExecutionTimeLimit(group: JSContextGroupRef);
    /// (JSBasePrivate.h.) An object of the heap's numbers: `heapSize` (bytes, with what its objects hold outside it,
    /// a typed array's buffer among them), `heapCapacity`, `extraMemorySize`, `objectCount`, ...
    fn JSGetMemoryUsageStatistics(ctx: JSContextRef) -> JSObjectRef;
    fn JSGlobalContextCreateInGroup(group: JSContextGroupRef, global_object_class: JSClassRef) -> JSGlobalContextRef;
    fn JSGlobalContextRelease(ctx: JSGlobalContextRef);
    fn JSContextGetGlobalObject(ctx: JSContextRef) -> JSObjectRef;

    fn JSStringCreateWithUTF8CString(string: *const c_char) -> JSStringRef;
    fn JSStringCreateWithCharacters(chars: *const u16, num_chars: usize) -> JSStringRef;
    fn JSStringRelease(string: JSStringRef);
    fn JSStringGetMaximumUTF8CStringSize(string: JSStringRef) -> usize;
    fn JSStringGetUTF8CString(string: JSStringRef, buffer: *mut c_char, buffer_size: usize) -> usize;

    fn JSEvaluateScript(
        ctx: JSContextRef,
        script: JSStringRef,
        this_object: JSObjectRef,
        source_url: JSStringRef,
        starting_line_number: c_int,
        exception: *mut JSValueRef,
    ) -> JSValueRef;

    fn JSClassCreate(definition: *const JSClassDefinition) -> JSClassRef;
    fn JSClassRelease(js_class: JSClassRef);
    fn JSObjectMake(ctx: JSContextRef, js_class: JSClassRef, data: *mut c_void) -> JSObjectRef;
    fn JSObjectGetPrivate(object: JSObjectRef) -> *mut c_void;
    fn JSObjectSetProperty(
        ctx: JSContextRef,
        object: JSObjectRef,
        property_name: JSStringRef,
        value: JSValueRef,
        attributes: c_uint,
        exception: *mut JSValueRef,
    );
    fn JSObjectGetProperty(
        ctx: JSContextRef,
        object: JSObjectRef,
        property_name: JSStringRef,
        exception: *mut JSValueRef,
    ) -> JSValueRef;
    fn JSObjectIsFunction(ctx: JSContextRef, object: JSObjectRef) -> bool;
    fn JSObjectCallAsFunction(
        ctx: JSContextRef,
        object: JSObjectRef,
        this_object: JSObjectRef,
        argument_count: usize,
        arguments: *const JSValueRef,
        exception: *mut JSValueRef,
    ) -> JSValueRef;
    fn JSObjectMakeError(
        ctx: JSContextRef,
        argument_count: usize,
        arguments: *const JSValueRef,
        exception: *mut JSValueRef,
    ) -> JSObjectRef;

    fn JSValueGetType(ctx: JSContextRef, value: JSValueRef) -> u32;
    fn JSValueMakeUndefined(ctx: JSContextRef) -> JSValueRef;
    fn JSValueMakeBoolean(ctx: JSContextRef, boolean: bool) -> JSValueRef;
    fn JSValueMakeNumber(ctx: JSContextRef, number: f64) -> JSValueRef;
    fn JSValueMakeString(ctx: JSContextRef, string: JSStringRef) -> JSValueRef;
    fn JSValueToBoolean(ctx: JSContextRef, value: JSValueRef) -> bool;
    fn JSValueToNumber(ctx: JSContextRef, value: JSValueRef, exception: *mut JSValueRef) -> f64;
    fn JSValueToStringCopy(ctx: JSContextRef, value: JSValueRef, exception: *mut JSValueRef) -> JSStringRef;
    fn JSValueToObject(ctx: JSContextRef, value: JSValueRef, exception: *mut JSValueRef) -> JSObjectRef;
    fn JSValueCreateJSONString(ctx: JSContextRef, value: JSValueRef, indent: c_uint, exception: *mut JSValueRef) -> JSStringRef;

    fn JSValueGetTypedArrayType(ctx: JSContextRef, value: JSValueRef, exception: *mut JSValueRef) -> u32;
    fn JSObjectMakeTypedArray(ctx: JSContextRef, array_type: u32, length: usize, exception: *mut JSValueRef) -> JSObjectRef;
    fn JSObjectGetTypedArrayBuffer(ctx: JSContextRef, object: JSObjectRef, exception: *mut JSValueRef) -> JSObjectRef;
    fn JSObjectGetTypedArrayByteOffset(ctx: JSContextRef, object: JSObjectRef, exception: *mut JSValueRef) -> usize;
    fn JSObjectGetTypedArrayByteLength(ctx: JSContextRef, object: JSObjectRef, exception: *mut JSValueRef) -> usize;
    fn JSObjectGetArrayBufferBytesPtr(ctx: JSContextRef, object: JSObjectRef, exception: *mut JSValueRef) -> *mut c_void;
    fn JSObjectMakeTypedArrayWithBytesNoCopy(
        ctx: JSContextRef,
        array_type: u32,
        bytes: *mut c_void,
        byte_length: usize,
        bytes_deallocator: Option<JSTypedArrayBytesDeallocator>,
        deallocator_context: *mut c_void,
        exception: *mut JSValueRef,
    ) -> JSObjectRef;
    fn JSObjectMakeArrayBufferWithBytesNoCopy(
        ctx: JSContextRef,
        bytes: *mut c_void,
        byte_length: usize,
        bytes_deallocator: Option<JSTypedArrayBytesDeallocator>,
        deallocator_context: *mut c_void,
        exception: *mut JSValueRef,
    ) -> JSObjectRef;
}

struct JsStr(JSStringRef);

impl JsStr {
    fn new(s: &str) -> Self {
        // Use UTF-16 when interior NUL bytes exist so arbitrary script / JSON payloads never truncate.
        if s.as_bytes().contains(&0) {
            let utf16: Vec<u16> = s.encode_utf16().collect();
            Self(unsafe { JSStringCreateWithCharacters(utf16.as_ptr(), utf16.len()) })
        } else {
            let c = CString::new(s).unwrap();
            Self(unsafe { JSStringCreateWithUTF8CString(c.as_ptr()) })
        }
    }
    fn to_rust(&self) -> String {
        if self.0.is_null() {
            return String::new();
        }
        unsafe {
            let max = JSStringGetMaximumUTF8CStringSize(self.0);
            if max == 0 {
                return String::new();
            }
            let mut buf = vec![0u8; max];
            let written = JSStringGetUTF8CString(self.0, buf.as_mut_ptr().cast(), max);
            let len = written.saturating_sub(1);
            String::from_utf8_lossy(&buf[..len]).into_owned()
        }
    }
}

impl Drop for JsStr {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe { JSStringRelease(self.0) };
        }
    }
}

enum JsErr {
    Type(String),
    Range(String),
    Message(String),
    Propagated(JSValueRef),
}

impl From<crate::api::Error> for JsErr {
    fn from(e: crate::api::Error) -> Self {
        match e {
            crate::api::Error::Type(m) => JsErr::Type(m),
            crate::api::Error::Other(err) => JsErr::Message(format!("{err:#}")),
        }
    }
}

impl From<anyhow::Error> for JsErr {
    fn from(e: anyhow::Error) -> Self {
        JsErr::Message(format!("{e:#}"))
    }
}

type CallbackFn = Box<dyn Fn(JSContextRef, &[JSValueRef]) -> std::result::Result<JSValueRef, JsErr>>;

unsafe extern "C" fn finalize_callback(object: JSObjectRef) {
    let ptr = JSObjectGetPrivate(object) as *mut CallbackFn;
    if !ptr.is_null() {
        drop(Box::from_raw(ptr));
    }
}

unsafe extern "C" fn invoke_callback(
    ctx: JSContextRef,
    function: JSObjectRef,
    _this_object: JSObjectRef,
    argument_count: usize,
    arguments: *const JSValueRef,
    exception: *mut JSValueRef,
) -> JSValueRef {
    let ptr = JSObjectGetPrivate(function) as *const CallbackFn;
    if ptr.is_null() {
        return JSValueMakeUndefined(ctx);
    }
    let args = if argument_count == 0 || arguments.is_null() {
        &[]
    } else {
        std::slice::from_raw_parts(arguments, argument_count)
    };
    match (*ptr)(ctx, args) {
        Ok(v) => v,
        Err(err) => {
            if !exception.is_null() {
                *exception = make_js_exception(ctx, err);
            }
            JSValueMakeUndefined(ctx)
        }
    }
}

unsafe fn make_js_exception(ctx: JSContextRef, err: JsErr) -> JSValueRef {
    match err {
        JsErr::Propagated(v) => v,
        JsErr::Type(msg) => construct_named_error(ctx, "TypeError", &msg),
        JsErr::Range(msg) => construct_named_error(ctx, "RangeError", &msg),
        JsErr::Message(msg) => {
            let s = JsStr::new(&msg);
            let arg = JSValueMakeString(ctx, s.0);
            let mut exc: JSValueRef = ptr::null();
            let e = JSObjectMakeError(ctx, 1, &arg, &mut exc);
            if e.is_null() { arg } else { e.cast() }
        }
    }
}

unsafe fn construct_named_error(ctx: JSContextRef, ctor_name: &str, msg: &str) -> JSValueRef {
    let g = JSContextGetGlobalObject(ctx);
    let k = JsStr::new(ctor_name);
    let mut exc: JSValueRef = ptr::null();
    let ctor_val = JSObjectGetProperty(ctx, g, k.0, &mut exc);
    if exc.is_null() && JSValueGetType(ctx, ctor_val) > JS_TYPE_NULL {
        let ctor_obj = JSValueToObject(ctx, ctor_val, &mut exc);
        if exc.is_null() && !ctor_obj.is_null() && JSObjectIsFunction(ctx, ctor_obj) {
            let ms = JsStr::new(msg);
            let arg = JSValueMakeString(ctx, ms.0);
            let res = JSObjectCallAsFunction(ctx, ctor_obj, ptr::null_mut(), 1, &arg, &mut exc);
            if exc.is_null() && !res.is_null() {
                return res;
            }
        }
    }
    let ms = JsStr::new(msg);
    let arg = JSValueMakeString(ctx, ms.0);
    JSObjectMakeError(ctx, 1, &arg, &mut ptr::null()) as JSValueRef
}

unsafe extern "C" fn free_boxed_u8(_bytes: *mut c_void, ctx: *mut c_void) {
    if !ctx.is_null() {
        drop(Box::from_raw(ctx as *mut Box<[u8]>));
    }
}

unsafe fn make_u8_typed_array(ctx: JSContextRef, data: Vec<u8>) -> std::result::Result<JSValueRef, JsErr> {
    if data.is_empty() {
        let mut exc: JSValueRef = ptr::null();
        let obj = JSObjectMakeTypedArray(ctx, TYPED_UINT8, 0, &mut exc);
        return if !exc.is_null() || obj.is_null() { Err(JsErr::Propagated(exc)) } else { Ok(obj.cast()) };
    }
    let boxed: Box<[u8]> = data.into_boxed_slice();
    let len = boxed.len();
    let raw_ptr = boxed.as_ptr() as *mut c_void;
    let holder = Box::into_raw(Box::new(boxed));
    let mut exc: JSValueRef = ptr::null();
    let obj = JSObjectMakeTypedArrayWithBytesNoCopy(
        ctx,
        TYPED_UINT8,
        raw_ptr,
        len,
        Some(free_boxed_u8),
        holder.cast(),
        &mut exc,
    );
    if !exc.is_null() || obj.is_null() {
        return Err(JsErr::Propagated(exc));
    }
    Ok(obj.cast())
}

unsafe fn make_f32_typed_array(ctx: JSContextRef, data: Vec<f32>) -> std::result::Result<JSValueRef, JsErr> {
    if data.is_empty() {
        let mut exc: JSValueRef = ptr::null();
        let obj = JSObjectMakeTypedArray(ctx, TYPED_FLOAT32, 0, &mut exc);
        return if !exc.is_null() || obj.is_null() { Err(JsErr::Propagated(exc)) } else { Ok(obj.cast()) };
    }
    let byte_len = data.len() * 4;
    let mut bytes = vec![0u8; byte_len];
    bytes.copy_from_slice(bytemuck::cast_slice(&data));
    let boxed: Box<[u8]> = bytes.into_boxed_slice();
    let raw_ptr = boxed.as_ptr() as *mut c_void;
    let holder = Box::into_raw(Box::new(boxed));
    let mut exc: JSValueRef = ptr::null();
    let obj = JSObjectMakeTypedArrayWithBytesNoCopy(
        ctx,
        TYPED_FLOAT32,
        raw_ptr,
        byte_len,
        Some(free_boxed_u8),
        holder.cast(),
        &mut exc,
    );
    if !exc.is_null() || obj.is_null() {
        return Err(JsErr::Propagated(exc));
    }
    Ok(obj.cast())
}

unsafe fn make_array_buffer(ctx: JSContextRef, data: Vec<u8>) -> std::result::Result<JSValueRef, JsErr> {
    let byte_len = data.len();
    let boxed: Box<[u8]> = if data.is_empty() { vec![0u8; 1].into_boxed_slice() } else { data.into_boxed_slice() };
    let raw_ptr = boxed.as_ptr() as *mut c_void;
    let holder = Box::into_raw(Box::new(boxed));
    let mut exc: JSValueRef = ptr::null();
    let obj = JSObjectMakeArrayBufferWithBytesNoCopy(ctx, raw_ptr, byte_len, Some(free_boxed_u8), holder.cast(), &mut exc);
    if !exc.is_null() || obj.is_null() {
        return Err(JsErr::Propagated(exc));
    }
    Ok(obj.cast())
}

unsafe fn val_is_nullish(ctx: JSContextRef, v: JSValueRef) -> bool {
    v.is_null() || matches!(JSValueGetType(ctx, v), JS_TYPE_UNDEFINED | JS_TYPE_NULL)
}

unsafe fn val_to_string(ctx: JSContextRef, v: JSValueRef) -> std::result::Result<String, JsErr> {
    let mut exc: JSValueRef = ptr::null();
    let s = JSValueToStringCopy(ctx, v, &mut exc);
    if !exc.is_null() {
        return Err(JsErr::Propagated(exc));
    }
    Ok(JsStr(s).to_rust())
}

/// One call's arguments out of JavaScriptCore (hostfn.rs `Args`), and whether a typed array's memory has been handed
/// out (after which no descriptor is read: that may run script).
struct JscArgs<'a> {
    ctx: JSContextRef,
    args: &'a [JSValueRef],
    held: Cell<bool>,
}

impl JscArgs<'_> {
    /// Argument `i` when it is of JS type `ty`.
    fn of(&self, i: usize, ty: u32, what: &'static str) -> hostfn::Result<JSValueRef> {
        self.args.get(i).copied().filter(|&v| unsafe { JSValueGetType(self.ctx, v) } == ty).ok_or(hostfn::Error::Arg(i, what))
    }

    /// The bytes of typed array `i` when it is one of `kinds`: the array's own memory, which the argument keeps alive.
    /// (Nothing moves it while a function holds it: a function reads its descriptors, which may run a getter of the
    /// script's, before its arrays. hostfn.rs `Args`.)
    fn typed(&self, i: usize, kinds: &[u32], what: &'static str) -> hostfn::Result<&[u8]> {
        let wrong = hostfn::Error::Arg(i, what);
        let Some(&v) = self.args.get(i) else { return Err(wrong) };
        unsafe {
            let mut exc: JSValueRef = ptr::null();
            if !kinds.contains(&JSValueGetTypedArrayType(self.ctx, v, &mut exc)) || !exc.is_null() {
                return Err(wrong);
            }
            let obj = JSValueToObject(self.ctx, v, &mut exc);
            let len = JSObjectGetTypedArrayByteLength(self.ctx, obj, &mut exc);
            let off = JSObjectGetTypedArrayByteOffset(self.ctx, obj, &mut exc);
            let buf = JSObjectGetTypedArrayBuffer(self.ctx, obj, &mut exc);
            if !exc.is_null() || buf.is_null() {
                return Err(wrong);
            }
            self.held.set(true);
            if len == 0 {
                return Ok(&[]);
            }
            let base = JSObjectGetArrayBufferBytesPtr(self.ctx, buf, &mut exc) as *const u8;
            if !exc.is_null() || base.is_null() {
                return Err(wrong);
            }
            // SAFETY: the buffer is the argument's, alive for as long as `self` is borrowed.
            Ok(std::slice::from_raw_parts(base.add(off), len))
        }
    }

    /// Typed array `i` as its elements (4 bytes each, at the alignment a typed array's part of a buffer has).
    fn elements<T: bytemuck::Pod>(&self, i: usize, kind: u32, what: &'static str) -> hostfn::Result<&[T]> {
        let bytes = self.typed(i, &[kind], what)?;
        // (An empty array has no memory to be aligned.)
        if bytes.is_empty() { Ok(&[]) } else { bytemuck::try_cast_slice(bytes).map_err(|_| hostfn::Error::Arg(i, what)) }
    }
}

impl hostfn::Args for JscArgs<'_> {
    fn absent(&self, i: usize) -> bool {
        self.args.get(i).is_none_or(|&v| unsafe { val_is_nullish(self.ctx, v) })
    }
    fn num(&self, i: usize) -> hostfn::Result<f64> {
        let v = self.of(i, JS_TYPE_NUMBER, "a number")?;
        Ok(unsafe { JSValueToNumber(self.ctx, v, ptr::null_mut()) })
    }
    fn bool(&self, i: usize) -> hostfn::Result<bool> {
        let v = self.of(i, JS_TYPE_BOOLEAN, "a boolean")?;
        Ok(unsafe { JSValueToBoolean(self.ctx, v) })
    }
    fn string(&self, i: usize) -> hostfn::Result<String> {
        let v = self.of(i, JS_TYPE_STRING, "a string")?;
        unsafe {
            let mut exc: JSValueRef = ptr::null();
            let s = JSValueToStringCopy(self.ctx, v, &mut exc);
            if s.is_null() || !exc.is_null() { Err(hostfn::Error::Arg(i, "a string")) } else { Ok(JsStr(s).to_rust()) }
        }
    }
    fn json(&self, i: usize) -> hostfn::Result<serde_json::Value> {
        if self.held.get() {
            return Err(hostfn::Error::Other(anyhow!("a descriptor read after a typed array (hostfn.rs `Args`)")));
        }
        let Some(&v) = self.args.get(i).filter(|&&v| unsafe { !val_is_nullish(self.ctx, v) }) else { return Ok(serde_json::Value::Null) };
        unsafe {
            let mut exc: JSValueRef = ptr::null();
            let js = JSValueCreateJSONString(self.ctx, v, 0, &mut exc);
            if !exc.is_null() || js.is_null() {
                // (A getter that threw, a cycle, or a value JSON has no word for, as a function is.)
                return if exc.is_null() { Ok(serde_json::Value::Null) } else { Err(hostfn::Error::Arg(i, "a descriptor")) };
            }
            serde_json::from_str(&JsStr(js).to_rust()).map_err(|_| hostfn::Error::Arg(i, "a descriptor"))
        }
    }
    fn f32s(&self, i: usize) -> hostfn::Result<&[f32]> {
        self.elements(i, TYPED_FLOAT32, "a Float32Array")
    }
    fn u32s(&self, i: usize) -> hostfn::Result<&[u32]> {
        self.elements(i, TYPED_UINT32, "a Uint32Array")
    }
    fn bytes(&self, i: usize) -> hostfn::Result<&[u8]> {
        self.typed(i, &[TYPED_UINT8, TYPED_UINT8_CLAMPED], "a Uint8Array")
    }
}

unsafe fn format_exception(ctx: JSContextRef, exc: JSValueRef) -> anyhow::Error {
    let msg = val_to_string(ctx, exc).unwrap_or_else(|_| "JavaScript exception".into());
    let mut e2: JSValueRef = ptr::null();
    if JSValueGetType(ctx, exc) > JS_TYPE_NULL {
        let obj = JSValueToObject(ctx, exc, &mut e2);
        if e2.is_null() && !obj.is_null() {
            let sk = JsStr::new("stack");
            let sv = JSObjectGetProperty(ctx, obj, sk.0, &mut e2);
            if e2.is_null() && !val_is_nullish(ctx, sv) {
                if let Ok(stack) = val_to_string(ctx, sv) {
                    if !stack.trim().is_empty() {
                        return anyhow!("{msg}\n{stack}");
                    }
                }
            }
        }
    }
    anyhow!("{msg}")
}

pub struct JscHost {
    group: JSContextGroupRef,
    ctx: JSGlobalContextRef,
    fn_class: JSClassRef,
    budget: Rc<Budget>,
    pub info: serde_json::Value,
    pub world: Rc<RefCell<World>>,
    pub voxels: Rc<RefCell<crate::voxel::VoxelWorld>>,
    pub physics: Rc<RefCell<Option<crate::physics::PhysicsWorld>>>,
    pub rendering: crate::live::RenderingControl,
    pub posts: Rc<RefCell<Vec<String>>>,
}

/// The script's clock for one entry (script.rs `Budget`, as this engine keeps time: the group's execution time limit,
/// which runs from the entry into the script and through the engine's calls it makes).
struct Budget {
    group: JSContextGroupRef,
    ctx: Cell<JSContextRef>,
    /// The limit ran out and the script was ended.
    up: Cell<bool>,
    /// What is left of the entry's time when the slice running now is spent, µs (the limit is set a slice at a
    /// time, `SLICE_US` at most, so that the heap is looked at while a long entry runs), and the slice's length.
    left: Cell<u64>,
    slice: Cell<u64>,
    /// Engine time of this entry's voxel calls that the script has not been given back yet, and all it was lent, µs.
    owed: Cell<u64>,
    lent: Cell<u64>,
    /// The most the script's heap may hold, bytes (`THREERT_SCRIPT_MB`, as QuickJS's limit), and whether it held
    /// more and the script was ended for it.
    heap_cap: Cell<u64>,
    heap_over: Cell<bool>,
}

/// How long a script runs between two looks at its heap, µs of its time.
const SLICE_US: u64 = 100_000;

/// The bytes the script's heap holds (its objects and what they hold outside it), by the engine's own count.
unsafe fn heap_bytes(ctx: JSContextRef) -> u64 {
    let stats = JSGetMemoryUsageStatistics(ctx);
    if stats.is_null() {
        return 0;
    }
    let key = JsStr::new("heapSize");
    let mut exc: JSValueRef = ptr::null();
    let v = JSObjectGetProperty(ctx, stats, key.0, &mut exc);
    if v.is_null() || !exc.is_null() {
        return 0;
    }
    let n = JSValueToNumber(ctx, v, &mut exc);
    if n.is_finite() && n > 0.0 { n as u64 } else { 0 }
}

/// The engine's time inside a voxel call is not the script's (script.rs `Lent`): noted when the call returns or
/// throws, up to `LEND_US` in all for the entry, and given back when the limit runs out (`time_is_up`).
struct Lent<'a>(&'a Budget, Instant);

impl<'a> Lent<'a> {
    fn new(budget: &'a Budget) -> Self {
        Lent(budget, Instant::now())
    }
}

impl Drop for Lent<'_> {
    fn drop(&mut self) {
        let give = (self.1.elapsed().as_micros() as u64).min(LEND_US.saturating_sub(self.0.lent.get()));
        self.0.owed.set(self.0.owed.get() + give);
        self.0.lent.set(self.0.lent.get() + give);
    }
}

/// A slice of the entry's time ran out (called on the script's thread, at its next loop or call). A script whose heap
/// is over its cap is ended. Else, with time left for the entry, or engine time owed to it, the script runs on for the
/// next slice; with none it is ended.
unsafe extern "C" fn time_is_up(ctx: JSContextRef, context: *mut c_void) -> bool {
    let budget = &*(context as *const Budget);
    if heap_bytes(if ctx.is_null() { budget.ctx.get() } else { ctx }) > budget.heap_cap.get() {
        budget.heap_over.set(true);
        return true;
    }
    let left = budget.left.get() + budget.owed.replace(0);
    if left == 0 {
        budget.up.set(true);
        return true;
    }
    budget.arm(left, context);
    false
}

impl Budget {
    /// The next slice of an entry that has `left` µs: the limit set to it, the rest kept for after.
    unsafe fn arm(&self, left: u64, context: *mut c_void) {
        let slice = left.min(SLICE_US);
        (self.slice.set(slice), self.left.set(left - slice));
        JSContextGroupSetExecutionTimeLimit(self.group, slice as f64 / 1e6, Some(time_is_up), context);
    }
}

struct TimeLimitGuard {
    group: JSContextGroupRef,
}

impl Drop for TimeLimitGuard {
    fn drop(&mut self) {
        if !self.group.is_null() {
            unsafe { JSContextGroupClearExecutionTimeLimit(self.group) };
        }
    }
}

impl Drop for JscHost {
    fn drop(&mut self) {
        unsafe {
            if !self.ctx.is_null() {
                JSGlobalContextRelease(self.ctx);
            }
            if !self.group.is_null() {
                JSContextGroupRelease(self.group);
            }
            if !self.fn_class.is_null() {
                JSClassRelease(self.fn_class);
            }
        }
    }
}

impl JscHost {
    pub fn new(bundle: &str) -> Result<Self> {
        unsafe {
            let mut def = kJSClassDefinitionEmpty;
            def.finalize = Some(finalize_callback);
            def.call_as_function = Some(invoke_callback);
            let fn_class = JSClassCreate(&def);
            let group = JSContextGroupCreate();
            if group.is_null() {
                JSClassRelease(fn_class);
                return Err(anyhow!("JavaScriptCore: failed to create JSContextGroup"));
            }
            let ctx = JSGlobalContextCreateInGroup(group, ptr::null_mut());
            if ctx.is_null() {
                JSContextGroupRelease(group);
                JSClassRelease(fn_class);
                return Err(anyhow!("JavaScriptCore: failed to create JSGlobalContext"));
            }

            let world = Rc::new(RefCell::new(World::default()));
            let voxels = Rc::new(RefCell::new(crate::voxel::VoxelWorld::default()));
            let physics: Rc<RefCell<Option<crate::physics::PhysicsWorld>>> = Default::default();
            let rendering: crate::live::RenderingControl = Default::default();
            let posts: Rc<RefCell<Vec<String>>> = Default::default();

            let mut host = Self {
                group,
                ctx,
                fn_class,
                budget: Rc::new(Budget {
                    group,
                    ctx: Cell::new(ctx.cast_const()),
                    up: Cell::new(false),
                    left: Cell::new(0),
                    slice: Cell::new(0),
                    owed: Cell::new(0),
                    lent: Cell::new(0),
                    // (1 GiB, or THREERT_SCRIPT_MB: script.rs `load` has the same for QuickJS.)
                    heap_cap: Cell::new((std::env::var("THREERT_SCRIPT_MB").ok().and_then(|v| v.parse::<u64>().ok()).unwrap_or(1024)) << 20),
                    heap_over: Cell::new(false),
                }),
                info: serde_json::Value::Null,
                world,
                voxels,
                physics,
                rendering,
                posts,
            };
            host.install_globals()?;
            host.with_budget(SETUP_MS, || {
                host.eval(PRELUDE, "threert://prelude.js")?;
                host.eval(bundle, "threert://bundle.js")?;
                host.sync_if_present()?;
                Ok(())
            })?;
            let desc = host.with_budget(EVENT_MS, || host.call_threert_str("describe", &[]))?;
            host.info = serde_json::from_str(&desc)?;
            Ok(host)
        }
    }

    /// (Tests: the cap on the script's heap, MB.)
    #[cfg(test)]
    pub(crate) fn set_heap_cap_mb(&self, mb: u64) {
        self.budget.heap_cap.set(mb << 20);
    }

    /// One entry into the script, under its budget: a script still running when it is spent is ended, and the entry
    /// fails with "interrupted". The host is as usable after as before.
    fn with_budget<T>(&self, limit_ms: u64, f: impl FnOnce() -> Result<T>) -> Result<T> {
        let b = &self.budget;
        (b.up.set(false), b.heap_over.set(false), b.owed.set(0), b.lent.set(0));
        unsafe { b.arm(limit_ms.max(1) * 1000, Rc::as_ptr(b) as *mut c_void) };
        let _guard = TimeLimitGuard { group: self.group };
        match f() {
            Err(e) if b.heap_over.get() => Err(anyhow!("out of memory (the script's heap is over {} MB): {e}", b.heap_cap.get() >> 20)),
            Err(e) if b.up.get() => Err(anyhow!("interrupted (the script's time is up: {limit_ms} ms): {e}")),
            r => r,
        }
    }

    unsafe fn set_fn(
        &self,
        target: JSObjectRef,
        name: &str,
        f: impl Fn(JSContextRef, &[JSValueRef]) -> std::result::Result<JSValueRef, JsErr> + 'static,
    ) {
        let boxed: CallbackFn = Box::new(f);
        let fn_obj = JSObjectMake(self.ctx, self.fn_class, Box::into_raw(Box::new(boxed)).cast());
        let key = JsStr::new(name);
        let mut exc: JSValueRef = ptr::null();
        JSObjectSetProperty(self.ctx, target, key.0, fn_obj.cast(), 0, &mut exc);
    }

    /// The host's globals and the engine API (hostfn.rs: each function once, for this engine and the other).
    unsafe fn install_globals(&self) -> Result<()> {
        let state = hostfn::State {
            world: self.world.clone(),
            voxels: self.voxels.clone(),
            physics: self.physics.clone(),
            rendering: self.rendering.clone(),
            posts: self.posts.clone(),
            epoch: Instant::now(),
        };
        let g = JSContextGetGlobalObject(self.ctx);
        self.install(g, "", hostfn::globals(&state));
        let eng = JSObjectMake(self.ctx, ptr::null_mut(), ptr::null_mut());
        self.install(eng, "engine.", hostfn::engine(&state));
        let key = JsStr::new("__engine");
        let mut exc: JSValueRef = ptr::null();
        JSObjectSetProperty(self.ctx, g, key.0, eng.cast(), 0, &mut exc);
        if !exc.is_null() {
            return Err(format_exception(self.ctx, exc));
        }
        Ok(())
    }

    /// `fns` set on `target` as this engine's functions, each named `prefix` + its name in what it throws. One that
    /// lends its time does so here (`Lent`), whichever function it is.
    unsafe fn install(&self, target: JSObjectRef, prefix: &'static str, fns: Vec<hostfn::HostFn>) {
        for f in fns {
            let (name, budget) = (f.name, self.budget.clone());
            self.set_fn(target, name, move |ctx, args| {
                let _lent = f.lends.then(|| Lent::new(&budget));
                let ret = (f.call)(&JscArgs { ctx, args, held: Cell::new(false) }).map_err(|e| match e.describe(&format!("{prefix}{}", f.name)) {
                    (Some("TypeError"), m) => JsErr::Type(m),
                    (Some(_), m) => JsErr::Range(m),
                    (None, m) => JsErr::Message(m),
                })?;
                match ret {
                    hostfn::Ret::None => Ok(JSValueMakeUndefined(ctx)),
                    hostfn::Ret::Bool(b) => Ok(JSValueMakeBoolean(ctx, b)),
                    hostfn::Ret::Num(n) => Ok(JSValueMakeNumber(ctx, n)),
                    hostfn::Ret::Str(s) => Ok(JSValueMakeString(ctx, JsStr::new(&s).0)),
                    hostfn::Ret::F32s(v) => make_f32_typed_array(ctx, v),
                    hostfn::Ret::Bytes(v) => make_u8_typed_array(ctx, v),
                    hostfn::Ret::Buffer(v) => make_array_buffer(ctx, v),
                }
            });
        }
    }

    pub fn eval(&self, code: &str, url: &str) -> Result<JSValueRef> {
        unsafe {
            let s = JsStr::new(code);
            let u = JsStr::new(url);
            let mut exc: JSValueRef = ptr::null();
            let v = JSEvaluateScript(self.ctx, s.0, ptr::null_mut(), u.0, 1, &mut exc);
            if !exc.is_null() {
                return Err(format_exception(self.ctx, exc));
            }
            Ok(v)
        }
    }

    unsafe fn threert_obj(&self) -> Result<JSObjectRef> {
        let g = JSContextGetGlobalObject(self.ctx);
        let k = JsStr::new("__threert");
        let mut exc: JSValueRef = ptr::null();
        let v = JSObjectGetProperty(self.ctx, g, k.0, &mut exc);
        if !exc.is_null() {
            return Err(format_exception(self.ctx, exc));
        }
        if val_is_nullish(self.ctx, v) {
            return Err(anyhow!("globalThis.__threert is not installed"));
        }
        let obj = JSValueToObject(self.ctx, v, &mut exc);
        if !exc.is_null() || obj.is_null() {
            return Err(anyhow!("globalThis.__threert is not an object"));
        }
        Ok(obj)
    }

    unsafe fn call_threert_opt(&self, method: &str, args: &[JSValueRef]) -> Result<Option<JSValueRef>> {
        let host = self.threert_obj()?;
        let k = JsStr::new(method);
        let mut exc: JSValueRef = ptr::null();
        let fn_val = JSObjectGetProperty(self.ctx, host, k.0, &mut exc);
        if !exc.is_null() {
            return Err(format_exception(self.ctx, exc));
        }
        if val_is_nullish(self.ctx, fn_val) {
            return Ok(None);
        }
        let fn_obj = JSValueToObject(self.ctx, fn_val, &mut exc);
        if !exc.is_null() || fn_obj.is_null() || !JSObjectIsFunction(self.ctx, fn_obj) {
            return Ok(None);
        }
        let res = JSObjectCallAsFunction(
            self.ctx,
            fn_obj,
            host,
            args.len(),
            if args.is_empty() { ptr::null() } else { args.as_ptr() },
            &mut exc,
        );
        if !exc.is_null() {
            return Err(format_exception(self.ctx, exc));
        }
        Ok(Some(res))
    }

    unsafe fn call_threert_str(&self, method: &str, args: &[JSValueRef]) -> Result<String> {
        let v = self
            .call_threert_opt(method, args)?
            .ok_or_else(|| anyhow!("__threert.{method} is not defined"))?;
        val_to_string(self.ctx, v).map_err(|_| anyhow!("__threert.{method}: result cannot be converted to string"))
    }

    unsafe fn sync_if_present(&self) -> Result<()> {
        let g = JSContextGetGlobalObject(self.ctx);
        let k = JsStr::new("__threert");
        let mut exc: JSValueRef = ptr::null();
        let v = JSObjectGetProperty(self.ctx, g, k.0, &mut exc);
        if exc.is_null() && !val_is_nullish(self.ctx, v) {
            let _ = self.call_threert_opt("sync", &[])?;
        }
        Ok(())
    }

    pub fn setup(&self, room: &str, seed: Option<u32>) -> Result<f64> {
        let t = Instant::now();
        self.with_budget(SETUP_MS, || unsafe {
            let rs = JsStr::new(room);
            let a0 = JSValueMakeString(self.ctx, rs.0);
            let a1 = match seed {
                Some(s) => JSValueMakeNumber(self.ctx, s as f64),
                None => JSValueMakeUndefined(self.ctx),
            };
            let _ = self.call_threert_str("setup", &[a0, a1])?;
            self.sync_if_present()?;
            Ok(())
        })?;
        Ok(t.elapsed().as_secs_f64() * 1000.0)
    }

    pub fn event(&self, kind: &str, payload: &serde_json::Value) -> Result<EventOut> {
        let t = Instant::now();
        let ts = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0.0, |d| d.as_millis() as f64);
        let json = self.with_budget(EVENT_MS, || unsafe {
            let ks = JsStr::new(kind);
            let ps = JsStr::new(&payload.to_string());
            let args = [
                JSValueMakeString(self.ctx, ks.0),
                JSValueMakeString(self.ctx, ps.0),
                JSValueMakeNumber(self.ctx, ts),
            ];
            let res = self.call_threert_str("event", &args)?;
            self.sync_if_present()?;
            Ok(res)
        })?;
        let v: serde_json::Value = serde_json::from_str(&json)?;
        let log: Vec<String> = serde_json::from_value(v["log"].clone()).unwrap_or_default();
        Ok(EventOut { log, seq: v["seq"].as_i64().unwrap_or(-1), ms: t.elapsed().as_secs_f64() * 1000.0 })
    }

    pub fn commit(&self, writes: &serde_json::Value, seq: i64) -> Result<()> {
        self.with_budget(EVENT_MS, || unsafe {
            let ws = JsStr::new(&writes.to_string());
            let args = [JSValueMakeString(self.ctx, ws.0), JSValueMakeNumber(self.ctx, seq as f64)];
            let _ = self.call_threert_opt("commit", &args)?;
            Ok(())
        })
    }

    pub fn set_state(&self, state: &serde_json::Value, seq: i64) -> Result<()> {
        self.with_budget(EVENT_MS, || unsafe {
            let ss = JsStr::new(&state.to_string());
            let args = [JSValueMakeString(self.ctx, ss.0), JSValueMakeNumber(self.ctx, seq as f64)];
            let _ = self.call_threert_opt("setState", &args)?;
            Ok(())
        })
    }

    pub fn state(&self) -> Result<(serde_json::Value, i64)> {
        let s = self.with_budget(EVENT_MS, || unsafe { self.call_threert_str("state", &[]) })?;
        let v: serde_json::Value = serde_json::from_str(&s)?;
        Ok((v["state"].clone(), v["seq"].as_i64().unwrap_or(0)))
    }

    pub fn seek(&self, t: f32) -> Result<()> {
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0.0, |d| d.as_millis() as f64);
        self.with_budget(FRAME_MS, || unsafe {
            let args = [JSValueMakeNumber(self.ctx, t as f64), JSValueMakeNumber(self.ctx, now)];
            let _ = self.call_threert_opt("seek", &args)?;
            self.sync_if_present()?;
            Ok(())
        })
    }

    pub fn frame(&self, dt: f32) -> Result<()> {
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0.0, |d| d.as_millis() as f64);
        self.with_budget(FRAME_MS, || unsafe {
            let args = [JSValueMakeNumber(self.ctx, dt as f64), JSValueMakeNumber(self.ctx, now)];
            let _ = self.call_threert_opt("frame", &args)?;
            self.sync_if_present()?;
            Ok(())
        })
    }

    pub fn host_messages(&self, messages: &[serde_json::Value]) -> Result<()> {
        if messages.is_empty() {
            return Ok(());
        }
        let ts = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0.0, |d| d.as_millis() as f64);
        let list = serde_json::Value::Array(messages.to_vec()).to_string();
        self.with_budget(EVENT_MS, || unsafe {
            let ls = JsStr::new(&list);
            let args = [JSValueMakeString(self.ctx, ls.0), JSValueMakeNumber(self.ctx, ts)];
            let _ = self.call_threert_opt("hostMessages", &args)?;
            self.sync_if_present()?;
            Ok(())
        })
    }

    pub fn outline(&self) -> Result<String> {
        self.with_budget(EVENT_MS, || unsafe { self.call_threert_str("outline", &[]) })
    }

    pub fn inspect(&self, name: &str) -> Result<String> {
        self.with_budget(EVENT_MS, || unsafe {
            let ns = JsStr::new(name);
            let args = [JSValueMakeString(self.ctx, ns.0)];
            self.call_threert_str("inspect", &args)
        })
    }

    pub fn edit(&self, name: &str, prop: &str, value: &serde_json::Value) -> Result<()> {
        self.with_budget(EVENT_MS, || unsafe {
            let ns = JsStr::new(name);
            let ps = JsStr::new(prop);
            let vs = JsStr::new(&value.to_string());
            let args = [
                JSValueMakeString(self.ctx, ns.0),
                JSValueMakeString(self.ctx, ps.0),
                JSValueMakeString(self.ctx, vs.0),
            ];
            let _ = self.call_threert_opt("edit", &args)?;
            Ok(())
        })
    }
}
