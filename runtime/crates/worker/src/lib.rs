//! `__native.workers`: a thread for each worker of a page (runtime/js/worker.ts), with an engine of its own.
//!
//! Nothing is shared between two engines. What one says to the other is text and buffers. The bytes of a buffer are copied
//! once, on the thread that sends them, and belong to the array on the other side from then on.
//!
//! A worker runs a runtime of its own, which the runtime of the page brings along (runtime/js/worker-scope.ts). To the crates
//! below it is a page (`rt::begin_worker`), so its timers, its `fetch` and its digests work as those of a page do. It can start
//! workers itself. They end with it, as those of a page do.
//!
//! Whoever starts a worker never waits for it, not even for its end. A script that does not return is stopped where it is
//! (`jsc::Stop`), at the latest when it has something to say. From then on nobody hears it.
#![cfg(not(feature = "tsn"))]
use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::sync::{Arc, OnceLock, mpsc};
use std::time::Duration;

use jsc::{Ctx, Persistent, Rest, Stop, Value, Waker};

/// What a host gives its workers: puts on a worker's `__native`, and on its `sys`, what it has for any thread. It runs on the
/// worker's, before any script.
pub type Host = Arc<dyn Fn(Ctx, Value, Value) + Send + Sync>;

/// As much as JavaScriptCore uses of a stack (`maxPerThreadStackUsage`). With more, scripts recurse no deeper, and on Windows
/// the engine touches every page of it each time that a script calls the host or the host a script.
const STACK: usize = 5 << 20;

/// What goes from one engine to another.
struct Message {
    text: String,
    buffers: Vec<Vec<u8>>,
}

impl Message {
    fn take(c: Ctx, args: &[Value]) -> Result<Self, String> {
        let [text, list] = args else { return Err("Expected text and buffers".into()) };
        let buffers = (0..list.len(c)).map(|i| Ok(list.at(c, i).bytes(c).ok_or("Expected an ArrayBuffer")?.to_vec()));
        Ok(Self { text: text.to_string(c), buffers: buffers.collect::<Result<_, String>>()? })
    }

    fn give(self, c: Ctx, to: Value) -> Result<(), String> {
        let text = c.str(&self.text);
        let list = c.array(&[]);
        for (i, bytes) in self.buffers.into_iter().enumerate() {
            list.set_at(c, i as u32, jsc::array_buffer(c, bytes));
        }
        c.call(to, None, &[text, list]).map(|_| ())
    }
}

/// A worker, where it was started.
struct Port {
    page: rt::PageSender,
    stop: Stop,
    wake: Arc<OnceLock<Waker>>,
    /// Gets what the worker says, and nothing at all when it has ended.
    hears: Persistent,
    /// To a script there that waits for an answer.
    answers: mpsc::Sender<Option<String>>,
}

impl Drop for Port {
    fn drop(&mut self) {
        self.stop.ask();
        if let Some(waker) = self.wake.get() {
            waker.wake();
        }
    }
}

thread_local! {
    static PORTS: RefCell<HashMap<u32, Port>> = RefCell::new(HashMap::new());
    static NEXT: Cell<u32> = const { Cell::new(1) };
    /// Of the worker that this thread is for: when its timers are due, and whether it has closed itself.
    static WAKE_AT: Cell<f64> = const { Cell::new(f64::INFINITY) };
    static CLOSED: Cell<bool> = const { Cell::new(false) };
    /// The script that the workers of this thread begin with: what the page has given, or what this worker began with.
    static RUNTIME: RefCell<Option<Arc<str>>> = const { RefCell::new(None) };
}

fn forget(id: u32) {
    // (Outside of the borrow: what ends with it may look for others.)
    let port = PORTS.with_borrow_mut(|ports| ports.remove(&id));
    drop(port);
}

fn reset() {
    let ports = PORTS.take();
    drop(ports);
    RUNTIME.set(None);
}

/// Defines `__native.workers`.
pub fn install(c: Ctx, native: Value, host: Host) {
    rt::on_reset(reset);
    let workers = c.object();
    native.set(c, "workers", workers);
    let cores = std::thread::available_parallelism().map_or(1, |n| n.get());
    workers.set(c, "cores", c.num(cores as f64));
    // (its runtime or null, its `__boot` as JSON, hears(text, buffers) or hears() when it has ended) → its number
    workers.set(c, "start", c.function(move |c, _, a| {
        let [runtime, boot, hears] = a else { return Err("Expected what a worker starts from, and a function".into()) };
        // (A page has one runtime for all of them.)
        if RUNTIME.with_borrow(Option::is_none) && !runtime.is_nullish(c) {
            RUNTIME.set(Some(runtime.to_string(c).into()));
        }
        let runtime = RUNTIME.with_borrow(Clone::clone).ok_or("This runtime brings none for workers")?;
        // Older JavaScriptCore versions give native callbacks a transient context.
        let hears = Persistent::new(rt::ctx().unwrap_or(c), *hears);
        let id = NEXT.replace(NEXT.get() + 1);
        let port = start(&host, runtime, id, boot.to_string(c), hears).map_err(|e| format!("The system has no thread for a worker: {e}"))?;
        PORTS.with_borrow_mut(|ports| ports.insert(id, port));
        Ok(c.num(id as f64))
    }));
    workers.set(c, "post", c.function(|c, _, a| {
        let [id, message @ ..] = a else { return Err("Expected a worker".into()) };
        // (One that has ended has nobody to read it.)
        if let Some((page, stop)) = PORTS.with_borrow(|ports| ports.get(&id.to_u32(c)).map(|port| (port.page.clone(), port.stop.clone()))) {
            let message = Message::take(c, message)?;
            page.post(move || {
                if let (Some(c), false) = (rt::ctx(), stop.asked()) {
                    let rt = c.global().get(c, "__rt");
                    heed(&stop, "message to a worker", message.give(c, rt.get(c, "receive")));
                }
            });
        }
        Ok(c.undefined())
    }));
    // (a worker that waits in `owner.answer`, a text or null)
    workers.set(c, "answer", c.function(|c, _, a| {
        let [id, text] = a else { return Err("Expected a worker and its answer".into()) };
        let text = (!text.is_nullish(c)).then(|| text.to_string(c));
        PORTS.with_borrow(|ports| ports.get(&id.to_u32(c)).map(|port| port.answers.send(text)));
        Ok(c.undefined())
    }));
    workers.set(c, "stop", c.function(|c, _, a| {
        forget(a.first().map_or(0, |id| id.to_u32(c)));
        Ok(c.undefined())
    }));
}

fn start(host: &Host, runtime: Arc<str>, id: u32, boot: String, hears: Persistent) -> std::io::Result<Port> {
    let (stop, wake) = (Stop::default(), Arc::new(OnceLock::<Waker>::new()));
    let page = rt::Page::new({
        let wake = wake.clone();
        // (Before it has one, it has not looked for the first time.)
        move || if let Some(waker) = wake.get() {
            waker.wake();
        }
    });
    let (answers, answer) = mpsc::channel();
    let port = Port { page: page.sender(), stop: stop.clone(), wake: wake.clone(), hears, answers };
    let (host, owner) = (host.clone(), rt::page_sender());
    std::thread::Builder::new().name(format!("worker {id}")).stack_size(STACK).spawn(move || {
        run(&host, runtime, id, &boot, page, &owner, &stop, &wake, answer);
        owner.post(move || {
            let hears = PORTS.with_borrow(|ports| ports.get(&id).map(|port| port.hears.get()));
            if let (Some(c), Some(hears)) = (rt::ctx(), hears) {
                if let Err(e) = c.call(hears, None, &[]) {
                    rt::report("end of a worker", &e);
                }
                forget(id);
            }
        });
    })?;
    Ok(port)
}

/// What a script threw, unless it was stopped.
fn heed(stop: &Stop, what: &str, result: Result<(), String>) {
    if let (Err(e), false) = (result, stop.asked()) {
        rt::report(what, &e);
    }
}

/// A worker's thread.
#[allow(clippy::too_many_arguments)]
fn run(host: &Host, runtime: Arc<str>, id: u32, boot: &str, page: Arc<rt::Page>, owner: &rt::PageSender, stop: &Stop, wake: &OnceLock<Waker>, answer: mpsc::Receiver<Option<String>>) {
    let context = jsc::Context::new("worker");
    let c = context.ctx();
    let rest = Rest::new();
    let _ = wake.set(rest.waker());
    let watch = stop.watch(c);
    rt::begin_worker(c, page);

    let (native, sys) = (c.object(), c.object());
    c.global().set(c, "__native", native);
    c.global().set(c, "__boot", c.json(boot));
    native.set(c, "sys", sys);
    install_sys(c, sys);
    host(c, native, sys);
    install(c, native, host.clone());
    let to_owner = c.object();
    native.set(c, "owner", to_owner);
    to_owner.set(c, "post", c.function({
        let (owner, stop) = (owner.clone(), stop.clone());
        move |c, _, a| {
            if stop.asked() {
                // (A script that goes on in spite of it ends here, and has nothing to say about that.)
                sys.set(c, "log", c.function(|c, _, _| Ok(c.undefined())));
                return Err("This worker was stopped".into());
            }
            let message = Message::take(c, a)?;
            owner.post(move || {
                let hears = PORTS.with_borrow(|ports| ports.get(&id).map(|port| port.hears.get()));
                if let (Some(c), Some(hears)) = (rt::ctx(), hears) {
                    message.give(c, hears).unwrap_or_else(|e| rt::report("message of a worker", &e));
                }
            });
            Ok(c.undefined())
        }
    }));
    // Waits, in the middle of a script, for what its owner answers. Messages and timers wait with it.
    to_owner.set(c, "answer", c.function(move |c, _, _| {
        let text = answer.recv().map_err(|_| "This worker was stopped")?;
        Ok(text.map_or_else(|| c.null(), |text| c.str(&text)))
    }));
    to_owner.set(c, "close", c.function(|c, _, _| {
        CLOSED.set(true);
        rt::close_page();
        Ok(c.undefined())
    }));

    RUNTIME.set(Some(runtime.clone()));
    if let Err(e) = c.eval(&runtime, "worker-runtime.js") {
        rt::report("runtime of a worker", &e);
        CLOSED.set(true);
    }
    let ended = || CLOSED.get() || stop.asked();
    while !ended() {
        rt::drain();
        if ended() {
            break;
        }
        let now = rt::page_now();
        if WAKE_AT.get() <= now + 0.5 {
            WAKE_AT.set(f64::INFINITY);
            heed(stop, "timers of a worker", rt::run_timers(c, now));
            if ended() {
                break;
            }
        }
        let wait = WAKE_AT.get() - rt::page_now();
        rest.wait(c, wait.is_finite().then(|| Duration::from_secs_f64(wait.max(0.0) / 1000.0)));
    }
    // What the crates hold of it goes before it does.
    rt::reset_page();
    drop(watch);
}

/// The part of `__native.sys` that is about the thread itself.
fn install_sys(c: Ctx, sys: Value) {
    WAKE_AT.set(f64::INFINITY);
    sys.set(c, "now", c.function(|c, _, _| Ok(c.num(rt::page_now()))));
    sys.set(c, "wakeAt", c.function(|c, _, a| {
        let at = a.first().map_or(f64::INFINITY, |at| at.to_num(c));
        WAKE_AT.set(if at.is_nan() { f64::INFINITY } else { at });
        Ok(c.undefined())
    }));
    sys.set(c, "evaluate", c.function(|c, _, a| {
        let [source, url] = a else { return Err("Expected a script and its address".into()) };
        // (What it throws may be anything: it goes back as it is, in an array.)
        Ok(jsc::run(c, &source.to_string(c), &url.to_string(c)).map_or_else(|thrown| c.array(&[thrown]), |_| c.undefined()))
    }));
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Instant;

    /// Instead of the runtime: a worker runs what it is first told, and what it hears later is `heard`.
    const SCRIPT: &str = "
        var say = (text, ...buffers) => __native.owner.post(text, buffers), heard = () => {}, begun = false, timers = [];
        var after = (ms, f) => { timers.push(f); __native.sys.wakeAt(__native.sys.now() + ms); };
        __rt = {
            timers() { timers.splice(0).forEach(f => f()); return false; },
            receive(text, buffers) { if (begun) return heard(text, buffers); begun = true; const thrown = __native.sys.evaluate(text, 'worker.js'); if (thrown) say(String(thrown[0])); },
        };";

    /// An open page. It goes as a host lets it: what the crates hold of it first.
    struct Open(jsc::Context);

    impl Drop for Open {
        fn drop(&mut self) {
            rt::reset_page();
        }
    }

    /// A page that has `start(script)`, and in `said` what its workers say.
    fn page(script: &str) -> Open {
        let cx = jsc::Context::new("page");
        let c = cx.ctx();
        rt::begin_page(c);
        let native = c.object();
        c.global().set(c, "__native", native);
        install(c, native, Arc::new(|_, _, _| {}));
        c.global().set(c, "runtime", c.str(SCRIPT));
        c.eval("var said = [], { start: open, post, stop } = __native.workers;
            var start = script => {
                const id = open(runtime, '{\"worker\":\"w\"}', (text, buffers) => said.push([id, text ?? 'ended', ...(buffers ?? [])]));
                post(id, script, []);
                return id;
            };", "page.js").unwrap();
        c.eval(script, "test.js").unwrap();
        Open(cx)
    }

    /// Turns the page's loop until `done` is true there.
    fn until(page: &Open, done: &str) {
        let (c, begin) = (page.0.ctx(), Instant::now());
        while !c.eval(done, "until.js").unwrap().to_bool(c) {
            assert!(begin.elapsed() < Duration::from_secs(10), "waits for {done}, and has {}", read(page, "JSON.stringify(said)"));
            rt::drain();
            std::thread::sleep(Duration::from_millis(1));
        }
    }

    fn read(page: &Open, what: &str) -> String {
        let c = page.0.ctx();
        c.eval(what, "read.js").unwrap().to_string(c)
    }

    #[test]
    fn what_is_said_arrives_in_order_with_its_bytes() {
        let page = page("
            const id = start('heard = (text, [buffer]) => { const a = new Uint8Array(buffer); a[0]++; say(text + __boot.worker, buffer, new ArrayBuffer(0)); a[0] = 99; }');
            const bytes = new Uint8Array([1, 2, 3]);
            for (const text of 'abc') { post(id, text, [bytes.buffer]); bytes[0] += 10; }");
        until(&page, "said.length == 3");
        assert_eq!(read(&page, "said.map(([, text, b, none]) => [text, ...new Uint8Array(b), none.byteLength].join()).join(' ')"), "aw,2,2,3,0 bw,12,2,3,0 cw,22,2,3,0");
    }

    #[test]
    fn it_runs_beside_the_page_and_keeps_its_own_time() {
        let page = page("start(`after(20, () => { say('later'); __native.owner.close(); say('the last'); after(0, () => say('never')); }); say('now')`)");
        until(&page, "said.length == 4");
        assert_eq!(read(&page, "said.map(s => s[1]).join()"), "now,later,the last,ended");
        PORTS.with_borrow(|ports| assert!(ports.is_empty()));
    }

    #[test]
    fn a_script_leaves_what_it_declares_and_what_it_throws() {
        let page = page("start(`
            var { evaluate } = __native.sys, [error] = evaluate('\\\\n let = ;', 'broken.js');
            say([evaluate('let a = 1; class B {}; throw B', 'a.js')[0] === evaluate('throw B', 'b.js')[0], evaluate('a++', 'c.js'), evaluate('throw a', 'd.js')].join());
            say([error instanceof SyntaxError, error.sourceURL ?? 'broken.js', error.line ?? 2].join());`)");
        until(&page, "said.length == 2");
        assert_eq!(read(&page, "said.map(s => s[1]).join(' ')"), "true,,2 true,broken.js,2");
    }

    #[test]
    fn a_script_can_wait_for_an_answer() {
        let page = page("const id = start(`heard = text => say(text); say('asks'); say(__native.owner.answer() + (__native.owner.answer() ?? '!')); say('waits'); __native.owner.answer(); say('never')`)");
        until(&page, "said.length == 1");
        page.0.ctx().eval("post(id, 'later', []); __native.workers.answer(id, 'told'); __native.workers.answer(id, null)", "test.js").unwrap();
        until(&page, "said.length == 3");
        assert_eq!(read(&page, "said.map(s => s[1]).join()"), "asks,told!,waits");
        // One that waits ends when it is stopped.
        let inner = PORTS.with_borrow(|ports| ports.values().next().unwrap().page.clone());
        page.0.ctx().eval("stop(id)", "test.js").unwrap();
        let begin = Instant::now();
        while inner.is_open() {
            assert!(begin.elapsed() < Duration::from_secs(10));
            std::thread::sleep(Duration::from_millis(1));
        }
    }

    #[test]
    fn one_that_never_returns_can_be_stopped() {
        let page = page("const id = start(`say('begins'); for (;;) {}`)");
        until(&page, "said.length == 1");
        let begin = Instant::now();
        page.0.ctx().eval("stop(id); post(id, 'nobody is there', [])", "test.js").unwrap();
        assert!(begin.elapsed() < Duration::from_millis(100), "nobody waits for it");
        rt::drain();
        assert_eq!(read(&page, "said.length"), "1");
    }

    #[test]
    fn a_page_takes_its_workers_and_theirs_with_it() {
        let page = page("start(`
            var { start, post } = __native.workers, id = start(null, '{}', text => say(text));
            post(id, 'after(0, function f() { say(String(__native.sys.now())); after(1, f); })', []);`)");
        until(&page, "said.length > 2");
        let inner = PORTS.with_borrow(|ports| ports.values().next().unwrap().page.clone());
        assert!(inner.is_open());
        drop(page);
        let begin = Instant::now();
        while inner.is_open() {
            assert!(begin.elapsed() < Duration::from_secs(10));
            std::thread::sleep(Duration::from_millis(1));
        }
        // The next page on this thread hears nothing of them.
        let next = self::page("");
        std::thread::sleep(Duration::from_millis(20));
        rt::drain();
        assert_eq!(read(&next, "said.length"), "0");
    }
}
