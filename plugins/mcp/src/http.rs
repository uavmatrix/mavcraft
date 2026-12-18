//! Streamable HTTP transport, the safe subset: POST one JSON-RPC message to
//! `/mcp`, get one JSON response. No event stream, no sessions, no CORS.
//!
//! Listens on 127.0.0.1 only. Every request needs `Authorization: Bearer
//! <token>`; the `Host` header must name this loopback port (so a web page
//! can't reach it by DNS rebinding) and a browser `Origin`, if any, must be
//! a loopback one.

use std::io::{BufRead, BufReader, Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Arc;
use std::thread::JoinHandle;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::same_secret;
use crate::server::McpServer;

const MAX_BODY: usize = 1 << 20;
const MAX_HEADER: usize = 16 * 1024;
const MAX_CONNECTIONS: usize = 16;

/// What a client needs to reach the server (written for the stdio bridge).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ServerInfo {
    pub port: u16,
    pub token: String,
}

pub struct HttpServer {
    port: u16,
    stop: Arc<AtomicBool>,
    thread: Option<JoinHandle<()>>,
}

impl HttpServer {
    /// Listen on 127.0.0.1:`port` (0: any free port).
    pub fn start(server: McpServer, port: u16, token: String) -> std::io::Result<HttpServer> {
        let listener = TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], port)))?;
        listener.set_nonblocking(true)?;
        let port = listener.local_addr()?.port();
        let stop = Arc::new(AtomicBool::new(false));
        let stop2 = stop.clone();
        let active = Arc::new(AtomicUsize::new(0));
        let token = Arc::new(token);
        let thread = std::thread::Builder::new()
            .name("mcp-http".into())
            .spawn(move || {
                while !stop2.load(Ordering::Relaxed) {
                    match listener.accept() {
                        Ok((s, peer)) => {
                            if !peer.ip().is_loopback()
                                || active.load(Ordering::Relaxed) >= MAX_CONNECTIONS
                            {
                                continue;
                            }
                            active.fetch_add(1, Ordering::Relaxed);
                            let (server, token, active, stop) =
                                (server.clone(), token.clone(), active.clone(), stop2.clone());
                            let _ = std::thread::Builder::new().name("mcp-conn".into()).spawn(
                                move || {
                                    let _ = serve(s, &server, &token, port, &stop);
                                    active.fetch_sub(1, Ordering::Relaxed);
                                },
                            );
                        }
                        Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                            std::thread::sleep(Duration::from_millis(50))
                        }
                        Err(e) => {
                            log::warn!("mcp: accept failed: {e}");
                            std::thread::sleep(Duration::from_millis(200));
                        }
                    }
                }
            })?;
        log::info!("mcp: listening on 127.0.0.1:{port}");
        Ok(HttpServer {
            port,
            stop,
            thread: Some(thread),
        })
    }

    pub fn port(&self) -> u16 {
        self.port
    }

    pub fn stop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
    }
}

impl Drop for HttpServer {
    fn drop(&mut self) {
        self.stop();
    }
}

struct Request {
    method: String,
    path: String,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
}

impl Request {
    fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.as_str())
    }
}

enum ReadErr {
    Closed,
    Status(u16, &'static str),
}

fn read_request(r: &mut BufReader<TcpStream>) -> Result<Request, ReadErr> {
    let mut head = Vec::new();
    loop {
        let mut line = Vec::new();
        let n = r
            .by_ref()
            .take((MAX_HEADER + 1) as u64)
            .read_until(b'\n', &mut line)
            .map_err(|_| ReadErr::Closed)?;
        if n == 0 {
            return Err(ReadErr::Closed);
        }
        if line == b"\r\n" || line == b"\n" {
            if head.is_empty() {
                continue;
            }
            break;
        }
        head.push(line);
        if head.iter().map(Vec::len).sum::<usize>() > MAX_HEADER {
            return Err(ReadErr::Status(431, "headers too large"));
        }
    }
    let first = String::from_utf8_lossy(&head[0]).trim().to_string();
    let mut parts = first.split(' ');
    let method = parts.next().unwrap_or("").to_string();
    let path = parts.next().unwrap_or("").to_string();
    let mut headers = Vec::new();
    for l in &head[1..] {
        let l = String::from_utf8_lossy(l);
        if let Some((k, v)) = l.split_once(':') {
            headers.push((k.trim().to_string(), v.trim().to_string()));
        }
    }
    let mut req = Request {
        method,
        path,
        headers,
        body: Vec::new(),
    };
    if req.header("transfer-encoding").is_some() {
        return Err(ReadErr::Status(411, "send a Content-Length"));
    }
    let len: usize = match req.header("content-length") {
        Some(v) => v
            .parse()
            .map_err(|_| ReadErr::Status(400, "bad Content-Length"))?,
        None => 0,
    };
    if len > MAX_BODY {
        return Err(ReadErr::Status(413, "body too large"));
    }
    req.body = vec![0; len];
    r.read_exact(&mut req.body).map_err(|_| ReadErr::Closed)?;
    Ok(req)
}

fn reason(code: u16) -> &'static str {
    match code {
        200 => "OK",
        202 => "Accepted",
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        411 => "Length Required",
        413 => "Payload Too Large",
        415 => "Unsupported Media Type",
        431 => "Request Header Fields Too Large",
        _ => "Error",
    }
}

fn respond(
    s: &mut TcpStream,
    code: u16,
    body: &str,
    extra: &[(&str, &str)],
    keep: bool,
) -> std::io::Result<()> {
    let mut h = format!(
        "HTTP/1.1 {code} {}\r\nContent-Length: {}\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\n",
        reason(code),
        body.len()
    );
    if !body.is_empty() {
        h.push_str(if code == 200 {
            "Content-Type: application/json\r\n"
        } else {
            "Content-Type: text/plain; charset=utf-8\r\n"
        });
    }
    for (k, v) in extra {
        h.push_str(&format!("{k}: {v}\r\n"));
    }
    h.push_str(if keep {
        "Connection: keep-alive\r\n\r\n"
    } else {
        "Connection: close\r\n\r\n"
    });
    s.write_all(h.as_bytes())?;
    s.write_all(body.as_bytes())?;
    s.flush()
}

/// The Host header names this server: a loopback name and our port.
pub fn host_ok(host: Option<&str>, port: u16) -> bool {
    let Some(h) = host else { return false };
    let h = h.trim().to_ascii_lowercase();
    ["127.0.0.1", "localhost", "[::1]"]
        .iter()
        .any(|n| h == format!("{n}:{port}"))
}

/// No Origin (not a browser), or a loopback one.
pub fn origin_ok(origin: Option<&str>) -> bool {
    let Some(o) = origin else { return true };
    let o = o.trim().to_ascii_lowercase();
    let rest = o
        .strip_prefix("http://")
        .or_else(|| o.strip_prefix("https://"));
    match rest {
        Some(r) => {
            let host = r.split('/').next().unwrap_or("");
            let name = if host.starts_with('[') {
                host.split(']')
                    .next()
                    .map(|x| format!("{x}]"))
                    .unwrap_or_default()
            } else {
                host.split(':').next().unwrap_or("").to_string()
            };
            matches!(name.as_str(), "127.0.0.1" | "localhost" | "[::1]")
        }
        None => false,
    }
}

fn serve(
    stream: TcpStream,
    server: &McpServer,
    token: &str,
    port: u16,
    stop: &AtomicBool,
) -> std::io::Result<()> {
    // An idle kept-alive connection is closed soon: idle clients must not
    // hold every connection slot.
    stream.set_read_timeout(Some(Duration::from_secs(15)))?;
    stream.set_write_timeout(Some(Duration::from_secs(15)))?;
    let mut out = stream.try_clone()?;
    let mut r = BufReader::new(stream);
    loop {
        if stop.load(Ordering::Relaxed) {
            return Ok(());
        }
        let req = match read_request(&mut r) {
            Ok(q) => q,
            Err(ReadErr::Closed) => return Ok(()),
            Err(ReadErr::Status(c, m)) => return respond(&mut out, c, m, &[], false),
        };
        // Stopped (a new token, turned off) while this connection waited for
        // its next request: the old token must not reach the server.
        if stop.load(Ordering::Relaxed) {
            return respond(&mut out, 503, "the server stopped", &[], false);
        }
        let keep = !req
            .header("connection")
            .is_some_and(|c| c.eq_ignore_ascii_case("close"));
        // Checks in an order that leaks nothing to the unauthenticated.
        if !host_ok(req.header("host"), port) {
            respond(&mut out, 403, "wrong Host", &[], false)?;
            return Ok(());
        }
        if !origin_ok(req.header("origin")) {
            respond(
                &mut out,
                403,
                "cross-origin requests are not allowed",
                &[],
                false,
            )?;
            return Ok(());
        }
        let given = req
            .header("authorization")
            .and_then(|a| {
                a.strip_prefix("Bearer ")
                    .or_else(|| a.strip_prefix("bearer "))
            })
            .unwrap_or("");
        if !same_secret(given.trim(), token) {
            respond(
                &mut out,
                401,
                "a valid bearer token is needed",
                &[("WWW-Authenticate", "Bearer")],
                false,
            )?;
            return Ok(());
        }
        let path = req.path.split('?').next().unwrap_or("");
        if path != "/mcp" {
            respond(&mut out, 404, "the MCP endpoint is /mcp", &[], keep)?;
        } else if req.method != "POST" {
            // No server-to-client stream: GET, DELETE and the rest.
            respond(
                &mut out,
                405,
                "POST JSON-RPC messages to /mcp",
                &[("Allow", "POST")],
                keep,
            )?;
        } else if !req
            .header("content-type")
            .is_some_and(|c| c.to_ascii_lowercase().starts_with("application/json"))
        {
            respond(
                &mut out,
                415,
                "Content-Type must be application/json",
                &[],
                keep,
            )?;
        } else {
            match serde_json::from_slice::<Value>(&req.body) {
                Err(e) => {
                    let body = serde_json::json!({ "jsonrpc": "2.0", "id": null, "error": { "code": -32700, "message": format!("parse error: {e}") } });
                    respond(&mut out, 400, &body.to_string(), &[], keep)?;
                }
                Ok(msg) => match server.handle(&msg) {
                    Some(resp) => respond(&mut out, 200, &resp.to_string(), &[], keep)?,
                    None => respond(&mut out, 202, "", &[], keep)?,
                },
            }
        }
        if !keep {
            return Ok(());
        }
    }
}
