//! WebSocket connections: one I/O thread per socket, asleep until the socket is ready, the page queued something, or a
//! deadline passes.
//!
//! The thread owns the tungstenite state machine. After the handshake its socket never blocks: a message that does not
//! fit the socket waits for room while frames still come in. Events go to the main thread through an inbox; a task is
//! posted only when the inbox goes from empty to non-empty, so a burst of frames costs one wake-up.

use std::collections::VecDeque;
use std::io;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use polling::{Event as Ready, Events};
use tungstenite::client::IntoClientRequest;
use tungstenite::protocol::frame::coding::CloseCode;
use tungstenite::protocol::{CloseFrame, WebSocketConfig};
use tungstenite::{Message, WebSocket};

use super::conn::{self, Cancel, Purpose, Stream};
use super::http::Url;
use crate::transport::types::{CLOSE_TIMEOUT, Cmd, Event, HANDSHAKE_TIMEOUT, NetError, Params, Pulse};

/// After the closing handshake the server should drop TCP; Chromium waits 2 s before doing it.
const CLOSE_LINGER: Duration = Duration::from_secs(2);
/// The library's own limit is 16 MiB; a browser has none to speak of.
const MAX_MESSAGE: usize = 1 << 30;
/// Messages taken from a busy socket before the page's own get their turn.
const BURST: usize = 256;

pub struct Shared {
    cmds: Mutex<VecDeque<Cmd>>,
    /// Bytes queued by `send` and not yet written (WebSocket.bufferedAmount).
    pub buffered: AtomicU64,
    inbox: Mutex<Vec<Event>>,
    /// What the I/O thread sleeps on.
    cancel: Arc<Cancel>,
    open: AtomicBool,
    /// The page went away: exit without events.
    teardown: AtomicBool,
}

impl Shared {
    pub fn push(&self, cmd: Cmd) {
        match &cmd {
            Cmd::Text(s) => {
                self.buffered.fetch_add(s.len() as u64, Ordering::Relaxed);
            }
            Cmd::Binary(b) => {
                self.buffered.fetch_add(b.len() as u64, Ordering::Relaxed);
            }
            _ => {}
        }
        let close = matches!(cmd, Cmd::Close(_));
        self.cmds.lock().unwrap().push_back(cmd);
        if close {
            // close() while connecting fails the connection; once open, the I/O thread runs the
            // closing handshake.
            self.cancel_if_connecting();
        }
        self.wake();
    }

    fn cancel_if_connecting(&self) {
        if !self.open.load(Ordering::SeqCst) {
            self.cancel.cancel();
        }
    }

    fn wake(&self) {
        let _ = self.cancel.poller.notify();
    }

    /// The page is going away: stop at once (a best-effort 1001 "going away" if open).
    pub fn teardown(&self) {
        self.teardown.store(true, Ordering::SeqCst);
        self.cancel_if_connecting();
        self.wake();
    }

    pub fn take_events(&self) -> Vec<Event> {
        std::mem::take(&mut *self.inbox.lock().unwrap())
    }
}

/// Open a socket. `notify` runs on the I/O thread whenever events become available; it posts a
/// main-thread task that calls `take_events`.
pub fn open(p: Params, notify: impl Fn() + Send + 'static) -> io::Result<Arc<Shared>> {
    let shared = Arc::new(Shared {
        cmds: Mutex::new(VecDeque::new()),
        buffered: AtomicU64::new(0),
        inbox: Mutex::new(Vec::new()),
        cancel: Cancel::new()?,
        open: AtomicBool::new(false),
        teardown: AtomicBool::new(false),
    });
    let mut io = Io { shared: shared.clone(), notify: Box::new(notify), pending: Vec::new() };
    let open = crate::transport::Open::new();
    std::thread::Builder::new().name("net-websocket".into()).stack_size(super::STACK).spawn(move || {
        io.run(p);
        drop(open);
    })?;
    Ok(shared)
}

struct Io {
    shared: Arc<Shared>,
    notify: Box<dyn Fn() + Send>,
    pending: Vec<Event>,
}

enum Flow {
    /// Nothing more to do before the socket or the page has something.
    Wait,
    /// There may be more to read.
    Again,
    Done(Event),
}

fn would_block(e: &tungstenite::Error) -> bool {
    matches!(e, tungstenite::Error::Io(e) if e.kind() == io::ErrorKind::WouldBlock)
}

impl Io {
    fn emit(&mut self, ev: Event) {
        self.pending.push(ev);
    }

    fn flush_events(&mut self) {
        if self.pending.is_empty() || self.shared.teardown.load(Ordering::SeqCst) {
            self.pending.clear();
            return;
        }
        let was_empty = {
            let mut inbox = self.shared.inbox.lock().unwrap();
            let was_empty = inbox.is_empty();
            inbox.append(&mut self.pending);
            was_empty
        };
        if was_empty {
            (self.notify)();
        }
    }

    fn run(&mut self, p: Params) {
        let end = match self.connect(&p) {
            Ok(mut ws) => self.session(&mut ws),
            Err(e) => {
                if !self.shared.cancel.is_cancelled() {
                    eprintln!("[net] WebSocket connection to '{}' failed: {e}", p.url);
                }
                Event::abnormal(true)
            }
        };
        self.emit(end);
        self.flush_events();
    }

    fn connect(&mut self, p: &Params) -> Result<WebSocket<Stream>, NetError> {
        let url = Url::parse(&p.url)?;
        let conn = conn::connect(&url.ep, Purpose::WebSocket, &self.shared.cancel)?;
        let mut stream = conn.stream;
        stream.sock().read_timeout = HANDSHAKE_TIMEOUT;

        let bad = |e: tungstenite::Error| NetError::new("ERR_INVALID_URL", e.to_string());
        let mut req = p.url.as_str().into_client_request().map_err(bad)?;
        let h = req.headers_mut();
        for (name, value) in p.headers() {
            if let Ok(value) = value.parse() {
                h.insert(name, value);
            }
        }
        let config = WebSocketConfig::default().max_message_size(Some(MAX_MESSAGE)).max_frame_size(Some(MAX_MESSAGE));
        let (mut ws, resp) = match tungstenite::client::client_with_config(req, stream, Some(config)) {
            Ok(r) => r,
            Err(tungstenite::HandshakeError::Failure(e)) => {
                if self.shared.cancel.is_cancelled() {
                    return Err(NetError::aborted());
                }
                let detail = match &e {
                    tungstenite::Error::Io(e) if e.kind() == io::ErrorKind::TimedOut => return Err(NetError::io(e)),
                    tungstenite::Error::Http(r) => format!("Unexpected response code: {}", r.status().as_u16()),
                    e => format!("Error during WebSocket handshake: {e}"),
                };
                return Err(NetError::new("ERR_WS_HANDSHAKE", detail));
            }
            Err(tungstenite::HandshakeError::Interrupted(_)) => return Err(NetError::new("ERR_TIMED_OUT", "handshake timed out")),
        };
        let header = |name: &str| resp.headers().get(name).and_then(|v| v.to_str().ok()).unwrap_or("").to_string();
        let protocol = header("sec-websocket-protocol");
        let extensions = header("sec-websocket-extensions");
        if !extensions.is_empty() {
            // We offered none; an extension we cannot speak would corrupt every frame.
            return Err(NetError::new("ERR_WS_HANDSHAKE", "server selected an extension that was not offered"));
        }
        ws.get_mut().sock().waits = None;
        self.shared.open.store(true, Ordering::SeqCst);
        if self.shared.cancel.is_cancelled() {
            return Err(NetError::aborted());
        }
        self.emit(Event::Open { protocol, extensions });
        self.flush_events();
        Ok(ws)
    }

    /// An open socket, to its end.
    fn session(&mut self, ws: &mut WebSocket<Stream>) -> Event {
        let shared = self.shared.clone();
        let poller = &shared.cancel.poller;
        // SAFETY: the socket leaves the poller below, before anything can close it.
        let end = match unsafe { poller.add(ws.get_ref().tcp(), Ready::none(0)) } {
            Ok(()) => self.talk(ws, poller),
            Err(e) => Err(e),
        };
        let _ = poller.delete(ws.get_ref().tcp());
        end.unwrap_or_else(|e| {
            eprintln!("[net] WebSocket error: {e}");
            Event::abnormal(false)
        })
    }

    fn talk(&mut self, ws: &mut WebSocket<Stream>, poller: &polling::Poller) -> io::Result<Event> {
        let mut st = State { pulse: Pulse::new(), close_deadline: None, peer_close: None, we_closed: false, sending: None };
        let mut events = Events::new();
        loop {
            if self.shared.teardown.load(Ordering::SeqCst) {
                let _ = ws.close(Some(CloseFrame { code: CloseCode::Away, reason: "".into() }));
                return Ok(Event::abnormal(false));
            }
            let read = self.receive(ws, &mut st);
            if let Flow::Done(end) = read {
                return Ok(end);
            }
            if let Flow::Done(end) = self.send(ws, &mut st) {
                return Ok(end);
            }
            self.flush_events();

            let now = Instant::now();
            if st.close_deadline.is_some_and(|c| now >= c) {
                // Closing handshake done but the server kept TCP open: clean. No reply: 1006.
                return Ok(st.goodbye().unwrap_or(Event::abnormal(false)));
            }
            // A message on its way says more than a ping behind it would: whether the peer still takes it.
            let silence = if st.sending.is_some() {
                st.pulse.heard + conn::WRITE_TIMEOUT
            } else {
                st.pulse.due()
            };
            if now >= silence {
                if st.sending.is_some() || st.pulse.deadline.is_some() {
                    eprintln!("[net] WebSocket peer stopped answering; closing");
                    return Ok(Event::abnormal(false));
                }
                if st.close_deadline.is_none() {
                    st.pulse.asked();
                    if let Flow::Done(end) = self.post(ws, &mut st, 0, Message::Ping(Default::default())) {
                        return Ok(end);
                    }
                    continue;
                }
            }
            if matches!(read, Flow::Again) {
                continue;
            }
            let until = st.close_deadline.map_or(silence, |c| if st.sending.is_some() { c.min(silence) } else { c });
            poller.modify(ws.get_ref().tcp(), Ready::new(0, true, st.sending.is_some()))?;
            events.clear();
            poller.wait(&mut events, Some(until.saturating_duration_since(now)))?;
            if events.iter().any(|e| e.writable) {
                // There is room again: the peer has taken some of it.
                st.pulse.heard();
            }
        }
    }

    /// Take what has arrived.
    fn receive(&mut self, ws: &mut WebSocket<Stream>, st: &mut State) -> Flow {
        for _ in 0..BURST {
            match ws.read() {
                Ok(msg) => {
                    st.pulse.heard();
                    match msg {
                        Message::Text(t) => self.emit(Event::Text(t.as_str().to_owned())),
                        Message::Binary(b) => self.emit(Event::Binary(b.to_vec())),
                        Message::Close(frame) => {
                            st.peer_close = Some(frame.map(|f| (u16::from(f.code), f.reason.as_str().to_owned())).unwrap_or((1005, String::new())));
                            st.close_deadline = Some(st.pulse.heard + CLOSE_LINGER);
                        }
                        Message::Ping(_) | Message::Pong(_) | Message::Frame(_) => {}
                    }
                }
                Err(e) if would_block(&e) => return Flow::Wait,
                Err(e) => return Flow::Done(st.failed(&e)),
            }
        }
        Flow::Again
    }

    /// Send what the page queued: a message at a time, for as long as the socket takes them.
    fn send(&mut self, ws: &mut WebSocket<Stream>, st: &mut State) -> Flow {
        loop {
            if let Some(bytes) = st.sending {
                match ws.flush() {
                    Ok(()) => {
                        self.shared.buffered.fetch_sub(bytes, Ordering::Relaxed);
                        st.sending = None;
                    }
                    Err(e) if would_block(&e) => return Flow::Wait,
                    Err(e) => return Flow::Done(st.failed(&e)),
                }
            }
            let Some(cmd) = self.shared.cmds.lock().unwrap().pop_front() else { return Flow::Wait };
            let closing = st.we_closed || st.peer_close.is_some();
            let (bytes, message) = match cmd {
                Cmd::Text(s) => (s.len() as u64, Message::text(s)),
                Cmd::Binary(b) => (b.len() as u64, Message::binary(b)),
                Cmd::Close(frame) => {
                    if !closing {
                        st.we_closed = true;
                        st.close_deadline = Some(Instant::now() + CLOSE_TIMEOUT);
                        st.pulse.deadline = None;
                    }
                    (0, Message::Close(frame.map(|(code, reason)| CloseFrame { code: CloseCode::from(code), reason: reason.into() })))
                }
                Cmd::Probe => {
                    if closing {
                        continue;
                    }
                    st.pulse.asked();
                    (0, Message::Ping(Default::default()))
                }
            };
            if closing {
                self.shared.buffered.fetch_sub(bytes, Ordering::Relaxed);
            } else if let Flow::Done(end) = self.post(ws, st, bytes, message) {
                return Flow::Done(end);
            }
        }
    }

    /// Hand one message to the socket; `send` sees it off.
    fn post(&mut self, ws: &mut WebSocket<Stream>, st: &mut State, bytes: u64, message: Message) -> Flow {
        match ws.write(message) {
            Err(e) if !would_block(&e) => Flow::Done(st.failed(&e)),
            _ => {
                st.sending = Some(bytes);
                Flow::Wait
            }
        }
    }
}

struct State {
    /// (Taking more of what is on its way is a sign of life too.)
    pulse: Pulse,
    close_deadline: Option<Instant>,
    /// The peer's close frame (code, reason).
    peer_close: Option<(u16, String)>,
    we_closed: bool,
    /// Bytes of the page's message that is on its way.
    sending: Option<u64>,
}

impl State {
    /// The end the peer announced, if it did.
    fn goodbye(&mut self) -> Option<Event> {
        self.peer_close.take().map(|(code, reason)| Event::Close { code, reason, clean: true, error: false })
    }

    /// How a socket that gave this error ends.
    fn failed(&mut self, e: &tungstenite::Error) -> Event {
        use tungstenite::error::{Error, ProtocolError};
        // (A reset after both close frames were exchanged is still a clean close.)
        if let Some(end) = self.goodbye() {
            return end;
        }
        match e {
            Error::ConnectionClosed | Error::AlreadyClosed => Event::Close { code: 1005, reason: String::new(), clean: true, error: false },
            Error::Protocol(ProtocolError::ResetWithoutClosingHandshake) => Event::abnormal(false),
            e => {
                eprintln!("[net] WebSocket error: {e}");
                Event::abnormal(!matches!(e, Error::Io(_)))
            }
        }
    }
}
