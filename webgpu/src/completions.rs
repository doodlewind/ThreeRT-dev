//! Page-owned queue observers. The page stores tokens, the render worker
//! registers callbacks and any thread polling the device can signal them.
//! Delivery stays ordered even when two driver calls return concurrently.
use crate::{Gpu, State, replay};
use std::{
    cell::RefCell,
    collections::VecDeque,
    sync::{Arc, Condvar, Mutex, MutexGuard},
    time::{Duration, Instant},
};

enum Phase {
    Queued,
    Registered(Option<wgpu::SubmissionIndex>),
    Ready(u32),
    Notified(u32),
}

struct Signal {
    phase: Mutex<Phase>,
    registered: Condvar,
}

impl Signal {
    fn lock(&self) -> MutexGuard<'_, Phase> {
        self.phase.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn result(&self) -> Option<u32> {
        match *self.lock() {
            Phase::Ready(status) | Phase::Notified(status) => Some(status),
            _ => None,
        }
    }
}

struct Request {
    token: f64,
    buffer: u32,
    signal: Arc<Signal>,
}

thread_local! {
    static REQUESTS: RefCell<VecDeque<Request>> = const { RefCell::new(VecDeque::new()) };
}

pub(crate) struct Completion {
    signal: Arc<Signal>,
    status: u32,
}

pub(crate) fn completion(token: f64, buffer: u32) -> Completion {
    let signal = Arc::new(Signal {
        phase: Mutex::new(Phase::Queued),
        registered: Condvar::new(),
    });
    REQUESTS.with_borrow_mut(|q| {
        q.push_back(Request {
            token,
            buffer,
            signal: signal.clone(),
        })
    });
    Completion { signal, status: 1 }
}

impl Completion {
    pub fn after_submit(
        self,
        st: &mut State,
        g: &Gpu,
        register: impl FnOnce(&wgpu::Queue, Self) + Send + 'static,
    ) {
        let signal = self.signal.clone();
        replay::after_submit(st, g, move |queue, submission| {
            register(queue, self);
            let mut phase = signal.lock();
            // Immediate completions (e.g. a zero-length map) may already be ready.
            if matches!(*phase, Phase::Queued) {
                *phase = Phase::Registered(submission);
                signal.registered.notify_one();
            }
        });
    }

    pub fn finish(mut self, status: u32) {
        self.status = status;
    }
}

// A dropped registration (including a stopped worker) must not strand a
// promise or prevent delivery of all subsequent callbacks.
impl Drop for Completion {
    fn drop(&mut self) {
        *self.signal.lock() = Phase::Ready(self.status);
        self.signal.registered.notify_one();
    }
}

pub(crate) fn reset() {
    drop(REQUESTS.take());
}

/// The page waits for a map or a queue notification: somebody has to keep polling the device.
pub fn waiting() -> bool {
    REQUESTS.with_borrow(|q| !q.is_empty())
}

pub(crate) fn ready() -> bool {
    REQUESTS.with_borrow(|q| q.front().is_some_and(|r| r.signal.result().is_some()))
}

pub(crate) fn take() -> Vec<(f64, u32, u32)> {
    REQUESTS.with_borrow_mut(|q| {
        let mut out = Vec::new();
        while let Some(status) = q.front().and_then(|r| r.signal.result()) {
            let r = q.pop_front().unwrap();
            out.push((r.token, status, r.buffer));
        }
        out
    })
}

/// For an idle host, sleep until the next queue notification or its next
/// timer/frame deadline. A zero budget checks readiness without waiting.
/// When true, run the page's gpu hook once on the owner thread. Older JS
/// runtimes can still consume the result with the ordinary poll timer.
pub fn idle_until_callback(budget: Duration) -> bool {
    let Some(signal) = REQUESTS.with_borrow(|q| q.front().map(|r| r.signal.clone())) else {
        if !budget.is_zero() {
            std::thread::sleep(budget);
        }
        return false;
    };
    let start = Instant::now();
    let mut phase = signal.lock();
    if !budget.is_zero() && matches!(*phase, Phase::Queued) {
        (phase, _) = signal
            .registered
            .wait_timeout_while(phase, budget, |p| matches!(p, Phase::Queued))
            .unwrap_or_else(|e| e.into_inner());
    }
    if let Phase::Registered(index) = &*phase {
        // Never hold a signal lock across poll: it can fire this very callback.
        if let Some(timeout) = budget.checked_sub(start.elapsed()).filter(|t| !t.is_zero()) {
            // Target this flush even if the worker has already submitted more work.
            let submission_index = index.clone();
            drop(phase);
            if let Some(g) = crate::gpu::get() {
                let _ = g.device.poll(wgpu::PollType::Wait {
                    submission_index,
                    timeout: Some(timeout),
                });
            }
            phase = signal.lock();
        }
    }
    if let Phase::Ready(status) = *phase {
        *phase = Phase::Notified(status);
        return true;
    }
    drop(phase);
    if let Some(rest) = budget.checked_sub(start.elapsed()).filter(|t| !t.is_zero()) {
        std::thread::sleep(rest);
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn concurrent_completions_cannot_overtake_or_wake_twice() {
        let first = completion(1., 16);
        let last = completion(2., 0);
        std::thread::spawn(move || last.finish(0)).join().unwrap();
        assert!(!idle_until_callback(Duration::ZERO));
        assert!(take().is_empty());
        first.finish(0);
        assert!(idle_until_callback(Duration::ZERO));
        assert!(!idle_until_callback(Duration::ZERO));
        assert_eq!(take(), [(1., 0, 16), (2., 0, 0)]);
    }

    #[test]
    fn dropped_callback_unblocks_the_next_one() {
        let missing = completion(3., 42);
        completion(4., 0).finish(0);
        drop(missing);
        assert_eq!(take(), [(3., 1, 42), (4., 0, 0)]);
    }
}
