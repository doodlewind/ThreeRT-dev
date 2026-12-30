//! The transport against servers of this process, over plain TCP and TLS.

use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc::{Receiver, channel};
use std::sync::{Arc, Barrier, OnceLock};
use std::time::{Duration, Instant};

use rcgen::{CertifiedKey, generate_simple_self_signed};
use rustls::pki_types::PrivateKeyDer;
use rustls::{RootCertStore, ServerConfig, ServerConnection, StreamOwned};
use tungstenite::Message;

use super::conn::Cancel;
use super::http::{Head, RedirectMode, Request, fetch};
use super::ws::{Cmd, Event, Params, Shared, open};

fn certificate() -> &'static CertifiedKey<rcgen::KeyPair> {
    static KEY: OnceLock<CertifiedKey<rcgen::KeyPair>> = OnceLock::new();
    KEY.get_or_init(|| generate_simple_self_signed(["localhost".into()]).unwrap())
}

/// What the client trusts here (conn.rs).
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

trait Peer: Read + Write + Send {}
impl<T: Read + Write + Send> Peer for T {}

/// A server that gives each connection to `serve` on a thread of its own. Returns its port.
fn server(tls: bool, serve: impl Fn(Box<dyn Peer>, TcpStream) + Send + Sync + 'static) -> u16 {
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

// ---------------------------------------------------------------- fetch

fn request_head(peer: &mut dyn Peer) -> Option<String> {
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

fn get(url: String) -> Result<(Head, Vec<u8>), String> {
    get_until(url, &Cancel::new().unwrap())
}

fn get_until(url: String, cancel: &Arc<Cancel>) -> Result<(Head, Vec<u8>), String> {
    ask("GET", url, cancel)
}

fn ask(method: &str, url: String, cancel: &Arc<Cancel>) -> Result<(Head, Vec<u8>), String> {
    let mut head = None;
    let req = Request { method: method.into(), url, headers: vec![], body: None, redirect: RedirectMode::Follow };
    let body = fetch(req, cancel, |h| head = Some(h)).map_err(|e| e.to_string())?;
    Ok((head.unwrap(), body))
}

#[test]
fn a_connection_serves_the_next_request_too() {
    for tls in [false, true] {
        let connections = Arc::new(AtomicUsize::new(0));
        let count = connections.clone();
        let port = server(tls, move |mut peer, _| {
            count.fetch_add(1, Ordering::SeqCst);
            while let Some(head) = request_head(&mut *peer) {
                let path = head.split(' ').nth(1).unwrap();
                write!(peer, "HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n{path}", path.len()).unwrap();
                peer.flush().unwrap();
            }
        });
        let scheme = if tls { "https" } else { "http" };
        for path in ["/a", "/bc"] {
            let (head, body) = get(format!("{scheme}://localhost:{port}{path}")).unwrap();
            assert_eq!((head.status, body.as_slice()), (200, path.as_bytes()));
        }
        assert_eq!(connections.load(Ordering::SeqCst), 1, "tls {tls}");
    }
}

/// The server closes a kept connection when the next request comes, with or without the start of an answer.
#[test]
fn a_request_goes_out_again_only_when_its_connection_was_lost() {
    for (answer, asked, result) in [("", 3, "fine"), ("HTTP/1.1 200", 2, "ERR_RESPONSE_HEADERS_TRUNCATED"), ("hello\r\n\r\n", 2, "ERR_INVALID_HTTP_RESPONSE")] {
        let requests = Arc::new(AtomicUsize::new(0));
        let count = requests.clone();
        let port = server(false, move |mut peer, _| {
            while request_head(&mut *peer).is_some() {
                if count.fetch_add(1, Ordering::SeqCst) == 1 {
                    return peer.write_all(answer.as_bytes()).unwrap();
                }
                peer.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 4\r\n\r\nfine").unwrap();
            }
        });
        let post = || ask("POST", format!("http://127.0.0.1:{port}/"), &Cancel::new().unwrap());
        assert_eq!(post().unwrap().1, b"fine");
        let second = post().map(|(_, body)| String::from_utf8(body).unwrap()).unwrap_or_else(|e| e);
        assert!(second.contains(result), "{answer:?}: {second}");
        assert_eq!(requests.load(Ordering::SeqCst), asked, "{answer:?}");
    }
}

#[test]
fn a_chunked_body_says_the_truth_about_its_size() {
    let port = server(false, |mut peer, _| {
        let head = request_head(&mut *peer).unwrap();
        let body = head.split(' ').nth(1).unwrap()[1..].replace('_', "\r\n").replace('~', " ");
        write!(peer, "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n{body}").unwrap();
    });
    let body = |chunks: &str| get(format!("http://127.0.0.1:{port}/{chunks}")).map(|(_, b)| String::from_utf8(b).unwrap()).unwrap_or_else(|e| e);
    assert_eq!(body("5_hello_1~~;name=x_!_0__"), "hello!");
    for (chunks, error) in [
        ("ffffffffffffffff_hello_0__", "ERR_FILE_TOO_BIG"),
        ("1_h_ffffffffffffffff_hello_0__", "ERR_FILE_TOO_BIG"),
        ("1ffffffffffffffff_hello_0__", "ERR_INVALID_CHUNKED_ENCODING"),
        ("+5_hello_0__", "ERR_INVALID_CHUNKED_ENCODING"),
        ("_hello_0__", "ERR_INVALID_CHUNKED_ENCODING"),
        ("4_hello_0__", "ERR_INVALID_CHUNKED_ENCODING"),
        ("5_hel", "ERR_INCOMPLETE_CHUNKED_ENCODING"),
    ] {
        let e = body(chunks);
        assert!(e.contains(error), "{chunks}: {e}");
    }
}

/// As many servers end: without the TLS goodbye.
#[test]
fn a_body_ends_with_its_connection() {
    let port = server(true, |mut peer, raw| {
        let head = request_head(&mut *peer).unwrap();
        let length = if head.starts_with("GET /short") { "Content-Length: 9\r\n" } else { "" };
        write!(peer, "HTTP/1.1 200 OK\r\n{length}\r\nhello").unwrap();
        peer.flush().unwrap();
        raw.shutdown(std::net::Shutdown::Write).unwrap();
        let _ = peer.read(&mut [0]);
    });
    assert_eq!(get(format!("https://localhost:{port}/")).unwrap().1, b"hello");
    let short = get(format!("https://localhost:{port}/short")).err().unwrap();
    assert!(short.contains("ERR_CONTENT_LENGTH_MISMATCH"), "{short}");
}

#[test]
fn a_certificate_for_another_name_is_refused() {
    let port = server(true, |mut peer, _| {
        let _ = peer.read(&mut [0]);
    });
    let e = get(format!("https://127.0.0.1:{port}/")).err().unwrap();
    assert!(e.contains("ERR_CERT_COMMON_NAME_INVALID"), "{e}");
}

#[test]
fn a_refused_connection_says_so() {
    let port = TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
    let start = Instant::now();
    let e = get(format!("http://127.0.0.1:{port}/")).err().unwrap();
    assert!(e.contains("ERR_CONNECTION_REFUSED"), "{e}");
    assert!(start.elapsed() < Duration::from_secs(1), "{:?}", start.elapsed());
}

/// No answer at all comes from this address (RFC 5737), and the next one is not kept waiting for it.
#[test]
fn an_address_that_leads_nowhere_does_not_hold_up_the_next() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let cancel = Cancel::new().unwrap();
    let start = Instant::now();
    let addrs = ["192.0.2.1:9".parse().unwrap(), listener.local_addr().unwrap()];
    let tcp = super::conn::first(&addrs, &cancel).unwrap();
    assert_eq!(tcp.peer_addr().unwrap(), addrs[1]);
    assert!(start.elapsed() < Duration::from_secs(2), "{:?}", start.elapsed());

    let start = Instant::now();
    std::thread::scope(|s| {
        let connection = s.spawn(|| super::conn::first(&addrs[..1], &cancel));
        std::thread::sleep(Duration::from_millis(100));
        cancel.cancel();
        assert!(connection.join().unwrap().is_err());
    });
    assert!(start.elapsed() < Duration::from_secs(2), "{:?}", start.elapsed());
}

#[test]
fn an_abort_ends_the_wait_for_an_answer() {
    for tls in [false, true] {
        let (asked, was_asked) = channel();
        let port = server(tls, move |mut peer, _| {
            request_head(&mut *peer);
            asked.send(()).unwrap();
            let _ = peer.read(&mut [0]);
        });
        let cancel = Cancel::new().unwrap();
        std::thread::scope(|s| {
            let request = s.spawn(|| get_until(format!("{}://localhost:{port}/", if tls { "https" } else { "http" }), &cancel));
            was_asked.recv().unwrap();
            // (The client is at its read by then.)
            std::thread::sleep(Duration::from_millis(50));
            let start = Instant::now();
            cancel.cancel();
            let e = request.join().unwrap().err().unwrap();
            assert!(e.contains("ERR_ABORTED"), "{e}");
            assert!(start.elapsed() < Duration::from_secs(1), "tls {tls}: {:?}", start.elapsed());
        });
    }
}

#[test]
fn a_server_gets_six_requests_at_once() {
    let (now, most) = (Arc::new(AtomicUsize::new(0)), Arc::new(AtomicUsize::new(0)));
    let (done, finished) = channel();
    for _ in 0..20 {
        let (now, most, done) = (now.clone(), most.clone(), done.clone());
        super::enqueue("http://six".into(), Box::new(move || {
            most.fetch_max(now.fetch_add(1, Ordering::SeqCst) + 1, Ordering::SeqCst);
            std::thread::sleep(Duration::from_millis(20));
            now.fetch_sub(1, Ordering::SeqCst);
            done.send(()).unwrap();
        })).unwrap();
    }
    // Another server's do not wait for them.
    let (other, others) = channel();
    super::enqueue("http://other".into(), Box::new(move || other.send(()).unwrap())).unwrap();
    others.recv_timeout(Duration::from_secs(5)).unwrap();
    for _ in 0..20 {
        finished.recv_timeout(Duration::from_secs(5)).unwrap();
    }
    assert_eq!(most.load(Ordering::SeqCst), 6);
}

// ---------------------------------------------------------------- WebSocket

/// A socket, and what happens to it.
struct Socket {
    shared: Arc<Shared>,
    ready: Receiver<()>,
    events: std::collections::VecDeque<Event>,
}

impl Socket {
    fn open(tls: bool, port: u16) -> Self {
        let (notify, ready) = channel();
        let shared = open(
            Params {
                url: format!("{}://localhost:{port}/room?x=1", if tls { "wss" } else { "ws" }),
                protocols: vec!["one".into(), "two".into()],
                origin: "http://localhost".into(),
                user_agent: "test".into(),
                accept_language: "en".into(),
            },
            move || notify.send(()).unwrap(),
        )
        .unwrap();
        Self { shared, ready, events: Default::default() }
    }

    fn next(&mut self) -> Event {
        while self.events.is_empty() {
            self.ready.recv_timeout(Duration::from_secs(20)).expect("nothing happened");
            self.events.extend(self.shared.take_events());
        }
        self.events.pop_front().unwrap()
    }

    fn opened(&mut self) {
        assert!(matches!(self.next(), Event::Open { protocol, .. } if protocol == "two"));
    }

    fn closed(&mut self) -> (u16, String, bool, bool) {
        match self.next() {
            Event::Close { code, reason, clean, error } => (code, reason, clean, error),
            _ => panic!("still talking"),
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
            assert_eq!(req.headers()["sec-websocket-protocol"], "one, two");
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

#[test]
fn messages_come_back_whole_and_in_order() {
    for tls in [false, true] {
        let mut s = Socket::open(tls, room(tls, |ws, _| echo(ws)));
        s.opened();
        // Sizes on both sides of a TLS record, and one that no socket takes at once.
        let sizes = [0, 1, 125, 126, 16_383, 16_385, 70_000, 6_000_000, 3];
        for (i, n) in sizes.iter().enumerate() {
            s.shared.push(Cmd::Text(format!("héllo {i}")));
            s.shared.push(Cmd::Binary((0..*n).map(|b| (b * 7 + i) as u8).collect()));
        }
        for (i, n) in sizes.iter().enumerate() {
            assert!(matches!(s.next(), Event::Text(t) if t == format!("héllo {i}")), "tls {tls}, {n}");
            assert!(matches!(s.next(), Event::Binary(b) if b.len() == *n && b.iter().enumerate().all(|(b, v)| *v == (b * 7 + i) as u8)), "tls {tls}, {n}");
        }
        assert_eq!(s.shared.buffered.load(Ordering::SeqCst), 0);
        s.shared.push(Cmd::Close(Some((4001, "bye".into()))));
        assert_eq!(s.closed(), (4001, "bye".into(), true, false), "tls {tls}");
    }
}

/// Each side has more to send than the other's socket holds, and neither reads until it has sent it.
#[test]
fn frames_come_in_while_a_message_waits_for_room() {
    const BYTES: usize = 15_000_000;
    let (sent, server_sent) = channel();
    let port = room(false, move |mut ws, _| {
        ws.send(Message::binary(vec![1; BYTES])).unwrap();
        sent.send(()).unwrap();
        echo(ws);
    });
    let mut s = Socket::open(false, port);
    s.shared.push(Cmd::Binary(vec![2; BYTES]));
    s.opened();
    server_sent.recv_timeout(Duration::from_secs(20)).expect("the client did not read while it was sending");
    assert!(matches!(s.next(), Event::Binary(b) if b.len() == BYTES && b[0] == 1));
    assert!(matches!(s.next(), Event::Binary(b) if b.len() == BYTES && b[0] == 2));
}

#[test]
fn the_ways_a_socket_ends() {
    use tungstenite::protocol::{CloseFrame, frame::coding::CloseCode};
    for tls in [false, true] {
        // The server says why.
        let port = room(tls, |mut ws, _| {
            ws.send(Message::text("last")).unwrap();
            ws.close(Some(CloseFrame { code: CloseCode::Library(4100), reason: "full".into() })).unwrap();
            while ws.read().is_ok() {}
        });
        let mut s = Socket::open(tls, port);
        s.opened();
        assert!(matches!(s.next(), Event::Text(t) if t == "last"));
        assert_eq!(s.closed(), (4100, "full".into(), true, false));

        // It is gone.
        let port = room(tls, |_, raw| raw.shutdown(std::net::Shutdown::Both).unwrap());
        let mut s = Socket::open(tls, port);
        s.opened();
        assert_eq!(s.closed(), (1006, String::new(), false, false));

        // It does not keep to the protocol.
        let port = room(tls, |mut ws, _| {
            ws.get_mut().write_all(&[0x83, 0]).unwrap(); // (a kind of frame that does not exist)
            ws.get_mut().flush().unwrap();
            let _ = ws.read();
        });
        let mut s = Socket::open(tls, port);
        s.opened();
        assert_eq!(s.closed(), (1006, String::new(), false, true));

        // It is no WebSocket server.
        let port = server(tls, |mut peer, _| {
            request_head(&mut *peer);
            peer.write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n").unwrap();
            peer.flush().unwrap();
        });
        assert_eq!(Socket::open(tls, port).closed(), (1006, String::new(), false, true));
    }
}

#[test]
fn a_page_that_goes_takes_leave() {
    let (left, code) = channel();
    let port = room(true, move |mut ws, _| {
        let last = loop {
            match ws.read() {
                Ok(Message::Close(f)) => break f.map(|f| u16::from(f.code)),
                Ok(_) => {}
                Err(_) => break None,
            }
        };
        left.send(last).unwrap();
    });
    let mut s = Socket::open(true, port);
    s.opened();
    s.shared.teardown();
    assert_eq!(code.recv_timeout(Duration::from_secs(5)).unwrap(), Some(1001));
}

#[test]
fn a_peer_that_does_not_answer_is_given_up() {
    let hold = Arc::new(Barrier::new(2));
    let held = hold.clone();
    let port = room(false, move |_ws, _raw| {
        held.wait();
    });
    let mut s = Socket::open(false, port);
    s.opened();
    let start = Instant::now();
    s.shared.push(Cmd::Probe);
    assert_eq!(s.closed(), (1006, String::new(), false, false));
    let waited = start.elapsed();
    assert!(waited > Duration::from_secs(4) && waited < Duration::from_secs(8), "{waited:?}");
    hold.wait();
}
