//! One transparent child view per interactive window, created on the first
//! visible DOM snapshot, or when a script asks how the page looks. WebKit /
//! WebView2 never receives application JS or the WebGPU texture. Drain IPC on
//! the event loop, outside WebView callbacks. On Windows a script can also wait
//! in place for what the view answers (`wait`).
#[cfg(windows)]
mod wait;

use super::{Ctx, Opts, Preview, Value, asset_dir, read_asset};
use std::borrow::Cow;
use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::path::Path;
use std::rc::Rc;
use std::sync::{Arc, Weak};
use std::time::{Duration, Instant};
use winit::dpi::PhysicalSize;
use winit::window::Window;
#[cfg(target_os = "windows")]
use wry::WebViewExtWindows;
use wry::{NewWindowResponse, PermissionResponse, Rect, WebView, WebViewBuilder, http::Response};

const DOCUMENT: &[u8] = br#"<!doctype html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'none'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; font-src 'self' data:; base-uri 'none'; form-action 'none'; object-src 'none'">
</head><body></body></html>"#;

type Files = HashMap<String, (String, String)>;
type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;

fn bounds(size: PhysicalSize<u32>) -> Rect {
    Rect {
        position: wry::dpi::PhysicalPosition::new(0, 0).into(),
        size: size.into(),
    }
}

// The URL only selects an entry in the same asset index used by fetch().
// Never join a URL to a filesystem path, including after percent decoding.
fn asset(files: &Files, dir: &Path, path: &str) -> Option<Response<Cow<'static, [u8]>>> {
    let path = percent_encoding::percent_decode_str(path)
        .decode_utf8()
        .ok()?;
    let (id, mime) = files.get(path.as_ref())?;
    if !(mime.starts_with("image/") || mime.starts_with("font/") || mime == "text/css") {
        return None;
    }
    Response::builder()
        .header("Content-Type", mime)
        .header("X-Content-Type-Options", "nosniff")
        .header("Access-Control-Allow-Origin", "*")
        .body(Cow::Owned(read_asset(dir, id).ok()?))
        .ok()
}

/// How long the system view may take to report ready. Only time in which the
/// event loop turns counts: the ready message cannot arrive while a first frame
/// compiles its shaders on this thread, and that can outlast the whole limit.
struct Startup {
    waited: Duration,
    seen: Instant,
}

impl Startup {
    const LIMIT: Duration = Duration::from_secs(15);
    /// The most one turn of the loop can add.
    const TURN: Duration = Duration::from_millis(100);

    fn new(now: Instant) -> Self {
        Self { waited: Duration::ZERO, seen: now }
    }

    fn expired(&mut self, now: Instant) -> bool {
        self.waited += now.saturating_duration_since(self.seen).min(Self::TURN);
        self.seen = now;
        self.waited > Self::LIMIT
    }
}

/// What has come from the view.
#[derive(Default)]
struct Inbox {
    events: RefCell<Vec<String>>,
    /// The last answer, and the number of its question.
    #[cfg(windows)]
    answer: RefCell<Option<(u32, String)>>,
}

impl Inbox {
    fn receive(&self, message: String) {
        #[cfg(windows)]
        if let Some((turn, answer)) = message.strip_prefix('=').and_then(|rest| rest.split_once(' ')) {
            if let Ok(turn) = turn.parse() {
                self.answer.replace(Some((turn, answer.to_owned())));
            }
            return;
        }
        if message.len() <= 1_048_576 {
            self.events.borrow_mut().push(message);
        }
    }
}

/// The view of one window. The page's scripts reach it too, also while the event loop is in one of its methods. So
/// nothing in here stays borrowed while a script runs.
pub(super) struct Hud {
    runtime: String,
    script: String,
    window: Weak<Window>,
    /// The page's scale.
    scale: Cell<f64>,
    /// The pointer belongs to the game.
    locked: Cell<bool>,
    view: RefCell<Option<Rc<WebView>>>,
    page: RefCell<String>,
    #[cfg(target_os = "windows")]
    context: RefCell<Option<wry::WebContext>>,
    loading: RefCell<Option<Startup>>,
    inbox: Rc<Inbox>,
    next_flush: Cell<f64>,
    #[cfg(windows)]
    line: wait::Line,
}

impl Hud {
    pub(super) fn new(opts: &Opts, window: &Arc<Window>, scale: f64) -> Rc<Self> {
        Rc::new(Self {
            runtime: opts.runtime.clone(),
            script: opts.script.clone(),
            window: Arc::downgrade(window),
            scale: Cell::new(scale),
            locked: Cell::default(),
            view: RefCell::default(),
            page: RefCell::default(),
            #[cfg(target_os = "windows")]
            context: RefCell::default(),
            loading: RefCell::default(),
            inbox: Rc::default(),
            next_flush: Cell::default(),
            #[cfg(windows)]
            line: Default::default(),
        })
    }

    /// The view goes, before its window does. A script that is still to run finds none.
    pub(super) fn close(&self) {
        self.view.take();
    }

    fn view(&self) -> Option<Rc<WebView>> {
        self.view.borrow().clone()
    }

    /// Starts over with an empty view, for another page.
    pub(super) fn restart(&self) -> wry::Result<()> {
        self.inbox.events.take();
        self.next_flush.set(0.);
        #[cfg(windows)]
        self.forget_answers();
        if let Some(view) = self.view() {
            self.loading.replace(Some(Startup::new(Instant::now())));
            // (Not a reload: it may still be on its way to its first page.)
            view.load_url(&self.page.borrow())?;
        }
        Ok(())
    }

    pub(super) fn active(&self) -> bool {
        self.view.borrow().is_some() && self.loading.borrow().is_none()
    }

    // A WebView2 child can have keyboard focus while the winit parent
    // remains the foreground window. Never move focus across applications.
    #[cfg(target_os = "windows")]
    pub(super) fn foreground(&self) -> bool {
        use windows::Win32::UI::WindowsAndMessaging::{GA_ROOT, GetAncestor, GetForegroundWindow};
        self.view().is_some_and(|view| {
            // SAFETY: Wry owns this live child HWND on the event-loop thread.
            unsafe {
                let root = GetAncestor(view.hwnd(), GA_ROOT);
                !root.is_invalid() && root == GetForegroundWindow()
            }
        })
    }

    pub(super) fn pointer_lock(&self, locked: bool) -> wry::Result<()> {
        self.locked.set(locked);
        let Some(view) = self.view().filter(|_| self.active()) else {
            return Ok(());
        };
        #[cfg(target_os = "windows")]
        {
            // WebView2 runs out of process. Give raw input, buttons and Esc
            // to the winit parent, leaving the transparent child on screen.
            use windows::Win32::UI::Input::KeyboardAndMouse::EnableWindow;
            if locked {
                view.focus_parent()?;
            }
            // SAFETY: the HWND belongs to this view and remains live during the call.
            unsafe {
                let _ = EnableWindow(view.hwnd(), !locked);
            }
        }
        view.evaluate_script(if locked {
            "window.setCursorGrab(true)"
        } else {
            "window.setCursorGrab(false)"
        })
    }

    pub(super) fn resize(&self, size: PhysicalSize<u32>) -> wry::Result<()> {
        if let Some(view) = self.view() {
            view.set_bounds(bounds(size))?;
        }
        Ok(())
    }

    // --size WxH@DPR fixes the page's pixel ratio, whatever the monitor's
    // scale. Use the same mapping for layout and input.
    pub(super) fn scale(&self, dpr: f64) -> wry::Result<()> {
        self.scale.set(dpr);
        if let (Some(view), Some(window)) = (self.view(), self.window.upgrade()) {
            view.zoom(dpr / window.scale_factor())?;
        }
        Ok(())
    }

    /// Opens the view of a page, which then loads by itself.
    fn open(&self, c: Ctx, sys: Value) -> Result<()> {
        let window = self.window.upgrade().ok_or("missing parent window")?;
        let script = std::fs::read_to_string(Path::new(&self.runtime).with_file_name("hud.js"))
            .map_err(|e| format!("read hud.js next to runtime.js (rebuild the JS bundle): {e}"))?;
        let dir = asset_dir(&self.script);
        let files: Files = serde_json::from_str(&sys.get(c, "files").to_json(c).unwrap_or_default())?;
        let url = sys.get(c, "documentURL").to_string(c);
        let path = url
            .strip_prefix("http://localhost")
            .unwrap_or("/")
            .to_owned();
        let page = format!("threert://localhost{path}");
        // Wry registers the same custom protocol as an HTTP virtual host on Windows.
        let windows_page = format!("http://threert.localhost{path}");
        // (It is known by that name once the view is there.)
        self.page.replace(if cfg!(windows) { windows_page.clone() } else { page.clone() });
        let inbox = self.inbox.clone();
        // The executable may live under Program Files. WebView2 needs a
        // writable profile directory even for an InPrivate controller.
        #[cfg(target_os = "windows")]
        let mut context = self.context.borrow_mut();
        #[cfg(target_os = "windows")]
        let builder = {
            let dir = std::env::var_os("LOCALAPPDATA")
                .map(|root| Path::new(&root).join("ThreeRT").join("WebView2"));
            WebViewBuilder::new_with_web_context(context.insert(wry::WebContext::new(dir)))
        };
        #[cfg(target_os = "macos")]
        let builder = WebViewBuilder::new();
        let builder = builder
            .with_transparent(true)
            .with_bounds(bounds(window.inner_size()))
            .with_focused(false)
            .with_incognito(true)
            .with_devtools(false)
            .with_hotkeys_zoom(false)
            .with_permission_handler(|_| PermissionResponse::Deny)
            .with_download_started_handler(|_, _| false)
            .with_new_window_req_handler(|_, _| NewWindowResponse::Deny)
            .with_custom_protocol("threert".into(), move |_, request| {
                let uri = request.uri();
                if request.method() == "GET" && uri.host() == Some("localhost") {
                    if uri.path() == path {
                        return Response::builder()
                            .header("Content-Type", "text/html; charset=utf-8")
                            .body(Cow::Borrowed(DOCUMENT))
                            .unwrap();
                    }
                    if let Some(file) = asset(&files, &dir, uri.path()) {
                        return file;
                    }
                }
                Response::builder()
                    .status(404)
                    .body(Cow::Borrowed(&[][..]))
                    .unwrap()
            })
            .with_url(&page)
            .with_navigation_handler(move |url| url == page || url == windows_page)
            .with_ipc_handler(move |request| inbox.receive(request.into_body()))
            .with_initialization_script(format!(
                "document.addEventListener('DOMContentLoaded',()=>{{\n{script}\n}},{{once:true}})"
            ));
        #[cfg(target_os = "windows")]
        let builder = {
            use wry::WebViewBuilderExtWindows;
            builder
                .with_browser_accelerator_keys(false)
                .with_default_context_menus(false)
        };

        let view = builder.build_as_child(window.as_ref());
        #[cfg(target_os = "windows")]
        let view = view.map_err(|err| {
            format!("open WebView2 on the interactive Windows desktop (WebView2 Runtime required): {err}")
        });
        self.view.replace(Some(Rc::new(view?)));
        self.loading.replace(Some(Startup::new(Instant::now())));
        self.scale(self.scale.get())?;
        Ok(())
    }

    /// The view has loaded, and knows nothing of the page yet.
    fn ready(&self) -> wry::Result<()> {
        self.loading.take();
        #[cfg(windows)]
        self.forget_answers();
        self.scale(self.scale.get())?;
        if self.locked.get() {
            self.pointer_lock(true)?;
        }
        eprintln!("[hybrid] DOM overlay ready");
        Ok(())
    }

    /// Tells the view what has changed.
    fn send(&self, view: &WebView, message: &str) -> Result<()> {
        // Everything has to go one way, or it would not arrive in its order.
        #[cfg(windows)]
        // SAFETY: the view is live, and the call copies the text.
        unsafe {
            view.webview().PostWebMessageAsString(&windows::core::HSTRING::from(message))?;
        }
        // Quote the entire JSON message as data. No raw HTML or executable
        // application text is ever interpolated into the presentation script.
        #[cfg(not(windows))]
        view.evaluate_script(&format!("window.applyHUD(JSON.parse({}))", serde_json::to_string(message)?))?;
        Ok(())
    }
}

impl Preview<'_> {
    pub(super) fn pump_hud(&mut self, now: f64) -> Result<()> {
        if self.window.is_none() {
            return Ok(());
        }
        let c = self.ctx;
        let mut reset = false;
        let incoming = self.hud.inbox.events.take();
        for message in incoming {
            let event = c.json(&message);
            if !event.is_object(c) {
                continue;
            }
            let kind = event.get(c, "type").to_string(c);
            // (Until the view is ready, these are still of the page before.)
            if self.hud.loading.borrow().is_some() && kind != "hud-ready" {
                continue;
            }
            match kind.as_str() {
                "hud-ready" => {
                    self.hud.ready()?;
                    reset = true;
                }
                // (An input method has the keys while it composes.)
                "key" if !event.get(c, "init").get(c, "isComposing").to_bool(c) && {
                    let init = event.get(c, "init");
                    let pressed = event.get(c, "event").to_string(c) == "keydown";
                    self.host_key(&init.get(c, "code").to_string(c), pressed, init.get(c, "repeat").to_bool(c))
                } => {}
                "layout" | "pointer" | "form" | "key" | "focus" | "composition" | "scroll" | "sizes" | "sight" | "animation" => {
                    c.call(self.sys.get(c, "hudEvent"), Some(self.sys), &[event])?;
                }
                _ => {}
            }
        }
        if let Some(startup) = self.hud.loading.borrow_mut().as_mut() {
            if startup.expired(Instant::now()) {
                return Err("system WebView did not start".into());
            }
            return Ok(());
        }
        if !reset && now < self.hud.next_flush.get() {
            return Ok(());
        }
        self.hud.next_flush.set(now + 16.);
        let flush = self.sys.get(c, "hudFlush");
        if !flush.is_function(c) {
            return Ok(());
        }
        let update = c.call(flush, Some(self.sys), &[c.num(now), c.bool(reset)])?;
        if update.is_undefined(c) {
            return Ok(());
        }
        let Some(view) = self.hud.view() else {
            // A ready notification asks the page for fresh styles and body.
            // Never replay partial updates produced before the view loaded.
            return self.hud.open(c, self.sys);
        };
        self.hud.send(&view, &update.to_json(c).ok_or("invalid DOM update")?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_blocked_event_loop_does_not_use_up_the_startup_limit() {
        let mut now = Instant::now();
        let mut startup = Startup::new(now);
        // One long shader compilation, then the loop turns again.
        now += Duration::from_secs(60);
        assert!(!startup.expired(now));
        // A view that never answers still ends the wait.
        let mut turns = 0;
        while !startup.expired(now) {
            now += Duration::from_millis(10);
            turns += 1;
            assert!(turns < 2_000);
        }
        assert!(turns >= 1_490);
    }

    #[test]
    fn the_view_can_only_read_indexed_presentation_assets() {
        let dir = std::env::temp_dir().join(format!("threert-hud-{}", std::process::id()));
        std::fs::create_dir(&dir).unwrap();
        let key = "ab".repeat(32);
        std::fs::write(dir.join(&key), b".test{}").unwrap();
        let files = Files::from([
            ("/ui/a b.css".into(), (key.clone(), "text/css".into())),
            (
                "/scene.glb".into(),
                (key.clone(), "model/gltf-binary".into()),
            ),
            ("/bad.png".into(), ("../other".into(), "image/png".into())),
        ]);
        let css = asset(&files, &dir, "/ui/a%20b.css").unwrap();
        assert_eq!(css.headers()["Content-Type"], "text/css");
        assert_eq!(css.body().as_ref(), b".test{}");
        for path in ["/scene.glb", "/bad.png", "/%2e%2e/other", "/%ff", &key] {
            assert!(asset(&files, &dir, path).is_none());
        }
        assert!(read_asset(&dir, &format!("../{}", "a".repeat(61))).is_err());
        std::fs::remove_file(dir.join(key)).unwrap();
        std::fs::remove_dir(dir).unwrap();
    }
}
