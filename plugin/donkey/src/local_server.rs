//! The Linux interface's server: the web app and its connection to the plugin, for the user's own
//! browser, on this computer only (127.0.0.1).
//!
//! The page talks to the plugin over a WebSocket, with the same messages as the webview's IPC on
//! macOS and Windows. Only a page from this server, holding the token in the address the plugin
//! opened, can connect: the server checks the Host header (so a website can't reach it through a
//! DNS name of its own), the Origin header and the token. One page is connected at a time; a newer
//! one takes over, and the older one is told so. While the handler isn't available (the host's
//! window is closed), pages are turned away, and a connected one is told why: it tries again.

use crate::ui_assets;
use std::io::{self, ErrorKind, Read, Write};
use std::net::{Ipv4Addr, SocketAddr, TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::thread::JoinHandle;
use std::time::{Duration, Instant};
use tungstenite::handshake::derive_accept_key;
use tungstenite::protocol::frame::coding::CloseCode;
use tungstenite::protocol::{CloseFrame, Role, WebSocketConfig};
use tungstenite::{Message, WebSocket};

/// What the server does with the connected page's messages.
pub trait Handler: Send + Sync + 'static {
    /// Can a page connect now?
    fn available(&self) -> bool;
    /// One message from the page (JSON); returns the messages for it.
    fn message(&self, text: &str) -> Vec<String>;
    /// The page has gone: closed (`replaced` false: no page now), or replaced by a newer one.
    fn closed(&self, replaced: bool);
    /// What the page is told about the plugin before any of its code runs (a JSON object).
    fn info(&self) -> String {
        "{}".into()
    }
}

/// The ports tried first, in order: the same one each time keeps the browser's storage (presets
/// the user saves, settings) in one place, as it belongs to the page's address. Other instances'
/// servers take the next ones.
const PORTS: std::ops::RangeInclusive<u16> = 47800..=47819;

/// The close code that tells a page a newer one has taken over.
pub const REPLACED: u16 = 4001;
/// The close code that tells a page the handler has become unavailable (it tries again).
pub const UNAVAILABLE: u16 = 4002;
/// How long after a page last tried to connect it counts as waiting to (it tries every second).
const WAITING: Duration = Duration::from_millis(2500);

/// How long one request may take to arrive.
const REQUEST_TIME: Duration = Duration::from_secs(5);
/// How often waiting threads look up to see whether to stop.
const TICK: Duration = Duration::from_millis(50);
/// The largest request head read.
const HEAD_MAX: usize = 16 * 1024;

struct Shared {
    handler: Arc<dyn Handler>,
    port: u16,
    token: String,
    stop: AtomicBool,
    /// Which connection is the page's (0: none). Held while a page's message is handled and while
    /// a page takes over or goes, so the handler hears from one page at a time.
    current: std::sync::Mutex<u64>,
    next: AtomicU64,
    /// When a page last asked to connect.
    asked: std::sync::Mutex<Option<Instant>>,
}

pub struct Server {
    shared: Arc<Shared>,
    thread: Option<JoinHandle<()>>,
}

impl Server {
    pub fn start(handler: Arc<dyn Handler>) -> io::Result<Self> {
        let listener = PORTS
            .clone()
            .find_map(|p| TcpListener::bind((Ipv4Addr::LOCALHOST, p)).ok())
            .map_or_else(|| TcpListener::bind((Ipv4Addr::LOCALHOST, 0)), Ok)?;
        let port = listener.local_addr()?.port();
        listener.set_nonblocking(true)?;
        let shared = Arc::new(Shared {
            handler,
            port,
            token: token()?,
            stop: AtomicBool::new(false),
            current: std::sync::Mutex::new(0),
            next: AtomicU64::new(1),
            asked: std::sync::Mutex::new(None),
        });
        let s = shared.clone();
        let thread = std::thread::Builder::new().name("donkey-ui-server".into()).spawn(move || serve(&listener, &s))?;
        Ok(Self { shared, thread: Some(thread) })
    }

    /// The address that opens the interface.
    pub fn url(&self) -> String {
        format!("http://127.0.0.1:{}/?k={}", self.shared.port, self.shared.token)
    }

    /// Is a page connected now?
    pub fn connected(&self) -> bool {
        self.shared.current.lock().is_ok_and(|c| *c != 0)
    }

    /// Is a page connected, or trying to connect, now?
    pub fn waiting(&self) -> bool {
        self.connected() || self.shared.asked.lock().ok().and_then(|a| *a).is_some_and(|t| t.elapsed() < WAITING)
    }
}

impl Drop for Server {
    fn drop(&mut self) {
        self.shared.stop.store(true, Ordering::Release);
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
    }
}

/// 128 random bits, in hex.
fn token() -> io::Result<String> {
    let mut b = [0u8; 16];
    std::fs::File::open("/dev/urandom")?.read_exact(&mut b)?;
    Ok(b.iter().map(|x| format!("{x:02x}")).collect())
}

fn serve(listener: &TcpListener, s: &Arc<Shared>) {
    let mut threads: Vec<JoinHandle<()>> = Vec::new();
    while !s.stop.load(Ordering::Acquire) {
        match listener.accept() {
            Ok((stream, peer)) => {
                let s = s.clone();
                if let Ok(t) = std::thread::Builder::new().name("donkey-ui-conn".into()).spawn(move || connection(stream, peer, &s)) {
                    threads.push(t);
                }
            }
            Err(e) if e.kind() == ErrorKind::WouldBlock => std::thread::sleep(TICK),
            Err(_) => std::thread::sleep(TICK),
        }
        threads.retain(|t| !t.is_finished());
    }
    for t in threads {
        let _ = t.join();
    }
}

/// A request's head: its path (with the query) and headers (names in lower case).
struct Head {
    method: String,
    target: String,
    headers: Vec<(String, String)>,
}

impl Head {
    fn header(&self, name: &str) -> Option<&str> {
        self.headers.iter().find(|(n, _)| n == name).map(|(_, v)| v.as_str())
    }
}

fn parse_head(text: &str) -> Option<Head> {
    let mut lines = text.split("\r\n");
    let mut first = lines.next()?.split(' ');
    let method = first.next()?.to_string();
    let target = first.next()?.to_string();
    let headers = lines
        .filter_map(|l| l.split_once(':'))
        .map(|(n, v)| (n.trim().to_ascii_lowercase(), v.trim().to_string()))
        .collect();
    Some(Head { method, target, headers })
}

/// Reads up to the end of the request's head.
fn read_head(stream: &mut TcpStream, s: &Shared) -> Option<Head> {
    let start = Instant::now();
    let mut buf = Vec::with_capacity(1024);
    let mut chunk = [0u8; 1024];
    loop {
        if s.stop.load(Ordering::Acquire) || start.elapsed() > REQUEST_TIME || buf.len() > HEAD_MAX {
            return None;
        }
        match stream.read(&mut chunk) {
            Ok(0) => return None,
            Ok(n) => {
                buf.extend_from_slice(&chunk[..n]);
                if let Some(end) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                    return parse_head(std::str::from_utf8(&buf[..end]).ok()?);
                }
            }
            Err(e) if matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut | ErrorKind::Interrupted) => {}
            Err(_) => return None,
        }
    }
}

fn respond(stream: &mut TcpStream, status: &str, kind: &str, body: &[u8]) {
    let head = format!(
        "HTTP/1.1 {status}\r\nContent-Type: {kind}\r\nContent-Length: {}\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nReferrer-Policy: no-referrer\r\nConnection: close\r\n\r\n",
        body.len()
    );
    let _ = stream.write_all(head.as_bytes()).and_then(|()| stream.write_all(body)).and_then(|()| stream.flush());
}

/// The page, told it's inside the plugin before any of the app's code runs.
fn index(body: &[u8], info: &str) -> Vec<u8> {
    let script = format!("<script>window.__DONKEY_PLUGIN__=Object.assign({info},{{version:{:?},ws:true}});</script>", env!("CARGO_PKG_VERSION"));
    let text = String::from_utf8_lossy(body);
    match text.find("<head>") {
        Some(i) => format!("{}{}{}", &text[..i + 6], script, &text[i + 6..]).into_bytes(),
        None => format!("{script}{text}").into_bytes(),
    }
}

fn connection(mut stream: TcpStream, peer: SocketAddr, s: &Arc<Shared>) {
    if !peer.ip().is_loopback() {
        return;
    }
    let _ = stream.set_nodelay(true);
    let _ = stream.set_read_timeout(Some(TICK * 5));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(2)));
    let Some(head) = read_head(&mut stream, s) else { return };
    let origin = format!("http://127.0.0.1:{}", s.port);
    if head.header("host") != Some(&origin["http://".len()..]) {
        return respond(&mut stream, "421 Misdirected Request", "text/plain", b"");
    }
    if head.method != "GET" {
        return respond(&mut stream, "405 Method Not Allowed", "text/plain", b"");
    }
    let (path, query) = head.target.split_once('?').unwrap_or((&head.target, ""));
    if path == "/ws" {
        let token_ok = query.split('&').any(|kv| kv.strip_prefix("k=") == Some(s.token.as_str()));
        let upgrade = head.header("upgrade").is_some_and(|u| u.eq_ignore_ascii_case("websocket"));
        let key = head.header("sec-websocket-key");
        match key {
            Some(_) if token_ok && upgrade && head.header("origin") == Some(origin.as_str()) && !s.handler.available() => {
                if let Ok(mut a) = s.asked.lock() {
                    *a = Some(Instant::now());
                }
                respond(&mut stream, "503 Service Unavailable", "text/plain", b"");
            }
            Some(key) if token_ok && upgrade && head.header("origin") == Some(origin.as_str()) => {
                let reply = format!(
                    "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {}\r\n\r\n",
                    derive_accept_key(key.as_bytes())
                );
                if stream.write_all(reply.as_bytes()).is_ok() {
                    // Room for the largest file the page may save (the default frame is 16 MiB).
                    let limit = Some(crate::bridge::MAX_MESSAGE);
                    let config = WebSocketConfig::default().max_message_size(limit).max_frame_size(limit);
                    socket(WebSocket::from_raw_socket(stream, Role::Server, Some(config)), s);
                }
            }
            _ => respond(&mut stream, "403 Forbidden", "text/plain", b""),
        }
        return;
    }
    match ui_assets::find(path) {
        Some((body, kind)) if path == "/" || path == "/index.html" => respond(&mut stream, "200 OK", kind, &index(body, &s.handler.info())),
        Some((body, kind)) => respond(&mut stream, "200 OK", kind, body),
        None => respond(&mut stream, "404 Not Found", "text/plain", b""),
    }
}

/// The page's connection, for as long as it lasts (or until a newer page takes over).
fn socket(mut ws: WebSocket<TcpStream>, s: &Shared) {
    let me = s.next.fetch_add(1, Ordering::AcqRel);
    {
        let Ok(mut current) = s.current.lock() else { return };
        // The page this one replaces is gone, with whatever it was holding.
        if *current != 0 {
            s.handler.closed(true);
        }
        *current = me;
    }
    let code = loop {
        if s.stop.load(Ordering::Acquire) {
            break None;
        }
        if !s.handler.available() {
            break Some(UNAVAILABLE);
        }
        match ws.read() {
            Ok(Message::Text(text)) => {
                // Only while this is still the page's connection: a page replaced while its
                // message was on the way is too late.
                let replies = match s.current.lock() {
                    Ok(current) if *current == me => s.handler.message(text.as_str()),
                    _ => break Some(REPLACED),
                };
                if !replies.into_iter().all(|m| ws.send(Message::text(m)).is_ok()) {
                    break None;
                }
            }
            Ok(Message::Close(_)) => break None,
            Ok(_) => {}
            Err(tungstenite::Error::Io(e)) if matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut | ErrorKind::Interrupted) => {
                if s.current.lock().map_or(true, |c| *c != me) {
                    break Some(REPLACED);
                }
            }
            Err(_) => break None,
        }
    };
    {
        // Still the page's connection: there's no page now.
        if let Ok(mut current) = s.current.lock() {
            if *current == me {
                *current = 0;
                s.handler.closed(false);
            }
        }
    }
    let frame = code.map(|c| CloseFrame { code: CloseCode::from(c), reason: "".into() });
    let _ = ws.close(frame);
    let _ = ws.flush();
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;
    use tungstenite::client::IntoClientRequest;
    use tungstenite::http::HeaderValue;

    #[derive(Default)]
    struct Echo {
        got: Mutex<Vec<String>>,
        closed: AtomicU64,
        away: AtomicBool,
    }
    impl Handler for Echo {
        fn available(&self) -> bool {
            !self.away.load(Ordering::Acquire)
        }
        fn message(&self, text: &str) -> Vec<String> {
            self.got.lock().unwrap().push(text.to_string());
            vec![format!("re:{text}")]
        }
        fn closed(&self, _replaced: bool) {
            self.closed.fetch_add(1, Ordering::AcqRel);
        }
    }

    fn get(port: u16, target: &str, host: &str) -> String {
        let mut c = TcpStream::connect((Ipv4Addr::LOCALHOST, port)).unwrap();
        write!(c, "GET {target} HTTP/1.1\r\nHost: {host}\r\n\r\n").unwrap();
        let mut out = String::new();
        let _ = c.read_to_string(&mut out);
        out
    }

    fn open(server: &Server, token: &str, origin: &str) -> Result<WebSocket<tungstenite::stream::MaybeTlsStream<TcpStream>>, tungstenite::Error> {
        let port = server.shared.port;
        let mut req = format!("ws://127.0.0.1:{port}/ws?k={token}").into_client_request().unwrap();
        req.headers_mut().insert("Origin", HeaderValue::from_str(origin).unwrap());
        tungstenite::connect(req).map(|(ws, _)| ws)
    }

    fn wait(cond: impl Fn() -> bool) {
        let start = Instant::now();
        while !cond() {
            assert!(start.elapsed() < Duration::from_secs(5), "timed out");
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    #[test]
    fn serves_the_page_only_by_its_own_address() {
        let server = Server::start(Arc::new(Echo::default())).unwrap();
        let port = server.shared.port;
        let host = format!("127.0.0.1:{port}");
        let page = get(port, "/?k=x", &host);
        assert!(page.starts_with("HTTP/1.1 200"), "{page}");
        assert!(page.contains("window.__DONKEY_PLUGIN__"));
        assert!(!page.contains(&server.shared.token), "the page itself holds no token");
        assert!(get(port, "/no-such-file", &host).starts_with("HTTP/1.1 404"));
        // A website reaching the server under a name of its own (DNS rebinding).
        assert!(get(port, "/", &format!("evil.example:{port}")).starts_with("HTTP/1.1 421"));
        assert!(server.url().starts_with(&format!("http://{host}/?k=")));
    }

    #[test]
    fn only_the_plugins_page_connects_and_a_newer_one_takes_over() {
        let echo = Arc::new(Echo::default());
        let server = Server::start(echo.clone()).unwrap();
        let origin = format!("http://127.0.0.1:{}", server.shared.port);
        let token = server.shared.token.clone();
        assert!(open(&server, "wrong", &origin).is_err());
        assert!(open(&server, &token, "https://evil.example").is_err());
        assert!(!server.connected());

        let mut first = open(&server, &token, &origin).unwrap();
        first.send(Message::text("{\"t\":\"ready\"}")).unwrap();
        assert_eq!(first.read().unwrap(), Message::text("re:{\"t\":\"ready\"}"));
        assert!(server.connected());

        let mut second = open(&server, &token, &origin).unwrap();
        second.send(Message::text("hi")).unwrap();
        assert_eq!(second.read().unwrap(), Message::text("re:hi"));
        // The first page hears it was replaced, and the handler that its notes are gone.
        assert_eq!(close_code(&mut first), Some(REPLACED));
        wait(|| echo.closed.load(Ordering::Acquire) == 1);
        assert!(server.connected());

        second.close(None).unwrap();
        while second.read().is_ok() {}
        wait(|| !server.connected());
        assert_eq!(echo.closed.load(Ordering::Acquire), 2);
        drop(server);
    }

    fn close_code(ws: &mut WebSocket<tungstenite::stream::MaybeTlsStream<TcpStream>>) -> Option<u16> {
        loop {
            match ws.read() {
                Ok(Message::Close(f)) => break f.map(|f| u16::from(f.code)),
                Ok(_) => {}
                Err(_) => break None,
            }
        }
    }

    #[test]
    fn a_message_as_big_as_the_largest_saved_file_gets_through() {
        // A bank export with recorded sounds in it, well past tungstenite's 16 MiB default frame.
        let echo = Arc::new(Echo::default());
        let server = Server::start(echo.clone()).unwrap();
        let origin = format!("http://127.0.0.1:{}", server.shared.port);
        let mut page = open(&server, &server.shared.token.clone(), &origin).unwrap();
        let big = "x".repeat(40 << 20);
        page.send(Message::text(big.clone())).unwrap();
        wait(|| echo.got.lock().unwrap().last().map(String::len) == Some(big.len()));
        assert!(server.connected());
    }

    #[test]
    fn while_unavailable_pages_wait() {
        let echo = Arc::new(Echo::default());
        let server = Server::start(echo.clone()).unwrap();
        let origin = format!("http://127.0.0.1:{}", server.shared.port);
        let token = server.shared.token.clone();
        let mut page = open(&server, &token, &origin).unwrap();
        // The host's window closes: the page is told, and turned away until it opens again.
        echo.away.store(true, Ordering::Release);
        assert_eq!(close_code(&mut page), Some(UNAVAILABLE));
        wait(|| !server.connected());
        assert!(!server.waiting());
        assert!(open(&server, &token, &origin).is_err());
        assert!(server.waiting(), "a page trying to connect is waiting");
        echo.away.store(false, Ordering::Release);
        assert!(open(&server, &token, &origin).is_ok());
    }
}


