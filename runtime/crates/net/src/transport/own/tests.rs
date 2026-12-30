//! HTTP and TLS as far as they are this crate's own business.

use std::io::{Read, Write};
use std::net::TcpListener;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use super::conn::Cancel;
use super::http::fetch;
use crate::transport::tests::{request_head, server};
use crate::transport::types::{Head, RedirectMode, Request};

fn get(url: String) -> Result<(Head, Vec<u8>), String> {
    ask("GET", url)
}

fn ask(method: &str, url: String) -> Result<(Head, Vec<u8>), String> {
    let mut head = None;
    let req = Request { method: method.into(), url, headers: vec![], body: None, redirect: RedirectMode::Follow };
    let body = fetch(req, &Cancel::new().unwrap(), |h| head = Some(h)).map_err(|e| e.to_string())?;
    Ok((head.unwrap(), body))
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
        let post = || ask("POST", format!("http://127.0.0.1:{port}/"));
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
