//! What a page gets from a server, whoever carries it. The servers are of this process.

use std::collections::VecDeque;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::mpsc::{Receiver, Sender, channel};
use std::sync::{Arc, Barrier, OnceLock};
use std::time::{Duration, Instant};

use rcgen::{CertifiedKey, generate_simple_self_signed};
use rustls::pki_types::PrivateKeyDer;
use rustls::{RootCertStore, ServerConfig, ServerConnection, StreamOwned};
use tungstenite::Message;

use super::types::*;

/// One of the two sides of `carrier`.
trait Carrier {
    /// With and without TLS, where the tests' certificate is trusted.
    const TLS: &'static [bool];
    type Cancel: Send + Sync + 'static;
    type Socket: Send + Sync + 'static;
    fn fetch(req: Request, on_head: impl FnOnce(Head) + Send + 'static, on_end: impl FnOnce(Result<Vec<u8>, NetError>) + Send + 'static) -> Arc<Self::Cancel>;
    fn cancel(cancel: &Self::Cancel);
    fn open(params: Params, notify: impl Fn() + Send + Sync + 'static) -> Arc<Self::Socket>;
    fn push(socket: &Arc<Self::Socket>, cmd: Cmd);
    fn take_events(socket: &Self::Socket) -> Vec<Event>;
    fn teardown(socket: &Self::Socket);
    fn buffered(socket: &Self::Socket) -> &AtomicU64;
}

macro_rules! carriers {
    ($($(#[$attr:meta])* $name:ident = $module:ident, $tls:expr;)*) => {$(
        $(#[$attr])*
        struct $name;
        $(#[$attr])*
        impl Carrier for $name {
            const TLS: &'static [bool] = $tls;
            type Cancel = super::$module::Cancel;
            type Socket = super::$module::Socket;
            fn fetch(req: Request, on_head: impl FnOnce(Head) + Send + 'static, on_end: impl FnOnce(Result<Vec<u8>, NetError>) + Send + 'static) -> Arc<Self::Cancel> {
                super::$module::fetch(req, on_head, on_end).unwrap()
            }
            fn cancel(cancel: &Self::Cancel) {
                cancel.cancel();
            }
            fn open(params: Params, notify: impl Fn() + Send + Sync + 'static) -> Arc<Self::Socket> {
                super::$module::open(params, notify).unwrap()
            }
            fn push(socket: &Arc<Self::Socket>, cmd: Cmd) {
                socket.push(cmd);
            }
            fn take_events(socket: &Self::Socket) -> Vec<Event> {
                socket.take_events()
            }
            fn teardown(socket: &Self::Socket) {
                socket.teardown();
            }
            fn buffered(socket: &Self::Socket) -> &AtomicU64 {
                &socket.buffered
            }
        }
    )*};
}

carriers! {
    Own = own, &[false, true];
    #[cfg(target_os = "macos")]
    Apple = apple, &[false];
}

/// Each of these is a test of every carrier.
macro_rules! tests {
    ($($name:ident)*) => {
        mod by_the_crate {
            $(#[test] fn $name() { super::$name::<super::Own>(); })*
        }
        #[cfg(target_os = "macos")]
        mod by_the_system {
            $(#[test] fn $name() { super::$name::<super::Apple>(); })*
        }
    };
}

tests! {
    a_page_gets_what_the_server_says
    a_connection_serves_the_next_request_too
    a_redirect_is_followed_as_the_page_wants
    a_certificate_that_nobody_vouches_for_is_refused
    a_refused_connection_says_so
    an_abort_ends_the_wait_for_an_answer
    a_server_gets_six_requests_at_once
    messages_come_back_whole_and_in_order
    frames_come_in_while_a_message_waits_for_room
    the_last_words_arrive
    a_server_hears_why_the_page_leaves
    the_ways_a_socket_ends
    a_page_that_goes_takes_leave
    a_peer_that_does_not_answer_is_given_up
}

pub fn certificate() -> &'static CertifiedKey<rcgen::KeyPair> {
    static KEY: OnceLock<CertifiedKey<rcgen::KeyPair>> = OnceLock::new();
    KEY.get_or_init(|| generate_simple_self_signed(["localhost".into()]).unwrap())
}

/// What the crate's own TLS trusts here (own/conn.rs).
pub fn roots() -> RootCertStore {
    let mut roots = RootCertStore::empty();
    roots.add(certificate().cert.der().clone()).unwrap();
    roots
}

pub fn tls_server() -> Arc<ServerConfig> {
    let key = PrivateKeyDer::try_from(certificate().signing_key.serialize_der()).unwrap();
    let config = ServerConfig::builder_with_provider(Arc::new(rustls::crypto::aws_lc_rs::default_provider()))
        .with_safe_default_protocol_versions().unwrap()
        .with_no_client_auth()
        .with_single_cert(vec![certificate().cert.der().clone()], key).unwrap();
    Arc::new(config)
}

pub trait Peer: Read + Write + Send {}
impl<T: Read + Write + Send> Peer for T {}

/// A server that gives each connection to `serve` on a thread of its own. Returns its port.
pub fn server(tls: bool, serve: impl Fn(Box<dyn Peer>, TcpStream) + Send + Sync + 'static) -> u16 {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let serve = Arc::new(serve);
    std::thread::spawn(move || {
        for tcp in listener.incoming().flatten() {
            let serve = serve.clone();
            std::thread::spawn(move || {
                let raw = tcp.try_clone().unwrap();
                if !tls {
                    return serve(Box::new(tcp), raw);
                }
                serve(Box::new(StreamOwned::new(ServerConnection::new(tls_server()).unwrap(), tcp)), raw);
            });
        }
    });
    port
}

pub fn request_head(peer: &mut dyn Peer) -> Option<String> {
    let mut head = Vec::new();
    let mut byte = [0];
    while !head.ends_with(b"\r\n\r\n") {
        if peer.read(&mut byte).ok()? == 0 {
            return None;
        }
        head.push(byte[0]);
    }
    Some(String::from_utf8(head).unwrap())
}

fn field<'a>(head: &'a str, name: &str) -> Option<&'a str> {
    head.lines().find_map(|line| line.split_once(": ").filter(|(k, _)| k.eq_ignore_ascii_case(name)).map(|(_, v)| v))
}

// ---------------------------------------------------------------- fetch

type Answer = Result<(Head, Vec<u8>), String>;

/// Send a request, and wait for its end elsewhere.
fn begin<C: Carrier>(req: Request) -> (Arc<C::Cancel>, impl FnOnce() -> Answer) {
    let (heads, head) = channel();
    let (ends, end) = channel();
    let cancel = C::fetch(req, move |h| heads.send(h).unwrap(), move |e| ends.send(e).unwrap());
    (cancel, move || {
        let body = end.recv_timeout(Duration::from_secs(20)).expect("no answer and no error").map_err(|e| e.to_string())?;
        Ok((head.try_recv().expect("a body without its head"), body))
    })
}

fn ask(method: &str, url: String) -> Request {
    Request { method: method.into(), url, headers: vec![], body: None, redirect: RedirectMode::Follow }
}

fn answer<C: Carrier>(req: Request) -> Answer {
    begin::<C>(req).1()
}

fn a_page_gets_what_the_server_says<C: Carrier>() {
    let port = server(false, |mut peer, _| {
        while let Some(head) = request_head(&mut *peer) {
            let mut body = vec![0; field(&head, "content-length").map_or(0, |n| n.parse().unwrap())];
            peer.read_exact(&mut body).unwrap();
            // Its own head, and the body turned round.
            let text = head.trim_end().replace("\r\n", "\n");
            body.reverse();
            write!(peer, "HTTP/1.1 418 I'm a teapot\r\nX-One: 1\r\nx-two: a\r\nX-Two: b\r\nSet-Cookie: secret=1\r\nContent-Length: {}\r\n\r\n{text}\n", text.len() + 1 + body.len()).unwrap();
            peer.write_all(&body).unwrap();
        }
    });
    let body: Vec<u8> = (0..3_000_000u32).map(|i| (i * 7) as u8).collect();
    let mut req = ask("PUT", format!("http://127.0.0.1:{port}/a%20b|c?q={{1}}&%C3%A9"));
    req.headers = [("X-Mine", "caf\u{e9}"), ("origin", "http://game"), ("user-agent", "test"), ("accept-language", "en"), ("content-type", "game/save")]
        .map(|(k, v)| (k.to_string(), v.to_string()))[1..]
        .to_vec();
    req.body = Some(body.clone());
    let (head, answer) = answer::<C>(req).unwrap();
    assert_eq!((head.status, head.redirected, head.opaque_redirect), (418, false, false));
    assert_eq!(head.url, format!("http://127.0.0.1:{port}/a%20b|c?q={{1}}&%C3%A9"));
    let header = |name: &str| head.headers.iter().filter(|(k, _)| k == name).map(|(_, v)| v.as_str()).collect::<Vec<_>>().join(", ");
    assert_eq!((header("x-one"), header("x-two"), header("set-cookie")), ("1".into(), "a, b".into(), String::new()));
    let (sent, echo) = answer.split_at(answer.len() - body.len());
    assert!(echo.iter().rev().eq(body.iter()));
    let sent = str::from_utf8(sent).unwrap();
    assert!(sent.starts_with("PUT /a%20b|c?q={1}&%C3%A9 HTTP/1.1\n"), "{sent}");
    for (name, value) in [("origin", "http://game"), ("user-agent", "test"), ("accept-language", "en"), ("content-type", "game/save")] {
        assert_eq!(field(sent, name), Some(value), "{sent}");
    }
    assert_eq!((field(sent, "cookie"), field(sent, "referer")), (None, None), "{sent}");
}

fn a_connection_serves_the_next_request_too<C: Carrier>() {
    for &tls in C::TLS {
        // All that there were, and those that are open.
        let (connections, open) = (Arc::new(AtomicUsize::new(0)), Arc::new(AtomicUsize::new(0)));
        let (count, opened) = (connections.clone(), open.clone());
        let port = server(tls, move |mut peer, _| {
            count.fetch_add(1, Ordering::SeqCst);
            opened.fetch_add(1, Ordering::SeqCst);
            while let Some(head) = request_head(&mut *peer) {
                let path = head.split(' ').nth(1).unwrap();
                write!(peer, "HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n{path}", path.len()).unwrap();
                peer.flush().unwrap();
            }
            opened.fetch_sub(1, Ordering::SeqCst);
        });
        let scheme = if tls { "https" } else { "http" };
        let paths = ["/a", "/bc", "/d", "/ef", "/g", "/hi", "/j", "/kl"];
        for path in paths {
            let (head, body) = answer::<C>(ask("GET", format!("{scheme}://localhost:{port}{path}"))).unwrap();
            assert_eq!((head.status, body.as_slice()), (200, path.as_bytes()));
        }
        // Apple's system closes a free connection now and then while the process talks to others too, as the tests beside
        // this one do, and opens another for the next request. None is opened beside one that is free.
        // (The server hears of a connection's end a moment later.)
        let start = Instant::now();
        while open.load(Ordering::SeqCst) > 1 && start.elapsed() < Duration::from_secs(5) {
            std::thread::sleep(Duration::from_millis(5));
        }
        let (connections, open) = (connections.load(Ordering::SeqCst), open.load(Ordering::SeqCst));
        assert!(open <= 1 && connections < paths.len(), "tls {tls}: {connections} connections for {} requests, {open} of them open", paths.len());
    }
}

fn a_redirect_is_followed_as_the_page_wants<C: Carrier>() {
    // `/<status>/<where to>`, and at `/end` what came there.
    let serve = |mut peer: Box<dyn Peer>, _: TcpStream| {
        while let Some(head) = request_head(&mut *peer) {
            let mut body = vec![0; field(&head, "content-length").map_or(0, |n| n.parse().unwrap())];
            peer.read_exact(&mut body).unwrap();
            let mut words = head.split(' ');
            let (method, path) = (words.next().unwrap(), words.next().unwrap());
            if let Some((status, to)) = path[1..].split_once('/') {
                write!(peer, "HTTP/1.1 {status} Moved\r\nLocation: {}\r\nContent-Length: 0\r\n\r\n", to.replace('~', "/")).unwrap();
            } else {
                let came = format!("{method} {} {:?} {:?}", String::from_utf8(body).unwrap(), field(&head, "content-type"), field(&head, "authorization"));
                write!(peer, "HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n{came}", came.len()).unwrap();
            }
        }
    };
    let (port, elsewhere) = (server(false, serve), server(false, serve));
    let send = |method: &str, path: &str, redirect| {
        let body = (method != "GET").then(|| b"save".to_vec());
        let headers = [("content-type", "game/save"), ("authorization", "me")].map(|(k, v)| (k.to_string(), v.to_string())).to_vec();
        answer::<C>(Request { method: method.into(), url: format!("http://127.0.0.1:{port}{path}"), headers, body, redirect })
    };
    let kept = r#"Some("game/save") Some("me")"#;
    for (method, path, came) in [
        ("GET", "/302/~end", format!("GET  {kept}")),
        ("POST", "/301/~end", r#"GET  None Some("me")"#.into()),
        ("POST", "/302/~end", r#"GET  None Some("me")"#.into()),
        ("PUT", "/302/~end", format!("PUT save {kept}")),
        ("PUT", "/303/~end", r#"GET  None Some("me")"#.into()),
        ("POST", "/307/~end", format!("POST save {kept}")),
        ("POST", "/308/~307~~end", format!("POST save {kept}")),
        ("POST", &format!("/307/http:~~127.0.0.1:{elsewhere}~end"), r#"POST save Some("game/save") None"#.into()),
    ] {
        let (head, body) = send(method, path, RedirectMode::Follow).unwrap();
        assert_eq!((head.status, head.redirected, String::from_utf8(body).unwrap()), (200, true, came), "{method} {path}");
        assert!(head.url.ends_with("/end"), "{}", head.url);
    }
    let (head, body) = send("GET", "/302/~end", RedirectMode::Manual).unwrap();
    assert_eq!((head.status, head.opaque_redirect, head.headers.len(), body.len()), (0, true, 0, 0));
    assert!(head.url.ends_with("/302/~end"), "{}", head.url);
    let error = send("GET", "/302/~end", RedirectMode::Error).err().unwrap();
    assert!(error.contains("ERR_UNSAFE_REDIRECT"), "{error}");
    // It leads to itself.
    let port = server(false, |mut peer, _| {
        while request_head(&mut *peer).is_some() {
            peer.write_all(b"HTTP/1.1 302 Found\r\nLocation: /again\r\nContent-Length: 0\r\n\r\n").unwrap();
        }
    });
    let error = answer::<C>(ask("GET", format!("http://127.0.0.1:{port}/"))).err().unwrap();
    assert!(error.contains("ERR_TOO_MANY_REDIRECTS"), "{error}");
}

fn a_certificate_that_nobody_vouches_for_is_refused<C: Carrier>() {
    let port = server(true, |mut peer, _| {
        let _ = peer.read(&mut [0]);
    });
    let error = answer::<C>(ask("GET", format!("https://127.0.0.1:{port}/"))).err().unwrap();
    assert!(error.contains("ERR_CERT_"), "{error}");
}

fn a_refused_connection_says_so<C: Carrier>() {
    let port = TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
    let start = Instant::now();
    let error = answer::<C>(ask("GET", format!("http://127.0.0.1:{port}/"))).err().unwrap();
    assert!(error.contains("ERR_CONNECTION_REFUSED"), "{error}");
    assert!(start.elapsed() < Duration::from_secs(1), "{:?}", start.elapsed());
}

fn an_abort_ends_the_wait_for_an_answer<C: Carrier>() {
    for &tls in C::TLS {
        let (asked, was_asked) = channel();
        let port = server(tls, move |mut peer, _| {
            request_head(&mut *peer);
            asked.send(()).unwrap();
            let _ = peer.read(&mut [0]);
        });
        let (cancel, end) = begin::<C>(ask("GET", format!("{}://localhost:{port}/", if tls { "https" } else { "http" })));
        was_asked.recv().unwrap();
        // (The client is at its read by then.)
        std::thread::sleep(Duration::from_millis(50));
        let start = Instant::now();
        C::cancel(&cancel);
        let error = end().err().unwrap();
        assert!(error.contains("ERR_ABORTED"), "{error}");
        assert!(start.elapsed() < Duration::from_secs(1), "tls {tls}: {:?}", start.elapsed());
    }
}

/// Another server's do not wait for them, and neither do they wait for its sockets.
fn a_server_gets_six_requests_at_once<C: Carrier>() {
    let (now, most) = (Arc::new(AtomicUsize::new(0)), Arc::new(AtomicUsize::new(0)));
    let (count, peak) = (now.clone(), most.clone());
    let slow = server(false, move |mut peer, _| {
        while let Some(head) = request_head(&mut *peer) {
            if let Some(key) = field(&head, "sec-websocket-key") {
                let accept = tungstenite::handshake::derive_accept_key(key.as_bytes());
                write!(peer, "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {accept}\r\n\r\n").unwrap();
                let _ = peer.read(&mut [0]);
                return;
            }
            peak.fetch_max(count.fetch_add(1, Ordering::SeqCst) + 1, Ordering::SeqCst);
            std::thread::sleep(Duration::from_millis(100));
            count.fetch_sub(1, Ordering::SeqCst);
            peer.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n").unwrap();
        }
    });
    let sockets: Vec<_> = (0..8).map(|_| Socket::<C>::to(format!("ws://localhost:{slow}/"), &[])).collect();
    let sockets: Vec<_> = sockets.into_iter().map(|mut s| { assert!(matches!(s.next(), Event::Open { .. })); s }).collect();
    let ends: Vec<_> = (0..20).map(|_| begin::<C>(ask("GET", format!("http://localhost:{slow}/"))).1).collect();
    let quick = server(false, |mut peer, _| {
        request_head(&mut *peer);
        peer.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n").unwrap();
    });
    let start = Instant::now();
    answer::<C>(ask("GET", format!("http://localhost:{quick}/"))).unwrap();
    assert!(start.elapsed() < Duration::from_millis(300), "{:?}", start.elapsed());
    for end in ends {
        end().unwrap();
    }
    assert_eq!(most.load(Ordering::SeqCst), 6);
    for s in &sockets {
        C::teardown(&s.socket);
    }
}

// ---------------------------------------------------------------- WebSocket

/// A socket, and what happens to it.
struct Socket<C: Carrier> {
    socket: Arc<C::Socket>,
    ready: Receiver<()>,
    events: VecDeque<Event>,
}

impl<C: Carrier> Socket<C> {
    fn to(url: String, protocols: &[&str]) -> Self {
        let (notify, ready) = channel();
        let params = Params {
            url,
            protocols: protocols.iter().map(|p| p.to_string()).collect(),
            origin: "http://localhost".into(),
            user_agent: "test".into(),
            accept_language: "en".into(),
        };
        let socket = C::open(params, move || {
            let _ = notify.send(());
        });
        Self { socket, ready, events: VecDeque::new() }
    }

    fn open(tls: bool, port: u16) -> Self {
        Self::to(format!("{}://localhost:{port}/room?x=1", if tls { "wss" } else { "ws" }), &["one", "two"])
    }

    fn push(&self, cmd: Cmd) {
        C::push(&self.socket, cmd);
    }

    fn next(&mut self) -> Event {
        while self.events.is_empty() {
            self.ready.recv_timeout(Duration::from_secs(20)).expect("nothing happened");
            self.events.extend(C::take_events(&self.socket));
        }
        self.events.pop_front().unwrap()
    }

    fn opened(&mut self) {
        match self.next() {
            Event::Open { protocol, extensions } => assert_eq!((protocol.as_str(), extensions.as_str()), ("two", "")),
            _ => panic!("not open"),
        }
    }

    /// Where something went over the connection a moment ago, the system of iOS now and then drops it without a close frame.
    fn opened_and_quiet(&mut self) {
        self.opened();
        std::thread::sleep(Duration::from_millis(50));
    }

    fn closed(&mut self) -> (u16, String, bool, bool) {
        match self.next() {
            Event::Close { code, reason, clean, error } => (code, reason, clean, error),
            Event::Open { .. } => panic!("open"),
            Event::Text(t) => panic!("still talking: {t}"),
            Event::Binary(b) => panic!("still talking: {} bytes", b.len()),
        }
    }
}

type Room = tungstenite::WebSocket<Box<dyn Peer>>;

fn room(tls: bool, serve: impl Fn(Room, TcpStream) + Send + Sync + 'static) -> u16 {
    server(tls, move |peer, raw| {
        use tungstenite::handshake::server::{Request, Response};
        #[allow(clippy::result_large_err)]
        let choose = |req: &Request, mut res: Response| {
            assert_eq!((req.uri().to_string().as_str(), &req.headers()["origin"]), ("/room?x=1", &"http://localhost".parse().unwrap()));
            assert_eq!((&req.headers()["sec-websocket-protocol"], &req.headers()["user-agent"]), (&"one, two".parse().unwrap(), &"test".parse().unwrap()));
            res.headers_mut().insert("sec-websocket-protocol", "two".parse().unwrap());
            Ok(res)
        };
        serve(tungstenite::accept_hdr(peer, choose).unwrap(), raw);
    })
}

fn echo(mut ws: Room) {
    while let Ok(m) = ws.read() {
        if (m.is_text() || m.is_binary()) && ws.send(m).is_err() {
            break;
        }
    }
}

/// What the page's close frame says, if one comes.
type Farewell = Result<Option<(u16, String)>, String>;

/// Tells how the page leaves, and how many messages came before.
fn listen(mut ws: Room, tell: &Sender<(usize, Farewell)>) {
    let mut messages = 0;
    let farewell = loop {
        match ws.read() {
            Ok(Message::Close(frame)) => break Ok(frame.map(|f| (u16::from(f.code), f.reason.to_string()))),
            Ok(m) => messages += (m.is_text() || m.is_binary()) as usize,
            Err(e) => break Err(e.to_string()),
        }
    };
    let _ = tell.send((messages, farewell));
    // (Its own close frame goes out as it reads on.)
    while ws.read().is_ok() {}
}

fn messages_come_back_whole_and_in_order<C: Carrier>() {
    for &tls in C::TLS {
        let mut s = Socket::<C>::open(tls, room(tls, |ws, _| echo(ws)));
        s.opened();
        // Sizes on both sides of a TLS record, and one that no socket takes at once.
        let sizes = [0, 1, 125, 126, 16_383, 16_385, 70_000, 6_000_000, 3];
        for (i, n) in sizes.iter().enumerate() {
            s.push(Cmd::Text(format!("héllo {i}")));
            s.push(Cmd::Binary((0..*n).map(|b| (b * 7 + i) as u8).collect()));
        }
        for (i, n) in sizes.iter().enumerate() {
            assert!(matches!(s.next(), Event::Text(t) if t == format!("héllo {i}")), "tls {tls}, {n}");
            assert!(matches!(s.next(), Event::Binary(b) if b.len() == *n && b.iter().enumerate().all(|(b, v)| *v == (b * 7 + i) as u8)), "tls {tls}, {n}");
        }
        assert_eq!(C::buffered(&s.socket).load(Ordering::SeqCst), 0);
        s.push(Cmd::Close(Some((4001, "bye".into()))));
        assert_eq!(s.closed(), (4001, "bye".into(), true, false), "tls {tls}");
    }
}

/// Each side has more to send than the other's socket holds, and neither reads until it has sent it.
fn frames_come_in_while_a_message_waits_for_room<C: Carrier>() {
    const BYTES: usize = 15_000_000;
    let (sent, server_sent) = channel();
    let port = room(false, move |mut ws, _| {
        ws.send(Message::binary(vec![1; BYTES])).unwrap();
        sent.send(()).unwrap();
        echo(ws);
    });
    let mut s = Socket::<C>::open(false, port);
    s.opened();
    s.push(Cmd::Binary(vec![2; BYTES]));
    server_sent.recv_timeout(Duration::from_secs(20)).expect("the client did not read while it was sending");
    assert!(matches!(s.next(), Event::Binary(b) if b.len() == BYTES && b[0] == 1));
    assert!(matches!(s.next(), Event::Binary(b) if b.len() == BYTES && b[0] == 2));
}

/// Of either side, before it closes.
fn the_last_words_arrive<C: Carrier>() {
    const WORDS: usize = 300;
    let (heard, server_heard) = channel();
    let mut s = Socket::<C>::open(false, room(false, move |ws, _| listen(ws, &heard)));
    s.opened();
    for _ in 0..WORDS {
        s.push(Cmd::Binary(vec![7; 20_000]));
    }
    s.push(Cmd::Close(Some((3001, "é".into()))));
    // (Whether the close frame comes after them is not asked here: see `opened_and_quiet`.)
    assert_eq!(server_heard.recv_timeout(Duration::from_secs(20)).unwrap().0, WORDS);
    assert_eq!(s.closed(), (3001, "é".into(), true, false));

    let port = room(false, |mut ws, _| {
        for i in 0..WORDS {
            ws.send(Message::text(i.to_string())).unwrap();
        }
        ws.close(None).unwrap();
        while ws.read().is_ok() {}
    });
    let mut s = Socket::<C>::open(false, port);
    s.opened();
    for i in 0..WORDS {
        assert!(matches!(s.next(), Event::Text(t) if t == i.to_string()), "{i}");
    }
    assert_eq!(s.closed(), (1005, String::new(), true, false));
}

fn a_server_hears_why_the_page_leaves<C: Carrier>() {
    let longest = "é".repeat(61) + "e";
    for frame in [None, Some((1000, "")), Some((3001, "x")), Some((4999, "bye")), Some((4999, &*longest))] {
        let frame = frame.map(|(code, reason)| (code, reason.to_string()));
        let (say, heard) = channel();
        let mut s = Socket::<C>::open(false, room(false, move |ws, _| listen(ws, &say)));
        s.opened_and_quiet();
        s.push(Cmd::Close(frame.clone()));
        let said = heard.recv_timeout(Duration::from_secs(5)).unwrap().1.unwrap();
        assert_eq!(said.as_ref().map(|f| f.0), frame.as_ref().map(|f| f.0));
        // (iOS cannot say a single byte.)
        assert!(said == frame || frame.as_ref().is_some_and(|f| f.1.len() == 1), "{said:?}");
        let (code, _, clean, error) = s.closed();
        assert_eq!((code, clean, error), (frame.map_or(1005, |f| f.0), true, false));
    }
}

fn the_ways_a_socket_ends<C: Carrier>() {
    use tungstenite::protocol::{CloseFrame, frame::coding::CloseCode};
    for &tls in C::TLS {
        // The server says why.
        let port = room(tls, |mut ws, _| {
            ws.send(Message::text("last")).unwrap();
            ws.close(Some(CloseFrame { code: CloseCode::Library(4100), reason: "full".into() })).unwrap();
            while ws.read().is_ok() {}
        });
        let mut s = Socket::<C>::open(tls, port);
        s.opened();
        assert!(matches!(s.next(), Event::Text(t) if t == "last"));
        assert_eq!(s.closed(), (4100, "full".into(), true, false));

        // The page gives no reason.
        let mut s = Socket::<C>::open(tls, room(tls, |ws, _| echo(ws)));
        s.opened();
        s.push(Cmd::Close(None));
        assert_eq!(s.closed(), (1005, String::new(), true, false));

        // The server is gone.
        let port = room(tls, |_, raw| raw.shutdown(std::net::Shutdown::Both).unwrap());
        let mut s = Socket::<C>::open(tls, port);
        s.opened();
        assert_eq!(s.closed(), (1006, String::new(), false, false));

        // It does not keep to the protocol.
        let port = room(tls, |mut ws, _| {
            ws.get_mut().write_all(&[0x83, 0]).unwrap(); // (a kind of frame that does not exist)
            ws.get_mut().flush().unwrap();
            let _ = ws.read();
        });
        let mut s = Socket::<C>::open(tls, port);
        s.opened();
        assert_eq!(s.closed(), (1006, String::new(), false, true));

        // It is no WebSocket server.
        let port = server(tls, |mut peer, _| {
            request_head(&mut *peer);
            peer.write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n").unwrap();
            peer.flush().unwrap();
        });
        assert_eq!(Socket::<C>::open(tls, port).closed(), (1006, String::new(), false, true));

        // The page does not wait for it to answer.
        let port = server(tls, |mut peer, _| {
            request_head(&mut *peer);
            let _ = peer.read(&mut [0]);
        });
        let mut s = Socket::<C>::open(tls, port);
        s.push(Cmd::Close(None));
        assert_eq!(s.closed(), (1006, String::new(), false, true));
    }
}

fn a_page_that_goes_takes_leave<C: Carrier>() {
    let (left, farewell) = channel();
    let port = room(C::TLS.contains(&true), move |ws, _| listen(ws, &left));
    let mut s = Socket::<C>::open(C::TLS.contains(&true), port);
    s.opened_and_quiet();
    C::teardown(&s.socket);
    assert_eq!(farewell.recv_timeout(Duration::from_secs(5)).unwrap(), (0, Ok(Some((1001, String::new())))));
}

fn a_peer_that_does_not_answer_is_given_up<C: Carrier>() {
    let hold = Arc::new(Barrier::new(2));
    let held = hold.clone();
    let port = room(false, move |_ws, _raw| {
        held.wait();
    });
    let mut s = Socket::<C>::open(false, port);
    s.opened();
    let start = Instant::now();
    s.push(Cmd::Probe);
    assert_eq!(s.closed(), (1006, String::new(), false, false));
    let waited = start.elapsed();
    assert!(waited > Duration::from_secs(4) && waited < Duration::from_secs(8), "{waited:?}");
    hold.wait();
}
