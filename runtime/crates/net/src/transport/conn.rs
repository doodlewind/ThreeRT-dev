//! Connections: DNS, TCP, proxies (HTTP CONNECT, SOCKS5) and TLS (rustls, with the system's judgement of certificates).
//!
//! All of it runs on worker threads. Their sockets do not block: a thread waits in its request's poller, where a
//! `Cancel` from the main thread reaches it on every system. (Shutting the socket down under a blocked read does not
//! end the read on Windows.)

use std::io::{self, Read, Write};
use std::net::{SocketAddr, TcpStream, ToSocketAddrs};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};

use polling::{Event, Events, Poller};
use rustls::{CertificateError, ClientConfig, ClientConnection, StreamOwned};
use socket2::{Domain, Protocol, Socket, Type};

use super::proxy::{self, Proxy};

pub const CONNECT_TIMEOUT: Duration = Duration::from_secs(30);
/// How long one address of a server has before the next one is tried beside it (RFC 8305).
const NEXT_ADDRESS: Duration = Duration::from_millis(250);
/// Longest wait for the next byte of a response (Chromium has no fetch timeout; this only stops a
/// dead peer from pinning a worker thread forever).
pub const READ_TIMEOUT: Duration = Duration::from_secs(300);
/// A send that cannot make progress for this long means the peer is gone.
pub const WRITE_TIMEOUT: Duration = Duration::from_secs(30);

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
    pub fn io(e: &io::Error) -> Self {
        use io::ErrorKind::*;
        let code = match e.kind() {
            ConnectionRefused => "ERR_CONNECTION_REFUSED",
            ConnectionReset => "ERR_CONNECTION_RESET",
            ConnectionAborted => "ERR_CONNECTION_ABORTED",
            TimedOut | WouldBlock => "ERR_TIMED_OUT",
            UnexpectedEof | BrokenPipe | NotConnected => "ERR_CONNECTION_CLOSED",
            AddrNotAvailable | NetworkUnreachable | HostUnreachable => "ERR_ADDRESS_UNREACHABLE",
            NetworkDown => "ERR_INTERNET_DISCONNECTED",
            _ => "ERR_FAILED",
        };
        NetError::new(code, e.to_string())
    }
    pub fn aborted() -> Self {
        NetError::new("ERR_ABORTED", "aborted")
    }
    /// The connection went away, and nobody said more than that.
    pub fn lost(&self) -> bool {
        matches!(self.code, "ERR_CONNECTION_RESET" | "ERR_CONNECTION_CLOSED" | "ERR_CONNECTION_ABORTED" | "ERR_EMPTY_RESPONSE")
    }
}

impl std::fmt::Display for NetError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        if self.detail.is_empty() { write!(f, "net::{}", self.code) } else { write!(f, "net::{} ({})", self.code, self.detail) }
    }
}

/// Where a request's thread waits, and how another thread ends the wait.
pub struct Cancel {
    flag: AtomicBool,
    pub poller: Poller,
}

impl Cancel {
    pub fn new() -> io::Result<Arc<Self>> {
        Ok(Arc::new(Self { flag: AtomicBool::new(false), poller: Poller::new()? }))
    }
    pub fn cancel(&self) {
        self.flag.store(true, Ordering::SeqCst);
        let _ = self.poller.notify();
    }
    pub fn is_cancelled(&self) -> bool {
        self.flag.load(Ordering::SeqCst)
    }
    pub fn check(&self) -> Result<(), NetError> {
        if self.is_cancelled() { Err(NetError::aborted()) } else { Ok(()) }
    }

    /// Sleep until `tcp` is ready for `interest`, for at most `limit`.
    fn wait(&self, tcp: &TcpStream, interest: Event, limit: Duration) -> io::Result<()> {
        let until = Instant::now() + limit;
        let mut events = Events::new();
        // SAFETY: the socket leaves the poller below, while it is still borrowed.
        unsafe { self.poller.add(tcp, interest)? };
        let result = loop {
            if self.is_cancelled() {
                break Err(io::ErrorKind::ConnectionAborted.into());
            }
            match self.poller.wait_deadline(&mut events, until) {
                Ok(0) if Instant::now() >= until => break Err(io::ErrorKind::TimedOut.into()),
                // (A wake-up of something that was already seen to.)
                Ok(0) => {}
                Ok(_) => break Ok(()),
                Err(e) => break Err(e),
            }
        };
        self.poller.delete(tcp)?;
        result
    }
}

/// A TCP socket for a thread that has nothing else to do: reads and writes wait, as `Cancel` allows.
pub struct Sock {
    pub tcp: TcpStream,
    /// Without one the socket answers `WouldBlock`: its owner does the waiting.
    pub waits: Option<Arc<Cancel>>,
    pub read_timeout: Duration,
}

impl Sock {
    fn until_ready<T>(&mut self, interest: Event, limit: Duration, mut attempt: impl FnMut(&mut TcpStream) -> io::Result<T>) -> io::Result<T> {
        loop {
            match (attempt(&mut self.tcp), &self.waits) {
                (Err(e), Some(cancel)) if e.kind() == io::ErrorKind::WouldBlock => cancel.wait(&self.tcp, interest, limit)?,
                (Err(e), _) if e.kind() == io::ErrorKind::Interrupted => {}
                (result, _) => return result,
            }
        }
    }
}

impl Read for Sock {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        self.until_ready(Event::readable(0), self.read_timeout, |tcp| tcp.read(buf))
    }
}

impl Write for Sock {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.until_ready(Event::writable(0), WRITE_TIMEOUT, |tcp| tcp.write(buf))
    }
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

pub enum Stream {
    Plain(Sock),
    Tls(Box<StreamOwned<ClientConnection, Sock>>),
}

impl Stream {
    pub fn tcp(&self) -> &TcpStream {
        match self {
            Stream::Plain(s) => &s.tcp,
            Stream::Tls(t) => &t.sock.tcp,
        }
    }
    pub fn sock(&mut self) -> &mut Sock {
        match self {
            Stream::Plain(s) => s,
            Stream::Tls(t) => &mut t.sock,
        }
    }
}

impl Read for Stream {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        match self {
            Stream::Plain(s) => s.read(buf),
            // Many servers close the connection without the TLS goodbye. As in Chromium that is its end, and whether
            // a message was cut short is for its own framing to say.
            Stream::Tls(t) => t.read(buf).or_else(|e| if e.kind() == io::ErrorKind::UnexpectedEof { Ok(0) } else { Err(e) }),
        }
    }
}

impl Write for Stream {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        match self {
            Stream::Plain(s) => s.write(buf),
            Stream::Tls(t) => write_tls(t, buf),
        }
    }
    fn flush(&mut self) -> io::Result<()> {
        match self {
            Stream::Plain(s) => s.flush(),
            Stream::Tls(t) => t.flush(),
        }
    }
}

/// TLS takes nothing while its buffer is full, and says 0. To whoever writes, 0 is the end of the connection.
fn write_tls(tls: &mut StreamOwned<ClientConnection, impl Read + Write>, buf: &[u8]) -> io::Result<usize> {
    match tls.write(buf) {
        Ok(0) if !buf.is_empty() => Err(io::ErrorKind::WouldBlock.into()),
        result => result,
    }
}

/// Where a request goes: scheme security, host (IPv6 literals without brackets) and port.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Endpoint {
    pub tls: bool,
    pub host: String,
    pub port: u16,
}

impl Endpoint {
    /// `host[:port]` as written in a Host header / CONNECT line.
    pub fn authority(&self, always_port: bool) -> String {
        let h = if self.host.contains(':') { format!("[{}]", self.host) } else { self.host.clone() };
        let default = if self.tls { 443 } else { 80 };
        if always_port || self.port != default { format!("{h}:{}", self.port) } else { h }
    }
    pub fn is_loopback(&self) -> bool {
        let h = self.host.to_ascii_lowercase();
        h == "localhost" || h.ends_with(".localhost") || h == "::1" || h.starts_with("127.")
    }
}

/// An open connection and how it reaches the endpoint.
pub struct Conn {
    pub stream: Stream,
    /// Plain HTTP through an HTTP proxy: requests use the absolute URL as the target.
    pub absolute_form: bool,
    /// Pool key: endpoint + route.
    pub key: String,
}

/// What the connection is for: WebSockets always tunnel through HTTP proxies (as Chromium does).
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Purpose {
    Http,
    WebSocket,
}

pub fn connect(ep: &Endpoint, purpose: Purpose, cancel: &Arc<Cancel>) -> Result<Conn, NetError> {
    let proxies = if ep.is_loopback() { vec![Proxy::Direct] } else { proxy::for_endpoint(ep) };
    let mut last = NetError::new("ERR_FAILED", "no route");
    for p in &proxies {
        cancel.check()?;
        match connect_via(ep, p, purpose, cancel) {
            Ok(c) => return Ok(c),
            Err(e) if e.code == "ERR_ABORTED" => return Err(e),
            // TLS and HTTP errors from the origin are final; only proxy failures fall back.
            Err(e) if matches!(p, Proxy::Direct) || !e.code.contains("PROXY") && !e.code.contains("TUNNEL") => return Err(e),
            Err(e) => last = e,
        }
    }
    Err(last)
}

fn connect_via(ep: &Endpoint, p: &Proxy, purpose: Purpose, cancel: &Arc<Cancel>) -> Result<Conn, NetError> {
    let (sock, absolute_form, route) = match p {
        Proxy::Direct => (tcp_connect(&ep.host, ep.port, cancel, false)?, false, String::new()),
        Proxy::Http(h, port) => {
            let mut sock = tcp_connect(h, *port, cancel, true)?;
            if ep.tls || purpose == Purpose::WebSocket {
                http_tunnel(&mut sock, ep)?;
                (sock, false, format!("|http-tunnel:{h}:{port}"))
            } else {
                (sock, true, format!("|http-proxy:{h}:{port}"))
            }
        }
        Proxy::Socks(h, port) => {
            let mut sock = tcp_connect(h, *port, cancel, true)?;
            socks5(&mut sock, ep)?;
            (sock, false, format!("|socks:{h}:{port}"))
        }
    };
    let key = format!("{}://{}{}", if ep.tls { "https" } else { "http" }, ep.authority(true), route);
    let stream = if ep.tls { Stream::Tls(Box::new(tls_handshake(&ep.host, sock)?)) } else { Stream::Plain(sock) };
    cancel.check()?;
    Ok(Conn { stream, absolute_form, key })
}

fn tcp_connect(host: &str, port: u16, cancel: &Arc<Cancel>, is_proxy: bool) -> Result<Sock, NetError> {
    let addrs: Vec<SocketAddr> = match (host, port).to_socket_addrs() {
        Ok(a) => a.collect(),
        Err(e) => {
            let code = if is_proxy { "ERR_PROXY_CONNECTION_FAILED" } else { "ERR_NAME_NOT_RESOLVED" };
            return Err(NetError::new(code, format!("{host}: {e}")));
        }
    };
    if addrs.is_empty() {
        return Err(NetError::new("ERR_NAME_NOT_RESOLVED", host.to_string()));
    }
    cancel.check()?;
    let tcp = first(&by_turns(addrs), cancel).map_err(|e| {
        let e = NetError::io(&e);
        if is_proxy && !cancel.is_cancelled() { NetError::new("ERR_PROXY_CONNECTION_FAILED", e.detail) } else { e }
    })?;
    let _ = tcp.set_nodelay(true);
    Ok(Sock { tcp, waits: Some(cancel.clone()), read_timeout: READ_TIMEOUT })
}

/// The system's order of preference, IPv6 and IPv4 by turns, so that one that leads nowhere does not hold up the other.
fn by_turns(addrs: Vec<SocketAddr>) -> Vec<SocketAddr> {
    let first = addrs[0].is_ipv6();
    let (one, other): (Vec<_>, Vec<_>) = addrs.into_iter().partition(|a| a.is_ipv6() == first);
    let turns = one.len().max(other.len());
    (0..turns).flat_map(|i| [one.get(i).copied(), other.get(i).copied()]).flatten().collect()
}

/// A connection to whichever of these addresses answers first.
pub fn first(addrs: &[SocketAddr], cancel: &Cancel) -> io::Result<TcpStream> {
    Attempts { cancel, open: Vec::new() }.first(addrs)
}

/// Connections to a server's addresses, each begun a little after the one before it (RFC 8305).
struct Attempts<'a> {
    cancel: &'a Cancel,
    /// Those under way, by their keys in the poller.
    open: Vec<(usize, TcpStream)>,
}

impl Attempts<'_> {
    fn begin(&mut self, key: usize, addr: &SocketAddr) -> io::Result<()> {
        let socket = Socket::new(Domain::for_address(*addr), Type::STREAM, Some(Protocol::TCP))?;
        socket.set_nonblocking(true)?;
        #[cfg(windows)]
        if addr.ip().is_loopback() {
            refuse_at_once(&socket);
        }
        match socket.connect(&(*addr).into()) {
            Err(e) if !under_way(&e) => return Err(e),
            _ => {}
        }
        let tcp = TcpStream::from(socket);
        // SAFETY: `end` takes each socket out of the poller before it closes.
        unsafe { self.cancel.poller.add(&tcp, Event::writable(key))? };
        self.open.push((key, tcp));
        Ok(())
    }

    fn end(&mut self, key: usize) -> Option<TcpStream> {
        let i = self.open.iter().position(|(k, _)| *k == key)?;
        let (_, tcp) = self.open.remove(i);
        let _ = self.cancel.poller.delete(&tcp);
        Some(tcp)
    }

    fn first(&mut self, addrs: &[SocketAddr]) -> io::Result<TcpStream> {
        let deadline = Instant::now() + CONNECT_TIMEOUT;
        let mut last = io::Error::from(io::ErrorKind::TimedOut);
        let mut rest = addrs.iter().enumerate();
        let mut events = Events::new();
        loop {
            if let Some((key, addr)) = rest.next() {
                if let Err(e) = self.begin(key, addr) {
                    last = e;
                    continue;
                }
            } else if self.open.is_empty() {
                return Err(last);
            }
            let until = if rest.len() > 0 { deadline.min(Instant::now() + NEXT_ADDRESS) } else { deadline };
            let mut failed = false;
            while !failed && Instant::now() < until {
                events.clear();
                self.cancel.poller.wait_deadline(&mut events, until)?;
                if self.cancel.is_cancelled() {
                    return Err(io::ErrorKind::ConnectionAborted.into());
                }
                for event in events.iter() {
                    let Some(tcp) = self.end(event.key) else { continue };
                    match tcp.take_error()? {
                        None => return Ok(tcp),
                        Some(e) => (last, failed) = (e, true),
                    }
                }
            }
            if Instant::now() >= deadline {
                return Err(io::ErrorKind::TimedOut.into());
            }
        }
    }
}

/// Windows asks a port again and again for two seconds before it takes a no for an answer. On this machine, where no
/// packet gets lost, once is enough (as in Chromium and libuv).
#[cfg(windows)]
fn refuse_at_once(socket: &Socket) {
    use std::os::windows::io::AsRawSocket;
    use windows_sys::Win32::Networking::WinSock::{
        SIO_TCP_INITIAL_RTO, TCP_INITIAL_RTO_DEFAULT_RTT, TCP_INITIAL_RTO_NO_SYN_RETRANSMISSIONS, TCP_INITIAL_RTO_PARAMETERS,
        WSAIoctl,
    };
    let once = TCP_INITIAL_RTO_PARAMETERS {
        Rtt: TCP_INITIAL_RTO_DEFAULT_RTT as u16,
        MaxSynRetransmissions: TCP_INITIAL_RTO_NO_SYN_RETRANSMISSIONS as u8,
    };
    let mut returned = 0;
    // (Where it is not known, the wait stays.)
    unsafe {
        WSAIoctl(
            socket.as_raw_socket() as _, SIO_TCP_INITIAL_RTO, (&raw const once).cast(), size_of_val(&once) as u32,
            std::ptr::null_mut(), 0, &mut returned, std::ptr::null_mut(), None,
        );
    }
}

/// What a socket that does not block says of a connection it has begun.
fn under_way(e: &io::Error) -> bool {
    #[cfg(unix)]
    if e.raw_os_error() == Some(libc::EINPROGRESS) {
        return true;
    }
    e.kind() == io::ErrorKind::WouldBlock
}

impl Drop for Attempts<'_> {
    fn drop(&mut self) {
        while let Some((key, _)) = self.open.first() {
            self.end(*key);
        }
    }
}

fn tls_config() -> Result<Arc<ClientConfig>, NetError> {
    static CONFIG: OnceLock<Result<Arc<ClientConfig>, String>> = OnceLock::new();
    CONFIG
        .get_or_init(|| {
            let provider = Arc::new(rustls::crypto::aws_lc_rs::default_provider());
            let builder = ClientConfig::builder_with_provider(provider).with_safe_default_protocol_versions().map_err(|e| e.to_string())?;
            let mut config = trust(builder)?.with_no_client_auth();
            config.alpn_protocols = vec![b"http/1.1".to_vec()];
            Ok(Arc::new(config))
        })
        .clone()
        .map_err(|e| NetError::new("ERR_SSL_PROTOCOL_ERROR", e))
}

type Trusting = rustls::ConfigBuilder<ClientConfig, rustls::client::WantsClientCert>;

#[cfg(not(test))]
fn trust(builder: rustls::ConfigBuilder<ClientConfig, rustls::WantsVerifier>) -> Result<Trusting, String> {
    use rustls_platform_verifier::BuilderVerifierExt;
    builder.with_platform_verifier().map_err(|e| e.to_string())
}

/// (The tests have a server of their own, whose certificate no system knows.)
#[cfg(test)]
fn trust(builder: rustls::ConfigBuilder<ClientConfig, rustls::WantsVerifier>) -> Result<Trusting, String> {
    Ok(builder.with_root_certificates(super::tests::roots()))
}

fn tls_handshake(host: &str, mut sock: Sock) -> Result<StreamOwned<ClientConnection, Sock>, NetError> {
    let name = rustls::pki_types::ServerName::try_from(host.to_owned()).map_err(|e| NetError::new("ERR_INVALID_URL", e.to_string()))?;
    let mut tls = ClientConnection::new(tls_config()?, name).map_err(|e| NetError::new("ERR_SSL_PROTOCOL_ERROR", e.to_string()))?;
    sock.read_timeout = CONNECT_TIMEOUT;
    while tls.is_handshaking() {
        tls.complete_io(&mut sock).map_err(|e| tls_error(&e))?;
    }
    sock.read_timeout = READ_TIMEOUT;
    Ok(StreamOwned::new(tls, sock))
}

/// What went wrong in a handshake: the network, the server's certificate, or the protocol.
fn tls_error(e: &io::Error) -> NetError {
    let code = match e.get_ref().and_then(|e| e.downcast_ref::<rustls::Error>()) {
        None => return NetError::io(e),
        Some(rustls::Error::InvalidCertificate(why)) => match why {
            CertificateError::Expired | CertificateError::ExpiredContext { .. } => "ERR_CERT_DATE_INVALID",
            CertificateError::NotValidYet | CertificateError::NotValidYetContext { .. } => "ERR_CERT_DATE_INVALID",
            CertificateError::NotValidForName | CertificateError::NotValidForNameContext { .. } => "ERR_CERT_COMMON_NAME_INVALID",
            CertificateError::UnknownIssuer => "ERR_CERT_AUTHORITY_INVALID",
            CertificateError::Revoked => "ERR_CERT_REVOKED",
            _ => "ERR_CERT_INVALID",
        },
        Some(_) => "ERR_SSL_PROTOCOL_ERROR",
    };
    NetError::new(code, e.to_string())
}

/// Read an HTTP head (through the blank line) byte by byte, so nothing after it is consumed.
fn read_head_exact(mut r: impl Read, limit: usize) -> io::Result<Vec<u8>> {
    let mut head = Vec::with_capacity(256);
    let mut b = [0u8; 1];
    while !head.ends_with(b"\r\n\r\n") {
        if r.read(&mut b)? == 0 {
            return Err(io::ErrorKind::UnexpectedEof.into());
        }
        head.push(b[0]);
        if head.len() > limit {
            return Err(io::Error::other("response head too large"));
        }
    }
    Ok(head)
}

fn http_tunnel(tcp: &mut Sock, ep: &Endpoint) -> Result<(), NetError> {
    let target = ep.authority(true);
    let req = format!("CONNECT {target} HTTP/1.1\r\nHost: {target}\r\nProxy-Connection: keep-alive\r\nUser-Agent: {}\r\n\r\n", crate::user_agent());
    let fail = |d: String| NetError::new("ERR_TUNNEL_CONNECTION_FAILED", d);
    tcp.write_all(req.as_bytes()).map_err(|e| fail(e.to_string()))?;
    let head = read_head_exact(tcp, 64 * 1024).map_err(|e| fail(e.to_string()))?;
    let mut hs = [httparse::EMPTY_HEADER; 64];
    let mut resp = httparse::Response::new(&mut hs);
    match resp.parse(&head) {
        Ok(httparse::Status::Complete(_)) if resp.code == Some(200) => Ok(()),
        Ok(_) if resp.code == Some(407) => Err(NetError::new("ERR_PROXY_AUTH_UNSUPPORTED", "proxy requires authentication")),
        Ok(_) => Err(fail(format!("proxy answered {}", resp.code.unwrap_or(0)))),
        Err(e) => Err(fail(e.to_string())),
    }
}

fn socks5(tcp: &mut Sock, ep: &Endpoint) -> Result<(), NetError> {
    let fail = |d: &str| NetError::new("ERR_SOCKS_CONNECTION_FAILED", d.to_string());
    let io = |e: io::Error| NetError::new("ERR_SOCKS_CONNECTION_FAILED", e.to_string());
    tcp.write_all(&[5, 1, 0]).map_err(io)?;
    let mut r = [0u8; 2];
    tcp.read_exact(&mut r).map_err(io)?;
    if r != [5, 0] {
        return Err(fail("no acceptable authentication method"));
    }
    let host = ep.host.as_bytes();
    if host.len() > 255 {
        return Err(fail("host name too long"));
    }
    // Domain names go to the proxy unresolved (remote DNS, like Chromium's socks5).
    let mut req = vec![5, 1, 0, 3, host.len() as u8];
    req.extend_from_slice(host);
    req.extend_from_slice(&ep.port.to_be_bytes());
    tcp.write_all(&req).map_err(io)?;
    let mut rep = [0u8; 4];
    tcp.read_exact(&mut rep).map_err(io)?;
    if rep[1] != 0 {
        return Err(fail(&format!("proxy replied {}", rep[1])));
    }
    let skip = match rep[3] {
        1 => 4 + 2,
        4 => 16 + 2,
        3 => {
            let mut n = [0u8; 1];
            tcp.read_exact(&mut n).map_err(io)?;
            n[0] as usize + 2
        }
        _ => return Err(fail("bad address type")),
    };
    let mut rest = vec![0u8; skip];
    tcp.read_exact(&mut rest).map_err(io)?;
    Ok(())
}

/// Is a pooled socket still usable? A readable idle socket means EOF, a TLS close alert or
/// stray bytes; any of them makes it unusable.
pub fn idle_socket_alive(tcp: &TcpStream) -> bool {
    matches!(tcp.peek(&mut [0]), Err(e) if e.kind() == io::ErrorKind::WouldBlock)
}

#[cfg(test)]
mod tests {
    use rustls::ServerConnection;

    use super::*;

    /// A server at the end of a socket that takes `room` more bytes.
    struct Narrow {
        server: ServerConnection,
        room: usize,
        heard: Vec<u8>,
    }

    impl Read for Narrow {
        fn read(&mut self, mut buf: &mut [u8]) -> io::Result<usize> {
            if self.server.wants_write() { self.server.write_tls(&mut buf) } else { Err(io::ErrorKind::WouldBlock.into()) }
        }
    }

    impl Write for Narrow {
        fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
            let taken = buf.len().min(self.room);
            if taken == 0 {
                return Err(io::ErrorKind::WouldBlock.into());
            }
            let taken = self.server.read_tls(&mut &buf[..taken])?;
            self.server.process_new_packets().unwrap();
            let _ = self.server.reader().read_to_end(&mut self.heard);
            self.room -= taken;
            Ok(taken)
        }
        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    #[test]
    fn a_full_buffer_is_not_the_end_of_a_connection() {
        let server = ServerConnection::new(crate::transport::tests::tls_server()).unwrap();
        let mut narrow = Narrow { server, room: usize::MAX, heard: Vec::new() };
        let mut client = ClientConnection::new(tls_config().unwrap(), "localhost".try_into().unwrap()).unwrap();
        while client.is_handshaking() {
            client.complete_io(&mut narrow).unwrap();
        }
        let mut tls = StreamOwned::new(client, narrow);
        let message: Vec<u8> = (0..300_000u32).map(|i| (i * 7) as u8).collect();
        let mut sent = 0;
        // The socket takes a little at a time, less than what TLS adds to a message at first.
        for room in [0, 10, 40, 1_000, 70_000, usize::MAX] {
            tls.sock.room = room;
            while sent < message.len() {
                match write_tls(&mut tls, &message[sent..]) {
                    Ok(0) => panic!("the end, after {sent} bytes, with room for {room} more"),
                    Ok(n) => sent += n,
                    Err(e) => {
                        assert_eq!(e.kind(), io::ErrorKind::WouldBlock);
                        break;
                    }
                }
            }
        }
        assert_eq!(sent, message.len());
        tls.flush().unwrap();
        assert!(tls.sock.heard == message);
    }
}
