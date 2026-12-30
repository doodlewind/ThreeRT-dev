//! What a context needs on a thread that is all its own, as a worker's is: a way to wait there, and to be stopped.
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use crate::Ctx;

/// Ends the script that a context runs, from any thread and also if it would run forever.
#[derive(Clone, Default)]
pub struct Stop(Arc<Asked>);

#[derive(Default)]
struct Asked {
    asked: AtomicBool,
    #[cfg(feature = "v8")]
    isolate: std::sync::OnceLock<v8::IsolateHandle>,
}

impl Stop {
    pub fn ask(&self) {
        self.0.asked.store(true, Ordering::SeqCst);
        #[cfg(feature = "v8")]
        if let Some(isolate) = self.0.isolate.get() {
            isolate.terminate_execution();
        }
    }

    pub fn asked(&self) -> bool {
        self.0.asked.load(Ordering::SeqCst)
    }

    /// On the thread of the context, before its first script. The answer is dropped before the context is.
    pub fn watch(&self, c: Ctx) -> Watch {
        Watch::new(self.0.clone(), c)
    }
}

#[cfg(feature = "v8")]
pub struct Watch;

#[cfg(feature = "v8")]
impl Watch {
    fn new(stop: Arc<Asked>, c: Ctx) -> Self {
        let _ = stop.isolate.set(c.isolate_handle());
        // (It was asked for before there was anything to stop.)
        if stop.asked.load(Ordering::SeqCst) {
            stop.isolate.get().unwrap().terminate_execution();
        }
        Self
    }
}

/// JavaScriptCore asks every so often whether a script may go on. The function for it is not in its public headers: with an
/// engine that has none, a script ends when it returns. So it is on an iPhone, where an app may not use such functions.
///
/// On a Mac with arm64 so does a loop in optimized code that calls nothing of the engine. To interrupt it the engine has to
/// know where the thread is, and the system tells that only in processes with signed pointers (arm64e). The engine could look
/// for itself in each turn of a loop (`usePollingTraps`), but for the whole program: small loops then take 3.5 times as long.
#[cfg(not(feature = "v8"))]
pub struct Watch {
    c: crate::JSContextRef,
    _stop: Arc<Asked>,
}

#[cfg(not(feature = "v8"))]
mod limit {
    use super::*;
    use crate::JSContextRef;
    use std::ffi::c_void;

    /// How often it asks: as long as a script may go on after it was told to stop.
    const EVERY: f64 = 0.25;

    type Check = unsafe extern "C" fn(JSContextRef, *mut c_void) -> bool;
    type SetLimit = unsafe extern "C" fn(*const c_void, f64, Option<Check>, *mut c_void);

    unsafe extern "C" {
        fn JSContextGetGroup(c: JSContextRef) -> *const c_void;
    }

    #[cfg(target_os = "ios")]
    fn set_limit() -> Option<SetLimit> {
        None
    }

    #[cfg(all(unix, not(any(target_os = "ios", target_os = "android"))))]
    fn set_limit() -> Option<SetLimit> {
        unsafe extern "C" {
            fn dlsym(library: *mut c_void, name: *const std::ffi::c_char) -> *mut c_void;
        }
        // `RTLD_DEFAULT`: every library of the program.
        let everywhere = if cfg!(target_vendor = "apple") { -2isize as *mut c_void } else { std::ptr::null_mut() };
        // SAFETY: the function has had this signature for as long as it has existed.
        unsafe { std::mem::transmute(dlsym(everywhere, c"JSContextGroupSetExecutionTimeLimit".as_ptr())) }
    }

    // The engine comes with the app.
    #[cfg(any(windows, target_os = "android"))]
    fn set_limit() -> Option<SetLimit> {
        unsafe extern "C" {
            fn JSContextGroupSetExecutionTimeLimit(group: *const c_void, seconds: f64, check: Option<Check>, data: *mut c_void);
        }
        Some(JSContextGroupSetExecutionTimeLimit)
    }

    unsafe extern "C" fn check(c: JSContextRef, data: *mut c_void) -> bool {
        // SAFETY: `Watch` keeps what `data` points to for as long as this can be called.
        if unsafe { &*data.cast::<Asked>() }.asked.load(Ordering::SeqCst) {
            return true;
        }
        limit(c, EVERY, data);
        false
    }

    fn limit(c: JSContextRef, seconds: f64, data: *mut c_void) {
        if let Some(set) = set_limit() {
            // SAFETY: the context's own thread.
            unsafe { set(JSContextGetGroup(c), seconds, Some(check), data) };
        }
    }

    impl Watch {
        pub(super) fn new(stop: Arc<Asked>, c: Ctx) -> Self {
            limit(c.0, EVERY, Arc::as_ptr(&stop).cast_mut().cast());
            Self { c: c.0, _stop: stop }
        }
    }

    impl Drop for Watch {
        fn drop(&mut self) {
            limit(self.c, f64::INFINITY, Arc::as_ptr(&self._stop).cast_mut().cast());
        }
    }
}

/// Where a thread waits that has nothing to do but what its context asks for. JavaScriptCore puts off its own work, such as
/// to collect what an idle script has dropped, to the system's loop of the thread. That loop turns meanwhile.
pub struct Rest(place::Place);

/// Ends the wait of a thread, or the next one if it does not wait now.
#[derive(Clone)]
pub struct Waker(place::Waker);

impl Rest {
    /// On the thread that is to wait.
    pub fn new() -> Self {
        Self(place::Place::new())
    }

    pub fn waker(&self) -> Waker {
        Waker(self.0.waker())
    }

    /// Outside of any script. None: until somebody wakes this thread.
    pub fn wait(&self, c: Ctx, at_most: Option<Duration>) {
        self.0.wait(at_most);
        crate::chores(c);
    }
}

impl Default for Rest {
    fn default() -> Self {
        Self::new()
    }
}

impl Waker {
    pub fn wake(&self) {
        self.0.wake();
    }
}

#[cfg(all(target_vendor = "apple", not(feature = "v8")))]
mod place {
    use std::ffi::c_void;
    use std::time::Duration;

    type Ref = *const c_void;

    #[repr(C)]
    struct Source {
        version: isize,
        info: *mut c_void,
        /// retain, release, describe, equal, hash, schedule, cancel
        others: [Option<extern "C" fn()>; 7],
        perform: extern "C" fn(*mut c_void),
    }

    #[link(name = "CoreFoundation", kind = "framework")]
    unsafe extern "C" {
        static kCFRunLoopDefaultMode: Ref;
        fn CFRunLoopGetCurrent() -> Ref;
        fn CFRunLoopSourceCreate(allocator: Ref, order: isize, source: *const Source) -> Ref;
        fn CFRunLoopAddSource(run_loop: Ref, source: Ref, mode: Ref);
        fn CFRunLoopSourceInvalidate(source: Ref);
        fn CFRunLoopSourceSignal(source: Ref);
        fn CFRunLoopWakeUp(run_loop: Ref);
        fn CFRunLoopRunInMode(mode: Ref, seconds: f64, after_one: u8) -> i32;
        fn CFRetain(what: Ref) -> Ref;
        fn CFRelease(what: Ref);
    }

    /// The thread's loop, and a source of its own there: a signal stays with it until the loop turns.
    pub struct Waker(Ref, Ref);
    // SAFETY: a run loop and its sources take calls from any thread, and count their owners.
    unsafe impl Send for Waker {}
    unsafe impl Sync for Waker {}

    impl Waker {
        pub fn wake(&self) {
            // SAFETY: both are retained.
            unsafe {
                CFRunLoopSourceSignal(self.1);
                CFRunLoopWakeUp(self.0);
            }
        }
    }
    impl Clone for Waker {
        fn clone(&self) -> Self {
            // SAFETY: as above.
            unsafe { Self(CFRetain(self.0), CFRetain(self.1)) }
        }
    }
    impl Drop for Waker {
        fn drop(&mut self) {
            // SAFETY: as above.
            unsafe {
                CFRelease(self.1);
                CFRelease(self.0);
            }
        }
    }

    pub struct Place(Waker);
    impl Place {
        pub fn new() -> Self {
            extern "C" fn nothing(_: *mut c_void) {}
            let source = Source { version: 0, info: std::ptr::null_mut(), others: [None; 7], perform: nothing };
            // SAFETY: the loop of this thread, and a source that has no data.
            unsafe {
                let (run_loop, source) = (CFRetain(CFRunLoopGetCurrent()), CFRunLoopSourceCreate(std::ptr::null(), 0, &source));
                CFRunLoopAddSource(run_loop, source, kCFRunLoopDefaultMode);
                Self(Waker(run_loop, source))
            }
        }
        pub fn waker(&self) -> Waker {
            self.0.clone()
        }
        pub fn wait(&self, at_most: Option<Duration>) {
            // SAFETY: this thread's own loop. (A year is as good as forever.)
            unsafe { CFRunLoopRunInMode(kCFRunLoopDefaultMode, at_most.map_or(3e7, |t| t.as_secs_f64()), 1) };
        }
    }
    impl Drop for Place {
        fn drop(&mut self) {
            // SAFETY: a source that is retained.
            unsafe { CFRunLoopSourceInvalidate(self.0.1) };
        }
    }
}

#[cfg(all(windows, not(feature = "v8")))]
mod place {
    use std::ffi::{c_uint, c_void};
    use std::time::Duration;

    #[link(name = "user32")]
    unsafe extern "system" {
        fn PeekMessageW(message: *mut c_void, window: *mut c_void, first: c_uint, last: c_uint, remove: c_uint) -> i32;
        fn PostThreadMessageW(thread: u32, message: c_uint, a: usize, b: isize) -> i32;
        fn MsgWaitForMultipleObjectsEx(count: u32, handles: *const c_void, ms: u32, wake: u32, flags: u32) -> u32;
    }
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetCurrentThreadId() -> u32;
    }

    #[derive(Clone)]
    pub struct Waker(u32);
    impl Waker {
        pub fn wake(&self) {
            // SAFETY: a message without a meaning (`WM_NULL`). A thread that is gone has none.
            unsafe { PostThreadMessageW(self.0, 0, 0, 0) };
        }
    }

    pub struct Place(Waker);
    impl Place {
        pub fn new() -> Self {
            let mut message = [0u64; 6]; // `MSG`
            // SAFETY: a look that takes nothing out. A thread has a queue from its first one on.
            unsafe {
                PeekMessageW(message.as_mut_ptr().cast(), std::ptr::null_mut(), 0, 0, 0);
                Self(Waker(GetCurrentThreadId()))
            }
        }
        pub fn waker(&self) -> Waker {
            self.0.clone()
        }
        pub fn wait(&self, at_most: Option<Duration>) {
            const ALL_INPUT: u32 = 0x4ff;
            const ALSO_WHAT_IS_THERE: u32 = 4;
            // (Rounded up: a timer is not to find that it is not time yet.)
            let ms = at_most.map_or(u32::MAX, |t| t.as_micros().div_ceil(1000).min(u32::MAX as u128 - 1) as u32);
            // SAFETY: waits for no handle, but for this thread's messages. `chores` takes them out.
            unsafe { MsgWaitForMultipleObjectsEx(0, std::ptr::null(), ms, ALL_INPUT, ALSO_WHAT_IS_THERE) };
        }
    }
}

#[cfg(not(any(all(target_vendor = "apple", not(feature = "v8")), all(windows, not(feature = "v8")))))]
mod place {
    use std::thread::{self, Thread};
    use std::time::Duration;

    #[derive(Clone)]
    pub struct Waker(Thread);
    impl Waker {
        pub fn wake(&self) {
            self.0.unpark();
        }
    }

    pub struct Place;
    impl Place {
        pub fn new() -> Self {
            Self
        }
        pub fn waker(&self) -> Waker {
            Waker(thread::current())
        }
        pub fn wait(&self, at_most: Option<Duration>) {
            match at_most {
                Some(t) => thread::park_timeout(t),
                None => thread::park(),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;
    use std::thread;
    use std::time::Instant;

    #[test]
    fn a_script_without_an_end_is_stopped() {
        let stop = Stop::default();
        let (tell, told) = mpsc::channel();
        let script = thread::spawn({
            let stop = stop.clone();
            move || {
                let cx = crate::Context::new("endless");
                let c = cx.ctx();
                let _watch = stop.watch(c);
                c.global().set(c, "begun", c.function(move |c, _, _| {
                    tell.send(()).unwrap();
                    Ok(c.undefined())
                }));
                // Neither `catch` nor `finally` keeps it going.
                c.eval("begun(); for (;;) { try { for (let i = 0; ; i++) {} } catch {} finally { continue; } }", "endless.js").is_err()
            }
        });
        told.recv().unwrap();
        thread::sleep(Duration::from_millis(600));
        assert!(!script.is_finished(), "it goes on for as long as nobody asks");
        let asked = Instant::now();
        stop.ask();
        assert!(script.join().unwrap());
        assert!(asked.elapsed() < Duration::from_secs(2));
    }

    #[test]
    fn a_thread_rests_until_it_is_woken() {
        let cx = crate::Context::new("rest");
        let c = cx.ctx();
        let rest = Rest::new();
        let waker = rest.waker();
        // Woken before it waits.
        waker.wake();
        let begin = Instant::now();
        rest.wait(c, None);
        assert!(begin.elapsed() < Duration::from_secs(1));
        // From another thread, while it waits.
        let other = thread::spawn(move || {
            thread::sleep(Duration::from_millis(50));
            waker.wake();
        });
        let mut turns = 0;
        while !other.is_finished() {
            rest.wait(c, Some(Duration::from_secs(5)));
            turns += 1;
        }
        assert!(begin.elapsed() < Duration::from_secs(2));
        assert!(turns < 100, "{turns} turns: it does not go round and round");
        // And only for as long as it was told to.
        let begin = Instant::now();
        while begin.elapsed() < Duration::from_millis(30) {
            rest.wait(c, Some(Duration::from_millis(30).saturating_sub(begin.elapsed())));
        }
        assert!(begin.elapsed() < Duration::from_secs(1));
    }
}
