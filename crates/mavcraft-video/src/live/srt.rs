//! SRT caller that sends MPEG-TS (the SRT protocol, version 5 handshake,
//! live mode; draft-sharabayko-srt). It only sends: the handshake with an
//! optional stream ID and AES encryption, paced data packets, and lost ones
//! again when the receiver asks. Checked against libsrt and MediaMTX.

use std::collections::VecDeque;
use std::net::{IpAddr, SocketAddr};
use std::num::NonZeroU32;
use std::time::{Duration, Instant};

use aes::cipher::{BlockCipherEncrypt, KeyInit, KeyIvInit, StreamCipher};
use aws_lc_rs::rand::{SecureRandom, SystemRandom};
use tokio::net::UdpSocket;
use tokio::sync::watch;

use super::sound::{Interleave, Out};
use super::tsmux::TsMux;
use super::{resolve, stopped, Feed, LiveError, LiveOptions, Progress};

/// Seven TS packets: what every SRT receiver of TS expects.
const PAYLOAD: usize = 1316;
const HEADER: usize = 16;
const HANDSHAKE_TIME: Duration = Duration::from_secs(5);
/// Nothing from the receiver for this long: the connection is gone.
const PEER_IDLE: Duration = Duration::from_secs(5);
const VERSION: u32 = 0x0001_0500;
/// Timed delivery both ways, encryption, drop when too late, periodic loss
/// reports, and the "sent again" mark.
const FLAGS: u32 = 0x3f;
/// Largest sequence number distance held for sending again.
const WINDOW: usize = 8192;

const HANDSHAKE: u16 = 0;
const KEEPALIVE: u16 = 1;
const ACK: u16 = 2;
const NAK: u16 = 3;
const SHUTDOWN: u16 = 5;
const ACKACK: u16 = 6;
const DROPREQ: u16 = 7;

const SEQ: u32 = 0x7fff_ffff;

pub struct Target {
    host: String,
    port: u16,
    stream_id: String,
    passphrase: String,
    latency_ms: u16,
}

impl Target {
    pub fn new(u: &url::Url, o: &LiveOptions) -> Result<Self, LiveError> {
        let host = u
            .host_str()
            .filter(|h| !h.is_empty())
            .ok_or_else(|| LiveError::new("badUrl"))?;
        let port = u.port().ok_or_else(|| LiveError::new("badUrl"))?;
        // What the address itself says counts where a field is empty.
        let q = |k: &str| {
            u.query_pairs()
                .find(|(n, _)| n.eq_ignore_ascii_case(k))
                .map(|(_, v)| v.into_owned())
        };
        let or = |s: &str, k: &str| {
            if s.is_empty() {
                q(k).unwrap_or_default()
            } else {
                s.to_string()
            }
        };
        let stream_id = or(o.stream_id.trim(), "streamid");
        let passphrase = or(&o.passphrase, "passphrase");
        if stream_id.len() > 512 {
            return Err(LiveError::new("badKey"));
        }
        if !passphrase.is_empty() && !(10..=79).contains(&passphrase.len()) {
            return Err(LiveError::new("badPassphrase"));
        }
        Ok(Self {
            host: host.to_string(),
            port,
            stream_id,
            passphrase,
            latency_ms: if o.latency_ms == 0 { 200 } else { o.latency_ms }.clamp(20, 8000) as u16,
        })
    }
}

// ------------------------------------------------------------- encryption

struct Cipher {
    key: [u8; 16],
    salt: [u8; 16],
}

impl Cipher {
    fn new() -> Self {
        let rng = SystemRandom::new();
        let mut c = Self {
            key: [0; 16],
            salt: [0; 16],
        };
        // The system's random source only fails where nothing else works either.
        rng.fill(&mut c.key).expect("random");
        rng.fill(&mut c.salt).expect("random");
        c
    }

    /// The key material message: our key, wrapped with the passphrase.
    fn message(&self, passphrase: &str) -> Vec<u8> {
        let mut kek = [0u8; 16];
        aws_lc_rs::pbkdf2::derive(
            aws_lc_rs::pbkdf2::PBKDF2_HMAC_SHA1,
            NonZeroU32::new(2048).unwrap(),
            &self.salt[8..],
            passphrase.as_bytes(),
            &mut kek,
        );
        let mut m = vec![0x12, 0x20, 0x29, 1, 0, 0, 0, 0, 2, 0, 2, 0, 0, 0, 4, 4];
        m.extend_from_slice(&self.salt);
        m.extend_from_slice(&wrap(&kek, &self.key));
        m
    }

    /// AES-CTR over one packet's payload.
    fn apply(&self, seq: u32, data: &mut [u8]) {
        let mut iv = [0u8; 16];
        iv[..14].copy_from_slice(&self.salt[..14]);
        for (i, b) in seq.to_be_bytes().iter().enumerate() {
            iv[10 + i] ^= b;
        }
        ctr::Ctr128BE::<aes::Aes128>::new(&self.key.into(), &iv.into()).apply_keystream(data);
    }
}

/// AES key wrap (RFC 3394) of a 128-bit key.
fn wrap(kek: &[u8; 16], key: &[u8; 16]) -> [u8; 24] {
    let aes = aes::Aes128::new(&(*kek).into());
    let mut out = [0u8; 24];
    out[..8].fill(0xa6);
    out[8..].copy_from_slice(key);
    for j in 0..6u8 {
        for i in 1..=2usize {
            let mut b = [0u8; 16];
            b[..8].copy_from_slice(&out[..8]);
            b[8..].copy_from_slice(&out[i * 8..i * 8 + 8]);
            let mut block = b.into();
            aes.encrypt_block(&mut block);
            out[..8].copy_from_slice(&block[..8]);
            out[7] ^= 2 * j + i as u8;
            out[i * 8..i * 8 + 8].copy_from_slice(&block[8..]);
        }
    }
    out
}

// ---------------------------------------------------------------- packets

fn control(kind: u16, info: u32, ts: u32, to: u32, cif: &[u8]) -> Vec<u8> {
    let mut b = Vec::with_capacity(HEADER + cif.len());
    b.extend_from_slice(&(0x8000 | kind).to_be_bytes());
    b.extend_from_slice(&[0, 0]);
    b.extend_from_slice(&info.to_be_bytes());
    b.extend_from_slice(&ts.to_be_bytes());
    b.extend_from_slice(&to.to_be_bytes());
    b.extend_from_slice(cif);
    b
}

fn word(b: &[u8], i: usize) -> Option<u32> {
    b.get(i * 4..i * 4 + 4)
        .map(|w| u32::from_be_bytes(w.try_into().unwrap()))
}

struct Hello {
    version: u32,
    encryption: u16,
    extension: u16,
    seq: u32,
    kind: u32,
    socket: u32,
    cookie: u32,
}

fn handshake(h: &Hello, ts: u32, peer: IpAddr, ext: &[u8]) -> Vec<u8> {
    let mut c = Vec::with_capacity(48 + ext.len());
    for w in [
        h.version,
        (h.encryption as u32) << 16 | h.extension as u32,
        h.seq,
        1500,
        WINDOW as u32,
        h.kind,
        h.socket,
        h.cookie,
    ] {
        c.extend_from_slice(&w.to_be_bytes());
    }
    let mut ip = [0u8; 16];
    match peer {
        IpAddr::V4(a) => {
            let mut o = a.octets();
            o.reverse();
            ip[..4].copy_from_slice(&o);
        }
        IpAddr::V6(a) => ip = a.octets(),
    }
    c.extend_from_slice(&ip);
    c.extend_from_slice(ext);
    control(HANDSHAKE, 0, ts, 0, &c)
}

fn extension(out: &mut Vec<u8>, kind: u16, body: &[u8]) {
    out.extend_from_slice(&kind.to_be_bytes());
    out.extend_from_slice(&((body.len() / 4) as u16).to_be_bytes());
    out.extend_from_slice(body);
}

fn hello_extensions(t: &Target, cipher: Option<&Cipher>) -> Vec<u8> {
    let mut e = Vec::new();
    let mut hs = Vec::new();
    hs.extend_from_slice(&VERSION.to_be_bytes());
    hs.extend_from_slice(&FLAGS.to_be_bytes());
    hs.extend_from_slice(&t.latency_ms.to_be_bytes());
    hs.extend_from_slice(&t.latency_ms.to_be_bytes());
    extension(&mut e, 1, &hs);
    if let Some(c) = cipher {
        extension(&mut e, 3, &c.message(&t.passphrase));
    }
    if !t.stream_id.is_empty() {
        // Text goes in 32-bit words with their bytes turned around.
        let mut s = t.stream_id.as_bytes().to_vec();
        s.resize(s.len().div_ceil(4) * 4, 0);
        s.chunks_mut(4).for_each(|w| w.reverse());
        extension(&mut e, 5, &s);
    }
    e
}

/// Why a listener said no (the handshake type it answers with).
fn rejection(code: u32) -> LiveError {
    match code {
        1010 => LiveError::new("passphrase"),
        // One side has a passphrase and the other doesn't.
        1011 => LiveError::new("passphrase"),
        // Turned down by the receiving program, over the stream ID or (as
        // MediaMTX does) the passphrase.
        1002 | 1400 | 1401 | 1403 | 1404 => LiveError::with("srtRefused", format!("SRT {code}")),
        1409 => LiveError::with("busy", "SRT 1409"),
        1008 | 1012..=1015 | 1017 => LiveError::with("rejected", format!("SRT {code}")),
        c => LiveError::with("busy", format!("SRT {c}")),
    }
}

struct Link {
    sock: UdpSocket,
    start: Instant,
    peer: u32,
    seq: u32,
    cipher: Option<Cipher>,
    /// How long the receiver holds packets back.
    latency: Duration,
}

impl Link {
    fn ts(&self) -> u32 {
        self.start.elapsed().as_micros() as u32
    }
    async fn control(&self, kind: u16, info: u32, cif: &[u8]) {
        // UDP: a send error shows as silence from the other side.
        let _ = self
            .sock
            .send(&control(kind, info, self.ts(), self.peer, cif))
            .await;
    }
}

async fn connect(t: &Target) -> Result<Link, LiveError> {
    let mut last = LiveError::new("timeout");
    for a in resolve(&t.host, t.port).await? {
        match tokio::time::timeout(HANDSHAKE_TIME, call(t, a)).await {
            Ok(Ok(l)) => return Ok(l),
            Ok(Err(e)) => last = e,
            Err(_) => last = LiveError::new("noAnswer"),
        }
    }
    Err(last)
}

fn random() -> u32 {
    let mut b = [0u8; 4];
    let _ = SystemRandom::new().fill(&mut b);
    u32::from_be_bytes(b)
}

async fn call(t: &Target, to: SocketAddr) -> Result<Link, LiveError> {
    let net = |e: std::io::Error| LiveError::with("unreachable", e);
    let bind: SocketAddr = if to.is_ipv6() {
        "[::]:0".parse().unwrap()
    } else {
        "0.0.0.0:0".parse().unwrap()
    };
    let sock = UdpSocket::bind(bind).await.map_err(net)?;
    let _ = socket2::SockRef::from(&sock).set_send_buffer_size(1024 * 1024);
    sock.connect(to).await.map_err(net)?;
    let start = Instant::now();
    let seq = random() & SEQ;
    let socket = (random() & 0x3fff_ffff) | 1;
    let mut hello = Hello {
        version: 4,
        encryption: 0,
        extension: 2,
        seq,
        kind: 1,
        socket,
        cookie: 0,
    };
    let cipher = (!t.passphrase.is_empty()).then(Cipher::new);
    let mut ext = Vec::new();
    let mut again = tokio::time::interval(Duration::from_millis(250));
    let mut buf = vec![0u8; 2048];
    loop {
        let n = tokio::select! {
            _ = again.tick() => {
                let p = handshake(&hello, start.elapsed().as_micros() as u32, to.ip(), &ext);
                let _ = sock.send(&p).await;
                continue;
            }
            r = sock.recv(&mut buf) => match r {
                Ok(n) => n,
                // "Port closed" from the other computer: the receiver may
                // still be starting, so keep asking until the time is up.
                Err(_) => {
                    tokio::time::sleep(Duration::from_millis(50)).await;
                    continue;
                }
            },
        };
        let b = &buf[..n];
        if n < HEADER + 48 || b[..2] != [0x80, 0] || word(b, 3) != Some(socket) {
            continue;
        }
        let cif = &b[HEADER..];
        let w = |i| word(cif, i).unwrap_or(0);
        let kind = w(5);
        if (1000..0x8000_0000).contains(&kind) {
            return Err(rejection(kind));
        }
        if kind == 1 && hello.kind == 1 {
            if w(0) < 5 || w(1) & 0xffff != 0x4a17 {
                return Err(LiveError::with("rejected", "SRT < 1.3"));
            }
            ext = hello_extensions(t, cipher.as_ref());
            hello.version = 5;
            hello.encryption = if cipher.is_some() { 2 } else { 0 };
            hello.extension = 1
                | if cipher.is_some() { 2 } else { 0 }
                | if t.stream_id.is_empty() { 0 } else { 4 };
            hello.kind = 0xffff_ffff;
            hello.cookie = w(7);
            again.reset_immediately();
        } else if kind == 0xffff_ffff && hello.kind == kind {
            let mut latency = t.latency_ms;
            let mut e = &cif[48..];
            while e.len() >= 4 {
                let k = u16::from_be_bytes([e[0], e[1]]);
                let len = u16::from_be_bytes([e[2], e[3]]) as usize * 4;
                let Some(body) = e.get(4..4 + len) else { break };
                match k {
                    2 => {
                        if let Some(d) = word(body, 2) {
                            latency = latency.max((d >> 16) as u16).max(d as u16);
                        }
                    }
                    // One word instead of our key back: it can't use the key.
                    4 if len == 4 && cipher.is_some() => {
                        return Err(LiveError::new("passphrase"));
                    }
                    _ => {}
                }
                e = &e[4 + len..];
            }
            return Ok(Link {
                sock,
                start,
                peer: w(6),
                seq,
                cipher,
                latency: Duration::from_millis(latency as u64),
            });
        }
    }
}

// ----------------------------------------------------------------- sending

struct Sent {
    seq: u32,
    at: Instant,
    /// When it last went out again.
    again: Option<Instant>,
    packet: Vec<u8>,
}

/// Packets kept for sending again, oldest first, without gaps.
#[derive(Default)]
struct History(VecDeque<Sent>);

impl History {
    fn acked(&mut self, next: u32) {
        while self
            .0
            .front()
            .is_some_and(|s| next.wrapping_sub(s.seq) & SEQ != 0 && ahead(next, s.seq))
        {
            self.0.pop_front();
        }
    }
    fn expire(&mut self, keep: Duration) -> u64 {
        let mut n = 0;
        while self.0.len() > WINDOW || self.0.front().is_some_and(|s| s.at.elapsed() > keep) {
            self.0.pop_front();
            n += 1;
        }
        n
    }
    fn get(&mut self, seq: u32) -> Option<&mut Sent> {
        let first = self.0.front()?.seq;
        self.0.get_mut((seq.wrapping_sub(first) & SEQ) as usize)
    }
}

/// `a` comes after `b`, around the 31-bit wrap.
fn ahead(a: u32, b: u32) -> bool {
    let d = a.wrapping_sub(b) & SEQ;
    d != 0 && d < SEQ / 2
}

/// Sequence ranges in a loss report.
fn losses(cif: &[u8]) -> Vec<(u32, u32)> {
    let mut v = Vec::new();
    let mut i = 0;
    while let Some(w) = word(cif, i) {
        i += 1;
        if w & !SEQ != 0 {
            let Some(end) = word(cif, i) else { break };
            i += 1;
            v.push((w & SEQ, end & SEQ));
        } else {
            v.push((w, w));
        }
    }
    v
}

pub async fn publish(
    t: &Target,
    feed: &Feed,
    p: &mut Progress,
    stop: &mut watch::Receiver<bool>,
) -> Result<(), LiveError> {
    let mut l = tokio::select! {
        l = connect(t) => l?,
        _ = stopped(stop) => return Ok(()),
    };
    let r = tokio::select! {
        r = send(&mut l, feed, p) => r,
        _ = stopped(stop) => Ok(()),
    };
    // Goodbye, more than once: it isn't sent again if lost.
    for _ in 0..3 {
        l.control(SHUTDOWN, 0, &[0; 4]).await;
    }
    r
}

async fn send(l: &mut Link, feed: &Feed, p: &mut Progress) -> Result<(), LiveError> {
    // Start from the next keyframe: the video queued during the call is old,
    // and a receiver plays packets at the pace they come.
    feed.restart(false);
    let mut mux: Option<TsMux> = None;
    let mut order = Interleave::new();
    let mut queue: VecDeque<Vec<u8>> = VecDeque::new();
    let mut history = History::default();
    let mut again: VecDeque<u32> = VecDeque::new();
    let mut msg = 0u32;
    // Same rule as libsrt: too old to be of use, but never under a second.
    let keep = (l.latency + Duration::from_millis(100)).max(Duration::from_secs(1));
    let mut heard = Instant::now();
    let mut last_out = Instant::now();
    let mut rtt = 0u32;
    let mut buf = vec![0u8; 2048];
    // Pacing: a keyframe's packets are spread out, not fired in one burst
    // that overflows a modem's buffer.
    let mut paced = Instant::now();
    let mut due = 0f64;
    let mut pace = tokio::time::interval(Duration::from_millis(2));
    pace.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let (mut sent, mut resent_now, mut checked) = (0u64, 0u64, Instant::now());
    let mut house = tokio::time::interval(Duration::from_millis(100));
    loop {
        let busy = !queue.is_empty() || !again.is_empty();
        tokio::select! {
            biased;
            r = l.sock.recv(&mut buf) => {
                // An ICMP error is not the end; silence is.
                let Ok(n) = r else {
                    tokio::time::sleep(Duration::from_millis(5)).await;
                    if heard.elapsed() > PEER_IDLE {
                        return Err(LiveError::new("closed"));
                    }
                    continue;
                };
                let b = &buf[..n];
                if n < HEADER || b[0] & 0x80 == 0 {
                    continue;
                }
                heard = Instant::now();
                let cif = &b[HEADER..];
                match u16::from_be_bytes([b[0] & 0x7f, b[1]]) {
                    ACK => {
                        if let Some(next) = word(cif, 0) {
                            history.acked(next & SEQ);
                        }
                        if cif.len() >= 8 {
                            rtt = word(cif, 1).unwrap_or(0);
                            let info = word(b, 1).unwrap_or(0);
                            l.control(ACKACK, info, &[0; 4]).await;
                        }
                    }
                    NAK => {
                        for (a, z) in losses(cif) {
                            let n = (z.wrapping_sub(a) & SEQ).min(WINDOW as u32);
                            let mut gone: Option<(u32, u32)> = None;
                            for s in (0..=n).map(|i| a.wrapping_add(i) & SEQ) {
                                if history.get(s).is_some() {
                                    if again.len() < WINDOW && !again.contains(&s) {
                                        again.push_back(s);
                                    }
                                } else {
                                    gone = Some((gone.map_or(s, |g| g.0), s));
                                }
                            }
                            // Tell it not to wait for what is no longer here.
                            if let Some((a, z)) = gone {
                                let c = [a.to_be_bytes(), z.to_be_bytes()].concat();
                                l.control(DROPREQ, 0, &c).await;
                            }
                        }
                    }
                    SHUTDOWN => return Err(LiveError::new("closed")),
                    _ => {}
                }
            }
            _ = house.tick() => {
                if heard.elapsed() > PEER_IDLE {
                    return Err(LiveError::new("silent"));
                }
                let lost = history.expire(keep);
                if lost > 0 {
                    // The receiver never confirmed them: the network can't carry
                    // it. About twenty packets make a frame.
                    p.shared.dropped(lost.div_ceil(20));
                }
                if checked.elapsed() > Duration::from_secs(2) {
                    // A few lost packets are normal on radio. Sending every
                    // fifth again means there is more video than room.
                    if resent_now * 5 > sent && sent > 0 {
                        p.shared.dropped(0);
                    }
                    (sent, resent_now, checked) = (0, 0, Instant::now());
                }
                if last_out.elapsed() > Duration::from_secs(1) {
                    last_out = Instant::now();
                    l.control(KEEPALIVE, 0, &[0; 4]).await;
                }
                p.shared.srt(rtt / 1000, 0);
            }
            _ = pace.tick(), if busy => {
                // What is waiting goes out over about 40 ms. Counted in time
                // and not in ticks, because Windows wakes us every 15 ms.
                let dt = paced.elapsed().as_secs_f64().min(0.02);
                paced = Instant::now();
                due = (due + dt * (queue.len() as f64 / 0.04).max(500.0)).min(400.0);
                let room = due.max(1.0) as usize;
                let mut resent = 0;
                while resent < room as u64 {
                    let Some(s) = again.pop_front() else { break };
                    if let Some(s) = history.get(s) {
                        // Reports repeat until the packet is there: one on
                        // its way already isn't lost again.
                        let trip = Duration::from_micros(rtt.min(1_000_000) as u64);
                        if s.again.is_some_and(|t| t.elapsed() < trip) {
                            continue;
                        }
                        s.again = Some(Instant::now());
                        s.packet[4] |= 0x04;
                        let _ = l.sock.send(&s.packet).await;
                        resent += 1;
                    }
                }
                if resent > 0 {
                    resent_now += resent;
                    p.shared.srt(rtt / 1000, resent);
                }
                let mut bytes = 0;
                for _ in 0..room {
                    let Some(mut packet) = queue.pop_front() else { break };
                    let seq = l.seq;
                    l.seq = (seq + 1) & SEQ;
                    msg = if msg >= 0x03ff_ffff { 1 } else { msg + 1 };
                    packet[..4].copy_from_slice(&seq.to_be_bytes());
                    // A whole message by itself, in order, with the even key.
                    let mut flags = 0xe000_0000 | msg;
                    if let Some(c) = &l.cipher {
                        flags |= 0x0800_0000;
                        c.apply(seq, &mut packet[HEADER..]);
                    }
                    packet[4..8].copy_from_slice(&flags.to_be_bytes());
                    packet[12..16].copy_from_slice(&l.peer.to_be_bytes());
                    bytes += packet.len();
                    let _ = l.sock.send(&packet).await;
                    history.0.push_back(Sent { seq, at: Instant::now(), again: None, packet });
                    sent += 1;
                    due -= 1.0;
                }
                due = if queue.is_empty() { 0.0 } else { due.max(0.0) };
                if bytes > 0 {
                    last_out = Instant::now();
                    p.sent(bytes);
                }
            }
            i = feed.next() => {
                let mut ts = Vec::new();
                let m = mux.get_or_insert_with(|| TsMux::new(&i.track));
                for o in order.item(i) {
                    match o {
                        Out::Video { item: i, dts, pts } => {
                            m.frame(&mut ts, &i.track, i.key, (dts, pts), &i.data);
                        }
                        Out::Aac { ts: t, data } => m.sound(&mut ts, t, &data),
                    }
                }
                let now = l.ts().to_be_bytes();
                for c in ts.chunks(PAYLOAD) {
                    let mut b = vec![0u8; HEADER + c.len()];
                    b[8..12].copy_from_slice(&now);
                    b[HEADER..].copy_from_slice(c);
                    queue.push_back(b);
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn key_wrap_matches_rfc_3394() {
        let kek: [u8; 16] = std::array::from_fn(|i| i as u8);
        let key: [u8; 16] = std::array::from_fn(|i| (i * 0x11) as u8);
        assert_eq!(
            wrap(&kek, &key),
            [
                0x1f, 0xa6, 0x8b, 0x0a, 0x81, 0x12, 0xb4, 0x47, 0xae, 0xf3, 0x4b, 0xd8, 0xfb, 0x5a,
                0x7b, 0x82, 0x9d, 0x3e, 0x86, 0x23, 0x71, 0xd2, 0xcf, 0xe5
            ]
        );
    }

    #[test]
    fn addresses_and_their_queries() {
        let new = |url: &str, sid: &str, pass: &str| {
            Target::new(
                &url::Url::parse(url).unwrap(),
                &LiveOptions {
                    url: url.into(),
                    stream_id: sid.into(),
                    passphrase: pass.into(),
                    ..Default::default()
                },
            )
        };
        let t = new(
            "srt://h:9000?streamid=publish:cam&passphrase=0123456789",
            "",
            "",
        )
        .unwrap();
        assert_eq!(
            (t.stream_id.as_str(), t.passphrase.as_str()),
            ("publish:cam", "0123456789")
        );
        assert_eq!((t.port, t.latency_ms), (9000, 200));
        assert_eq!(new("srt://h:1?streamid=a", "b", "").unwrap().stream_id, "b");
        let code = |r: Result<Target, LiveError>| r.err().map(|e| e.code);
        assert_eq!(code(new("srt://h", "", "")), Some("badUrl"));
        assert_eq!(code(new("srt://h:1", "", "short")), Some("badPassphrase"));
    }

    #[test]
    fn stream_id_words_are_turned_around() {
        let t = Target {
            host: "h".into(),
            port: 1,
            stream_id: "abcde".into(),
            passphrase: String::new(),
            latency_ms: 200,
        };
        let e = hello_extensions(&t, None);
        assert_eq!(e[..4], [0, 1, 0, 3]);
        assert_eq!(&e[16..], b"\x00\x05\x00\x02dcba\0\0\0e");
    }

    #[test]
    fn history_follows_acks_around_the_sequence_wrap() {
        let mut h = History::default();
        for i in 0..10u32 {
            h.0.push_back(Sent {
                seq: (SEQ - 4).wrapping_add(i) & SEQ,
                at: Instant::now(),
                again: None,
                packet: vec![i as u8],
            });
        }
        assert_eq!(h.get(SEQ).unwrap().packet, [4]);
        assert_eq!(h.get(0).unwrap().packet, [5]);
        h.acked(1);
        assert_eq!(h.0.len(), 4);
        // An old report changes nothing.
        h.acked(SEQ - 2);
        assert_eq!(h.0.len(), 4);
        assert!(h.get(0).is_none() && h.get(9).is_none());
        assert_eq!(h.get(4).unwrap().packet, [9]);
    }

    #[test]
    fn loss_reports() {
        let b: Vec<u8> = [5u32, 0x8000_0007, 9, 20]
            .iter()
            .flat_map(|w| w.to_be_bytes())
            .collect();
        assert_eq!(losses(&b), [(5, 5), (7, 9), (20, 20)]);
        assert_eq!(losses(&b[..8]), [(5, 5)]);
    }
}
