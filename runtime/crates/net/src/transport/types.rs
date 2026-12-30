//! What a page asks of the network and what it hears, whoever carries it.

use std::time::{Duration, Instant};

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum RedirectMode {
    Follow,
    Error,
    Manual,
}

/// More of them are a loop, as in browsers.
pub const MAX_REDIRECTS: usize = 20;
/// The longest body that is taken.
pub const MAX_BODY: usize = 1 << 30;

pub struct Request {
    pub method: String,
    pub url: String,
    /// Header names and values as Latin-1 byte strings, in the page's order.
    pub headers: Vec<(String, String)>,
    pub body: Option<Vec<u8>>,
    pub redirect: RedirectMode,
}

impl Request {
    /// Turn it into the one that a redirect asks for (the Fetch standard's HTTP-redirect fetch).
    pub fn follow(&mut self, status: u16, to: String, same_origin: bool) {
        if (matches!(status, 301 | 302) && self.method == "POST") || (status == 303 && self.method != "GET" && self.method != "HEAD") {
            self.method = "GET".into();
            self.body = None;
            self.headers.retain(|(k, _)| {
                !matches!(k.to_ascii_lowercase().as_str(), "content-type" | "content-encoding" | "content-language" | "content-location")
            });
        }
        if !same_origin {
            self.headers.retain(|(k, _)| !k.eq_ignore_ascii_case("authorization"));
        }
        self.url = to;
    }
}

pub struct Head {
    pub status: u16,
    pub status_text: String,
    /// Lower-case names (`set-cookie` removed, as in browsers).
    pub headers: Vec<(String, String)>,
    pub url: String,
    pub redirected: bool,
    /// `redirect: "manual"` met a redirect: an opaque-redirect response.
    pub opaque_redirect: bool,
}

impl Head {
    /// What a page sees of a redirect that it wanted to see to itself.
    pub fn opaque(url: String) -> Self {
        Head { status: 0, status_text: String::new(), headers: Vec::new(), url, redirected: false, opaque_redirect: true }
    }
}

/// Whether a page may read a response's header of this name.
pub fn readable(name: &str) -> bool {
    name != "set-cookie" && name != "set-cookie2"
}

/// A failure, named like Chromium's net errors (`net::ERR_…`) so logs read the same.
#[derive(Debug, Clone)]
pub struct NetError {
    pub code: &'static str,
    pub detail: String,
}

impl NetError {
    pub fn new(code: &'static str, detail: impl Into<String>) -> Self {
        NetError { code, detail: detail.into() }
    }
    pub fn aborted() -> Self {
        NetError::new("ERR_ABORTED", "aborted")
    }
}

impl std::fmt::Display for NetError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        if self.detail.is_empty() { write!(f, "net::{}", self.code) } else { write!(f, "net::{} ({})", self.code, self.detail) }
    }
}

/// A WebSocket that a page opens.
pub struct Params {
    pub url: String,
    pub protocols: Vec<String>,
    pub origin: String,
    pub user_agent: String,
    pub accept_language: String,
}

impl Params {
    /// The headers of its handshake that are the page's.
    pub fn headers(&self) -> Vec<(&'static str, String)> {
        let mut headers = vec![("Pragma", "no-cache".into()), ("Cache-Control", "no-cache".into()), ("User-Agent", self.user_agent.clone())];
        if !self.origin.is_empty() {
            headers.push(("Origin", self.origin.clone()));
        }
        if !self.accept_language.is_empty() {
            headers.push(("Accept-Language", self.accept_language.clone()));
        }
        if !self.protocols.is_empty() {
            headers.push(("Sec-WebSocket-Protocol", self.protocols.join(", ")));
        }
        headers
    }
}

/// What a page tells a WebSocket.
pub enum Cmd {
    Text(String),
    Binary(Vec<u8>),
    Close(Option<(u16, String)>),
    /// Check that the peer is still there.
    Probe,
}

/// What a page hears of a WebSocket.
pub enum Event {
    Open { protocol: String, extensions: String },
    Text(String),
    Binary(Vec<u8>),
    Close { code: u16, reason: String, clean: bool, error: bool },
}

impl Event {
    /// The end of a socket whose peer did not take its leave. The page hears of an error where the connection never came
    /// about or broke the protocol, and not where it was lost.
    pub fn abnormal(error: bool) -> Self {
        Event::Close { code: 1006, reason: String::new(), clean: false, error }
    }
}

/// How long a new connection has to become a WebSocket.
pub const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(30);
/// Longest wait for the next byte of a response (Chromium has none; this only stops a dead peer from holding a request
/// forever).
pub const READ_TIMEOUT: Duration = Duration::from_secs(300);
/// Liveness, as native network libraries have it: a ping goes out after this much silence, and right away when the network
/// changes or the app wakes (`Cmd::Probe`). If nothing at all comes from the peer in time, the socket closes with 1006, so
/// the page's reconnect logic runs. TCP alone can take minutes to notice.
pub const IDLE_PING: Duration = Duration::from_secs(30);
pub const PING_TIMEOUT: Duration = Duration::from_secs(if cfg!(test) { 5 } else { 20 });

/// Whether the peer is still there, by what it says.
pub struct Pulse {
    /// The peer's last sign of life.
    pub heard: Instant,
    /// A ping is outstanding; the peer is dead if nothing arrives by then.
    pub deadline: Option<Instant>,
}

impl Pulse {
    pub fn new() -> Self {
        Self { heard: Instant::now(), deadline: None }
    }

    pub fn heard(&mut self) {
        *self = Self::new();
    }

    /// A ping goes out.
    pub fn asked(&mut self) {
        self.deadline = Some(Instant::now() + PING_TIMEOUT);
    }

    /// When silence calls for something: a ping, or the end if one is outstanding.
    pub fn due(&self) -> Instant {
        self.deadline.unwrap_or(self.heard + IDLE_PING)
    }
}

/// How long the server has for its close frame after `close()` (Chromium's closing-handshake timeout; then the socket
/// closes with 1006 and no error event).
pub const CLOSE_TIMEOUT: Duration = Duration::from_secs(60);
