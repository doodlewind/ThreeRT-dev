//! The connections of iOS: the system's `NSURLSession`, as under the browsers there. Its TLS is the system's, so an app
//! has no encryption of its own to declare, and the user's proxies, VPNs and certificates hold for it too. An address
//! without TLS it reaches only in the local network, unless the app's Info.plist allows more (App Transport Security).
//!
//! The session calls its delegate on a queue of its own, one call at a time.

use std::collections::HashMap;
use std::io;
use std::ptr::null_mut;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant, SystemTime};

use block2::{DynBlock, RcBlock};
use dispatch2::{DispatchQoS, DispatchQueue, DispatchTime, GlobalQueueIdentifier};
use objc2::rc::{Retained, autoreleasepool};
use objc2::runtime::{NSObject, NSObjectProtocol, ProtocolObject};
use objc2::{AnyThread, define_class, msg_send};
use objc2_foundation::*;

use super::PER_SERVER;
use super::types::*;

/// How often a socket's silence is looked at.
const BEAT: Duration = Duration::from_secs(1);

struct Network {
    session: Retained<NSURLSession>,
    /// What is under way, by the numbers of its tasks. An entry goes with the last call for its task.
    tasks: Mutex<HashMap<usize, Task>>,
}

enum Task {
    Fetch(Fetch),
    Socket(Arc<Socket>, #[allow(dead_code)] super::Open),
}

fn network() -> &'static Network {
    static NETWORK: OnceLock<Network> = OnceLock::new();
    NETWORK.get_or_init(|| {
        // Nothing is kept from one request to the next: no cookies, no cache, no passwords.
        let config = NSURLSessionConfiguration::ephemeralSessionConfiguration();
        config.setHTTPCookieStorage(None);
        config.setHTTPShouldSetCookies(false);
        config.setURLCache(None);
        config.setURLCredentialStorage(None);
        config.setHTTPMaximumConnectionsPerHost(PER_SERVER as NSInteger);
        let delegate = Delegate::new();
        // SAFETY: the delegate can be called from any thread, and the session holds it for as long as it does so.
        let session = unsafe { NSURLSession::sessionWithConfiguration_delegate_delegateQueue(&config, Some(ProtocolObject::from_ref(&*delegate)), None) };
        Network { session, tasks: Mutex::default() }
    })
}

impl Network {
    fn tasks(&self) -> MutexGuard<'_, HashMap<usize, Task>> {
        self.tasks.lock().unwrap()
    }

    fn socket(&self, task: &NSURLSessionTask) -> Option<Arc<Socket>> {
        match self.tasks().get(&task.taskIdentifier()) {
            Some(Task::Socket(socket, _)) => Some(socket.clone()),
            _ => None,
        }
    }
}

define_class!(
    // SAFETY: NSObject asks nothing of its subclasses, and this one has no Drop.
    #[unsafe(super(NSObject))]
    #[name = "ThreeRTNetwork"]
    struct Delegate;

    unsafe impl NSObjectProtocol for Delegate {}

    unsafe impl NSURLSessionDelegate for Delegate {}

    unsafe impl NSURLSessionTaskDelegate for Delegate {
        #[unsafe(method(URLSession:task:willPerformHTTPRedirection:newRequest:completionHandler:))]
        fn redirected(&self, _: &NSURLSession, task: &NSURLSessionTask, answer: &NSHTTPURLResponse, next: &NSURLRequest, go: &DynBlock<dyn Fn(*mut NSURLRequest)>) {
            let next = match network().tasks().get_mut(&task.taskIdentifier()) {
                Some(Task::Fetch(fetch)) => fetch.redirected(answer, next),
                // A WebSocket's handshake is not redirected: it has failed.
                _ => None,
            };
            // (`next` lives until the call is over.)
            go.call((next.as_ref().map_or(null_mut(), |next| Retained::as_ptr(next).cast_mut().cast()),));
        }

        #[unsafe(method(URLSession:task:didCompleteWithError:))]
        fn completed(&self, _: &NSURLSession, task: &NSURLSessionTask, error: Option<&NSError>) {
            let task = network().tasks().remove(&task.taskIdentifier());
            match task {
                Some(Task::Fetch(fetch)) => fetch.completed(error),
                Some(Task::Socket(socket, _)) => socket.over(error),
                None => {}
            }
        }
    }

    unsafe impl NSURLSessionDataDelegate for Delegate {
        #[unsafe(method(URLSession:dataTask:didReceiveResponse:completionHandler:))]
        fn answered(&self, _: &NSURLSession, task: &NSURLSessionDataTask, answer: &NSURLResponse, go: &DynBlock<dyn Fn(NSURLSessionResponseDisposition)>) {
            let wanted = match network().tasks().get_mut(&task.taskIdentifier()) {
                Some(Task::Fetch(fetch)) => fetch.answered(answer),
                _ => false,
            };
            go.call((if wanted { NSURLSessionResponseDisposition::Allow } else { NSURLSessionResponseDisposition::Cancel },));
        }

        #[unsafe(method(URLSession:dataTask:didReceiveData:))]
        fn received(&self, _: &NSURLSession, task: &NSURLSessionDataTask, data: &NSData) {
            let wanted = match network().tasks().get_mut(&task.taskIdentifier()) {
                Some(Task::Fetch(fetch)) => fetch.received(data),
                _ => false,
            };
            if !wanted {
                task.cancel();
            }
        }
    }

    unsafe impl NSURLSessionWebSocketDelegate for Delegate {
        #[unsafe(method(URLSession:webSocketTask:didOpenWithProtocol:))]
        fn opened(&self, _: &NSURLSession, task: &NSURLSessionWebSocketTask, protocol: Option<&NSString>) {
            if let Some(socket) = network().socket(task) {
                socket.opened(protocol);
            }
        }

        #[unsafe(method(URLSession:webSocketTask:didCloseWithCode:reason:))]
        fn closed(&self, _: &NSURLSession, task: &NSURLSessionWebSocketTask, code: NSURLSessionWebSocketCloseCode, reason: Option<&NSData>) {
            if let Some(socket) = network().socket(task) {
                socket.closed(code, reason);
            }
        }
    }
);

// SAFETY: it holds nothing.
unsafe impl Send for Delegate {}
unsafe impl Sync for Delegate {}

impl Delegate {
    fn new() -> Retained<Self> {
        // SAFETY: `init` of NSObject.
        unsafe { msg_send![Self::alloc(), init] }
    }
}

fn request(url: &str) -> Retained<NSMutableURLRequest> {
    // (As bytes: the page has put its address in order already, by the rules of browsers, which allow a few more characters.)
    NSMutableURLRequest::requestWithURL(&NSURL::absoluteURLWithDataRepresentation_relativeToURL(&NSData::with_bytes(url.as_bytes()), None))
}

fn add_header(request: &NSMutableURLRequest, name: &str, value: &str) {
    request.addValue_forHTTPHeaderField(&NSString::from_str(value), &NSString::from_str(name));
}

/// An address as a page gets to see it: without its fragment.
fn address(url: Option<Retained<NSURL>>) -> String {
    let url = url.and_then(|url| url.absoluteString()).map(|url| url.to_string()).unwrap_or_default();
    url.split('#').next().unwrap_or_default().to_string()
}

fn origin(url: Option<Retained<NSURL>>) -> Option<(String, String, isize)> {
    let url = url?;
    let scheme = url.scheme()?.to_string().to_ascii_lowercase();
    let port = url.port().map_or(if scheme == "https" { 443 } else { 80 }, |port| port.integerValue());
    Some((scheme, url.host()?.to_string().to_ascii_lowercase(), port))
}

/// The system's error under the name that a browser gives it.
#[allow(non_upper_case_globals)] // (These are the system's.)
fn failure(error: &NSError) -> NetError {
    let code = if &*error.domain() != unsafe { NSURLErrorDomain } {
        "ERR_FAILED"
    } else {
        match error.code() {
            NSURLErrorCancelled => return NetError::aborted(),
            NSURLErrorTimedOut => "ERR_TIMED_OUT",
            NSURLErrorCannotFindHost | NSURLErrorDNSLookupFailed => "ERR_NAME_NOT_RESOLVED",
            NSURLErrorCannotConnectToHost => "ERR_CONNECTION_REFUSED",
            NSURLErrorNetworkConnectionLost => "ERR_CONNECTION_CLOSED",
            NSURLErrorHTTPTooManyRedirects => "ERR_TOO_MANY_REDIRECTS",
            NSURLErrorNotConnectedToInternet | NSURLErrorDataNotAllowed | NSURLErrorInternationalRoamingOff | NSURLErrorCallIsActive => {
                "ERR_INTERNET_DISCONNECTED"
            }
            NSURLErrorBadServerResponse | NSURLErrorCannotParseResponse => "ERR_INVALID_HTTP_RESPONSE",
            NSURLErrorCannotDecodeRawData | NSURLErrorCannotDecodeContentData => "ERR_CONTENT_DECODING_FAILED",
            NSURLErrorAppTransportSecurityRequiresSecureConnection => "ERR_CLEARTEXT_NOT_PERMITTED",
            NSURLErrorSecureConnectionFailed => "ERR_SSL_PROTOCOL_ERROR",
            NSURLErrorServerCertificateHasBadDate | NSURLErrorServerCertificateNotYetValid => "ERR_CERT_DATE_INVALID",
            NSURLErrorServerCertificateHasUnknownRoot => "ERR_CERT_AUTHORITY_INVALID",
            // (Whatever is wrong with it: its date and its name too.)
            NSURLErrorServerCertificateUntrusted => "ERR_CERT_INVALID",
            _ => "ERR_FAILED",
        }
    };
    NetError::new(code, format!("{} {}: {}", error.domain(), error.code(), error.localizedDescription()))
}

// ---------------------------------------------------------------- fetch

struct Fetch {
    /// The request as it was sent last.
    req: Request,
    redirects: usize,
    /// It met a redirect that the page wants to see to itself.
    opaque: bool,
    /// Why it ends, where that is not the system's to say.
    refused: Option<NetError>,
    on_head: Option<Box<dyn FnOnce(Head) + Send>>,
    on_end: Box<dyn FnOnce(Result<Vec<u8>, NetError>) + Send>,
    body: Vec<u8>,
}

pub struct Cancel(Retained<NSURLSessionDataTask>);

impl Cancel {
    pub fn cancel(&self) {
        self.0.cancel();
    }
}

/// Send a request. `on_head` runs when the answer begins, `on_end` with its body.
pub fn fetch(
    req: Request,
    on_head: impl FnOnce(Head) + Send + 'static,
    on_end: impl FnOnce(Result<Vec<u8>, NetError>) + Send + 'static,
) -> io::Result<Arc<Cancel>> {
    autoreleasepool(|_| {
        let task = network().session.dataTaskWithRequest(&message(&req));
        let fetch = Fetch { req, redirects: 0, opaque: false, refused: None, on_head: Some(Box::new(on_head)), on_end: Box::new(on_end), body: Vec::new() };
        network().tasks().insert(task.taskIdentifier(), Task::Fetch(fetch));
        task.resume();
        Ok(Arc::new(Cancel(task)))
    })
}

fn message(req: &Request) -> Retained<NSMutableURLRequest> {
    let message = request(&req.url);
    message.setHTTPMethod(&NSString::from_str(&req.method));
    message.setTimeoutInterval(READ_TIMEOUT.as_secs_f64());
    for (name, value) in &req.headers {
        add_header(&message, name, value);
    }
    if let Some(body) = &req.body {
        message.setHTTPBody(Some(&NSData::with_bytes(body)));
    }
    message
}

impl Fetch {
    /// The next request, or none where this answer is the last. (The system's own proposal `next` has lost the body, and
    /// more headers than it should.)
    fn redirected(&mut self, answer: &NSHTTPURLResponse, next: &NSURLRequest) -> Option<Retained<NSMutableURLRequest>> {
        match self.req.redirect {
            RedirectMode::Manual => self.opaque = true,
            RedirectMode::Error => self.refused = Some(NetError::new("ERR_UNSAFE_REDIRECT", "redirect mode is \"error\"")),
            RedirectMode::Follow if self.redirects == MAX_REDIRECTS => self.refused = Some(NetError::new("ERR_TOO_MANY_REDIRECTS", "")),
            RedirectMode::Follow => {
                self.redirects += 1;
                self.req.follow(answer.statusCode() as u16, address(next.URL()), origin(next.URL()) == origin(answer.URL()));
                return Some(message(&self.req));
            }
        }
        None
    }

    /// Whether the body is wanted too.
    fn answered(&mut self, answer: &NSURLResponse) -> bool {
        if self.refused.is_some() {
            return false;
        }
        let Some(http) = answer.downcast_ref::<NSHTTPURLResponse>() else {
            self.refused = Some(NetError::new("ERR_INVALID_HTTP_RESPONSE", ""));
            return false;
        };
        // (The page's own address: the system's may write some characters in another way.)
        let url = self.req.url.clone();
        let head = if self.opaque {
            Head::opaque(url)
        } else {
            let (names, values) = http.allHeaderFields().to_vecs();
            let text = |v: Retained<objc2::runtime::AnyObject>| v.downcast::<NSString>().map(|v| v.to_string()).unwrap_or_default();
            let headers = names.into_iter().map(|name| text(name).to_ascii_lowercase()).zip(values.into_iter().map(text));
            Head {
                status: http.statusCode() as u16,
                // (The system does not say it. Over HTTP/2 there is none in a browser either.)
                status_text: String::new(),
                headers: headers.filter(|(name, _)| readable(name)).collect(),
                url,
                redirected: self.redirects > 0,
                opaque_redirect: false,
            }
        };
        if let Some(on_head) = self.on_head.take() {
            on_head(head);
        }
        true
    }

    /// Whether there may be more of it.
    fn received(&mut self, data: &NSData) -> bool {
        if self.opaque {
            return true;
        }
        if data.len() > MAX_BODY - self.body.len() {
            self.refused = Some(NetError::new("ERR_FILE_TOO_BIG", ""));
            return false;
        }
        // SAFETY: nobody changes what the system gave us to read.
        self.body.extend_from_slice(unsafe { data.as_bytes_unchecked() });
        true
    }

    fn completed(self, error: Option<&NSError>) {
        (self.on_end)(match (self.refused, error) {
            (Some(refused), _) => Err(refused),
            (None, Some(error)) => Err(failure(error)),
            (None, None) => Ok(self.body),
        });
    }
}

// ---------------------------------------------------------------- WebSocket

pub struct Socket {
    task: Retained<NSURLSessionWebSocketTask>,
    url: String,
    notify: Box<dyn Fn() + Send + Sync>,
    /// Bytes queued by `send` and not yet written (WebSocket.bufferedAmount).
    pub buffered: AtomicU64,
    state: Mutex<State>,
}

struct State {
    events: Vec<Event>,
    open: bool,
    /// Messages that the system has not taken yet.
    sending: usize,
    /// `close()` was called.
    closing: bool,
    /// Its frame, until the messages before it are gone.
    leave: Option<Option<(u16, String)>>,
    /// The peer's close frame (code, reason).
    bye: Option<(u16, String)>,
    /// Nothing more will come from the peer.
    drained: bool,
    ended: bool,
    /// The page went away: no events for it.
    teardown: bool,
    pulse: Pulse,
}

/// Open a socket. `notify` runs when there is something for `take_events`.
pub fn open(params: Params, notify: impl Fn() + Send + Sync + 'static) -> io::Result<Arc<Socket>> {
    autoreleasepool(|_| {
        let message = request(&params.url);
        for (name, value) in params.headers() {
            add_header(&message, name, &value);
        }
        // Its silence is this module's to judge.
        message.setTimeoutInterval(Duration::from_secs(7 * 24 * 60 * 60).as_secs_f64());
        let task = network().session.webSocketTaskWithRequest(&message);
        // (1 MiB unless told otherwise; a browser has no limit to speak of.)
        task.setMaximumMessageSize(NSInteger::MAX);
        let state = State {
            events: Vec::new(),
            open: false,
            sending: 0,
            closing: false,
            leave: None,
            bye: None,
            drained: false,
            ended: false,
            teardown: false,
            pulse: Pulse::new(),
        };
        let socket = Arc::new(Socket { task, url: params.url, notify: Box::new(notify), buffered: AtomicU64::new(0), state: Mutex::new(state) });
        network().tasks().insert(socket.task.taskIdentifier(), Task::Socket(socket.clone(), super::Open::new()));
        socket.task.resume();
        socket.later(HANDSHAKE_TIMEOUT, |socket| {
            if !socket.state().open {
                socket.give_up("handshake timed out", true);
            }
        });
        Ok(socket)
    })
}

// No function here calls the system with the state locked: it may answer at once, on the same thread.
impl Socket {
    fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap()
    }

    fn emit(&self, mut state: MutexGuard<'_, State>, event: Event) {
        if state.teardown {
            return;
        }
        state.events.push(event);
        let first = state.events.len() == 1;
        drop(state);
        if first {
            (self.notify)();
        }
    }

    pub fn take_events(&self) -> Vec<Event> {
        std::mem::take(&mut self.state().events)
    }

    pub fn push(self: &Arc<Self>, cmd: Cmd) {
        autoreleasepool(|_| match cmd {
            Cmd::Text(text) => self.send(text.len(), &NSURLSessionWebSocketMessage::initWithString(NSURLSessionWebSocketMessage::alloc(), &NSString::from_str(&text))),
            Cmd::Binary(bytes) => self.send(bytes.len(), &NSURLSessionWebSocketMessage::initWithData(NSURLSessionWebSocketMessage::alloc(), &NSData::from_vec(bytes))),
            Cmd::Close(frame) => self.close(frame),
            Cmd::Probe => self.probe(),
        });
    }

    fn send(self: &Arc<Self>, bytes: usize, message: &NSURLSessionWebSocketMessage) {
        self.buffered.fetch_add(bytes as u64, Ordering::Relaxed);
        self.state().sending += 1;
        let socket = self.clone();
        let sent = RcBlock::new(move |_: *mut NSError| {
            // (What went wrong the reading end hears as well.)
            socket.buffered.fetch_sub(bytes as u64, Ordering::Relaxed);
            let mut state = socket.state();
            state.sending -= 1;
            let leave = if state.sending == 0 { state.leave.take() } else { None };
            drop(state);
            if let Some(frame) = leave {
                socket.leave(frame);
            }
        });
        // SAFETY: the block may run on any thread.
        unsafe { self.task.sendMessage_completionHandler(message, &sent) };
    }

    fn close(self: &Arc<Self>, frame: Option<(u16, String)>) {
        let mut state = self.state();
        if !state.open {
            // As in browsers: the connection fails.
            drop(state);
            return self.give_up("WebSocket is closed before the connection is established", true);
        }
        if state.closing || state.bye.is_some() {
            return;
        }
        state.closing = true;
        if state.sending > 0 {
            state.leave = Some(frame);
            drop(state);
            self.later(CLOSE_TIMEOUT, |socket| socket.give_up("the peer does not take the last messages", false));
        } else {
            drop(state);
            self.leave(frame);
        }
    }

    /// Send the close frame. (Where something went over the connection a moment ago, the system now and then drops it
    /// without one, and it offers apps no other way. The messages before it have arrived by then.)
    fn leave(&self, frame: Option<(u16, String)>) {
        let (code, reason) = match frame {
            // (With a reason of a single byte the system sends no frame at all. The code matters more.)
            Some((code, reason)) => (NSURLSessionWebSocketCloseCode(code as NSInteger), (reason.len() != 1).then(|| NSData::from_vec(reason.into_bytes()))),
            None => (NSURLSessionWebSocketCloseCode::NoStatusReceived, None),
        };
        self.task.cancelWithCloseCode_reason(code, reason.as_deref());
    }

    /// The page is going away: stop at once (1001 "going away" if open).
    pub fn teardown(&self) {
        let mut state = self.state();
        state.teardown = true;
        let open = state.open;
        drop(state);
        if open {
            self.leave(Some((1001, String::new())));
        } else {
            self.task.cancel();
        }
    }

    // ---- What the system says ----

    fn opened(self: &Arc<Self>, protocol: Option<&NSString>) {
        let name = NSString::from_str("Sec-WebSocket-Extensions");
        let extensions = self.task.response().and_then(|r| r.downcast::<NSHTTPURLResponse>().ok()).and_then(|r| r.valueForHTTPHeaderField(&name));
        let mut state = self.state();
        state.open = true;
        state.pulse.heard();
        let event = Event::Open { protocol: protocol.map(|p| p.to_string()).unwrap_or_default(), extensions: extensions.map(|e| e.to_string()).unwrap_or_default() };
        self.emit(state, event);
        self.receive();
        self.watch();
    }

    /// Ask for the next message.
    fn receive(self: &Arc<Self>) {
        let socket = self.clone();
        let received = RcBlock::new(move |message: *mut NSURLSessionWebSocketMessage, error: *mut NSError| {
            // SAFETY: the system's objects live as long as this call.
            let (message, error) = unsafe { (message.as_ref(), error.as_ref()) };
            let Some(message) = message else { return socket.drained(error) };
            let event = match (message.string(), message.data()) {
                (Some(text), _) => Event::Text(text.to_string()),
                (None, data) => Event::Binary(data.map(|data| data.to_vec()).unwrap_or_default()),
            };
            let mut state = socket.state();
            state.pulse.heard();
            socket.emit(state, event);
            socket.receive();
        });
        // SAFETY: the block may run on any thread.
        unsafe { self.task.receiveMessageWithCompletionHandler(&received) };
    }

    /// There is no next message. Where a close frame is the reason, `closed` hears of it, before this or after.
    fn drained(&self, error: Option<&NSError>) {
        let closing = self.task.closeCode() != NSURLSessionWebSocketCloseCode::Invalid;
        let mut state = self.state();
        state.drained = true;
        let known = state.bye.is_some() || !closing && !state.closing;
        drop(state);
        if known {
            self.over(error);
        }
    }

    fn closed(&self, code: NSURLSessionWebSocketCloseCode, reason: Option<&NSData>) {
        let reason = reason.map(|r| String::from_utf8_lossy(&r.to_vec()).into_owned()).unwrap_or_default();
        let mut state = self.state();
        state.bye = Some((code.0 as u16, reason));
        // (The messages before it go first.)
        let drained = state.drained;
        drop(state);
        if drained {
            self.over(None);
        }
    }

    /// The end, for whichever reason is known by now.
    fn over(&self, error: Option<&NSError>) {
        let mut state = self.state();
        if std::mem::replace(&mut state.ended, true) {
            return;
        }
        if let (Some(error), None, false) = (error, &state.bye, state.teardown) {
            eprintln!("[net] WebSocket '{}': {}", self.url, failure(error));
        }
        let event = match state.bye.take() {
            Some((code, reason)) => Event::Close { code, reason, clean: true, error: false },
            None => Event::abnormal(!state.open || error.is_some_and(broke_the_protocol)),
        };
        self.emit(state, event);
    }

    fn give_up(&self, why: &str, error: bool) {
        let mut state = self.state();
        if std::mem::replace(&mut state.ended, true) {
            return;
        }
        if !state.teardown {
            eprintln!("[net] WebSocket '{}': {why}", self.url);
        }
        self.emit(state, Event::abnormal(error));
        self.task.cancel();
    }

    // ---- Whether the peer is still there ----

    fn later(self: &Arc<Self>, delay: Duration, then: impl FnOnce(&Arc<Self>) + Send + 'static) {
        let socket = Arc::downgrade(self);
        let when = DispatchTime::try_from(delay).unwrap_or(DispatchTime::FOREVER);
        let _ = DispatchQueue::global_queue(GlobalQueueIdentifier::QualityOfService(DispatchQoS::Utility)).after(when, move || {
            if let Some(socket) = socket.upgrade().filter(|socket| !socket.state().ended) {
                then(&socket);
            }
        });
    }

    /// Look after it until its end.
    fn watch(self: &Arc<Self>) {
        // (The one clock that goes on while the phone sleeps.)
        let next = SystemTime::now() + BEAT;
        self.later(BEAT, move |socket| {
            socket.look(next.elapsed().is_ok_and(|late| late > BEAT));
            socket.watch();
        });
    }

    /// Do what the time asks for. `slept`: the system had stopped the app until now, as it does in the background. The
    /// peer may have answered long ago, and nobody has read it yet: that says nothing about the peer, so it is asked again.
    fn look(self: &Arc<Self>, slept: bool) {
        let state = self.state();
        let asked = state.pulse.deadline.is_some();
        if asked && slept {
            return self.ping(state);
        }
        if Instant::now() < state.pulse.due() {
            return;
        }
        if asked {
            drop(state);
            self.give_up("the peer stopped answering", false);
        } else {
            self.ping(state);
        }
    }

    fn probe(self: &Arc<Self>) {
        let state = self.state();
        if !state.open || state.closing {
            return;
        }
        self.ping(state);
    }

    /// Ask the peer for a sign of life.
    fn ping(self: &Arc<Self>, mut state: MutexGuard<'_, State>) {
        state.pulse.asked();
        drop(state);
        let socket = self.clone();
        let pong = RcBlock::new(move |error: *mut NSError| {
            if error.is_null() {
                socket.state().pulse.heard();
            }
        });
        // SAFETY: the block may run on any thread.
        unsafe { self.task.sendPingWithPongReceiveHandler(&pong) };
    }
}

fn broke_the_protocol(error: &NSError) -> bool {
    const EPROTO: NSInteger = 100;
    &*error.domain() == unsafe { NSPOSIXErrorDomain } && error.code() == EPROTO
}
