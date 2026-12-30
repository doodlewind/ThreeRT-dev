//! `__native.net`: fetch, WebSocket and clipboard for `runtime/js/net.ts`.
//!
//! With the feature `transport` a page's connections are this crate's own (`transport/`). Without it they are the
//! host's: the Android, iOS and Windows clients answer requests in their shells, under their own rules, and feed the
//! results into the same handler, `handler(kind, id, ...)`. A host may do both: a game that is an Android app of its own
//! gets its files from the shell and the rest from here (android/runtime/files.ts).

#[cfg_attr(not(feature = "transport"), allow(dead_code))]
mod clipboard;
#[cfg(feature = "transport")]
mod transport;

use std::cell::RefCell;
use std::sync::Mutex;

use jsc::{Ctx, Persistent, TypedArrayType, Value};

#[cfg(feature = "transport")]
pub use transport::finish;
/// On Android it is Java that says whom to trust. This is the way to it, from before the first connection.
#[cfg(all(feature = "transport", target_os = "android"))]
pub use rustls_platform_verifier::android::init_with_env as init_trust;

#[cfg(target_os = "android")]
/// Decodes a Brotli stream from `input` into `output`, at most `max_bytes` decoded bytes; returns how many. For files
/// too large to hold twice in memory (a GitHub project's package, android Projects.java).
pub fn brotli_decompress_stream(input: impl std::io::Read, mut output: impl std::io::Write, max_bytes: u64) -> Result<u64, String> {
    use std::io::Read;
    let mut dec = brotli_decompressor::Decompressor::new(input, 1 << 16);
    let mut buf = vec![0u8; 1 << 16];
    let mut total = 0u64;
    loop {
        let n = dec.read(&mut buf).map_err(|e| format!("brotli: {e}"))?;
        if n == 0 {
            output.flush().map_err(|e| e.to_string())?;
            return Ok(total);
        }
        total += n as u64;
        if total > max_bytes {
            return Err("brotli exceeds resource budget".into());
        }
        output.write_all(&buf[..n]).map_err(|e| e.to_string())?;
    }
}

#[cfg(target_os = "android")]
/// Decompress Brotli bytes bounded by `max_bytes` so compressed game scripts and JSON/GLB assets
/// transfer 25-35% faster on Android HTTP clients.
pub fn brotli_decompress(data: &[u8], max_bytes: usize) -> Result<Vec<u8>, String> {
    use std::io::Read;
    let mut dec = brotli_decompressor::Decompressor::new(data, 16384);
    let mut out = Vec::with_capacity((data.len() * 3).min(max_bytes).min(8 << 20));
    let mut buf = [0u8; 32768];
    loop {
        let n = dec.read(&mut buf).map_err(|e| format!("brotli: {e}"))?;
        if n == 0 {
            return Ok(out);
        }
        if out.len() + n > max_bytes {
            return Err("brotli exceeds resource budget".into());
        }
        out.extend_from_slice(&buf[..n]);
    }
}

thread_local! {
    static HANDLER: RefCell<Option<Persistent>> = const { RefCell::new(None) };
}

static USER_AGENT: Mutex<String> = Mutex::new(String::new());

/// The page's `navigator.userAgent` (also used for proxy tunnels).
pub fn user_agent() -> String {
    let ua = USER_AGENT.lock().unwrap();
    if ua.is_empty() {
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) ThreeRT/0.1 Safari/605.1.15".into()
    } else {
        ua.clone()
    }
}

#[cfg(feature = "transport")]
fn dispatch(c: Ctx, args: &[Value]) {
    let Some(h) = HANDLER.with(|h| h.borrow().as_ref().map(|p| p.get())) else { return };
    if let Err(e) = c.call(h, None, args) {
        rt::report("net event", &e);
    }
}

/// A JS string as UTF-8 (lone surrogates become U+FFFD, like a USVString).
fn utf8(c: Ctx, v: Value) -> String {
    String::from_utf16_lossy(v.to_js_string(c).utf16())
}

fn arg(a: &[Value], i: usize, c: Ctx) -> Value {
    a.get(i).copied().unwrap_or_else(|| c.undefined())
}

/// The functions a host answers itself, until it puts its own in their place.
#[cfg(not(feature = "transport"))]
fn install_transport(c: Ctx, net: Value) {
    for name in ["fetch", "wsOpen", "wsSend"] {
        net.set(c, name, c.function(move |_, _, _| Err(format!("{name}: the host has no transport"))));
    }
    for name in ["fetchAbort", "wsClose", "probeSockets"] {
        net.set(c, name, c.function(|c, _, _| Ok(c.undefined())));
    }
    net.set(c, "wsBuffered", c.function(|c, _, _| Ok(c.num(0.0))));
}

fn reset() {
    HANDLER.with(|h| h.borrow_mut().take());
    #[cfg(feature = "transport")]
    transport::reset();
}

/// Define this module's native functions on `__native.net`.
pub fn install(c: Ctx, native: Value) {
    rt::on_reset(reset);
    let net = c.object();
    native.set(c, "net", net);
    let def = |name: &str, f: Value| net.set(c, name, f);
    // A host that answers requests itself (the Android and iOS game shells) feeds
    // the results into the regular net.ts dispatcher.
    def("dispatch", c.function(|c, _, args| {
        let f = HANDLER.with(|h| h.borrow().as_ref().map(|p| p.get())).ok_or("net handler is not installed")?;
        c.call(f, None, args)
    }));

    def("setHandler", c.function(|c, _, a| {
        let f = arg(a, 0, c);
        if !f.is_function(c) {
            return Err("setHandler: not a function".into());
        }
        // On Android JSC the native callback's JSContextRef is an ExecState
        // valid only until this callback returns. Unprotect with the long-lived
        // global context of the same realm, including during page teardown.
        let owner = rt::ctx().unwrap_or(c);
        HANDLER.with(|h| *h.borrow_mut() = Some(Persistent::new(owner, f)));
        let ua = arg(a, 1, c);
        if !ua.is_nullish(c) {
            *USER_AGENT.lock().unwrap() = ua.to_string(c);
        }
        Ok(c.undefined())
    }));

    #[cfg(feature = "transport")]
    transport::install(c, net);
    #[cfg(not(feature = "transport"))]
    install_transport(c, net);

    // Text <-> UTF-8 without per-byte JavaScript.
    def("utf8Decode", c.function(|c, _, a| {
        let Some(b) = arg(a, 0, c).bytes(c) else { return Ok(c.str("")) };
        let b = b.strip_prefix(b"\xEF\xBB\xBF").unwrap_or(b);
        let s = String::from_utf8_lossy(b).into_owned();
        Ok(c.str(&s))
    }));
    def("utf8Encode", c.function(|c, _, a| {
        let s = utf8(c, arg(a, 0, c));
        Ok(c.typed_array(TypedArrayType::Uint8, s.len(), s.as_bytes()))
    }));

    def("clipboardWrite", c.function(|c, _, a| {
        let s = utf8(c, arg(a, 0, c));
        Ok(c.bool(clipboard::write(&s)))
    }));
    // A client runs the pages of others: they are not told what the user has copied elsewhere.
    #[cfg(feature = "transport")]
    def("clipboardRead", c.function(|c, _, _| Ok(clipboard::read().map_or(c.null(), |s| c.str(&s)))));
}
