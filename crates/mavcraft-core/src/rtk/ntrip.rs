//! NTRIP client pieces: the request, the caster's reply, chunked transfer
//! decoding (NTRIP 2.0), the sourcetable, and the NMEA GGA sentence a
//! network (VRS) mountpoint needs to know where the rover is.

use std::io::{Read, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

/// Which NTRIP request to send.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
pub enum Version {
    /// NTRIP 1.0: `ICY 200 OK` replies. Old casters only speak this.
    #[serde(rename = "1")]
    V1,
    /// NTRIP 2.0 (HTTP/1.1, possibly chunked). Most casters.
    #[default]
    #[serde(rename = "2")]
    V2,
}

pub(crate) fn base64(input: &[u8]) -> String {
    const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for c in input.chunks(3) {
        let n = (c[0] as u32) << 16
            | (*c.get(1).unwrap_or(&0) as u32) << 8
            | *c.get(2).unwrap_or(&0) as u32;
        out.push(T[(n >> 18) as usize & 63] as char);
        out.push(T[(n >> 12) as usize & 63] as char);
        out.push(if c.len() > 1 {
            T[(n >> 6) as usize & 63] as char
        } else {
            '='
        });
        out.push(if c.len() > 2 {
            T[n as usize & 63] as char
        } else {
            '='
        });
    }
    out
}

/// The GET request for a mountpoint (or the sourcetable with `mount` empty).
pub fn request(
    host: &str,
    port: u16,
    mount: &str,
    user: &str,
    pass: &str,
    version: Version,
    agent: &str,
) -> String {
    let mount = mount.trim().trim_start_matches('/');
    let mut r = match version {
        Version::V2 => {
            format!("GET /{mount} HTTP/1.1\r\nHost: {host}:{port}\r\nNtrip-Version: Ntrip/2.0\r\n")
        }
        Version::V1 => format!("GET /{mount} HTTP/1.0\r\nHost: {host}:{port}\r\n"),
    };
    r.push_str(&format!("User-Agent: NTRIP {agent}\r\n"));
    if !user.is_empty() {
        let auth = base64(format!("{user}:{pass}").as_bytes());
        r.push_str(&format!("Authorization: Basic {auth}\r\n"));
    }
    r.push_str("Connection: close\r\n\r\n");
    r
}

/// What the caster said.
#[derive(Debug, Clone, PartialEq)]
pub enum Reply {
    /// Streaming corrections. `chunked` for NTRIP 2.0 chunked transfer.
    Stream { chunked: bool },
    /// The caster sent its sourcetable: the mountpoint doesn't exist (or none was asked for).
    Sourcetable,
    /// 401: wrong user name or password, or no access to this mountpoint.
    Unauthorized,
    /// 404 or similar: no such mountpoint.
    NotFound,
    /// Any other answer, with its status line.
    Other(String),
}

/// Read the reply header. Returns the reply and any bytes that came after
/// it (the start of the stream). `buf` holds what has been read so far.
pub fn parse_reply(buf: &[u8]) -> Option<(Reply, usize)> {
    let line_end = buf.windows(2).position(|w| w == b"\r\n")?;
    let status = String::from_utf8_lossy(&buf[..line_end]).trim().to_string();
    if status.starts_with("ICY 200") {
        // NTRIP 1.0: data follows the status line (some casters add a blank
        // line or headers, which the RTCM framer skips).
        return Some((Reply::Stream { chunked: false }, line_end + 2));
    }
    if status.starts_with("SOURCETABLE") {
        return Some((Reply::Sourcetable, line_end + 2));
    }
    // NTRIP 1.0 casters refuse with a bare line ("ERROR - Bad Password",
    // "ERROR - Bad Mountpoint") and close, with no HTTP header to wait for.
    // Treated as a plain close, a wrong password was retried after 1 s,
    // 2 s, 5 s… and casters such as RTK2go ban clients that do that.
    if status.starts_with("ERROR") {
        let lower = status.to_ascii_lowercase();
        let reply = if lower.contains("password") || lower.contains("unauthori") {
            Reply::Unauthorized
        } else if lower.contains("mount") {
            Reply::NotFound
        } else {
            Reply::Other(status)
        };
        return Some((reply, line_end + 2));
    }
    // HTTP: wait for the whole header.
    let end = buf.windows(4).position(|w| w == b"\r\n\r\n")? + 4;
    let head = String::from_utf8_lossy(&buf[..end]).to_ascii_lowercase();
    let code: u16 = status
        .split_whitespace()
        .nth(1)
        .and_then(|c| c.parse().ok())
        .unwrap_or(0);
    let reply = match code {
        200 if head.contains("gnss/sourcetable") => Reply::Sourcetable,
        200 => Reply::Stream {
            chunked: is_chunked(&head),
        },
        401 | 403 => Reply::Unauthorized,
        404 => Reply::NotFound,
        _ => Reply::Other(status),
    };
    Some((reply, end))
}

/// The header says `Transfer-Encoding: chunked` (any case, any spacing
/// after the colon, possibly in a list such as `gzip, chunked`).
fn is_chunked(head: &str) -> bool {
    head.lines().any(|l| {
        l.split_once(':').is_some_and(|(name, value)| {
            name.trim().eq_ignore_ascii_case("transfer-encoding")
                && value
                    .split(',')
                    .any(|v| v.trim().eq_ignore_ascii_case("chunked"))
        })
    })
}

/// Decodes HTTP chunked transfer encoding as bytes arrive.
#[derive(Default)]
pub struct Dechunker {
    /// Bytes left in the current chunk; `None` while reading a size line.
    left: Option<usize>,
    line: Vec<u8>,
    /// Bytes to skip (the CRLF after a chunk).
    crlf: usize,
    pub done: bool,
}

impl Dechunker {
    pub fn push(&mut self, mut data: &[u8], out: &mut Vec<u8>) {
        while !data.is_empty() && !self.done {
            if self.crlf > 0 {
                let n = self.crlf.min(data.len());
                self.crlf -= n;
                data = &data[n..];
                continue;
            }
            match self.left {
                Some(left) => {
                    let n = left.min(data.len());
                    out.extend_from_slice(&data[..n]);
                    data = &data[n..];
                    if left == n {
                        self.left = None;
                        self.crlf = 2;
                    } else {
                        self.left = Some(left - n);
                    }
                }
                None => {
                    let b = data[0];
                    data = &data[1..];
                    if b == b'\n' {
                        let line = String::from_utf8_lossy(&self.line);
                        let size = line.trim().split(';').next().unwrap_or("");
                        let size = usize::from_str_radix(size.trim(), 16).unwrap_or(0);
                        self.line.clear();
                        if size == 0 {
                            self.done = true;
                        } else {
                            self.left = Some(size);
                        }
                    } else if self.line.len() < 64 {
                        self.line.push(b);
                    }
                }
            }
        }
    }
}

/// One `STR` line of a sourcetable.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Mountpoint {
    pub name: String,
    /// Where it is (city or site name).
    pub identifier: String,
    /// e.g. "RTCM 3.2".
    pub format: String,
    /// Messages and rates, e.g. "1005(10),1074(1),1084(1)".
    pub details: String,
    /// e.g. "GPS+GLO+GAL+BDS".
    pub nav_system: String,
    pub network: String,
    pub country: String,
    pub lat: f64,
    pub lon: f64,
    /// The mountpoint wants the rover's position (NMEA GGA).
    pub nmea: bool,
    /// A network solution (VRS) rather than a single base.
    pub network_solution: bool,
    /// "N" none, "B" basic, "D" digest.
    pub auth: String,
    pub fee: bool,
    /// Bits per second, when the caster says.
    pub bitrate: u32,
}

/// The `STR` lines of a sourcetable. Other lines (CAS, NET) are skipped.
pub fn parse_sourcetable(text: &str) -> Vec<Mountpoint> {
    text.lines()
        .filter_map(|l| {
            let f: Vec<&str> = l.trim().split(';').collect();
            if f.first() != Some(&"STR") || f.len() < 11 {
                return None;
            }
            let g = |i: usize| f.get(i).map(|s| s.trim()).unwrap_or("").to_string();
            let num = |i: usize| {
                f.get(i)
                    .and_then(|s| s.trim().parse::<f64>().ok())
                    .unwrap_or(0.0)
            };
            Some(Mountpoint {
                name: g(1),
                identifier: g(2),
                format: g(3),
                details: g(4),
                nav_system: g(6),
                network: g(7),
                country: g(8),
                lat: num(9),
                lon: num(10),
                nmea: g(11) == "1",
                network_solution: g(12) == "1",
                auth: g(15),
                fee: g(16) == "Y",
                bitrate: num(17) as u32,
            })
        })
        .filter(|m| !m.name.is_empty())
        .collect()
}

/// Open a TCP connection with a timeout on every address the host has.
pub(crate) fn connect(host: &str, port: u16, timeout: Duration) -> std::io::Result<TcpStream> {
    let mut last = std::io::Error::new(std::io::ErrorKind::NotFound, "no address");
    for addr in (host, port).to_socket_addrs()? {
        match TcpStream::connect_timeout(&addr, timeout) {
            Ok(s) => return Ok(s),
            Err(e) => last = e,
        }
    }
    Err(last)
}

/// Why fetching a sourcetable failed.
#[derive(Debug, Clone, PartialEq, Serialize, thiserror::Error)]
#[serde(tag = "code", content = "detail", rename_all = "camelCase")]
pub enum TableError {
    #[error("could not reach the caster: {0}")]
    Connect(String),
    #[error("the caster refused the user name or password")]
    Unauthorized,
    #[error("the caster sent no sourcetable: {0}")]
    Bad(String),
}

/// Ask a caster for its mountpoints.
pub fn fetch_sourcetable(
    host: &str,
    port: u16,
    user: &str,
    pass: &str,
    version: Version,
    agent: &str,
) -> Result<Vec<Mountpoint>, TableError> {
    let timeout = Duration::from_secs(10);
    let mut s = connect(host, port, timeout).map_err(|e| TableError::Connect(e.to_string()))?;
    s.set_read_timeout(Some(Duration::from_secs(2))).ok();
    s.write_all(request(host, port, "", user, pass, version, agent).as_bytes())
        .map_err(|e| TableError::Connect(e.to_string()))?;
    let start = Instant::now();
    let mut buf = Vec::new();
    let mut chunk = [0u8; 8192];
    // Read until ENDSOURCETABLE, the end of the stream, or 10 s (tables can be large).
    while start.elapsed() < timeout && buf.len() < 8 << 20 {
        match s.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => {
                buf.extend_from_slice(&chunk[..n]);
                if buf.windows(14).any(|w| w == b"ENDSOURCETABLE") {
                    break;
                }
            }
            Err(e)
                if matches!(
                    e.kind(),
                    std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
                ) => {}
            Err(e) => return Err(TableError::Connect(e.to_string())),
        }
    }
    let (reply, at) = parse_reply(&buf).ok_or_else(|| TableError::Bad("no reply".into()))?;
    // NTRIP 2.0 casters may send the sourcetable itself chunked (HTTP/1.1):
    // without decoding, the size lines cut the STR lines and most mountpoints
    // were lost.
    let header_chunked = is_chunked(&String::from_utf8_lossy(&buf[..at]));
    let body = match reply {
        Reply::Sourcetable if !header_chunked => buf[at..].to_vec(),
        Reply::Stream { chunked: false } => buf[at..].to_vec(),
        Reply::Sourcetable | Reply::Stream { chunked: true } => {
            let mut d = Dechunker::default();
            let mut out = Vec::new();
            d.push(&buf[at..], &mut out);
            out
        }
        Reply::Unauthorized => return Err(TableError::Unauthorized),
        Reply::NotFound => return Err(TableError::Bad("404".into())),
        Reply::Other(s) => return Err(TableError::Bad(s)),
    };
    let table = parse_sourcetable(&String::from_utf8_lossy(&body));
    if table.is_empty() && !String::from_utf8_lossy(&body).contains("ENDSOURCETABLE") {
        return Err(TableError::Bad("empty".into()));
    }
    Ok(table)
}

/// An NMEA GGA sentence for a position, with its checksum and CRLF.
/// `utc_s` is seconds since midnight UTC.
pub fn gga(lat: f64, lon: f64, alt_msl: f32, sats: u8, utc_s: f64) -> String {
    // Round to the hundredths that are printed first, then split: rounding
    // only the seconds turned 59.996 into "60.00" (e.g. 005960.00), which
    // casters reject.
    let cs = ((utc_s.rem_euclid(86_400.0) * 100.0).round() as u64) % 8_640_000;
    let h = cs / 360_000;
    let m = (cs / 6_000) % 60;
    let s = (cs % 6_000) as f64 / 100.0;
    let dm = |v: f64, width: usize| {
        let a = v.abs();
        let d = a.trunc();
        let mins = (a - d) * 60.0;
        // Round the minutes first so 59.99999 doesn't print as 60.
        let mins = (mins * 1e5).round() / 1e5;
        let (d, mins) = if mins >= 60.0 {
            (d + 1.0, 0.0)
        } else {
            (d, mins)
        };
        format!("{:0width$}{:08.5}", d as u32, mins, width = width)
    };
    let body = format!(
        "GPGGA,{h:02}{m:02}{s:05.2},{},{},{},{},1,{:02},1.0,{:.1},M,0.0,M,,",
        dm(lat, 2),
        if lat < 0.0 { 'S' } else { 'N' },
        dm(lon, 3),
        if lon < 0.0 { 'W' } else { 'E' },
        sats.min(99),
        alt_msl
    );
    let sum = body.bytes().fold(0u8, |a, b| a ^ b);
    format!("${body}*{sum:02X}\r\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base64_matches_rfc() {
        assert_eq!(base64(b""), "");
        assert_eq!(base64(b"f"), "Zg==");
        assert_eq!(base64(b"fo"), "Zm8=");
        assert_eq!(base64(b"foo"), "Zm9v");
        assert_eq!(base64(b"user:pa55"), "dXNlcjpwYTU1");
    }

    #[test]
    fn request_has_auth_and_version() {
        let r = request(
            "caster.example",
            2101,
            "/MOUNT1",
            "u",
            "p",
            Version::V2,
            "MavCraft/0.1",
        );
        assert!(r.starts_with("GET /MOUNT1 HTTP/1.1\r\n"));
        assert!(r.contains("Ntrip-Version: Ntrip/2.0\r\n"));
        assert!(r.contains("Authorization: Basic dTpw\r\n"));
        assert!(r.contains("User-Agent: NTRIP MavCraft/0.1\r\n"));
        assert!(r.ends_with("\r\n\r\n"));
        let r = request("c", 2101, "M", "", "", Version::V1, "x");
        assert!(r.starts_with("GET /M HTTP/1.0\r\n"));
        assert!(!r.contains("Authorization"));
    }

    #[test]
    fn replies() {
        assert_eq!(
            parse_reply(b"ICY 200 OK\r\n\xD3"),
            Some((Reply::Stream { chunked: false }, 12))
        );
        let h =
            b"HTTP/1.1 200 OK\r\nNtrip-Version: Ntrip/2.0\r\nTransfer-Encoding: chunked\r\n\r\nX";
        assert_eq!(
            parse_reply(h),
            Some((Reply::Stream { chunked: true }, h.len() - 1))
        );
        assert_eq!(
            parse_reply(b"HTTP/1.1 401 Unauthorized\r\n\r\n").unwrap().0,
            Reply::Unauthorized
        );
        assert_eq!(
            parse_reply(b"HTTP/1.1 404 Not Found\r\n\r\n").unwrap().0,
            Reply::NotFound
        );
        assert_eq!(
            parse_reply(b"SOURCETABLE 200 OK\r\nSTR;").unwrap().0,
            Reply::Sourcetable
        );
        assert_eq!(
            parse_reply(b"HTTP/1.1 200 OK\r\nContent-Type: gnss/sourcetable\r\n\r\n")
                .unwrap()
                .0,
            Reply::Sourcetable
        );
        // Not all there yet.
        assert_eq!(parse_reply(b"HTTP/1.1 200 OK\r\nContent"), None);
    }

    #[test]
    fn dechunks_across_any_split() {
        let wire = b"5\r\nhello\r\n3;ext=1\r\n abc\r\n0\r\n\r\n";
        for cut in 0..wire.len() {
            let mut d = Dechunker::default();
            let mut out = Vec::new();
            d.push(&wire[..cut], &mut out);
            d.push(&wire[cut..], &mut out);
            assert_eq!(out, b"hello ab", "cut {cut}");
            assert!(d.done);
        }
    }

    #[test]
    fn chunked_header_spacing() {
        assert!(is_chunked(
            "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n"
        ));
        assert!(is_chunked(
            "HTTP/1.1 200 OK\r\ntransfer-encoding:chunked\r\n"
        ));
        assert!(is_chunked(
            "HTTP/1.1 200 OK\r\nTransfer-Encoding: \t chunked \r\n"
        ));
        assert!(is_chunked(
            "HTTP/1.1 200 OK\r\nTransfer-Encoding: gzip, chunked\r\n"
        ));
        assert!(!is_chunked("HTTP/1.1 200 OK\r\nContent-Length: 10\r\n"));
        let (r, _) = parse_reply(b"HTTP/1.1 200 OK\r\nTransfer-Encoding:chunked\r\n\r\n").unwrap();
        assert_eq!(r, Reply::Stream { chunked: true });
    }

    #[test]
    fn chunked_sourcetable_keeps_every_mountpoint() {
        use std::io::{BufRead, BufReader};
        let table: String = (0..300)
            .map(|i| format!("STR;PAD{i:04};Site {i};RTCM 3.2;1074(1);2;GPS;NET;NOR;{:.2};10.00;0;0;sNTRIP;none;B;N;9600;\r\n", 50.0 + i as f64 / 100.0))
            .collect::<String>()
            + "ENDSOURCETABLE\r\n";
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = std::thread::spawn(move || {
            let (mut c, _) = listener.accept().unwrap();
            let mut r = BufReader::new(c.try_clone().unwrap());
            let mut line = String::new();
            while r.read_line(&mut line).unwrap() > 2 {
                line.clear();
            }
            let mut out = b"HTTP/1.1 200 OK\r\nNtrip-Version: Ntrip/2.0\r\nContent-Type: gnss/sourcetable\r\nTransfer-Encoding:chunked\r\n\r\n".to_vec();
            for part in table.as_bytes().chunks(97) {
                out.extend_from_slice(format!("{:x}\r\n", part.len()).as_bytes());
                out.extend_from_slice(part);
                out.extend_from_slice(b"\r\n");
            }
            out.extend_from_slice(b"0\r\n\r\n");
            c.write_all(&out).unwrap();
        });
        let t = fetch_sourcetable("127.0.0.1", port, "", "", Version::V2, "test").unwrap();
        server.join().unwrap();
        assert_eq!(t.len(), 300);
        assert_eq!(t[299].name, "PAD0299");
        assert_eq!(t[299].bitrate, 9600);
    }

    #[test]
    fn sourcetable_lines() {
        let t = "SOURCETABLE 200 OK\r\nCAS;rtk2go.com;2101;x\r\nSTR;OSLO1;Oslo;RTCM 3.2;1005(10),1077(1);2;GPS+GLO;SNIP;NOR;59.91;10.75;1;0;sNTRIP;none;B;N;4800;\r\nSTR;VRS;Net;RTCM 3.3;;2;GPS;NET;NOR;60.0;11.0;1;1;x;none;B;Y;0\r\nENDSOURCETABLE\r\n";
        let m = parse_sourcetable(t);
        assert_eq!(m.len(), 2);
        assert_eq!(m[0].name, "OSLO1");
        assert_eq!(m[0].format, "RTCM 3.2");
        assert_eq!(m[0].nav_system, "GPS+GLO");
        assert!((m[0].lat - 59.91).abs() < 1e-9);
        assert!(m[0].nmea && !m[0].network_solution && !m[0].fee);
        assert_eq!(m[0].bitrate, 4800);
        assert!(m[1].network_solution && m[1].fee);
    }

    #[test]
    fn ntrip1_error_lines() {
        let (r, _) = parse_reply(b"ERROR - Bad Password\r\n").unwrap();
        assert_eq!(r, Reply::Unauthorized);
        let (r, _) = parse_reply(b"ERROR - Bad Mountpoint\r\n").unwrap();
        assert_eq!(r, Reply::NotFound);
        let (r, _) = parse_reply(b"ERROR - Too many connections\r\n").unwrap();
        assert_eq!(r, Reply::Other("ERROR - Too many connections".into()));
    }

    #[test]
    fn gga_time_never_shows_60_seconds() {
        let g = gga(59.9, 10.7, 100.0, 12, 3599.996);
        assert!(g.starts_with("$GPGGA,010000.00,"), "{g}");
        let g = gga(59.9, 10.7, 100.0, 12, 86_399.999);
        assert!(g.starts_with("$GPGGA,000000.00,"), "{g}");
        let g = gga(59.9, 10.7, 100.0, 12, 45_296.12);
        assert!(g.starts_with("$GPGGA,123456.12,"), "{g}");
    }

    #[test]
    fn gga_sentence() {
        let g = gga(59.5, -10.25, 123.4, 14, 3600.0 * 12.0 + 61.5);
        assert!(g.starts_with("$GPGGA,120101.50,5930.00000,N,01015.00000,W,1,14,1.0,123.4,M,"));
        assert!(g.ends_with("\r\n"));
        let (body, sum) = g[1..g.len() - 2].split_once('*').unwrap();
        let want = body.bytes().fold(0u8, |a, b| a ^ b);
        assert_eq!(u8::from_str_radix(sum, 16).unwrap(), want);
        // Minutes never round up to 60.
        assert!(gga(10.9999999999, 0.0, 0.0, 0, 0.0).contains(",1100.00000,N,"));
    }
}
