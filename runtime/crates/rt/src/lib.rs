//! Main-thread runtime services shared by every host module.
//!
//! The JavaScript context, the GL context and the UI tree live on the main (AppKit) thread.
//! Worker threads (network, decoding, host services) never touch them; they `post`
//! closures that the main thread runs between frames, and the app is woken to do so.
//!
//! A "page" is one JS global context (one navigation). Everything a host module keeps for a page
//! — protected callbacks, timers, sockets — must be dropped in `reset_page` before the context is
//! released, so modules register a reset hook when they install themselves.
//!
//! A worker's context is a page as well, on a thread of its own (`Page`, `begin_worker`): everything here is per thread,
//! and what is posted to a page runs on the thread of that page.

use std::any::Any;
use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock, Weak};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Instant;

use jsc::Ctx;

type Task = Box<dyn FnOnce() + Send>;

type Queued = (Option<Weak<Page>>, Task);
static QUEUE: Mutex<Vec<Queued>> = Mutex::new(Vec::new());
// Jobs can complete after an Android Activity is replaced on another render
// thread. A completion in this process-wide queue must never claim the next
// thread's continuation just because its per-thread sequence restarted.
static NEXT_ID: AtomicUsize = AtomicUsize::new(1);
static WAKER: OnceLock<Box<dyn Fn() + Send + Sync>> = OnceLock::new();
static START: OnceLock<Instant> = OnceLock::new();

/// Install the function that wakes the main event loop (called from any thread).
pub fn set_waker(f: impl Fn() + Send + Sync + 'static) {
    let _ = WAKER.set(Box::new(f));
}

/// Run `task` on the main thread soon. Callable from any thread.
pub fn post(task: impl FnOnce() + Send + 'static) {
    enqueue(None, Box::new(task));
}

/// What stands for a page as long as it is open. A worker's says how its thread is woken.
#[derive(Default)]
pub struct Page(Option<Box<dyn Fn() + Send + Sync>>);

impl Page {
    /// For a worker, before its thread runs. What is sent to it waits for `begin_worker`.
    pub fn new(wake: impl Fn() + Send + Sync + 'static) -> Arc<Self> {
        Arc::new(Self(Some(Box::new(wake))))
    }

    pub fn sender(self: &Arc<Self>) -> PageSender {
        PageSender(Arc::downgrade(self))
    }
}

/// A weak route back to the page that started a worker. Closing the page
/// releases queued binary payloads even if no render thread ever drains again.
#[derive(Clone)]
pub struct PageSender(Weak<Page>);

/// Capture on the page thread before starting background work.
pub fn page_sender() -> PageSender {
    PAGE_TOKEN.with_borrow(Page::sender)
}

impl PageSender {
    pub fn post(&self, task: impl FnOnce() + Send + 'static) {
        enqueue(Some(self.0.clone()), Box::new(task));
    }

    pub fn is_open(&self) -> bool {
        self.0.strong_count() > 0
    }
}

fn enqueue(owner: Option<Weak<Page>>, task: Task) {
    let to = owner.clone();
    {
        let mut queue = QUEUE.lock().unwrap();
        // Check while holding the queue lock so reset cannot finish removing
        // the old page's entries between the test and the actual enqueue.
        if owner.as_ref().is_some_and(|p| p.strong_count() == 0) {
            return;
        }
        queue.push((owner, task));
    }
    match to.and_then(|page| page.upgrade()).as_deref() {
        Some(Page(Some(wake))) => wake(),
        _ => if let Some(w) = WAKER.get() {
            w();
        }
    }
}

/// Run everything posted so far to the page of this thread. What was posted to no page is for the main thread. Returns how
/// many tasks ran.
pub fn drain() -> usize {
    let tasks = {
        let mut queue = QUEUE.lock().unwrap();
        if queue.is_empty() { return 0; }
        let page = page_sender();
        let worker = PAGE_TOKEN.with_borrow(|page| page.0.is_some());
        let here = |q: &Queued| match &q.0 {
            Some(p) => p.ptr_eq(&page.0) || (!worker && p.strong_count() == 0),
            None => !worker,
        };
        if queue.iter().all(here) {
            std::mem::take(&mut *queue)
        } else {
            queue.extract_if(.., |q| here(q)).collect()
        }
    };
    let mut n = 0;
    for (owner, t) in tasks {
        // An earlier task in this same batch may have navigated.
        if owner.is_some_and(|p| p.strong_count() == 0) { continue; }
        t();
        n += 1;
    }
    n
}

/// Runs what the page has due by `now`, its timers and the messages for it. Each is a turn of its own: what one leaves for
/// later (a promise) has run before the next.
pub fn run_timers(c: Ctx, now: f64) -> Result<(), String> {
    let page = c.global().get(c, "__rt");
    if !page.is_object(c) {
        return Ok(());
    }
    let timers = page.get(c, "timers");
    while timers.is_function(c) && c.call(timers, Some(page), &[c.num(now)]).map_err(|e| format!("__rt.timers: {e}"))?.to_bool(c) {}
    Ok(())
}

/// Something was posted and not run yet.
pub fn queued() -> bool {
    !QUEUE.lock().unwrap().is_empty()
}

/// Milliseconds since process start (monotonic).
pub fn now_ms() -> f64 {
    START.get_or_init(Instant::now).elapsed().as_secs_f64() * 1000.0
}

/// Requests a page makes of the app; handled after the current JS call returns.
#[derive(Debug, Clone)]
pub enum AppRequest {
    /// Load a new URL (location.href = …, location.reload()).
    Navigate(String),
    /// A message for the host shell bridge.
    Shell(String, Vec<String>),
    /// window.close() and similar.
    CloseWindow,
    /// The page wants a frame (rAF registered, UI dirty, …).
    Redraw,
}

type Continuation = Box<dyn FnOnce(Ctx, Box<dyn Any + Send>)>;

thread_local! {
    static CTX: Cell<Option<Ctx>> = const { Cell::new(None) };
    static PAGE_TOKEN: RefCell<Arc<Page>> = RefCell::default();
    static GEN: Cell<u64> = const { Cell::new(0) };
    static PAGE_START: Cell<f64> = const { Cell::new(0.0) };
    static EXECUTOR: Cell<Option<fn(Task)>> = const { Cell::new(None) };
    static TRACE: Cell<Option<fn(&'static str)>> = const { Cell::new(None) };
    static PENDING: RefCell<HashMap<u64, (u64, Continuation)>> = RefCell::new(HashMap::new());
    static RESETS: RefCell<Vec<fn()>> = const { RefCell::new(Vec::new()) };
    static REQUESTS: RefCell<Vec<AppRequest>> = const { RefCell::new(Vec::new()) };
}

/// Main thread: a new page's context is live.
pub fn begin_page(c: Ctx) {
    GEN.with(|g| g.set(g.get() + 1));
    CTX.with(|x| x.set(Some(c)));
    PAGE_START.with(|p| p.set(now_ms()));
}

/// A worker's thread: its context is live. `reset_page` ends it, as it does any page.
pub fn begin_worker(c: Ctx, page: Arc<Page>) {
    PAGE_TOKEN.set(page);
    begin_page(c);
}

/// Nothing more of what is posted to this thread's page runs, nor what waits for it. What the page has stays until
/// `reset_page`.
pub fn close_page() {
    drop(PAGE_TOKEN.take());
}

/// Main thread: drop every per-page resource (before the context is released).
pub fn reset_page() {
    EXECUTOR.set(None);
    CTX.with(|x| x.set(None));
    GEN.with(|g| g.set(g.get() + 1));
    drop(PAGE_TOKEN.take());
    let stale: Vec<_> = QUEUE.lock().unwrap().extract_if(.., |(owner, _)| {
        owner.as_ref().is_some_and(|p| p.strong_count() == 0)
    }).collect();
    drop(stale); // Drop payloads and any user destructors outside the lock.
    let pending = PENDING.with(|p| std::mem::take(&mut *p.borrow_mut()));
    drop(pending);
    let hooks = RESETS.with(|r| r.borrow().clone());
    for h in hooks {
        h();
    }
}

/// Register a hook run by `reset_page` (idempotent per function pointer).
pub fn on_reset(f: fn()) {
    RESETS.with(|r| {
        let mut r = r.borrow_mut();
        if !r.iter().any(|g| std::ptr::fn_addr_eq(*g, f)) {
            r.push(f);
        }
    });
}

/// The live page context, if any.
pub fn ctx() -> Option<Ctx> {
    CTX.with(|x| x.get())
}

/// The current page generation (changes on every navigation / teardown).
pub fn page_gen() -> u64 {
    GEN.with(|g| g.get())
}

/// `performance.now()` for the current page.
pub fn page_now() -> f64 {
    now_ms() - PAGE_START.with(|p| p.get())
}

/// Let a host use a bounded worker pool for this page's background tasks.
/// The executor receives only the Send portion. JS handles stay on the owner thread.
pub fn set_worker_executor(executor: fn(Box<dyn FnOnce() + Send>)) {
    EXECUTOR.set(Some(executor));
}

/// An optional host-side diagnostic callback. Use static names only, never
/// arguments or guest data. Installed before creating the runtime bindings.
pub fn set_call_trace(callback: Option<fn(&'static str)>) {
    TRACE.set(callback);
}

pub fn call_trace() -> Option<fn(&'static str)> {
    TRACE.get()
}

/// Run `work` on a worker thread, then `then` on the main thread with the page context — unless
/// the page went away meanwhile, in which case the result is dropped.
pub fn spawn<R: Send + 'static>(work: impl FnOnce() -> R + Send + 'static, then: impl FnOnce(Ctx, R) + 'static) {
    spawn_on(
        |task| {
            if let Some(dispatch) = EXECUTOR.get() {
                dispatch(task);
            } else {
                std::thread::Builder::new().name("rt-worker".into()).spawn(task).expect("spawn worker");
            }
        },
        work,
        then,
    );
}

/// Like `spawn`, routed to a caller-supplied worker queue while keeping JS continuations on the owner thread.
pub fn spawn_on<R: Send + 'static>(
    submit: impl FnOnce(Box<dyn FnOnce() + Send>),
    work: impl FnOnce() -> R + Send + 'static,
    then: impl FnOnce(Ctx, R) + 'static,
) {
    let id = NEXT_ID.fetch_add(1, Ordering::Relaxed) as u64;
    let generation = page_gen();
    let cont: Continuation = Box::new(move |c, any| {
        if let Ok(r) = any.downcast::<R>() {
            then(c, *r)
        }
    });
    PENDING.with(|p| p.borrow_mut().insert(id, (generation, cont)));
    let page = page_sender();
    submit(Box::new(move || {
        let r = work();
        page.post(move || complete(id, Box::new(r)));
    }));
}

fn complete(id: u64, r: Box<dyn Any + Send>) {
    let Some((generation, cont)) = PENDING.with(|p| p.borrow_mut().remove(&id)) else { return };
    if generation != page_gen() {
        return;
    }
    if let Some(c) = ctx() {
        cont(c, r);
    }
}

/// Queue a request for the app (processed after the current JS call returns).
pub fn request(r: AppRequest) {
    REQUESTS.with(|q| q.borrow_mut().push(r));
    if let Some(w) = WAKER.get() {
        w();
    }
}

/// Main thread: take queued app requests.
pub fn take_requests() -> Vec<AppRequest> {
    REQUESTS.with(|q| std::mem::take(&mut *q.borrow_mut()))
}

/// Log an uncaught JS error the same way everywhere.
pub fn report(what: &str, err: &str) {
    eprintln!("[js] {what}: {err}");
}

// ------------------------------------------------------------------------------- host helpers

/// Does the page have animation-frame callbacks waiting (`__rt.pendingFrames()`)? A host can skip
/// a frame — and acquiring a drawable for it — when nothing would draw: a wake-up for a redraw
/// request, an occlusion change, or a frame the page asked for and then cancelled. True when the
/// page has no such entry point (an older runtime), so hosts stay correct either way.
pub fn frame_pending(c: Ctx) -> bool {
    let rt = c.global().get(c, "__rt");
    if !rt.is_object(c) {
        return true;
    }
    let f = rt.get(c, "pendingFrames");
    if !f.is_function(c) {
        return true;
    }
    c.call(f, Some(rt), &[]).map(|v| v.to_num(c) > 0.0).unwrap_or(true)
}

/// Have the page's garbage collected. JavaScriptCore collects as a page allocates; a page that has
/// gone still (a desktop pet at rest, a paused scene) allocates nothing and so keeps whatever its
/// loading left behind — file buffers, decoded data. Hosts call this once things settle (a few
/// seconds after the first frame). It is `JSGarbageCollect`: it tells the collector an object
/// graph was abandoned, so a full collection follows soon rather than within the call.
pub fn collect_garbage(c: Ctx) {
    c.gc();
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(windows)]
    use std::ffi::{c_int, c_uint, c_void};

    #[test]
    fn what_a_timer_leaves_for_later_runs_before_the_next() {
        let cx = jsc::Context::new("timers");
        let c = cx.ctx();
        run_timers(c, 0.0).unwrap(); // no page yet
        c.eval(
            "said = []; due = [1, 2, 3]; __rt = { timers(now) {
                const n = due.shift(); said.push(n + now); Promise.resolve().then(() => said.push('after')); return due.length > 0;
            } }",
            "page.js",
        )
        .unwrap();
        run_timers(c, 0.5).unwrap();
        assert_eq!(c.eval("said.join()", "page.js").unwrap().to_string(c), "1.5,after,2.5,after,3.5,after");
        c.eval("__rt.timers = () => { throw Error('broken'); }", "page.js").unwrap();
        assert!(run_timers(c, 0.0).unwrap_err().contains("broken"));
    }

    #[cfg(windows)]
    #[test]
    fn a_page_hears_which_of_its_objects_are_gone() {
        #[link(name = "user32")]
        unsafe extern "system" {
            fn MsgWaitForMultipleObjectsEx(count: u32, handles: *const c_void, ms: u32, wake: u32, flags: u32) -> u32;
        }
        let cx = jsc::Context::new("finalizers");
        let c = cx.ctx();
        c.eval(
            "gone = 0; registry = new FinalizationRegistry(() => { gone++; });
             (() => { for (let i = 0; i < 1000; i++) registry.register({ i }, i); })();",
            "page.js",
        )
        .unwrap();
        jsc::collect(c);
        assert_eq!(c.eval("gone", "page.js").unwrap().to_num(c), 0.0, "not within the call");
        jsc::chores(c);
        // The stack can still hold one or two of them.
        assert!(c.eval("gone", "page.js").unwrap().to_num(c) > 900.0);
        // SAFETY: waits for no handle, and not at all.
        let waited = unsafe { MsgWaitForMultipleObjectsEx(0, std::ptr::null(), 0, 0x4ff, 4) };
        assert_eq!(waited, 258, "the loop of the app can rest"); // `WAIT_TIMEOUT`
    }

    #[test]
    fn each_thread_runs_what_is_posted_to_its_page() {
        let (tell, told) = std::sync::mpsc::channel();
        let say = |what: &'static str| {
            let tell = tell.clone();
            move || tell.send((what, std::thread::current().id())).unwrap()
        };
        let page = Page::new(say("woken"));
        let (worker, main, here) = (page.sender(), page_sender(), std::thread::current().id());
        worker.post(say("before it begins"));
        assert_eq!(drain(), 0, "not for this thread");
        let (hello, there) = (say("from the page"), std::thread::spawn({
            let worker = worker.clone();
            let again = say("in turn");
            move || {
                let cx = jsc::Context::new("worker");
                begin_worker(cx.ctx(), page);
                main.post(|| {});
                worker.post(again);
                assert_eq!(drain(), 2, "and nothing of the page's");
                page_sender().post(close_page);
                page_sender().post(|| panic!("it is closed"));
                assert_eq!(drain(), 1);
                reset_page();
            }
        }));
        let id = there.thread().id();
        there.join().unwrap();
        assert!(!worker.is_open());
        worker.post(|| panic!("it is gone"));
        page_sender().post(hello);
        assert_eq!(drain(), 2);
        assert_eq!(told.try_iter().collect::<Vec<_>>(), [
            ("woken", here), ("woken", id), ("before it begins", id), ("in turn", id), ("woken", id), ("woken", id),
            ("from the page", here),
        ]);
    }

    /// A window in the middle of an event cannot paint and asks for it again. That must not keep anybody waiting.
    #[cfg(windows)]
    #[test]
    fn a_window_that_waits_to_be_painted_goes_on_waiting() {
        use std::sync::atomic::{AtomicU32, Ordering};
        type Window = *mut c_void;
        #[link(name = "user32")]
        unsafe extern "system" {
            fn CreateWindowExW(
                more: c_uint, class: *const u16, title: *const u16, style: c_uint, x: c_int, y: c_int, w: c_int, h: c_int,
                parent: Window, menu: Window, module: Window, data: Window,
            ) -> Window;
            fn SetWindowLongPtrW(window: Window, index: c_int, to: isize) -> isize;
            fn DefWindowProcW(window: Window, message: c_uint, a: usize, b: isize) -> isize;
            fn RedrawWindow(window: Window, area: *const c_void, region: Window, flags: c_uint) -> c_int;
            fn PostMessageW(window: Window, message: c_uint, a: usize, b: isize) -> c_int;
            fn GetQueueStatus(flags: c_uint) -> u32;
            fn DestroyWindow(window: Window) -> c_int;
        }
        const PAINT: c_uint = 0x0f;
        const OURS: c_uint = 0x8001;
        static PAINTED: AtomicU32 = AtomicU32::new(0);
        static POSTED: AtomicU32 = AtomicU32::new(0);
        unsafe extern "system" fn on(window: Window, message: c_uint, a: usize, b: isize) -> isize {
            // SAFETY: the window that the system calls this for.
            unsafe {
                let answer = DefWindowProcW(window, message, a, b);
                if message == PAINT && PAINTED.fetch_add(1, Ordering::Relaxed) < 1000 {
                    RedrawWindow(window, std::ptr::null(), std::ptr::null_mut(), 2);
                }
                if message == OURS {
                    POSTED.fetch_add(1, Ordering::Relaxed);
                }
                answer
            }
        }
        let cx = jsc::Context::new("paint");
        let class: Vec<u16> = "STATIC\0".encode_utf16().collect();
        let none = std::ptr::null_mut();
        // SAFETY: a small window outside of the screen, of this thread, gone at the end.
        unsafe {
            let window = CreateWindowExW(0x0800_0080, class.as_ptr(), class.as_ptr(), 0x9000_0000, -9000, -9000, 9, 9, none, none, none, none);
            assert!(!window.is_null());
            SetWindowLongPtrW(window, -4, on as *const () as isize);
            RedrawWindow(window, std::ptr::null(), none, 2);
            PostMessageW(window, OURS, 0, 0);
            jsc::chores(cx.ctx());
            let waits = GetQueueStatus(0x20) >> 16;
            DestroyWindow(window);
            assert_eq!((PAINTED.load(Ordering::Relaxed), POSTED.load(Ordering::Relaxed), waits), (0, 1, 0x20));
        }
    }

    #[test]
    fn teardown_discards_worker_payloads_and_preserves_host_work() {
        let page = page_sender();
        let payload = Arc::new(vec![0u8; 65536]);
        let decoded = payload.clone();
        set_worker_executor(|task| task());
        spawn(move || decoded, |_, _| panic!("stale decoder callback"));
        let message = payload.clone();
        page.post(move || drop(message));
        assert_eq!(Arc::strong_count(&payload), 3);
        // A replacement Activity cannot claim a live page's completions.
        assert_eq!(std::thread::spawn(drain).join().unwrap(), 0);
        let (tx, rx) = std::sync::mpsc::channel();
        post(move || tx.send(42).unwrap());
        reset_page();
        assert_eq!(Arc::strong_count(&payload), 1, "no frame required to reclaim payloads");
        let late = payload.clone();
        std::thread::spawn(move || page.post(move || drop(late))).join().unwrap();
        assert_eq!(Arc::strong_count(&payload), 1);
        let next = page_sender();
        next.post(reset_page);
        next.post(|| panic!("page changed earlier in this batch"));
        assert_eq!(drain(), 2);
        assert_eq!(rx.try_recv(), Ok(42));
        assert_eq!(drain(), 0);
    }
}

/// macOS: run without malloc's large-block cache. Freed large blocks (a decoded 2048² image and
/// its upload copy are 16 MB each) stay in that cache, dirty, and count in the footprint: ~200 MB
/// for a desktop pet after loading its textures. The cache can only be turned off before malloc
/// starts, by environment (`MallocLargeCache=0`), so this restarts the process once with it set
/// — call it first thing in `main`. App bundles can set it in Info.plist's `LSEnvironment`
/// instead, which makes the restart unnecessary. The variable is then removed from this process's
/// environment so child processes start with the defaults. No-op elsewhere.
pub fn without_malloc_large_cache() {
    #[cfg(target_os = "macos")]
    {
        use std::os::unix::process::CommandExt;
        const VAR: &str = "MallocLargeCache";
        if std::env::var_os(VAR).is_some() {
            // SAFETY: called first thing in main, before any other thread exists
            unsafe { std::env::remove_var(VAR) };
            return;
        }
        if let Ok(exe) = std::env::current_exe() {
            let err = std::process::Command::new(exe).args(std::env::args_os().skip(1)).env(VAR, "0").exec();
            eprintln!("[threert-rt] restart without the malloc large cache failed: {err}");
        }
    }
}
