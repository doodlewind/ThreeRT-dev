//! The crate's own connections: HTTP/1.1 and WebSockets over TCP and TLS, on worker threads.

mod conn;
mod decode;
mod http;
mod netwatch;
mod proxy;
#[cfg(test)]
mod tests;
mod ws;

use std::collections::{HashMap, VecDeque};
use std::io;
use std::sync::{Arc, Mutex};

pub use conn::Cancel;
pub use ws::Shared as Socket;

use super::PER_SERVER;
use super::types::{Head, NetError, Params, Request};

/// As much as Android gives its own threads: there the system checks a server's certificate on them, in Java.
const STACK: usize = 1 << 20;

type Job = Box<dyn FnOnce() + Send>;

/// The threads of one server, and the requests that wait for one.
#[derive(Default)]
struct Line {
    threads: usize,
    waiting: VecDeque<Job>,
}

static LINES: Mutex<Option<HashMap<String, Line>>> = Mutex::new(None);

/// Run a request to `server` on a thread of its own, or on the next one that is done.
fn enqueue(server: String, job: Job) -> io::Result<()> {
    let mut lines = LINES.lock().unwrap();
    let line = lines.get_or_insert_default().entry(server.clone()).or_default();
    if line.threads == PER_SERVER {
        line.waiting.push_back(job);
        return Ok(());
    }
    std::thread::Builder::new().name("net-fetch".into()).stack_size(STACK).spawn(move || {
        let mut job = Some(job);
        while let Some(run) = job.take() {
            run();
            let mut lines = LINES.lock().unwrap();
            let line = lines.as_mut().and_then(|l| l.get_mut(&server)).expect("a thread's line outlives it");
            job = line.waiting.pop_front();
            if job.is_none() {
                line.threads -= 1;
                if line.threads == 0 {
                    lines.as_mut().unwrap().remove(&server);
                }
            }
        }
    })?;
    line.threads += 1;
    Ok(())
}

/// Send a request. Both functions run on its thread: `on_head` when the answer begins, `on_end` with its body.
pub fn fetch(
    req: Request,
    on_head: impl FnOnce(Head) + Send + 'static,
    on_end: impl FnOnce(Result<Vec<u8>, NetError>) + Send + 'static,
) -> io::Result<Arc<Cancel>> {
    let server = http::Url::parse(&req.url).map(|u| u.origin()).unwrap_or_default();
    let cancel = Cancel::new()?;
    let on_thread = cancel.clone();
    enqueue(server, Box::new(move || on_end(http::fetch(req, &on_thread, on_head))))?;
    Ok(cancel)
}

/// Open a socket. `notify` runs on its thread when there is something for `take_events`.
pub fn open(params: Params, notify: impl Fn() + Send + Sync + 'static) -> io::Result<Arc<Socket>> {
    netwatch::install();
    ws::open(params, notify)
}
