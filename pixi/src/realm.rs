//! The page: a JavaScriptCore context with the runtime's bindings, the clock it reads, and the host's input.

use std::cell::{Cell, RefCell};

use jsc::{Ctx, Value};

use crate::Opts;

thread_local! {
    static WAKE_AT: Cell<f64> = const { Cell::new(f64::INFINITY) };
    static WANT_FRAME: Cell<bool> = const { Cell::new(false) };
    static EXIT: Cell<Option<i32>> = const { Cell::new(None) };
    static RNG: Cell<u64> = const { Cell::new(0x9e37_79b9_7f4a_7c15) };
    /// Milliseconds, where the host keeps the page's time (a recording); None: the page's own clock.
    static CLOCK: RefCell<Option<f64>> = const { RefCell::new(None) };
}

pub fn now() -> f64 {
    CLOCK.with(|c| *c.borrow()).unwrap_or_else(rt::page_now)
}

pub fn set_clock(ms: f64) {
    CLOCK.with(|c| *c.borrow_mut() = Some(ms));
}

pub fn wants_frame() -> bool {
    WANT_FRAME.with(|w| w.get())
}

pub fn exit_code() -> Option<i32> {
    EXIT.with(|e| e.get())
}

/// When the page next has something to do, in its own milliseconds.
pub fn wake_at() -> f64 {
    WAKE_AT.with(|w| w.get())
}

pub struct Realm(Option<jsc::Context>);

impl Realm {
    pub fn new(o: &Opts, dpr: f64) -> Result<Self, String> {
        let read = |p: &str| std::fs::read_to_string(p).map_err(|e| format!("read {p}: {e}"));
        let (runtime, script) = (read(&o.runtime)?, read(&o.script)?);
        let cx = jsc::Context::new("threert-pixi");
        let c = cx.ctx();
        rt::begin_page(c);
        let native = c.object();
        c.global().set(c, "__native", native);
        let sys = c.object();
        native.set(c, "sys", sys);
        install_sys(c, sys);
        canvas2d::install(c, native);
        #[cfg(not(windows))]
        {
            net::install(c, native);
            audio::install(c, native);
        }
        webgpu::install(c, native);
        threert_path::install(c, native);
        crate::bridge::install(c, native);
        let boot = serde_json::json!({
            "platform": std::env::consts::OS, "arch": std::env::consts::ARCH, "url": format!("http://localhost/?{}", o.query),
            "width": o.width, "height": o.height, "dpr": dpr, "lang": "en-US", "title": "ThreeRT × PixiJS 3D",
        });
        c.global().set(c, "__boot", c.json(&boot.to_string()));
        // (A page that does not come up is torn down as one that ran is.)
        let realm = Realm(Some(cx));
        c.eval(&runtime, &o.runtime).map_err(|e| format!("runtime: {e}"))?;
        c.eval(&script, &o.script).map_err(|e| format!("script: {e}"))?;
        Ok(realm)
    }

    fn ctx(&self) -> Ctx {
        self.0.as_ref().unwrap().ctx()
    }

    /// Finished background work and the timers that are due.
    pub fn turn(&self) {
        rt::drain();
        webgpu::poll();
        if wake_at() <= now() + 0.5 {
            WAKE_AT.with(|w| w.set(f64::INFINITY));
            self.call("timers");
        }
    }

    /// The page's animation frame.
    pub fn frame(&self) {
        WANT_FRAME.with(|w| w.set(false));
        self.call("frame");
    }

    fn call(&self, name: &str) {
        let c = self.ctx();
        let rtv = c.global().get(c, "__rt");
        if !rtv.is_object(c) {
            return;
        }
        let f = rtv.get(c, name);
        if f.is_function(c) {
            if let Err(e) = c.call(f, Some(rtv), &[c.num(now())]) {
                eprintln!("[js] __rt.{name}: {e}");
            }
        }
    }

    pub fn input(&self, kind: &str, payload: serde_json::Value) {
        let c = self.ctx();
        let f = c.global().get(c, "__pathInput");
        if f.is_function(c) {
            if let Err(e) = c.call(f, None, &[c.str(kind), c.json(&payload.to_string())]) {
                eprintln!("[js] input {kind}: {e}");
            }
        }
    }
}

impl Drop for Realm {
    /// What the hosts hold of the device, then what the page holds of its context, and the context last.
    fn drop(&mut self) {
        webgpu::wait_idle();
        webgpu::clear_window_target();
        threert_path::reset();
        rt::reset_page();
        self.0.take();
    }
}

fn install_sys(c: Ctx, sys: Value) {
    let def = |name: &str, f: Value| sys.set(c, name, f);
    def("now", c.function(|c, _, _| Ok(c.num(now()))));
    def("wakeAt", c.function(|c, _, a| {
        let t = a.first().map_or(f64::INFINITY, |v| v.to_num(c));
        WAKE_AT.with(|w| w.set(if t.is_nan() { f64::INFINITY } else { t }));
        Ok(c.undefined())
    }));
    def("requestFrame", c.function(|c, _, _| {
        WANT_FRAME.with(|w| w.set(true));
        Ok(c.undefined())
    }));
    def("log", c.function(|c, _, a| {
        let text = |i: usize| a.get(i).map(|v| v.to_string(c)).unwrap_or_default();
        eprintln!("[{}] {}", text(0), text(1));
        Ok(c.undefined())
    }));
    def("exit", c.function(|c, _, a| {
        EXIT.with(|e| e.set(Some(a.first().map_or(0, |v| v.to_i32(c)))));
        Ok(c.undefined())
    }));
    def("closeWindow", c.function(|c, _, _| {
        EXIT.with(|e| e.set(Some(0)));
        Ok(c.undefined())
    }));
    // (The same bytes every run: a recording is the same picture twice.)
    def("randomBytes", c.function(|c, _, a| {
        let v = a.first().copied().unwrap_or(c.undefined());
        if let Some(bytes) = v.bytes(c) {
            RNG.with(|r| {
                let mut x = r.get();
                for byte in bytes.iter_mut() {
                    x ^= x << 13;
                    x ^= x >> 7;
                    x ^= x << 17;
                    *byte = x as u8;
                }
                r.set(x);
            });
        }
        Ok(v)
    }));
    def("locale", c.function(|c, _, _| Ok(c.str("en-US"))));
    for name in ["storageGet", "resource"] {
        def(name, c.function(|c, _, _| Ok(c.null())));
    }
    for name in ["storageSet", "navigate", "shell"] {
        def(name, c.function(|c, _, _| Ok(c.undefined())));
    }
}
