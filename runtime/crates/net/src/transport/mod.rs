//! The host's own connections behind `fetch` and `WebSocket` (feature `transport`).
//!
//! Network I/O never runs on the page's thread and never touches JavaScript; results are posted to the page and delivered
//! through its handler, unless it went away meanwhile. A worker is a page here. Bodies and binary messages cross as
//! ArrayBuffers that adopt the Rust allocation (no copy, no per-byte JS work).
//!
//! Who carries it: the crate itself (`own`), or on iOS the system (`apple`). Both offer the same `fetch` and `open`.

// (A Mac has the crate's own, and the system's for the tests.)
#[cfg(any(target_os = "ios", all(test, target_os = "macos")))]
mod apple;
#[cfg(not(target_os = "ios"))]
mod own;
#[cfg(test)]
mod tests;
mod types;

use std::cell::RefCell;
use std::collections::HashMap;
use std::sync::atomic::Ordering;
use std::sync::{Arc, Condvar, Mutex};
use std::time::Duration;

use jsc::{Ctx, Value};

#[cfg(target_os = "ios")]
use apple as carrier;
#[cfg(not(target_os = "ios"))]
use own as carrier;
use carrier::{Cancel, Socket};
use types::{Cmd, Event, Head, NetError, Params, RedirectMode, Request};

use crate::{arg, dispatch, utf8};

// Kinds of native → page events (see `runtime/js/net.ts`).
const FETCH_HEAD: f64 = 1.0;
const FETCH_BODY: f64 = 2.0;
const FETCH_ERROR: f64 = 3.0;
const WS_OPEN: f64 = 10.0;
const WS_TEXT: f64 = 11.0;
const WS_BINARY: f64 = 12.0;
const WS_CLOSE: f64 = 13.0;

/// Requests at once to one server, as in every browser; the others wait for their turn.
const PER_SERVER: usize = 6;

thread_local! {
    static FETCHES: RefCell<HashMap<u32, Arc<Cancel>>> = RefCell::new(HashMap::new());
    static SOCKETS: RefCell<HashMap<u32, Arc<Socket>>> = RefCell::new(HashMap::new());
}

/// Whoever may have sockets: the page and its workers.
static PAGES: Mutex<Vec<rt::PageSender>> = Mutex::new(Vec::new());

/// Has every open socket of the program check its peer.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn probe_all(why: &'static str) {
    let mut pages = PAGES.lock().unwrap();
    pages.retain(rt::PageSender::is_open);
    for page in &*pages {
        page.post(move || probe_sockets(why));
    }
}

/// Ask every open socket of this page to check that its peer is still there (network change, wake).
fn probe_sockets(why: &str) {
    let n = SOCKETS.with(|s| {
        let s = s.borrow();
        for sh in s.values() {
            sh.push(Cmd::Probe);
        }
        s.len()
    });
    if n > 0 {
        eprintln!("[net] {why}: probing {n} WebSocket(s)");
    }
}

/// Run `f` on the page's thread with its context, unless the page is gone.
fn post_page(page: &rt::PageSender, f: impl FnOnce(Ctx) + Send + 'static) {
    page.post(move || {
        if let Some(c) = rt::ctx() {
            f(c);
        }
    });
}

/// Body bytes from a string (UTF-8) or a buffer source.
fn body_bytes(c: Ctx, v: Value) -> Option<Vec<u8>> {
    if v.is_nullish(c) {
        return None;
    }
    if let Some(b) = v.bytes(c) {
        return Some(b.to_vec());
    }
    Some(utf8(c, v).into_bytes())
}

fn string_list(c: Ctx, v: Value) -> Vec<String> {
    if !v.is_array(c) {
        return Vec::new();
    }
    (0..v.len(c)).map(|i| v.at(c, i).to_string(c)).collect()
}

// ---------------------------------------------------------------- fetch

fn start_fetch(c: Ctx, a: &[Value]) -> jsc::NativeResult {
    let id = arg(a, 0, c).to_u32(c);
    let method = arg(a, 1, c).to_string(c);
    let url = arg(a, 2, c).to_string(c);
    let flat = string_list(c, arg(a, 3, c));
    let headers: Vec<(String, String)> = flat.chunks(2).filter(|p| p.len() == 2).map(|p| (p[0].clone(), p[1].clone())).collect();
    let body = body_bytes(c, arg(a, 4, c));
    let redirect = match arg(a, 5, c).to_u32(c) {
        1 => RedirectMode::Error,
        2 => RedirectMode::Manual,
        _ => RedirectMode::Follow,
    };
    let req = Request { method, url, headers, body, redirect };
    let page = rt::page_sender();
    let on_head = {
        let page = page.clone();
        move |head: Head| post_page(&page, move |c| {
            if !FETCHES.with(|f| f.borrow().contains_key(&id)) {
                return;
            }
            let mut hv = Vec::with_capacity(head.headers.len() * 2);
            for (k, v) in &head.headers {
                hv.push(c.str(k));
                hv.push(c.str(v));
            }
            let args = [
                c.num(FETCH_HEAD),
                c.num(id as f64),
                c.num(head.status as f64),
                c.str(&head.status_text),
                c.array(&hv),
                c.str(&head.url),
                c.bool(head.redirected),
                c.bool(head.opaque_redirect),
            ];
            dispatch(c, &args);
        })
    };
    let on_end = move |result: Result<Vec<u8>, NetError>| {
        post_page(&page, move |c| {
            if FETCHES.with(|f| f.borrow_mut().remove(&id)).is_none() {
                return;
            }
            match result {
                Ok(body) => {
                    let buf = jsc::array_buffer(c, body);
                    dispatch(c, &[c.num(FETCH_BODY), c.num(id as f64), buf]);
                }
                Err(e) => dispatch(c, &[c.num(FETCH_ERROR), c.num(id as f64), c.str(&e.to_string())]),
            }
        });
    };
    // (Neither gets to the page before this function has returned: both are posted to this thread.)
    let cancel = carrier::fetch(req, on_head, on_end).map_err(|e| format!("could not start a request: {e}"))?;
    FETCHES.with(|f| f.borrow_mut().insert(id, cancel));
    Ok(c.undefined())
}

// ---------------------------------------------------------------- WebSocket

fn deliver_ws(c: Ctx, id: u32) {
    let Some(sh) = SOCKETS.with(|s| s.borrow().get(&id).cloned()) else { return };
    for ev in sh.take_events() {
        let idv = c.num(id as f64);
        match ev {
            Event::Open { protocol, extensions } => dispatch(c, &[c.num(WS_OPEN), idv, c.str(&protocol), c.str(&extensions)]),
            Event::Text(s) => dispatch(c, &[c.num(WS_TEXT), idv, c.str(&s)]),
            Event::Binary(b) => {
                let buf = jsc::array_buffer(c, b);
                dispatch(c, &[c.num(WS_BINARY), idv, buf]);
            }
            Event::Close { code, reason, clean, error } => {
                SOCKETS.with(|s| s.borrow_mut().remove(&id));
                dispatch(c, &[c.num(WS_CLOSE), idv, c.num(code as f64), c.str(&reason), c.bool(clean), c.bool(error)]);
                return;
            }
        }
    }
}

fn ws_open(c: Ctx, a: &[Value]) -> jsc::NativeResult {
    let id = arg(a, 0, c).to_u32(c);
    let params = Params {
        url: arg(a, 1, c).to_string(c),
        protocols: string_list(c, arg(a, 2, c)),
        origin: arg(a, 3, c).to_string(c),
        user_agent: crate::user_agent(),
        accept_language: arg(a, 4, c).to_string(c),
    };
    let page = rt::page_sender();
    let socket = carrier::open(params, move || post_page(&page, move |c| deliver_ws(c, id))).map_err(|e| e.to_string())?;
    SOCKETS.with(|s| s.borrow_mut().insert(id, socket));
    Ok(c.undefined())
}

fn socket(id: u32) -> Option<Arc<Socket>> {
    SOCKETS.with(|s| s.borrow().get(&id).cloned())
}

// ---------------------------------------------------------------- install

pub(crate) fn install(c: Ctx, net: Value) {
    PAGES.lock().unwrap().push(rt::page_sender());
    let def = |name: &str, f: Value| net.set(c, name, f);
    def("features", c.array(&["fetch", "websocket"].map(|f| c.str(f))));
    // fetch(id, method, url, [name, value, …], body, redirect: 0 follow | 1 error | 2 manual)
    def("fetch", c.function(|c, _, a| start_fetch(c, a)));
    def("fetchAbort", c.function(|c, _, a| {
        let id = arg(a, 0, c).to_u32(c);
        if let Some(cancel) = FETCHES.with(|f| f.borrow_mut().remove(&id)) {
            cancel.cancel();
        }
        Ok(c.undefined())
    }));

    // wsOpen(id, url, protocols[], origin, acceptLanguage)
    def("wsOpen", c.function(|c, _, a| ws_open(c, a)));
    def("wsSend", c.function(|c, _, a| {
        let id = arg(a, 0, c).to_u32(c);
        let data = arg(a, 1, c);
        let cmd = match data.bytes(c) {
            Some(b) => Cmd::Binary(b.to_vec()),
            None => Cmd::Text(utf8(c, data)),
        };
        if let Some(s) = socket(id) {
            s.push(cmd);
        }
        Ok(c.undefined())
    }));
    def("wsClose", c.function(|c, _, a| {
        let id = arg(a, 0, c).to_u32(c);
        let code = arg(a, 1, c).to_i32(c);
        let frame = (code > 0).then(|| (code as u16, arg(a, 2, c).to_string(c)));
        if let Some(s) = socket(id) {
            s.push(Cmd::Close(frame));
        }
        Ok(c.undefined())
    }));
    // Check every open socket's peer now (network change and wake do this natively; the app or a
    // test may ask too). A peer that does not answer within 5 s is closed with 1006.
    def("probeSockets", c.function(|c, _, _| {
        probe_sockets("page request");
        Ok(c.undefined())
    }));
    def("wsBuffered", c.function(|c, _, a| {
        let id = arg(a, 0, c).to_u32(c);
        let n = socket(id).map_or(0, |s| s.buffered.load(Ordering::Relaxed));
        Ok(c.num(n as f64))
    }));
}

pub(crate) fn reset() {
    for (_, cancel) in FETCHES.with(|f| std::mem::take(&mut *f.borrow_mut())) {
        cancel.cancel();
    }
    for (_, s) in SOCKETS.with(|s| std::mem::take(&mut *s.borrow_mut())) {
        s.teardown();
    }
}

/// The sockets that have not said goodbye yet.
static LEAVING: (Mutex<usize>, Condvar) = (Mutex::new(0), Condvar::new());

/// Counts a socket's thread for as long as it runs.
struct Open;

impl Open {
    fn new() -> Self {
        *LEAVING.0.lock().unwrap() += 1;
        Self
    }
}

impl Drop for Open {
    fn drop(&mut self) {
        *LEAVING.0.lock().unwrap() -= 1;
        LEAVING.1.notify_all();
    }
}

/// As the program ends, after its last page: the peers of open sockets are told, as when a browser's tab closes.
pub fn finish() {
    let n = LEAVING.0.lock().unwrap();
    let _ = LEAVING.1.wait_timeout_while(n, Duration::from_millis(200), |n| *n > 0);
}
