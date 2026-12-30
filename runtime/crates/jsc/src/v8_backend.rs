//! V8 backend implementing the exact same handle/context API as `pocket_guest_jsc::jsc`.
#![allow(non_camel_case_types, clippy::missing_safety_doc)]

use std::cell::{Cell, RefCell};
use std::ffi::c_void;
use std::pin::Pin;
use std::sync::OnceLock;

static PLATFORM: OnceLock<v8::SharedRef<v8::Platform>> = OnceLock::new();

fn init_v8() -> &'static v8::SharedRef<v8::Platform> {
    PLATFORM.get_or_init(|| {
        let platform = v8::new_default_platform(0, false).make_shared();
        v8::V8::initialize_platform(platform.clone());
        v8::V8::initialize();
        platform
    })
}

#[repr(u32)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum JSType {
    Undefined = 0,
    Null,
    Boolean,
    Number,
    String,
    Object,
    Symbol,
    BigInt,
}

#[repr(u32)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TypedArrayType {
    Int8 = 0,
    Int16,
    Int32,
    Uint8,
    Uint8Clamped,
    Uint16,
    Uint32,
    Float32,
    Float64,
    ArrayBuffer,
    None,
    BigInt64,
    BigUint64,
}

/// ECMAScript ToInt32: NaN and infinities are 0, other numbers truncate and wrap modulo 2^32.
pub fn to_int32(n: f64) -> i32 {
    if !n.is_finite() {
        return 0;
    }
    let t = n.trunc();
    if t >= i32::MIN as f64 && t <= i32::MAX as f64 {
        return t as i32;
    }
    t.rem_euclid(4294967296.0) as u64 as u32 as i32
}

/// A JS string owned by native code.
pub struct JsString(Vec<u16>);
impl JsString {
    pub fn new(s: &str) -> Self {
        JsString(s.encode_utf16().collect())
    }
    pub fn from_utf16(u: &[u16]) -> Self {
        JsString(u.to_vec())
    }
    pub fn utf16(&self) -> &[u16] {
        &self.0
    }
    #[allow(clippy::inherent_to_string)]
    pub fn to_string(&self) -> String {
        String::from_utf16_lossy(&self.0)
    }
    pub fn to_string_wtf8_lossy(&self) -> String {
        let mut out = String::with_capacity(self.0.len());
        for unit in char::decode_utf16(self.0.iter().copied()) {
            match unit {
                Ok(ch) => out.push(ch),
                Err(_) => out.push_str("\u{fffd}\u{fffd}\u{fffd}"),
            }
        }
        out
    }
}

pub type NativeResult = Result<Value, String>;
type NativeFn = Box<dyn Fn(Ctx, Value, &[Value]) -> NativeResult>;

struct FnEntry {
    state: *const ContextState,
    func: NativeFn,
}

pub struct ContextState {
    scope: Cell<*mut v8::PinScope<'static, 'static>>,
    depth: Cell<u32>,
    fns: RefCell<Vec<Box<FnEntry>>>,
    _global_ctx: v8::Global<v8::Context>,
}

struct ScopeGuard {
    state: *const ContextState,
    prev: *mut v8::PinScope<'static, 'static>,
}

impl ScopeGuard {
    unsafe fn push(state: *const ContextState, scope: *mut v8::PinScope<'static, 'static>) -> Self {
        let prev = unsafe { (*state).scope.replace(scope) };
        ScopeGuard { state, prev }
    }
}

impl Drop for ScopeGuard {
    fn drop(&mut self) {
        unsafe { (*self.state).scope.set(self.prev) };
    }
}

struct DepthGuard {
    state: *const ContextState,
}

impl DepthGuard {
    unsafe fn enter(state: *const ContextState) -> (Self, u32) {
        let d = unsafe { (*state).depth.get() + 1 };
        unsafe { (*state).depth.set(d) };
        (DepthGuard { state }, d)
    }
}

impl Drop for DepthGuard {
    fn drop(&mut self) {
        unsafe {
            let d = (*self.state).depth.get();
            (*self.state).depth.set(d.saturating_sub(1));
        }
    }
}

/// A borrowed context handle.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct Ctx(pub *const ContextState);

/// A value handle; valid within the active HandleScope or root Context scope.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct Value(pub Option<v8::Local<'static, v8::Value>>);

impl Value {
    #[inline(always)]
    pub const fn none() -> Self {
        Value(None)
    }

    #[inline(always)]
    fn from_local<'s>(v: v8::Local<'s, v8::Value>) -> Self {
        Value(Some(unsafe {
            v.extend_lifetime_unchecked::<v8::Local<'static, v8::Value>>()
        }))
    }

    #[inline(always)]
    fn to_local<'s>(self, scope: &v8::PinScope<'s, '_>) -> v8::Local<'s, v8::Value> {
        match self.0 {
            Some(v) => unsafe { v.extend_lifetime_unchecked::<v8::Local<'s, v8::Value>>() },
            None => v8::undefined(scope).into(),
        }
    }
}

impl Ctx {
    #[inline(always)]
    unsafe fn scope<'a>(self) -> &'a mut v8::PinScope<'static, 'static> {
        unsafe { &mut *(*self.0).scope.get() }
    }

    pub fn global(self) -> Value {
        let scope = unsafe { self.scope() };
        let g = scope.get_current_context().global(scope);
        Value::from_local(g.into())
    }

    pub fn undefined(self) -> Value {
        let scope = unsafe { self.scope() };
        Value::from_local(v8::undefined(scope).into())
    }

    pub fn null(self) -> Value {
        let scope = unsafe { self.scope() };
        Value::from_local(v8::null(scope).into())
    }

    pub fn bool(self, b: bool) -> Value {
        let scope = unsafe { self.scope() };
        Value::from_local(v8::Boolean::new(scope, b).into())
    }

    pub fn num(self, n: f64) -> Value {
        let scope = unsafe { self.scope() };
        Value::from_local(v8::Number::new(scope, n).into())
    }

    #[inline(always)]
    pub fn int32(self, n: i32) -> Value {
        let scope = unsafe { self.scope() };
        Value::from_local(v8::Integer::new(scope, n).into())
    }

    pub fn str(self, s: &str) -> Value {
        let scope = unsafe { self.scope() };
        let v = v8::String::new(scope, s).unwrap_or_else(|| v8::String::empty(scope));
        Value::from_local(v.into())
    }

    pub fn str_utf16(self, s: &[u16]) -> Value {
        let scope = unsafe { self.scope() };
        let v = v8::String::new_from_two_byte(scope, s, v8::NewStringType::Normal)
            .unwrap_or_else(|| v8::String::empty(scope));
        Value::from_local(v.into())
    }

    pub fn json(self, s: &str) -> Value {
        let scope = unsafe { self.scope() };
        let Some(js) = v8::String::new(scope, s) else {
            return self.undefined();
        };
        let tc = std::pin::pin!(v8::TryCatch::new(scope));
        let tc = tc.init();
        match v8::json::parse(&tc, js) {
            Some(v) => Value::from_local(v),
            None => Value::from_local(v8::undefined(&tc).into()),
        }
    }

    pub fn error(self, msg: &str) -> Value {
        let scope = unsafe { self.scope() };
        let m = v8::String::new(scope, msg).unwrap_or_else(|| v8::String::empty(scope));
        Value::from_local(v8::Exception::error(scope, m))
    }

    pub fn object(self) -> Value {
        let scope = unsafe { self.scope() };
        Value::from_local(v8::Object::new(scope).into())
    }

    pub fn array(self, items: &[Value]) -> Value {
        let scope = unsafe { self.scope() };
        let arr = v8::Array::new(scope, items.len() as i32);
        for (i, item) in items.iter().enumerate() {
            let v = item.to_local(scope);
            arr.set_index(scope, i as u32, v);
        }
        Value::from_local(arr.into())
    }

    pub fn function(self, f: impl Fn(Ctx, Value, &[Value]) -> NativeResult + 'static) -> Value {
        let entry = Box::new(FnEntry {
            state: self.0,
            func: Box::new(f),
        });
        let raw = &*entry as *const FnEntry as *mut c_void;
        unsafe { (*self.0).fns.borrow_mut().push(entry) };
        let scope = unsafe { self.scope() };
        let data = v8::External::new(scope, raw);
        let func = v8::Function::builder_raw(fn_trampoline)
            .data(data.into())
            .constructor_behavior(v8::ConstructorBehavior::Throw)
            .build(scope)
            .expect("v8::Function::builder_raw failed");
        Value::from_local(func.into())
    }

    pub fn fast_function<F>(
        self,
        f: F,
        overloads: &'static [v8::fast_api::CFunction],
    ) -> Value
    where
        F: Fn(Ctx, Value, &[Value]) -> NativeResult + 'static,
    {
        let entry = Box::new(FnEntry {
            state: self.0,
            func: Box::new(f),
        });
        let raw = &*entry as *const FnEntry as *mut c_void;
        unsafe { (*self.0).fns.borrow_mut().push(entry) };
        let scope = unsafe { self.scope() };
        let data = v8::External::new(scope, raw);
        let tmpl = v8::FunctionTemplate::builder_raw(fn_trampoline)
            .data(data.into())
            .build_fast(scope, overloads);
        let func = tmpl
            .get_function(scope)
            .expect("v8::FunctionTemplate::get_function failed");
        Value::from_local(func.into())
    }

    pub fn typed_array(self, t: TypedArrayType, len: usize, bytes: &[u8]) -> Value {
        let scope = unsafe { self.scope() };
        let ab = v8::ArrayBuffer::new(scope, bytes.len());
        if !bytes.is_empty() {
            if let Some(dst) = ab.data() {
                unsafe {
                    std::ptr::copy_nonoverlapping(bytes.as_ptr(), dst.as_ptr() as *mut u8, bytes.len());
                }
            }
        }
        let val: v8::Local<v8::Value> = match t {
            TypedArrayType::Int8 => v8::Int8Array::new(scope, ab, 0, len).unwrap().into(),
            TypedArrayType::Int16 => v8::Int16Array::new(scope, ab, 0, len).unwrap().into(),
            TypedArrayType::Int32 => v8::Int32Array::new(scope, ab, 0, len).unwrap().into(),
            TypedArrayType::Uint8 => v8::Uint8Array::new(scope, ab, 0, len).unwrap().into(),
            TypedArrayType::Uint8Clamped => v8::Uint8ClampedArray::new(scope, ab, 0, len).unwrap().into(),
            TypedArrayType::Uint16 => v8::Uint16Array::new(scope, ab, 0, len).unwrap().into(),
            TypedArrayType::Uint32 => v8::Uint32Array::new(scope, ab, 0, len).unwrap().into(),
            TypedArrayType::Float32 => v8::Float32Array::new(scope, ab, 0, len).unwrap().into(),
            TypedArrayType::Float64 => v8::Float64Array::new(scope, ab, 0, len).unwrap().into(),
            TypedArrayType::BigInt64 => v8::BigInt64Array::new(scope, ab, 0, len).unwrap().into(),
            TypedArrayType::BigUint64 => v8::BigUint64Array::new(scope, ab, 0, len).unwrap().into(),
            TypedArrayType::ArrayBuffer | TypedArrayType::None => ab.into(),
        };
        Value::from_local(val)
    }

    pub fn array_buffer(self, bytes: Vec<u8>) -> Value {
        let scope = unsafe { self.scope() };
        if bytes.is_empty() {
            return Value::from_local(v8::ArrayBuffer::new(scope, 0).into());
        }
        let store = v8::ArrayBuffer::new_backing_store_from_vec(bytes).make_shared();
        Value::from_local(v8::ArrayBuffer::with_backing_store(scope, &store).into())
    }

    pub fn eval(self, src: &str, url: &str) -> NativeResult {
        self.run(src, url).map_err(|thrown| self.describe(thrown))
    }

    /// (`crate::run`.)
    pub(crate) fn run(self, src: &str, url: &str) -> Result<Value, Value> {
        let (_dg, depth) = unsafe { DepthGuard::enter(self.0) };
        let outer = unsafe { self.scope() };
        let hs = std::pin::pin!(v8::EscapableHandleScope::new(outer));
        let mut hs = hs.init();
        let ret: Result<v8::Local<v8::Value>, v8::Local<v8::Value>> = {
            let tc = std::pin::pin!(v8::TryCatch::new(&mut hs));
            let mut tc = tc.init();
            let tc_scope_ptr: *mut v8::PinScope<'static, 'static> =
                unsafe { std::mem::transmute(&mut *tc as &mut v8::PinScope) };
            let _sg = unsafe { ScopeGuard::push(self.0, tc_scope_ptr) };

            let name = v8::String::new(&tc, url).unwrap_or_else(|| v8::String::empty(&tc));
            let origin = v8::ScriptOrigin::new(
                &tc,
                name.into(),
                0,
                0,
                false,
                0,
                None,
                false,
                false,
                false,
                None,
            );
            let code = v8::String::new(&tc, src);
            let res = code.and_then(|code| v8::Script::compile(&tc, code, Some(&origin))).and_then(|script| script.run(&tc));
            let text = |text: &str| v8::String::new(&tc, text).unwrap().into();
            if code.is_none() {
                Err(text("The script is too large"))
            } else if tc.has_caught() {
                Err(tc.exception().unwrap_or_else(|| text("JS exception")))
            } else {
                if depth == 1 {
                    tc.perform_microtask_checkpoint();
                }
                Ok(res.unwrap_or_else(|| v8::undefined(&*tc).into()))
            }
        };
        match ret {
            Ok(v) => Ok(Value::from_local(hs.escape(v))),
            Err(e) => Err(Value::from_local(hs.escape(e))),
        }
    }

    pub fn describe(self, e: Value) -> String {
        let msg = e.to_string(self);
        if e.is_object(self) {
            let stack = e.get(self, "stack");
            if !stack.is_undefined(self) {
                let st = stack.to_string(self);
                if !st.is_empty() {
                    if st.starts_with(&msg) {
                        return st;
                    }
                    return format!("{msg}\n{st}");
                }
            }
        }
        msg
    }

    pub fn call(self, f: Value, this: Option<Value>, args: &[Value]) -> NativeResult {
        let (_dg, depth) = unsafe { DepthGuard::enter(self.0) };
        let outer = unsafe { self.scope() };
        let hs = std::pin::pin!(v8::EscapableHandleScope::new(outer));
        let mut hs = hs.init();
        let ret: Result<v8::Local<v8::Value>, String> = {
            let tc = std::pin::pin!(v8::TryCatch::new(&mut hs));
            let mut tc = tc.init();
            let tc_scope_ptr: *mut v8::PinScope<'static, 'static> =
                unsafe { std::mem::transmute(&mut *tc as &mut v8::PinScope) };
            let _sg = unsafe { ScopeGuard::push(self.0, tc_scope_ptr) };

            let fv = f.to_local(&tc);
            let func = v8::Local::<v8::Function>::try_from(fv)
                .map_err(|_| "value is not a function".to_string())?;
            let recv = this
                .map(|t| t.to_local(&tc))
                .unwrap_or_else(|| v8::undefined(&*tc).into());
            let mut stack_args = [v8::undefined(&*tc).into(); 16];
            let res = if args.len() <= stack_args.len() {
                for (i, a) in args.iter().enumerate() {
                    stack_args[i] = a.to_local(&tc);
                }
                func.call(&tc, recv, &stack_args[..args.len()])
            } else {
                let v8_args: Vec<v8::Local<v8::Value>> =
                    args.iter().map(|a| a.to_local(&tc)).collect();
                func.call(&tc, recv, &v8_args)
            };
            if tc.has_caught() {
                let msg = tc
                    .exception()
                    .map(|e| self.describe(Value::from_local(e)))
                    .unwrap_or_else(|| "JS exception".to_string());
                Err(msg)
            } else {
                if depth == 1 {
                    tc.perform_microtask_checkpoint();
                }
                Ok(res.unwrap_or_else(|| v8::undefined(&*tc).into()))
            }
        };
        match ret {
            Ok(v) => Ok(Value::from_local(hs.escape(v))),
            Err(e) => Err(e),
        }
    }

    pub fn gc(self) {
        let scope = unsafe { self.scope() };
        scope.low_memory_notification();
    }

    pub(crate) fn isolate_handle(self) -> v8::IsolateHandle {
        unsafe { self.scope() }.thread_safe_handle()
    }

    /// Drain pending V8 foreground platform tasks (concurrent TurboFan code
    /// installation, incremental GC/sweeping, FinalizationRegistry).
    pub fn pump_platform(self) {
        if let Some(platform) = PLATFORM.get() {
            let scope = unsafe { self.scope() };
            while v8::Platform::pump_message_loop(platform, &*scope, false) {}
        }
    }
}

unsafe extern "C" fn fn_trampoline(info: *const v8::FunctionCallbackInfo) {
    let info = unsafe { &*info };
    let parts = info.get_parts();
    let scope = std::pin::pin!(unsafe { v8::CallbackScope::new(&parts) });
    let mut scope = scope.init();
    let args = v8::FunctionCallbackArguments::from_function_callback_info_parts(info, &parts);
    let mut rv = parts.return_value;
    let ext = unsafe { v8::Local::<v8::External>::cast_unchecked(parts.data) };
    let entry = unsafe { &*(ext.value() as *const FnEntry) };
    let scope_ref: &mut v8::PinScope = &mut scope;
    let scope_ptr: *mut v8::PinScope<'static, 'static> = unsafe { std::mem::transmute(scope_ref) };
    let _sg = unsafe { ScopeGuard::push(entry.state, scope_ptr) };

    let c = Ctx(entry.state);
    let this = Value::from_local(args.this().into());
    let argc = parts.length.max(0) as usize;
    let mut stack_vals = [Value::none(); 16];
    let result = if argc <= stack_vals.len() {
        for i in 0..argc {
            stack_vals[i] = Value::from_local(args.get(i as i32));
        }
        (entry.func)(c, this, &stack_vals[..argc])
    } else {
        let mut heap_vals = Vec::with_capacity(argc);
        for i in 0..argc {
            heap_vals.push(Value::from_local(args.get(i as i32)));
        }
        (entry.func)(c, this, &heap_vals)
    };

    match result {
        Ok(v) => {
            if let Some(l) = v.0 {
                rv.set(unsafe { l.extend_lifetime_unchecked::<v8::Local<v8::Value>>() });
            }
        }
        Err(msg) => {
            let scope = unsafe { &mut *scope_ptr };
            let s = v8::String::new(scope, &msg).unwrap_or_else(|| v8::String::empty(scope));
            let err = v8::Exception::error(scope, s);
            scope.throw_exception(err);
        }
    }
}

/// Zero-alloc read access to the bytes of an `ArrayBufferView` or `ArrayBuffer`, using `stack`
/// for small on-heap V8 TypedArrays (<= `v8::TYPED_ARRAY_MAX_SIZE_IN_HEAP` bytes) and returning
/// a zero-copy slice directly into the off-heap backing store for larger views or `ArrayBuffer`s.
/// Safe to call without an active `HandleScope` (e.g. inside V8 Fast API callbacks).
#[inline]
pub fn view_bytes_stack<'a>(
    val: v8::Local<'a, v8::Value>,
    stack: &'a mut [u8; v8::TYPED_ARRAY_MAX_SIZE_IN_HEAP],
) -> Option<&'a [u8]> {
    if val.is_array_buffer_view() {
        let view = unsafe { v8::Local::<v8::ArrayBufferView>::cast_unchecked(val) };
        let (data, size) = unsafe { view.get_contents_raw_parts(stack) };
        if data.is_null() {
            debug_assert_eq!(size, 0);
            return Some(&[]);
        }
        return Some(unsafe { std::slice::from_raw_parts(data, size) });
    }
    if val.is_array_buffer() {
        let ab = unsafe { v8::Local::<v8::ArrayBuffer>::cast_unchecked(val) };
        if ab.was_detached() {
            return None;
        }
        let len = ab.byte_length();
        if len == 0 {
            return Some(&[]);
        }
        let p = ab.data()?.as_ptr() as *const u8;
        return Some(unsafe { std::slice::from_raw_parts(p, len) });
    }
    None
}

impl Value {
    #[inline(always)]
    pub fn is_undefined(self, _c: Ctx) -> bool {
        match self.0 {
            Some(v) => v.is_undefined(),
            None => true,
        }
    }

    #[inline(always)]
    pub fn is_null(self, _c: Ctx) -> bool {
        match self.0 {
            Some(v) => v.is_null(),
            None => false,
        }
    }

    #[inline(always)]
    pub fn is_nullish(self, _c: Ctx) -> bool {
        match self.0 {
            Some(v) => v.is_null_or_undefined(),
            None => true,
        }
    }

    #[inline(always)]
    pub fn is_object(self, _c: Ctx) -> bool {
        match self.0 {
            Some(v) => v.is_object(),
            None => false,
        }
    }

    #[inline(always)]
    pub fn is_array(self, _c: Ctx) -> bool {
        match self.0 {
            Some(v) => v.is_array(),
            None => false,
        }
    }

    pub fn kind(self, _c: Ctx) -> JSType {
        let Some(v) = self.0 else {
            return JSType::Undefined;
        };
        if v.is_undefined() {
            JSType::Undefined
        } else if v.is_null() {
            JSType::Null
        } else if v.is_boolean() {
            JSType::Boolean
        } else if v.is_number() {
            JSType::Number
        } else if v.is_string() {
            JSType::String
        } else if v.is_symbol() {
            JSType::Symbol
        } else if v.is_big_int() {
            JSType::BigInt
        } else {
            JSType::Object
        }
    }

    #[inline(always)]
    pub fn is_function(self, _c: Ctx) -> bool {
        match self.0 {
            Some(v) => v.is_function(),
            None => false,
        }
    }

    #[inline(always)]
    pub fn to_bool(self, c: Ctx) -> bool {
        let Some(v) = self.0 else {
            return false;
        };
        let scope = unsafe { c.scope() };
        v.to_local_ref(scope).boolean_value(scope)
    }

    #[inline(always)]
    pub fn to_num(self, c: Ctx) -> f64 {
        let Some(v) = self.0 else {
            return f64::NAN;
        };
        let scope = unsafe { c.scope() };
        let l = unsafe { v.extend_lifetime_unchecked::<v8::Local<v8::Value>>() };
        l.number_value(scope).unwrap_or(f64::NAN)
    }

    #[inline(always)]
    pub fn to_i32(self, c: Ctx) -> i32 {
        let Some(v) = self.0 else {
            return 0;
        };
        let scope = unsafe { c.scope() };
        let l = unsafe { v.extend_lifetime_unchecked::<v8::Local<v8::Value>>() };
        l.int32_value(scope).unwrap_or(0)
    }

    #[inline(always)]
    pub fn to_u32(self, c: Ctx) -> u32 {
        let Some(v) = self.0 else {
            return 0;
        };
        let scope = unsafe { c.scope() };
        let l = unsafe { v.extend_lifetime_unchecked::<v8::Local<v8::Value>>() };
        l.uint32_value(scope).unwrap_or(0)
    }

    pub fn to_js_string(self, c: Ctx) -> JsString {
        JsString::new(&self.to_string(c))
    }

    pub fn to_string(self, c: Ctx) -> String {
        let Some(v) = self.0 else {
            return String::new();
        };
        let scope = unsafe { c.scope() };
        let l = unsafe { v.extend_lifetime_unchecked::<v8::Local<v8::Value>>() };
        l.to_rust_string_lossy(scope)
    }

    pub fn to_json(self, c: Ctx) -> Option<String> {
        let v = self.0?;
        let scope = unsafe { c.scope() };
        let l = unsafe { v.extend_lifetime_unchecked::<v8::Local<v8::Value>>() };
        let tc = std::pin::pin!(v8::TryCatch::new(scope));
        let tc = tc.init();
        v8::json::stringify(&tc, l).map(|s| s.to_rust_string_lossy(&tc))
    }

    pub fn get(self, c: Ctx, name: &str) -> Value {
        let scope = unsafe { c.scope() };
        let Some(v) = self.0 else {
            return c.undefined();
        };
        let l = unsafe { v.extend_lifetime_unchecked::<v8::Local<v8::Value>>() };
        let Ok(obj) = v8::Local::<v8::Object>::try_from(l) else {
            return c.undefined();
        };
        let Some(k) = v8::String::new(scope, name) else {
            return c.undefined();
        };
        obj.get(scope, k.into())
            .map(Value::from_local)
            .unwrap_or_else(|| c.undefined())
    }

    pub fn set(self, c: Ctx, name: &str, v: Value) {
        let scope = unsafe { c.scope() };
        let Some(lv) = self.0 else { return };
        let l = unsafe { lv.extend_lifetime_unchecked::<v8::Local<v8::Value>>() };
        let Ok(obj) = v8::Local::<v8::Object>::try_from(l) else {
            return;
        };
        let Some(k) = v8::String::new(scope, name) else {
            return;
        };
        let val = v.to_local(scope);
        obj.set(scope, k.into(), val);
    }

    pub fn at(self, c: Ctx, i: u32) -> Value {
        let scope = unsafe { c.scope() };
        let Some(v) = self.0 else {
            return c.undefined();
        };
        let l = unsafe { v.extend_lifetime_unchecked::<v8::Local<v8::Value>>() };
        let Ok(obj) = v8::Local::<v8::Object>::try_from(l) else {
            return c.undefined();
        };
        obj.get_index(scope, i)
            .map(Value::from_local)
            .unwrap_or_else(|| c.undefined())
    }

    pub fn set_at(self, c: Ctx, i: u32, v: Value) {
        let scope = unsafe { c.scope() };
        let Some(lv) = self.0 else { return };
        let l = unsafe { lv.extend_lifetime_unchecked::<v8::Local<v8::Value>>() };
        let Ok(obj) = v8::Local::<v8::Object>::try_from(l) else {
            return;
        };
        let val = v.to_local(scope);
        obj.set_index(scope, i, val);
    }

    pub fn len(self, c: Ctx) -> u32 {
        let Some(v) = self.0 else { return 0 };
        if let Ok(arr) = v8::Local::<v8::Array>::try_from(v) {
            return arr.length();
        }
        self.get(c, "length").to_u32(c)
    }

    pub fn typed_kind(self, _c: Ctx) -> TypedArrayType {
        let Some(v) = self.0 else {
            return TypedArrayType::None;
        };
        if v.is_uint8_array() {
            TypedArrayType::Uint8
        } else if v.is_uint32_array() {
            TypedArrayType::Uint32
        } else if v.is_float32_array() {
            TypedArrayType::Float32
        } else if v.is_int32_array() {
            TypedArrayType::Int32
        } else if v.is_uint16_array() {
            TypedArrayType::Uint16
        } else if v.is_int16_array() {
            TypedArrayType::Int16
        } else if v.is_int8_array() {
            TypedArrayType::Int8
        } else if v.is_uint8_clamped_array() {
            TypedArrayType::Uint8Clamped
        } else if v.is_float64_array() {
            TypedArrayType::Float64
        } else if v.is_big_int64_array() {
            TypedArrayType::BigInt64
        } else if v.is_big_uint64_array() {
            TypedArrayType::BigUint64
        } else if v.is_array_buffer() {
            TypedArrayType::ArrayBuffer
        } else {
            TypedArrayType::None
        }
    }

    /// Zero-alloc read access to the bytes viewed by an `ArrayBufferView` (TypedArray or DataView),
    /// using `ArrayBufferView::get_contents` with a stack buffer for small on-heap views.
    /// Returns `None` for plain `ArrayBuffer` or non-view values.
    #[inline]
    pub fn with_view_bytes<R>(self, _ctx: Ctx, f: impl FnOnce(&[u8]) -> R) -> Option<R> {
        let v = self.0?;
        if !v.is_array_buffer_view() {
            return None;
        }
        let view = unsafe { v8::Local::<v8::ArrayBufferView>::cast_unchecked(v) };
        let mut stack = [0u8; v8::TYPED_ARRAY_MAX_SIZE_IN_HEAP];
        let bytes = view.get_contents(&mut stack);
        if bytes.is_empty() && view.has_buffer() {
            let scope = unsafe { _ctx.scope() };
            if let Some(ab) = view.buffer(scope) {
                if ab.was_detached() {
                    return None;
                }
            }
        }
        Some(f(bytes))
    }

    /// Zero-alloc read access to the bytes viewed by an `ArrayBufferView` or `ArrayBuffer`,
    /// using `view_bytes_stack` with a stack buffer for small on-heap views.
    #[inline]
    pub fn with_buffer_or_view_bytes<R>(self, ctx: Ctx, f: impl FnOnce(&[u8]) -> R) -> Option<R> {
        let v = self.0?;
        if v.is_array_buffer_view() {
            return self.with_view_bytes(ctx, f);
        }
        let mut stack = [0u8; v8::TYPED_ARRAY_MAX_SIZE_IN_HEAP];
        let bytes = view_bytes_stack(v, &mut stack)?;
        Some(f(bytes))
    }

    /// The bytes viewed by an `ArrayBufferView` (TypedArray or DataView).
    /// Returns `None` for plain `ArrayBuffer` (matching `webgpu::args::view` on JSC).
    #[inline]
    pub fn view_bytes<'a>(self, c: Ctx) -> Option<&'a mut [u8]> {
        let v = self.0?;
        let scope = unsafe { c.scope() };
        let l = unsafe { v.extend_lifetime_unchecked::<v8::Local<v8::Value>>() };
        let view = v8::Local::<v8::ArrayBufferView>::try_from(l).ok()?;
        let len = view.byte_length();
        if len == 0 {
            if let Some(ab) = view.buffer(scope) {
                if ab.was_detached() {
                    return None;
                }
            }
            return Some(&mut []);
        }
        let p = view.data() as *mut u8;
        if p.is_null() {
            return None;
        }
        Some(unsafe { std::slice::from_raw_parts_mut(p, len) })
    }

    /// The bytes viewed by a typed array, DataView, or ArrayBuffer; `None` for other values or
    /// detached buffers.
    pub fn bytes<'a>(self, c: Ctx) -> Option<&'a mut [u8]> {
        let v = self.0?;
        let l = unsafe { v.extend_lifetime_unchecked::<v8::Local<v8::Value>>() };
        if let Ok(ab) = v8::Local::<v8::ArrayBuffer>::try_from(l) {
            if ab.was_detached() {
                return None;
            }
            let len = ab.byte_length();
            if len == 0 {
                return Some(&mut []);
            }
            let p = ab.data()?.as_ptr() as *mut u8;
            return Some(unsafe { std::slice::from_raw_parts_mut(p, len) });
        }
        self.view_bytes(c)
    }
}

trait LocalRefExt {
    fn to_local_ref<'s>(self, _scope: &v8::PinScope<'s, '_>) -> v8::Local<'s, v8::Value>;
}

impl LocalRefExt for v8::Local<'static, v8::Value> {
    #[inline(always)]
    fn to_local_ref<'s>(self, _scope: &v8::PinScope<'s, '_>) -> v8::Local<'s, v8::Value> {
        unsafe { self.extend_lifetime_unchecked::<v8::Local<'s, v8::Value>>() }
    }
}

/// A value kept alive across calls (GC root).
pub struct Persistent {
    ctx: Ctx,
    global: v8::Global<v8::Value>,
}

impl Persistent {
    pub fn new(c: Ctx, v: Value) -> Self {
        let scope = unsafe { c.scope() };
        let l = v.to_local(scope);
        let global = v8::Global::new(scope, l);
        Persistent { ctx: c, global }
    }

    pub fn get(&self) -> Value {
        let scope = unsafe { self.ctx.scope() };
        Value::from_local(v8::Local::new(scope, &self.global))
    }
}

/// An owned global context ("a page"): created on navigation, released on teardown.
pub struct Context {
    root_cs: *mut v8::ContextScope<'static, 'static, v8::HandleScope<'static>>,
    root_hs: *mut v8::PinScope<'static, 'static, ()>,
    root_hs_storage: *mut v8::ScopeStorage<v8::HandleScope<'static, ()>>,
    state: *mut ContextState,
    isolate: *mut v8::OwnedIsolate,
}

impl Context {
    pub fn new(_name: &str) -> Self {
        let _ = init_v8();
        let params = v8::CreateParams::default()
            .set_initial_young_generation_size_in_bytes(16 * 1024 * 1024)
            .set_max_young_generation_size_in_bytes(64 * 1024 * 1024);
        let isolate = Box::into_raw(Box::new(v8::Isolate::new(params)));
        let root_hs_storage = Box::into_raw(Box::new(v8::HandleScope::new(unsafe { &mut *isolate })));
        let root_hs_pin = unsafe { Pin::new_unchecked(&mut *root_hs_storage) };
        let root_hs = Box::into_raw(Box::new(root_hs_pin.init()));
        let local_ctx = v8::Context::new(unsafe { &*root_hs }, Default::default());
        let global_ctx = v8::Global::new(unsafe { &*root_hs }, local_ctx);
        let root_cs = Box::into_raw(Box::new(v8::ContextScope::new(
            unsafe { &mut *root_hs },
            local_ctx,
        )));
        let scope_ptr: *mut v8::PinScope<'static, 'static> = unsafe { &mut **root_cs };
        let state = Box::into_raw(Box::new(ContextState {
            scope: Cell::new(scope_ptr),
            depth: Cell::new(0),
            fns: RefCell::new(Vec::new()),
            _global_ctx: global_ctx,
        }));
        Context {
            root_cs,
            root_hs,
            root_hs_storage,
            state,
            isolate,
        }
    }

    pub fn ctx(&self) -> Ctx {
        Ctx(self.state)
    }

    pub fn pump_platform(&self) {
        self.ctx().pump_platform();
    }
}

impl Drop for Context {
    fn drop(&mut self) {
        unsafe {
            // Strict reverse LIFO order: ContextScope -> HandleScope -> Global/Closures -> Isolate.
            drop(Box::from_raw(self.root_cs));
            drop(Box::from_raw(self.root_hs));
            drop(Box::from_raw(self.root_hs_storage));
            drop(Box::from_raw(self.state));
            drop(Box::from_raw(self.isolate));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roundtrip() {
        let cx = Context::new("t");
        let c = cx.ctx();
        let g = c.global();
        g.set(
            c,
            "add",
            c.function(|c, _this, a| Ok(c.num(a[0].to_num(c) + a[1].to_num(c)))),
        );
        let v = c.eval("add(2, 3) + [1,2,3].length", "t.js").unwrap();
        assert_eq!(v.to_num(c), 8.0);
        let ta = c
            .eval("new Float32Array([1, 2, 3]).subarray(1)", "t.js")
            .unwrap();
        let b = ta.bytes(c).unwrap();
        assert_eq!(b.len(), 8);
        assert_eq!(f32::from_le_bytes(b[0..4].try_into().unwrap()), 2.0);
        assert!(c
            .eval("throw new Error('boom')", "t.js")
            .unwrap_err()
            .contains("boom"));
        assert_eq!(
            c.eval(
                "add.apply(null, [1, 2]) + add.call(null, 3, 4) + add.bind(null, 5)(6)",
                "t.js"
            )
            .unwrap()
            .to_num(c),
            21.0
        );
        // microtasks drain when the outermost API call returns
        c.eval(
            "globalThis.flag = 0; Promise.resolve().then(() => flag = 1)",
            "t.js",
        )
        .unwrap();
        assert_eq!(g.get(c, "flag").to_num(c), 1.0);
    }

    #[test]
    fn fast_function_cold_and_turbofan_tierup() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        static SLOW_HITS: AtomicUsize = AtomicUsize::new(0);
        static FAST_HITS: AtomicUsize = AtomicUsize::new(0);

        fn checksum(tag: u32, bytes: &[u8]) -> u32 {
            let mut acc = tag;
            for &b in bytes {
                acc = acc.wrapping_add(b as u32);
            }
            acc
        }

        extern "C" fn fast_sum(
            _recv: v8::Local<v8::Object>,
            tag: u32,
            buf: v8::Local<v8::Value>,
        ) -> u32 {
            FAST_HITS.fetch_add(1, Ordering::Relaxed);
            let mut stack = [0u8; v8::TYPED_ARRAY_MAX_SIZE_IN_HEAP];
            match view_bytes_stack(buf, &mut stack) {
                Some(bytes) => checksum(tag, bytes),
                None => u32::MAX,
            }
        }

        const OVERLOADS: &[v8::fast_api::CFunction] = &[v8::fast_api::CFunction::new(
            fast_sum as *const c_void,
            &v8::fast_api::CFunctionInfo::new(
                v8::fast_api::Type::Uint32.as_info(),
                &[
                    v8::fast_api::Type::V8Value.as_info(),
                    v8::fast_api::Type::Uint32.as_info(),
                    v8::fast_api::Type::V8Value.as_info(),
                ],
                v8::fast_api::Int64Representation::Number,
            ),
        )];

        SLOW_HITS.store(0, Ordering::SeqCst);
        FAST_HITS.store(0, Ordering::SeqCst);

        let cx = Context::new("fast_test");
        let c = cx.ctx();
        let g = c.global();

        g.set(
            c,
            "fastSum",
            c.fast_function(
                |c, _this, args| {
                    SLOW_HITS.fetch_add(1, Ordering::Relaxed);
                    let tag = args.first().copied().unwrap_or(Value::none()).to_u32(c);
                    let sum = args
                        .get(1)
                        .copied()
                        .unwrap_or(Value::none())
                        .with_buffer_or_view_bytes(c, |b| checksum(tag, b))
                        .unwrap_or(u32::MAX);
                    Ok(c.num(sum as f64))
                },
                OVERLOADS,
            ),
        );

        // Verify Value::none() returns undefined without calling rv.set_undefined()
        g.set(c, "retNone", c.function(|_c, _this, _args| Ok(Value::none())));
        assert!(c.eval("retNone() === undefined", "t.js").unwrap().to_bool(c));

        let expected_small = {
            let mut bytes = Vec::with_capacity(16);
            for v in [1.0f32, 2.0, 3.0, 4.0] {
                bytes.extend_from_slice(&v.to_le_bytes());
            }
            checksum(7, &bytes)
        };
        let expected_large = {
            let bytes: Vec<u8> = (0..256).map(|i| (i & 0xff) as u8).collect();
            checksum(11, &bytes)
        };

        // Cold calls (before TurboFan tier-up)
        let cold_small = c
            .eval(
                "globalThis.small = new Float32Array(4); small[0]=1; small[1]=2; small[2]=3; small[3]=4; fastSum(7, small)",
                "t.js",
            )
            .unwrap()
            .to_u32(c);
        assert_eq!(cold_small, expected_small);

        let cold_large = c
            .eval(
                "globalThis.large = new Uint8Array(256); for (let i = 0; i < 256; i++) large[i] = i & 0xff; fastSum(11, large)",
                "t.js",
            )
            .unwrap()
            .to_u32(c);
        assert_eq!(cold_large, expected_large);
        assert!(SLOW_HITS.load(Ordering::SeqCst) >= 2);

        // Hot loop to trigger TurboFan tier-up on both small on-heap (<= 64 B) and large off-heap (> 64 B) views
        let hot_ok = c
            .eval(
                &format!(
                    r#"
                    function run(tag, arr, expected) {{
                        for (let i = 0; i < 20000; i++) {{
                            if (fastSum(tag, arr) !== expected) return false;
                        }}
                        return true;
                    }}
                    run(7, small, {expected_small}) && run(11, large, {expected_large})
                    "#
                ),
                "t.js",
            )
            .unwrap()
            .to_bool(c);
        assert!(hot_ok);
        assert!(
            FAST_HITS.load(Ordering::SeqCst) > 0,
            "expected TurboFan to tier up and invoke fast API callback"
        );
    }

    #[test]
    fn zero_alloc_view_bytes_helpers() {
        let cx = Context::new("view_bytes_test");
        let c = cx.ctx();

        // 1. Small TypedArray (16 bytes <= TYPED_ARRAY_MAX_SIZE_IN_HEAP): must NOT force ArrayBuffer materialization
        let small = c
            .eval(
                "(() => { const a = new Float32Array(4); a[0]=1; a[1]=2; a[2]=3; a[3]=4; return a; })()",
                "t.js",
            )
            .unwrap();
        let view = unsafe { v8::Local::<v8::ArrayBufferView>::cast_unchecked(small.0.unwrap()) };
        let had_buffer = view.has_buffer();
        let small_vals = small
            .with_view_bytes(c, |b| {
                assert_eq!(b.len(), 16);
                b.chunks_exact(4)
                    .map(|ch| f32::from_le_bytes(ch.try_into().unwrap()))
                    .collect::<Vec<_>>()
            })
            .unwrap();
        assert_eq!(small_vals, vec![1.0, 2.0, 3.0, 4.0]);
        assert_eq!(
            view.has_buffer(),
            had_buffer,
            "with_view_bytes must not materialize ArrayBuffer for small TypedArray"
        );

        let small_sum = small
            .with_buffer_or_view_bytes(c, |b| b.len())
            .unwrap();
        assert_eq!(small_sum, 16);
        assert_eq!(
            view.has_buffer(),
            had_buffer,
            "with_buffer_or_view_bytes must not materialize ArrayBuffer for small TypedArray"
        );

        // 2. Small subarray with non-zero byteOffset
        let sub_small = c
            .eval("new Float32Array([10, 20, 30, 40]).subarray(1, 3)", "t.js")
            .unwrap();
        let sub_small_vals = sub_small
            .with_view_bytes(c, |b| {
                assert_eq!(b.len(), 8);
                b.chunks_exact(4)
                    .map(|ch| f32::from_le_bytes(ch.try_into().unwrap()))
                    .collect::<Vec<_>>()
            })
            .unwrap();
        assert_eq!(sub_small_vals, vec![20.0, 30.0]);

        // 3. Large off-heap TypedArray (> 64 B) and subarray with non-zero byteOffset
        let large = c
            .eval(
                "(() => { const a = new Uint8Array(256); for (let i = 0; i < 256; i++) a[i] = i; return a; })()",
                "t.js",
            )
            .unwrap();
        let large_check = large
            .with_view_bytes(c, |b| b.len() == 256 && b[0] == 0 && b[123] == 123 && b[255] == 255)
            .unwrap();
        assert!(large_check);

        let sub_large = c
            .eval(
                "(() => { const a = new Uint8Array(256); for (let i = 0; i < 256; i++) a[i] = i; return a.subarray(17, 97); })()",
                "t.js",
            )
            .unwrap();
        let sub_large_check = sub_large
            .with_buffer_or_view_bytes(c, |b| b.len() == 80 && b[0] == 17 && b[79] == 96)
            .unwrap();
        assert!(sub_large_check);

        // 4. DataView with non-zero byteOffset
        let dv = c
            .eval(
                "(() => { const a = new Uint8Array(32); for (let i = 0; i < 32; i++) a[i] = i + 1; return new DataView(a.buffer, 5, 10); })()",
                "t.js",
            )
            .unwrap();
        let dv_bytes = dv.with_view_bytes(c, |b| b.to_vec()).unwrap();
        assert_eq!(dv_bytes, (6u8..=15u8).collect::<Vec<_>>());

        // 5. Plain ArrayBuffer (non-empty and empty)
        let ab = c
            .eval(
                "(() => { const a = new Uint8Array([9, 8, 7, 6]); return a.buffer; })()",
                "t.js",
            )
            .unwrap();
        assert!(ab.with_view_bytes(c, |_| ()).is_none());
        let ab_bytes = ab.with_buffer_or_view_bytes(c, |b| b.to_vec()).unwrap();
        assert_eq!(ab_bytes, vec![9, 8, 7, 6]);

        let empty_ab = c.eval("new ArrayBuffer(0)", "t.js").unwrap();
        assert!(empty_ab.with_view_bytes(c, |_| ()).is_none());
        assert_eq!(
            empty_ab.with_buffer_or_view_bytes(c, |b| b.len()),
            Some(0)
        );

        let empty_ta = c.eval("new Uint8Array(0)", "t.js").unwrap();
        assert_eq!(empty_ta.with_view_bytes(c, |b| b.len()), Some(0));
        assert_eq!(empty_ta.with_buffer_or_view_bytes(c, |b| b.len()), Some(0));

        // 5b. Detached ArrayBuffer and detached TypedArray return None
        let detached_ab = c
            .eval("(() => { const ab = new ArrayBuffer(16); ab.transfer(); return ab; })()", "t.js")
            .unwrap();
        assert!(detached_ab.with_buffer_or_view_bytes(c, |_| ()).is_none());
        let detached_ta = c
            .eval("(() => { const ab = new ArrayBuffer(16); const ta = new Uint8Array(ab); ab.transfer(); return ta; })()", "t.js")
            .unwrap();
        assert!(detached_ta.with_view_bytes(c, |_| ()).is_none());
        assert!(detached_ta.with_buffer_or_view_bytes(c, |_| ()).is_none());

        // 6. Non-buffer values return None
        for expr in ["42", "'hello'", "null", "undefined", "({})"] {
            let v = c.eval(expr, "t.js").unwrap();
            assert!(v.with_view_bytes(c, |_| ()).is_none());
            assert!(v.with_buffer_or_view_bytes(c, |_| ()).is_none());
        }
    }
}
