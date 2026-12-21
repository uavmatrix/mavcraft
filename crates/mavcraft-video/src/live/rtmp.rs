//! RTMP and RTMPS publishing (Adobe's RTMP 1.0 specification, and Enhanced
//! RTMP for H.265). The picture goes out as it was encoded, with a silent
//! AAC track beside it: YouTube and others expect sound in a stream.

use std::collections::HashMap;
use std::io;
use std::sync::Arc;
use std::time::Duration;

use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::sync::{mpsc, watch};

use super::{resolve, stopped, Clock, Feed, LiveError, LiveOptions, Progress};
use crate::out::Track;

/// For connecting, the TLS handshake and each answer from the server.
const ANSWER: Duration = Duration::from_secs(8);
/// A connection that takes nothing for this long is dead.
const STALLED: Duration = Duration::from_secs(10);
/// Bytes the system may hold for sending. Small enough that a slow
/// connection shows up as a growing queue here, not as minutes of delay.
const SEND_BUFFER: usize = 384 * 1024;
/// Our chunk size.
const CHUNK: usize = 4096;

/// AAC-LC, 44.1 kHz, stereo.
const AAC_CONFIG: [u8; 2] = [0x12, 0x10];
/// One silent AAC frame.
const AAC_SILENCE: [u8; 6] = [0x21, 0x10, 0x04, 0x60, 0x8c, 0x1c];
const AAC_RATE: i64 = 44_100;
const AAC_SAMPLES: i64 = 1024;

pub struct Target {
    tls: bool,
    host: String,
    port: u16,
    app: String,
    tc_url: String,
    key: String,
    extra_roots: Vec<Vec<u8>>,
}

impl Target {
    pub fn new(u: &url::Url, o: &LiveOptions) -> Result<Self, LiveError> {
        let host = u
            .host_str()
            .filter(|h| !h.is_empty())
            .ok_or_else(|| LiveError::new("badUrl"))?;
        if !u.username().is_empty() || u.password().is_some() {
            return Err(LiveError::with("badUrl", "user:password@"));
        }
        let tls = u.scheme() == "rtmps";
        let port = u.port().unwrap_or(if tls { 443 } else { 1935 });
        let mut app = u.path().trim_matches('/').to_string();
        let mut key = o.key.trim().trim_start_matches('/').to_string();
        let query = u.query().map(|q| format!("?{q}")).unwrap_or_default();
        if key.is_empty() {
            // A whole address with the key as its last part.
            let (a, k) = app
                .rsplit_once('/')
                .filter(|(a, k)| !a.is_empty() && !k.is_empty())
                .ok_or_else(|| LiveError::new("noKey"))?;
            key = format!("{k}{query}");
            app = a.to_string();
        } else {
            app += &query;
        }
        if key.chars().any(|c| c.is_whitespace() || c.is_control()) {
            return Err(LiveError::new("badKey"));
        }
        let at = match u.port() {
            Some(p) => format!("{host}:{p}"),
            None => host.to_string(),
        };
        Ok(Self {
            tls,
            host: host.to_string(),
            port,
            tc_url: format!("{}://{at}/{app}", u.scheme()),
            app,
            key,
            extra_roots: o.extra_roots.clone(),
        })
    }
}

fn unreachable(e: io::Error) -> LiveError {
    LiveError::with("unreachable", e)
}

pub async fn publish(
    t: &Target,
    track: &Track,
    feed: &Feed,
    p: &mut Progress,
    stop: &mut watch::Receiver<bool>,
) -> Result<(), LiveError> {
    let mut s = tokio::select! {
        s = connect(t) => s?,
        _ = stopped(stop) => return Ok(()),
    };
    if t.tls {
        let s = tokio::select! {
            s = tls(t, s) => s?,
            _ = stopped(stop) => return Ok(()),
        };
        session(s, t, track, feed, p, stop).await
    } else {
        session(&mut s, t, track, feed, p, stop).await
    }
}

async fn connect(t: &Target) -> Result<TcpStream, LiveError> {
    let mut last = LiveError::new("unreachable");
    for a in resolve(&t.host, t.port).await? {
        match tokio::time::timeout(ANSWER, TcpStream::connect(a)).await {
            Ok(Ok(s)) => {
                let _ = s.set_nodelay(true);
                let _ = socket2::SockRef::from(&s).set_send_buffer_size(SEND_BUFFER);
                return Ok(s);
            }
            Ok(Err(e)) => last = unreachable(e),
            Err(_) => last = LiveError::new("timeout"),
        }
    }
    Err(last)
}

async fn tls(
    t: &Target,
    s: TcpStream,
) -> Result<tokio_rustls::client::TlsStream<TcpStream>, LiveError> {
    use tokio_rustls::rustls::{self, pki_types};
    // Mozilla's roots, plus the system's for a server with its own authority.
    let mut roots = rustls::RootCertStore::empty();
    roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    if let Ok(r) = tokio::task::spawn_blocking(rustls_native_certs::load_native_certs).await {
        roots.add_parsable_certificates(r.certs);
    }
    roots.add_parsable_certificates(
        t.extra_roots
            .iter()
            .map(|d| pki_types::CertificateDer::from(d.clone())),
    );
    let bad = |e: &dyn std::fmt::Display| LiveError::with("tls", e);
    let cfg = rustls::ClientConfig::builder_with_provider(Arc::new(
        rustls::crypto::aws_lc_rs::default_provider(),
    ))
    .with_safe_default_protocol_versions()
    .map_err(|e| bad(&e))?
    .with_root_certificates(roots)
    .with_no_client_auth();
    let host = t.host.trim_start_matches('[').trim_end_matches(']');
    let name = pki_types::ServerName::try_from(host.to_string()).map_err(|e| bad(&e))?;
    let c = tokio_rustls::TlsConnector::from(Arc::new(cfg));
    match tokio::time::timeout(ANSWER, c.connect(name, s)).await {
        Ok(Ok(s)) => Ok(s),
        // Only what the server presented is the user's to fix; a connection
        // cut during the handshake is a network problem.
        Ok(Err(e)) if e.get_ref().is_some_and(|x| x.is::<rustls::Error>()) => Err(bad(&e)),
        Ok(Err(e)) => Err(unreachable(e)),
        Err(_) => Err(LiveError::new("timeout")),
    }
}

/// What the reading half passes on.
#[derive(Debug)]
enum From {
    Command(String, f64, Vec<Amf>),
    Ping([u8; 4]),
    /// Tell the server how much arrived.
    Ack(u32),
    End,
}

async fn session<S>(
    s: S,
    t: &Target,
    track: &Track,
    feed: &Feed,
    p: &mut Progress,
    stop: &mut watch::Receiver<bool>,
) -> Result<(), LiveError>
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    let (mut rd, mut wr) = tokio::io::split(s);
    let (tx, mut rx) = mpsc::channel(16);
    // Reading runs beside sending in this same task, so a stop or an error
    // ends both.
    tokio::select! {
        r = async {
            tokio::time::timeout(ANSWER, handshake(&mut rd, &mut wr))
                .await
                .map_err(|_| LiveError::new("notRtmp"))??;
            let reading = async {
                let _ = read_messages(&mut rd, &tx).await;
                // The connection ended. A refusal can still be waiting in the
                // channel: `talk` reads it first, then `End`.
                let _ = tx.send(From::End).await;
                std::future::pending::<Result<(), LiveError>>().await
            };
            tokio::select! {
                r = reading => r,
                r = talk(&mut wr, &mut rx, t, track, feed, p) => r,
            }
        } => return r,
        _ = stopped(stop) => {}
    }
    // Say goodbye, so the server ends the broadcast now and not after a timeout.
    let bye = async {
        let mut b = Vec::new();
        command(
            &mut b,
            "FCUnpublish",
            0.0,
            &[Amf::Null, Amf::Str(t.key.clone())],
        );
        command(&mut b, "deleteStream", 0.0, &[Amf::Null, Amf::Num(1.0)]);
        let _ = wr.write_all(&b).await;
        let _ = wr.flush().await;
        let _ = wr.shutdown().await;
    };
    let _ = tokio::time::timeout(Duration::from_secs(1), bye).await;
    Ok(())
}

async fn handshake<R, W>(rd: &mut R, wr: &mut W) -> Result<(), LiveError>
where
    R: AsyncRead + Unpin,
    W: AsyncWrite + Unpin,
{
    let cut = |e: io::Error| match e.kind() {
        io::ErrorKind::UnexpectedEof => LiveError::new("notRtmp"),
        _ => unreachable(e),
    };
    let mut c = vec![0u8; 1537];
    c[0] = 3;
    let _ = aws_lc_rs::rand::SecureRandom::fill(&aws_lc_rs::rand::SystemRandom::new(), &mut c[9..]);
    wr.write_all(&c).await.map_err(cut)?;
    wr.flush().await.map_err(cut)?;
    let mut s = vec![0u8; 1537];
    rd.read_exact(&mut s).await.map_err(cut)?;
    if s[0] != 3 {
        return Err(LiveError::new("notRtmp"));
    }
    wr.write_all(&s[1..]).await.map_err(cut)?;
    wr.flush().await.map_err(cut)?;
    rd.read_exact(&mut s[1..]).await.map_err(cut)?;
    Ok(())
}

/// Send with a deadline on progress, not on the whole buffer.
async fn send<W: AsyncWrite + Unpin>(wr: &mut W, b: &[u8]) -> Result<(), LiveError> {
    let gone = |_| LiveError::new("closed");
    for part in b.chunks(16 * 1024) {
        tokio::time::timeout(STALLED, wr.write_all(part))
            .await
            .map_err(|_| LiveError::new("stalled"))?
            .map_err(gone)?;
    }
    tokio::time::timeout(STALLED, wr.flush())
        .await
        .map_err(|_| LiveError::new("stalled"))?
        .map_err(gone)
}

/// Answer what needs an answer; pass on what doesn't.
async fn housekeeping<W: AsyncWrite + Unpin>(
    wr: &mut W,
    m: From,
) -> Result<Option<From>, LiveError> {
    match m {
        From::Ping(at) => {
            let mut b = Vec::new();
            let mut body = vec![0, 7];
            body.extend_from_slice(&at);
            chunks(&mut b, 2, 4, 0, 0, &body);
            send(wr, &b).await?;
            Ok(None)
        }
        From::Ack(n) => {
            let mut b = Vec::new();
            chunks(&mut b, 2, 3, 0, 0, &n.to_be_bytes());
            send(wr, &b).await?;
            Ok(None)
        }
        m => Ok(Some(m)),
    }
}

/// Wait for the server's answer to command `id` (`_result`), or for the
/// `onStatus` that publishing started when `id` is `None`.
async fn answer<W: AsyncWrite + Unpin>(
    wr: &mut W,
    rx: &mut mpsc::Receiver<From>,
    id: Option<f64>,
    refused: &'static str,
) -> Result<Vec<Amf>, LiveError> {
    let wait = async {
        loop {
            let m = rx.recv().await.unwrap_or(From::End);
            match housekeeping(wr, m).await? {
                Some(From::Command(name, tid, args)) => {
                    if let Some(e) = refusal(&name, &args, refused) {
                        // Only an answer to this command, or a status, is about it:
                        // servers may not know releaseStream or FCPublish.
                        if name == "onStatus" || id == Some(tid) {
                            return Err(e);
                        }
                    }
                    if id.is_some_and(|i| name == "_result" && i == tid) {
                        return Ok(args);
                    }
                    if id.is_none() && status_code(&args) == Some("NetStream.Publish.Start") {
                        return Ok(args);
                    }
                }
                Some(From::End) => return Err(LiveError::new("closed")),
                _ => {}
            }
        }
    };
    tokio::time::timeout(ANSWER, wait)
        .await
        .map_err(|_| LiveError::new("timeout"))?
}

fn info<'a>(args: &'a [Amf], field: &str) -> Option<&'a str> {
    args.iter().find_map(|a| match a {
        Amf::Obj(o) => o.iter().find_map(|(k, v)| match v {
            Amf::Str(s) if k == field => Some(s.as_str()),
            _ => None,
        }),
        _ => None,
    })
}

fn status_code(args: &[Amf]) -> Option<&str> {
    info(args, "code")
}

fn refusal(name: &str, args: &[Amf], code: &'static str) -> Option<LiveError> {
    let error = name == "_error" || info(args, "level") == Some("error");
    // Some servers tell a refused publish with a plain status.
    let status = status_code(args).unwrap_or("");
    let ended = matches!(
        status,
        "NetStream.Unpublish.Success"
            | "NetConnection.Connect.Closed"
            | "NetConnection.Connect.Rejected"
    ) || status.starts_with("NetStream.Publish.")
        && status != "NetStream.Publish.Start";
    if !error && !ended {
        return None;
    }
    let words = info(args, "description")
        .filter(|d| !d.trim().is_empty())
        .unwrap_or(status);
    Some(LiveError::with(code, words))
}

/// The server hung up: say what it told before that, if anything.
async fn last_words(rx: &mut mpsc::Receiver<From>, e: LiveError) -> LiveError {
    let look = async {
        while let Some(m) = rx.recv().await {
            match m {
                From::Command(name, _, args) => {
                    if let Some(r) = refusal(&name, &args, "key") {
                        return Some(r);
                    }
                }
                From::End => return None,
                _ => {}
            }
        }
        None
    };
    match tokio::time::timeout(Duration::from_millis(300), look).await {
        Ok(Some(r)) => r,
        _ => e,
    }
}

async fn talk<W: AsyncWrite + Unpin>(
    wr: &mut W,
    rx: &mut mpsc::Receiver<From>,
    t: &Target,
    track: &Track,
    feed: &Feed,
    p: &mut Progress,
) -> Result<(), LiveError> {
    let str = |s: &str| Amf::Str(s.to_string());
    let mut b = Vec::new();
    chunks(&mut b, 2, 1, 0, 0, &(CHUNK as u32).to_be_bytes());
    let mut args = vec![
        ("app".to_string(), str(&t.app)),
        ("type".into(), str("nonprivate")),
        ("flashVer".into(), str("FMLE/3.0 (compatible; mavcraft)")),
        ("tcUrl".into(), str(&t.tc_url)),
    ];
    if track.hevc {
        args.push(("fourCcList".into(), Amf::List(vec![str("hvc1")])));
    }
    command(&mut b, "connect", 1.0, &[Amf::Obj(args)]);
    send(wr, &b).await?;
    answer(wr, rx, Some(1.0), "refused").await?;

    b.clear();
    command(&mut b, "releaseStream", 2.0, &[Amf::Null, str(&t.key)]);
    command(&mut b, "FCPublish", 3.0, &[Amf::Null, str(&t.key)]);
    command(&mut b, "createStream", 4.0, &[Amf::Null]);
    send(wr, &b).await?;
    let made = answer(wr, rx, Some(4.0), "key").await?;
    let sid = made
        .iter()
        .rev()
        .find_map(|a| match a {
            Amf::Num(n) => Some(*n as u32),
            _ => None,
        })
        .unwrap_or(1);

    b.clear();
    let mut body = Vec::new();
    for v in [
        str("publish"),
        Amf::Num(5.0),
        Amf::Null,
        str(&t.key),
        str("live"),
    ] {
        v.write(&mut body);
    }
    chunks(&mut b, 4, 20, 0, sid, &body);
    send(wr, &b).await?;
    if let Err(e) = answer(wr, rx, None, "key").await {
        // Servers that check keys often just hang up on a wrong one.
        return Err(if e.code == "closed" {
            LiveError::new("key")
        } else {
            e
        });
    }

    feed.reading();
    let mut m = Flv::new(sid);
    loop {
        let item = tokio::select! {
            biased;
            msg = rx.recv() => {
                match housekeeping(wr, msg.unwrap_or(From::End)).await? {
                    Some(From::Command(name, _, args)) => {
                        if let Some(e) = refusal(&name, &args, "key") {
                            return Err(e);
                        }
                    }
                    Some(From::End) => return Err(LiveError::new("closed")),
                    _ => {}
                }
                continue;
            }
            i = feed.next() => i,
        };
        b.clear();
        m.item(&mut b, &item);
        if let Err(e) = send(wr, &b).await {
            return Err(last_words(rx, e).await);
        }
        p.sent(b.len());
    }
}

/// Frames as FLV tags in RTMP messages, with silence beside them.
struct Flv {
    sid: u32,
    clock: Clock,
    track: Option<Arc<Track>>,
    last_ms: i64,
    /// Silent audio frames sent.
    audio: i64,
}

impl Flv {
    fn new(sid: u32) -> Self {
        Self {
            sid,
            clock: Clock::new(),
            track: None,
            last_ms: -1,
            audio: 0,
        }
    }

    fn item(&mut self, out: &mut Vec<u8>, i: &super::Item) {
        let ms = self.clock.at(i.ts_us) / 1000;
        // Sending order never goes back in time; a frame shown out of order
        // carries the difference.
        let dts = if self.last_ms < 0 {
            ms
        } else {
            ms.max(self.last_ms + 1)
        };
        self.last_ms = dts;
        let ts = dts as u32;
        if self.track.as_deref() != Some(&*i.track) {
            if self.track.is_none() {
                self.metadata(out, &i.track);
                chunks(
                    out,
                    5,
                    8,
                    ts,
                    self.sid,
                    &[&[0xaf, 0], &AAC_CONFIG[..]].concat(),
                );
            }
            let head: &[u8] = if i.track.hevc {
                b"\x90hvc1"
            } else {
                &[0x17, 0, 0, 0, 0]
            };
            chunks(out, 6, 9, ts, self.sid, &[head, &i.track.config].concat());
            self.track = Some(i.track.clone());
        }
        let ct = ((ms - dts) as i32).to_be_bytes();
        let kind = if i.key { 1u8 } else { 2 };
        let mut body = Vec::with_capacity(i.data.len() + 8);
        if i.track.hevc {
            body.push(0x80 | (kind << 4) | 1);
            body.extend_from_slice(b"hvc1");
        } else {
            body.extend_from_slice(&[(kind << 4) | 7, 1]);
        }
        body.extend_from_slice(&ct[1..]);
        body.extend_from_slice(&i.data);
        chunks(out, 6, 9, ts, self.sid, &body);
        // Silence up to this picture.
        let silence = [&[0xaf, 1], &AAC_SILENCE[..]].concat();
        // After a long gap start again at the present instead of filling it in.
        self.audio = self
            .audio
            .max((dts - 2_000) * AAC_RATE / AAC_SAMPLES / 1000);
        loop {
            let at = self.audio * AAC_SAMPLES * 1000 / AAC_RATE;
            if at > dts {
                break;
            }
            chunks(out, 5, 8, at as u32, self.sid, &silence);
            self.audio += 1;
        }
    }

    fn metadata(&self, out: &mut Vec<u8>, t: &Track) {
        let hvc1 = u32::from_be_bytes(*b"hvc1") as f64;
        let mut body = Vec::new();
        Amf::Str("@setDataFrame".into()).write(&mut body);
        Amf::Str("onMetaData".into()).write(&mut body);
        Amf::Map(vec![
            ("width".into(), Amf::Num(t.width as f64)),
            ("height".into(), Amf::Num(t.height as f64)),
            (
                "videocodecid".into(),
                Amf::Num(if t.hevc { hvc1 } else { 7.0 }),
            ),
            ("audiocodecid".into(), Amf::Num(10.0)),
            ("audiosamplerate".into(), Amf::Num(AAC_RATE as f64)),
            ("stereo".into(), Amf::Bool(true)),
            ("encoder".into(), Amf::Str("mavcraft".into())),
        ])
        .write(&mut body);
        chunks(out, 4, 18, 0, self.sid, &body);
    }
}

// ----------------------------------------------------------------- chunks

/// One message, cut into chunks.
fn chunks(out: &mut Vec<u8>, csid: u8, kind: u8, ts: u32, stream: u32, body: &[u8]) {
    let long = ts >= 0xff_ffff;
    let short = if long { 0xff_ffff } else { ts };
    out.push(csid);
    out.extend_from_slice(&short.to_be_bytes()[1..]);
    out.extend_from_slice(&(body.len() as u32).to_be_bytes()[1..]);
    out.push(kind);
    out.extend_from_slice(&stream.to_le_bytes());
    for (n, c) in body.chunks(CHUNK).enumerate() {
        if n > 0 {
            out.push(0xc0 | csid);
        }
        // After 4 h 39 min the time no longer fits: it goes in every chunk.
        if long {
            out.extend_from_slice(&ts.to_be_bytes());
        }
        out.extend_from_slice(c);
    }
}

fn command(out: &mut Vec<u8>, name: &str, id: f64, args: &[Amf]) {
    let mut body = Vec::new();
    Amf::Str(name.into()).write(&mut body);
    Amf::Num(id).write(&mut body);
    args.iter().for_each(|a| a.write(&mut body));
    chunks(out, 3, 20, 0, 0, &body);
}

/// Largest message taken from a server; it has nothing big to say.
const MAX_MESSAGE: usize = 256 * 1024;

#[derive(Default, Clone)]
struct Incoming {
    len: usize,
    kind: u8,
    long: bool,
    body: Vec<u8>,
}

/// Read until the connection ends.
async fn read_messages<R: AsyncRead + Unpin>(
    rd: &mut R,
    tx: &mpsc::Sender<From>,
) -> io::Result<()> {
    let bad = |m: &str| io::Error::new(io::ErrorKind::InvalidData, m.to_string());
    let mut chunk = 128usize;
    let mut window = 2_500_000u32;
    let (mut got, mut acked) = (0u32, 0u32);
    let mut streams: HashMap<u32, Incoming> = HashMap::new();
    loop {
        let mut n = 1u32;
        let b0 = rd.read_u8().await?;
        let csid = match b0 & 0x3f {
            0 => {
                n += 1;
                64 + rd.read_u8().await? as u32
            }
            1 => {
                n += 2;
                64 + rd.read_u16_le().await? as u32
            }
            c => c as u32,
        };
        if streams.len() > 64 && !streams.contains_key(&csid) {
            return Err(bad("too many chunk streams"));
        }
        let s = streams.entry(csid).or_default();
        let size = [11usize, 7, 3, 0][(b0 >> 6) as usize];
        let mut h = [0u8; 11];
        rd.read_exact(&mut h[..size]).await?;
        n += size as u32;
        if size >= 3 {
            s.long = h[..3] == [0xff; 3];
        }
        if size >= 7 {
            s.len = u32::from_be_bytes([0, h[3], h[4], h[5]]) as usize;
            s.kind = h[6];
            s.body.clear();
        }
        if s.long {
            rd.read_u32().await?;
            n += 4;
        }
        if s.len > MAX_MESSAGE {
            return Err(bad("message too big"));
        }
        let have = s.body.len();
        let take = (s.len - have).min(chunk);
        s.body.resize(have + take, 0);
        rd.read_exact(&mut s.body[have..]).await?;
        got = got.wrapping_add(n + take as u32);
        if got.wrapping_sub(acked) >= window / 2 {
            acked = got;
            let _ = tx.send(From::Ack(got)).await;
        }
        if s.body.len() < s.len {
            continue;
        }
        let body = std::mem::take(&mut s.body);
        let word = body
            .get(..4)
            .map(|b| u32::from_be_bytes(b.try_into().unwrap()));
        let msg = match (s.kind, word) {
            (1, Some(v)) => {
                chunk = (v as usize & 0x7fff_ffff).clamp(1, 0xff_ffff);
                None
            }
            (5, Some(v)) => {
                window = v.max(1024);
                None
            }
            (4, _) if body.len() >= 6 && body[..2] == [0, 6] => {
                Some(From::Ping(body[2..6].try_into().unwrap()))
            }
            (20, _) => parse_command(&body),
            (17, _) if !body.is_empty() => parse_command(&body[1..]),
            _ => None,
        };
        if let Some(m) = msg {
            if tx.send(m).await.is_err() {
                return Ok(());
            }
        }
    }
}

fn parse_command(mut b: &[u8]) -> Option<From> {
    let Amf::Str(name) = Amf::read(&mut b, 0)? else {
        return None;
    };
    let id = match Amf::read(&mut b, 0) {
        Some(Amf::Num(n)) => n,
        _ => 0.0,
    };
    let mut args = Vec::new();
    while let Some(a) = Amf::read(&mut b, 0) {
        args.push(a);
    }
    Some(From::Command(name, id, args))
}

// ------------------------------------------------------------------- AMF0

#[derive(Debug, Clone, PartialEq)]
enum Amf {
    Num(f64),
    Bool(bool),
    Str(String),
    Obj(Vec<(String, Amf)>),
    /// ECMA array; read back as an object.
    Map(Vec<(String, Amf)>),
    List(Vec<Amf>),
    Null,
}

impl Amf {
    fn write(&self, o: &mut Vec<u8>) {
        let name = |o: &mut Vec<u8>, s: &str| {
            o.extend_from_slice(&(s.len() as u16).to_be_bytes());
            o.extend_from_slice(s.as_bytes());
        };
        let fields = |o: &mut Vec<u8>, f: &[(String, Amf)]| {
            for (k, v) in f {
                name(o, k);
                v.write(o);
            }
            o.extend_from_slice(&[0, 0, 9]);
        };
        match self {
            Amf::Num(n) => {
                o.push(0);
                o.extend_from_slice(&n.to_be_bytes());
            }
            Amf::Bool(b) => o.extend_from_slice(&[1, *b as u8]),
            Amf::Str(s) if s.len() > 0xffff => {
                o.push(12);
                o.extend_from_slice(&(s.len() as u32).to_be_bytes());
                o.extend_from_slice(s.as_bytes());
            }
            Amf::Str(s) => {
                o.push(2);
                name(o, s);
            }
            Amf::Obj(f) => {
                o.push(3);
                fields(o, f);
            }
            Amf::Map(f) => {
                o.push(8);
                o.extend_from_slice(&(f.len() as u32).to_be_bytes());
                fields(o, f);
            }
            Amf::List(v) => {
                o.push(10);
                o.extend_from_slice(&(v.len() as u32).to_be_bytes());
                v.iter().for_each(|x| x.write(o));
            }
            Amf::Null => o.push(5),
        }
    }

    fn read(b: &mut &[u8], depth: u8) -> Option<Amf> {
        fn take<'a>(b: &mut &'a [u8], n: usize) -> Option<&'a [u8]> {
            if b.len() < n {
                return None;
            }
            let (a, r) = b.split_at(n);
            *b = r;
            Some(a)
        }
        let text = |b: &mut &[u8], wide: bool| -> Option<String> {
            let n = if wide {
                u32::from_be_bytes(take(b, 4)?.try_into().ok()?) as usize
            } else {
                u16::from_be_bytes(take(b, 2)?.try_into().ok()?) as usize
            };
            Some(String::from_utf8_lossy(take(b, n)?).into_owned())
        };
        if depth > 8 {
            return None;
        }
        Some(match take(b, 1)?[0] {
            0 => Amf::Num(f64::from_be_bytes(take(b, 8)?.try_into().ok()?)),
            1 => Amf::Bool(take(b, 1)?[0] != 0),
            2 => Amf::Str(text(b, false)?),
            12 => Amf::Str(text(b, true)?),
            k @ (3 | 8) => {
                if k == 8 {
                    take(b, 4)?;
                }
                let mut f = Vec::new();
                loop {
                    let name = text(b, false)?;
                    if name.is_empty() && b.first() == Some(&9) {
                        take(b, 1)?;
                        break;
                    }
                    f.push((name, Amf::read(b, depth + 1)?));
                }
                Amf::Obj(f)
            }
            10 => {
                let n = u32::from_be_bytes(take(b, 4)?.try_into().ok()?);
                let mut v = Vec::new();
                for _ in 0..n {
                    v.push(Amf::read(b, depth + 1)?);
                }
                Amf::List(v)
            }
            11 => {
                take(b, 10)?;
                Amf::Null
            }
            5 | 6 => Amf::Null,
            _ => return None,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::super::tests::{nal, track};
    use super::super::Item;
    use super::*;

    fn target(url: &str, key: &str) -> Result<Target, LiveError> {
        let o = LiveOptions {
            url: url.into(),
            key: key.into(),
            ..Default::default()
        };
        Target::new(&url::Url::parse(url).unwrap(), &o)
    }

    #[test]
    fn addresses() {
        let t = target("rtmps://a.rtmps.youtube.com/live2", " abcd-1234 ").unwrap();
        assert!(t.tls);
        assert_eq!(
            (t.port, t.app.as_str(), t.key.as_str()),
            (443, "live2", "abcd-1234")
        );
        assert_eq!(t.tc_url, "rtmps://a.rtmps.youtube.com/live2");
        let t = target("rtmp://10.0.0.2:1936/live/room", "k?user=a&pass=b").unwrap();
        assert_eq!((t.port, t.app.as_str()), (1936, "live/room"));
        assert_eq!(t.tc_url, "rtmp://10.0.0.2:1936/live/room");
        // The whole address in one box.
        let t = target("rtmp://h/live/abc?sig=1", "").unwrap();
        assert_eq!((t.app.as_str(), t.key.as_str()), ("live", "abc?sig=1"));
        let code = |u, k| target(u, k).err().map(|e| e.code);
        assert_eq!(code("rtmp://h/live", ""), Some("noKey"));
        assert_eq!(code("rtmp://h/live", "two words"), Some("badKey"));
        assert_eq!(code("rtmp://u:p@h/live", "k"), Some("badUrl"));
    }

    #[test]
    fn amf_round_trip_and_garbage() {
        let v = Amf::Obj(vec![
            ("a".into(), Amf::Num(1.5)),
            ("b".into(), Amf::List(vec![Amf::Bool(true), Amf::Null])),
            ("c".into(), Amf::Str("æ".into())),
        ]);
        let mut b = Vec::new();
        v.write(&mut b);
        assert_eq!(Amf::read(&mut &b[..], 0), Some(v));
        for n in 0..b.len() {
            assert_eq!(Amf::read(&mut &b[..n], 0), None);
        }
        // A list that claims four billion items ends with the data.
        assert_eq!(Amf::read(&mut &[10, 255, 255, 255, 255, 5][..], 0), None);
        let deep = [3u8, 0, 1, b'x'].repeat(1000);
        assert_eq!(Amf::read(&mut &deep[..], 0), None);
    }

    /// Reads messages back from chunks with full timestamps, as a server does.
    fn unchunk(mut b: &[u8]) -> Vec<(u8, u32, Vec<u8>)> {
        let mut v = Vec::new();
        while !b.is_empty() {
            assert_eq!(b[0] >> 6, 0);
            let mut ts = u32::from_be_bytes([0, b[1], b[2], b[3]]);
            let len = u32::from_be_bytes([0, b[4], b[5], b[6]]) as usize;
            let kind = b[7];
            b = &b[12..];
            let long = ts == 0xff_ffff;
            let mut body = Vec::new();
            loop {
                if long {
                    ts = u32::from_be_bytes(b[..4].try_into().unwrap());
                    b = &b[4..];
                }
                let n = (len - body.len()).min(CHUNK);
                body.extend_from_slice(&b[..n]);
                b = &b[n..];
                if body.len() == len {
                    break;
                }
                assert_eq!(b[0] >> 6, 3);
                b = &b[1..];
            }
            v.push((kind, ts, body));
        }
        v
    }

    fn item(key: bool, ts_us: i64, n: usize) -> Item {
        Item {
            track: Arc::new(track()),
            key,
            ts_us,
            data: nal(&vec![if key { 0x65 } else { 0x41 }; n]),
        }
    }

    #[test]
    fn first_frame_brings_the_headers_and_silence_follows_the_picture() {
        let mut m = Flv::new(1);
        let mut out = Vec::new();
        for i in 0..100 {
            m.item(&mut out, &item(i % 50 == 0, 7_000_000 + i * 40_000, 9_000));
        }
        let v = unchunk(&out);
        let kinds: Vec<u8> = v.iter().take(4).map(|m| m.0).collect();
        assert_eq!(kinds, [18, 8, 9, 9]);
        assert_eq!(v[2].2[..2], [0x17, 0]);
        assert_eq!(v[3].2[..5], [0x17, 1, 0, 0, 0]);
        assert_eq!(v[3].1, 0);
        assert_eq!(v.iter().filter(|m| m.0 == 9 && m.2[1] == 0).count(), 1);
        let last = v.iter().rfind(|m| m.0 == 9).unwrap();
        assert_eq!((last.1, last.2[0]), (99 * 40, 0x27));
        // 3.96 s of silence, never ahead of the picture.
        let a: Vec<u32> = v
            .iter()
            .filter(|m| m.0 == 8 && m.2[1] == 1)
            .map(|m| m.1)
            .collect();
        assert_eq!(a.len(), 3960 * 441 / 10 / 1024 + 1);
        assert!(a.iter().all(|t| *t <= 3960));
    }

    /// RTMP times stop fitting in three bytes after 4 h 39 min.
    #[test]
    fn long_streams_keep_the_right_time() {
        let mut m = Flv::new(1);
        let mut out = Vec::new();
        m.item(&mut out, &item(true, 0, 10));
        for h in 1..=600i64 {
            out.clear();
            m.item(&mut out, &item(true, h * 59_000_000, 9_000));
            let v = unchunk(&out);
            assert_eq!(v[0].1 as i64, h * 59_000);
            // A quiet stretch isn't filled with a flood of silence.
            assert!(v.len() < 100);
        }
        assert_eq!(m.last_ms, 600 * 59_000);
    }

    #[test]
    fn out_of_order_frames_carry_the_difference() {
        let mut m = Flv::new(1);
        let mut out = Vec::new();
        for ts in [0, 120_000, 40_000, 80_000, 240_000] {
            m.item(&mut out, &item(ts == 0, ts, 10));
        }
        let v: Vec<_> = unchunk(&out)
            .into_iter()
            .filter(|m| m.0 == 9 && m.2[1] == 1)
            .map(|m| {
                let c = i32::from_be_bytes([m.2[2], m.2[3], m.2[4], 0]) >> 8;
                (m.1, m.1 as i32 + c)
            })
            .collect();
        assert!(v.windows(2).all(|w| w[1].0 > w[0].0));
        assert_eq!(
            v.iter().map(|x| x.1).collect::<Vec<_>>(),
            [0, 120, 40, 80, 240]
        );
    }

    #[test]
    fn refusals_are_told_apart() {
        let st = |level: &str, code: &str, d: &str| {
            vec![
                Amf::Null,
                Amf::Obj(vec![
                    ("level".into(), Amf::Str(level.into())),
                    ("code".into(), Amf::Str(code.into())),
                    ("description".into(), Amf::Str(d.into())),
                ]),
            ]
        };
        assert_eq!(
            refusal(
                "onStatus",
                &st("status", "NetStream.Publish.Start", ""),
                "key"
            ),
            None
        );
        assert_eq!(
            refusal(
                "onStatus",
                &st("error", "NetStream.Publish.BadName", "Already publishing"),
                "key"
            ),
            Some(LiveError::with("key", "Already publishing"))
        );
        assert_eq!(
            refusal(
                "onStatus",
                &st("status", "NetStream.Publish.Denied", " "),
                "key"
            ),
            Some(LiveError::with("key", "NetStream.Publish.Denied"))
        );
    }
}
