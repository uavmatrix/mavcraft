//! Raw RTP over UDP: H.264 (RFC 6184: single NAL, STAP-A, FU-A) and H.265
//! (RFC 7798: single NAL, AP, FU). There is no SDP, so the codec is told
//! from the NAL headers of the first packets.

use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::{Arc, Mutex, Weak};
use std::time::{Duration, Instant};

use tokio::net::UdpSocket;
use tokio::sync::{broadcast, mpsc, watch};

use crate::h264::{self, NAL_AUD, NAL_IDR, NAL_PPS, NAL_SPS};
use crate::h265;
use crate::{VideoError, VideoEvent};

#[derive(Clone, Copy, PartialEq, Debug)]
pub(crate) enum Codec {
    H264,
    H265,
}

/// Tell the codec from one RTP payload, if it is clear. H.265 NAL headers
/// are two bytes with layer 0 and temporal id 1 (`xx 01`); the first bytes
/// matched here (VPS, SPS, PPS, AP, FU, TRAIL_R) are never used in H.264.
fn sniff(payload: &[u8]) -> Option<Codec> {
    let (&a, &b) = (payload.first()?, payload.get(1)?);
    if b == 0x01 && matches!(a, 0x02 | 0x40 | 0x42 | 0x44 | 0x60 | 0x62) {
        return Some(Codec::H265);
    }
    (a & 0x80 == 0 && matches!(a & 0x1f, 1 | 5 | 7 | 8 | 24 | 28)).then_some(Codec::H264)
}

/// Assembles RTP packets into access units in AVC/HVCC (length-prefixed) format.
#[derive(Default)]
pub struct H264Depacketizer {
    codec: Option<Codec>,
    vps: Option<Vec<u8>>,
    sps: Option<Vec<u8>>,
    pps: Option<Vec<u8>>,
    config_sent_for: Option<(Vec<u8>, Vec<u8>, Vec<u8>)>,
    nals: Vec<Vec<u8>>,
    fu: Option<Vec<u8>>,
    ts: Option<u32>,
    /// RTP timestamp of the last frame sent and the time since the first one,
    /// in 90 kHz ticks, unwrapped (see `frame_time`).
    last_ts: Option<u32>,
    elapsed: i64,
    /// The latest frame time so far and the last step forward to it, for jumps
    /// (`frame_time`).
    latest: i64,
    step: i64,
    last_seq: Option<u16>,
    damaged: bool,
    /// Packets were lost between the last frame and this one.
    start_unsure: bool,
    waiting_for_key: bool,
    /// Damaged keyframes skipped in a row.
    damaged_keys: u32,
}

/// Damaged keyframes skipped in a row before one is shown anyway.
const SHOW_DAMAGED_KEY_AFTER: u32 = 3;

impl H264Depacketizer {
    pub fn new() -> Self {
        Self {
            waiting_for_key: true,
            ..Default::default()
        }
    }

    /// Feed one UDP datagram. Returns events to send (config and/or frames).
    pub fn push(&mut self, pkt: &[u8]) -> Vec<VideoEvent> {
        let mut out = Vec::new();
        let Some((hdr_len, marker, seq, ts)) = parse_rtp(pkt) else {
            return out;
        };
        let gap = self
            .last_seq
            .is_some_and(|last| seq != last.wrapping_add(1));
        if gap {
            self.damaged = true;
            self.fu = None;
        }
        self.last_seq = Some(seq);
        if self.ts.is_some_and(|t| t != ts) {
            // New timestamp without a marker on the previous AU: flush it.
            self.flush(&mut out);
            // The gap may have taken the start of this frame too.
            self.start_unsure = gap;
        }
        self.ts = Some(ts);
        let payload = &pkt[hdr_len..];
        if payload.is_empty() {
            return out;
        }
        if self.codec.is_none() {
            self.codec = sniff(payload);
        }
        match self.codec {
            None => return out,
            Some(Codec::H265) => {
                self.push_h265(payload);
                if marker {
                    self.flush(&mut out);
                }
                return out;
            }
            Some(Codec::H264) => {}
        }
        match payload[0] & 0x1f {
            1..=23 => self.add_nal(payload.to_vec()),
            24 => {
                // STAP-A
                let mut p = &payload[1..];
                while p.len() > 2 {
                    let n = u16::from_be_bytes([p[0], p[1]]) as usize;
                    if n == 0 || p.len() < 2 + n {
                        break;
                    }
                    self.add_nal(p[2..2 + n].to_vec());
                    p = &p[2 + n..];
                }
            }
            28 if payload.len() > 2 => {
                // FU-A
                let (ind, fh) = (payload[0], payload[1]);
                let start = fh & 0x80 != 0;
                let end = fh & 0x40 != 0;
                if start {
                    let mut nal = vec![(ind & 0xe0) | (fh & 0x1f)];
                    nal.extend_from_slice(&payload[2..]);
                    self.fu = Some(nal);
                } else if let Some(f) = self.fu.as_mut() {
                    f.extend_from_slice(&payload[2..]);
                }
                if end {
                    if let Some(nal) = self.fu.take() {
                        self.add_nal(nal);
                    }
                }
            }
            _ => {}
        }
        if marker {
            self.flush(&mut out);
        }
        out
    }

    /// Feed one whole access unit, as NAL units without start codes (from
    /// MPEG-TS), with its 90 kHz timestamp. `damaged` marks one that lost
    /// data on the way.
    pub(crate) fn push_au(
        &mut self,
        codec: Codec,
        nals: Vec<Vec<u8>>,
        ts: u32,
        damaged: bool,
    ) -> Vec<VideoEvent> {
        let mut out = Vec::new();
        if self.codec != Some(codec) {
            *self = Self::new();
            self.codec = Some(codec);
        }
        self.ts = Some(ts);
        self.damaged |= damaged;
        for n in nals {
            self.add_nal(n);
        }
        self.flush(&mut out);
        out
    }

    /// RFC 7798 payloads (no DONL: sprop-max-don-diff is 0 for live senders).
    fn push_h265(&mut self, payload: &[u8]) {
        if payload.len() < 3 {
            return;
        }
        match h265::nal_type(payload) {
            0..=47 => self.add_nal(payload.to_vec()),
            48 => {
                // Aggregation packet
                let mut p = &payload[2..];
                while p.len() > 2 {
                    let n = u16::from_be_bytes([p[0], p[1]]) as usize;
                    if n == 0 || p.len() < 2 + n {
                        break;
                    }
                    self.add_nal(p[2..2 + n].to_vec());
                    p = &p[2 + n..];
                }
            }
            49 => {
                // Fragmentation unit
                let fh = payload[2];
                if fh & 0x80 != 0 {
                    let mut nal = vec![(payload[0] & 0x81) | ((fh & 0x3f) << 1), payload[1]];
                    nal.extend_from_slice(&payload[3..]);
                    self.fu = Some(nal);
                } else if let Some(f) = self.fu.as_mut() {
                    f.extend_from_slice(&payload[3..]);
                }
                if fh & 0x40 != 0 {
                    if let Some(nal) = self.fu.take() {
                        self.add_nal(nal);
                    }
                }
            }
            _ => {}
        }
    }

    fn is_param(&self, nal: &[u8]) -> bool {
        match self.codec {
            Some(Codec::H265) => matches!(
                h265::nal_type(nal),
                h265::NAL_VPS | h265::NAL_SPS | h265::NAL_PPS
            ),
            _ => matches!(h264::nal_type(nal), NAL_SPS | NAL_PPS),
        }
    }

    fn is_key(&self, nal: &[u8]) -> bool {
        match self.codec {
            Some(Codec::H265) => h265::is_key(h265::nal_type(nal)),
            _ => h264::nal_type(nal) == NAL_IDR,
        }
    }

    /// Whether a frame has the first slice of its picture: the flag for it
    /// (`first_slice_segment_in_pic_flag`), or a `first_mb_in_slice` of 0,
    /// is the first bit after the NAL header. True when it has no slices.
    fn has_start(&self, nals: &[Vec<u8>]) -> bool {
        let first = match self.codec {
            Some(Codec::H265) => nals
                .iter()
                .find(|n| h265::nal_type(n) < h265::NAL_VPS)
                .and_then(|n| n.get(2)),
            _ => nals
                .iter()
                .find(|n| matches!(h264::nal_type(n), 1..=5))
                .and_then(|n| n.get(1)),
        };
        first.is_none_or(|b| b & 0x80 != 0)
    }

    fn add_nal(&mut self, nal: Vec<u8>) {
        if self.codec == Some(Codec::H265) {
            match h265::nal_type(&nal) {
                h265::NAL_VPS => self.vps = Some(nal.clone()),
                h265::NAL_SPS => self.sps = Some(nal.clone()),
                h265::NAL_PPS => self.pps = Some(nal.clone()),
                h265::NAL_AUD => return,
                _ => {}
            }
            self.nals.push(nal);
            return;
        }
        match h264::nal_type(&nal) {
            NAL_SPS => self.sps = Some(nal.clone()),
            NAL_PPS => self.pps = Some(nal.clone()),
            NAL_AUD => return,
            _ => {}
        }
        self.nals.push(nal);
    }

    fn flush(&mut self, out: &mut Vec<VideoEvent>) {
        if self.nals.is_empty() {
            return;
        }
        let nals = std::mem::take(&mut self.nals);
        let ts = self.ts.unwrap_or(0);
        let start_unsure = std::mem::replace(&mut self.start_unsure, false);
        let damaged =
            std::mem::replace(&mut self.damaged, false) || (start_unsure && !self.has_start(&nals));
        let key = nals.iter().any(|n| self.is_key(n));
        if damaged && !key {
            // A broken reference frame would smear until the next keyframe.
            self.waiting_for_key = true;
            return;
        }
        if damaged && self.damaged_keys < SHOW_DAMAGED_KEY_AFTER {
            // A keyframe missing slices decodes with green bands that smear
            // through every frame after it: keep the last good picture and
            // wait for a whole one. If keyframes keep arriving broken (a very
            // lossy link), show one anyway rather than nothing at all.
            self.damaged_keys += 1;
            self.waiting_for_key = true;
            return;
        }
        if key {
            self.damaged_keys = 0;
        }
        let h265 = self.codec == Some(Codec::H265);
        let vps = if h265 {
            self.vps.clone()
        } else {
            Some(Vec::new())
        };
        if let (Some(vps), Some(sps), Some(pps)) = (vps, &self.sps, &self.pps) {
            let set = (vps, sps.clone(), pps.clone());
            if self.config_sent_for.as_ref() != Some(&set) {
                let ((w, h), codec, description) = if h265 {
                    (
                        h265::sps_dimensions(sps),
                        h265::codec_string(sps),
                        h265::hvcc(&set.0, sps, pps),
                    )
                } else {
                    (
                        h264::sps_dimensions(sps),
                        h264::codec_string(sps),
                        h264::avcc_from_sps_pps(sps, pps),
                    )
                };
                out.push(VideoEvent::Config {
                    codec,
                    description,
                    width: w,
                    height: h,
                });
                self.config_sent_for = Some(set);
            }
        }
        if self.config_sent_for.is_none() || (self.waiting_for_key && !key) {
            return;
        }
        self.waiting_for_key = false;
        let mut data = Vec::with_capacity(nals.iter().map(|n| n.len() + 4).sum());
        for n in nals.iter().filter(|n| !self.is_param(n)) {
            data.extend_from_slice(&(n.len() as u32).to_be_bytes());
            data.extend_from_slice(n);
        }
        let timestamp_us = self.frame_time(ts) * 1_000_000 / 90_000;
        out.push(VideoEvent::Frame {
            key,
            timestamp_us,
            data,
        });
    }
}

impl H264Depacketizer {
    /// Ticks since the first frame for RTP timestamp `ts`. Each step from the
    /// last frame counts signed, so a frame stamped before the first one
    /// (B-frames, packets reordered) comes out a little negative rather than
    /// 13 hours ahead, and the 32-bit timestamp wrapping changes nothing. A
    /// jump of more than `MAX_JUMP` (the sender restarted with a new random
    /// timestamp base) counts as one frame, so playback and recording go on.
    fn frame_time(&mut self, ts: u32) -> i64 {
        if let Some(last) = self.last_ts {
            let d = i64::from(ts.wrapping_sub(last) as i32);
            if d.abs() > MAX_JUMP {
                self.elapsed = self.latest + if self.step > 0 { self.step } else { 3_000 };
            } else {
                self.elapsed += d;
            }
            if self.elapsed > self.latest {
                self.step = self.elapsed - self.latest;
                self.latest = self.elapsed;
            }
        }
        self.last_ts = Some(ts);
        self.elapsed
    }
}

/// A step between two frames' RTP timestamps longer than this (10 s at 90 kHz)
/// is a new timestamp base, not time passing.
const MAX_JUMP: i64 = 900_000;

/// Returns (header length, marker, sequence, timestamp).
fn parse_rtp(p: &[u8]) -> Option<(usize, bool, u16, u32)> {
    if p.len() < 12 || p[0] >> 6 != 2 {
        return None;
    }
    let cc = (p[0] & 0x0f) as usize;
    let ext = p[0] & 0x10 != 0;
    let padding = p[0] & 0x20 != 0;
    let marker = p[1] & 0x80 != 0;
    let seq = u16::from_be_bytes([p[2], p[3]]);
    let ts = u32::from_be_bytes([p[4], p[5], p[6], p[7]]);
    let mut len = 12 + cc * 4;
    if ext {
        if p.len() < len + 4 {
            return None;
        }
        let words = u16::from_be_bytes([p[len + 2], p[len + 3]]) as usize;
        len += 4 + words * 4;
    }
    if padding {
        let pad = *p.last()? as usize;
        if p.len() < len + pad {
            return None;
        }
        // Caller slices from len; trailing padding is tolerated by the decoder.
    }
    (p.len() >= len).then_some((len, marker, seq, ts))
}

/// After this long without packets the sender shown counts as gone, and the
/// next sender on the port takes over.
const SILENT: Duration = Duration::from_millis(1500);
/// A sender quiet for this long is no longer listed as sending.
const GONE: Duration = Duration::from_secs(5);

/// Which sender a UDP stream shows. Several companions can push RTP to the
/// same port (two vehicles that both default to the ground station's 5600);
/// mixing their packets makes the picture flip between cameras at every
/// keyframe. One sender is shown, the rest are dropped and reported.
#[derive(Default)]
pub(crate) struct Senders {
    current: Option<SocketAddr>,
    ssrc: Option<u32>,
    seen: Vec<(SocketAddr, Instant)>,
    reported: Option<(String, Vec<String>)>,
    next_report: Option<Instant>,
}

#[derive(Debug, PartialEq)]
pub(crate) enum Verdict {
    /// From the sender shown.
    Take,
    /// From a new sender shown from now on (or the same one restarted):
    /// start the picture over.
    Switched,
    /// From another sender.
    Drop,
}

/// True if `want` (an address or `ip:port`) names `from`.
fn names(want: &str, from: SocketAddr) -> bool {
    want == from.ip().to_string() || want == from.to_string()
}

impl Senders {
    /// Decide what to do with a packet from `from` with RTP SSRC `ssrc`.
    /// `want` is the sender the user picked, if any.
    pub(crate) fn accept(
        &mut self,
        from: SocketAddr,
        ssrc: u32,
        want: Option<&str>,
        now: Instant,
    ) -> Verdict {
        let last_current = self
            .current
            .and_then(|c| self.seen.iter().find(|s| s.0 == c).map(|s| s.1));
        match self.seen.iter_mut().find(|s| s.0 == from) {
            Some(s) => s.1 = now,
            None => self.seen.push((from, now)),
        }
        if self.current == Some(from) {
            if self.ssrc != Some(ssrc) {
                // The sender restarted its stream.
                self.ssrc = Some(ssrc);
                return Verdict::Switched;
            }
            return Verdict::Take;
        }
        let stale = last_current.is_none_or(|t| now.duration_since(t) > SILENT);
        let wanted = want.is_some_and(|w| names(w, from));
        let current_wanted = match (want, self.current) {
            (Some(w), Some(c)) => names(w, c),
            _ => false,
        };
        if stale || (wanted && !current_wanted) {
            if stale {
                // The sender shown went quiet and another took over: most
                // likely the same vehicle on a new network (its address
                // changed), so the old one is gone, not a second camera.
                self.seen
                    .retain(|s| s.0 == from || now.duration_since(s.1) <= SILENT);
            }
            self.current = Some(from);
            self.ssrc = Some(ssrc);
            self.next_report = None;
            return Verdict::Switched;
        }
        Verdict::Drop
    }

    /// The senders to tell the UI about, when that changed: JSON with the
    /// sender shown and every sender heard lately. Checked twice a second.
    pub(crate) fn report(&mut self, port: u16, now: Instant) -> Option<String> {
        if self.next_report.is_some_and(|t| now < t) {
            return None;
        }
        self.next_report = Some(now + Duration::from_millis(500));
        self.seen.retain(|s| now.duration_since(s.1) <= GONE);
        let label = |a: SocketAddr, seen: &[(SocketAddr, Instant)]| {
            // The address alone, unless one host sends more than one stream.
            if seen.iter().filter(|s| s.0.ip() == a.ip()).count() > 1 {
                a.to_string()
            } else {
                a.ip().to_string()
            }
        };
        let mut all: Vec<String> = self.seen.iter().map(|s| label(s.0, &self.seen)).collect();
        all.sort();
        let shown = self
            .current
            .map(|c| label(c, &self.seen))
            .unwrap_or_default();
        let now_state = (shown, all);
        let several = now_state.1.len() > 1;
        let was_several = self.reported.as_ref().is_some_and(|r| r.1.len() > 1);
        if self.reported.as_ref() == Some(&now_state) || (!several && !was_several) {
            return None;
        }
        let detail = serde_json::json!({
            "port": port,
            "shown": now_state.0,
            "sources": now_state.1,
        })
        .to_string();
        self.reported = Some(now_state);
        Some(detail)
    }
}

/// How long a new stream waits for its port to come free.
const PORT_FREE_WAIT: Duration = Duration::from_secs(2);

/// Bind `host:port`, waiting up to `wait` while it is in use. When a view
/// moves (for example the Fly view's swap button), the new stream starts
/// before the old one on the same port has let go of it.
async fn bind_port(host: &str, port: u16, wait: Duration) -> std::io::Result<UdpSocket> {
    let until = Instant::now() + wait;
    loop {
        match bind_large(host, port).await {
            Err(e) if e.kind() == std::io::ErrorKind::AddrInUse && Instant::now() < until => {
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
            r => return r,
        }
    }
}

/// Receive buffer asked for on a video port. A keyframe reaches the port as
/// one burst of a few hundred kilobytes (the direct link hands a whole frame
/// over at once); the operating system's default buffer (64 KB on Windows)
/// overflows and drops the end of it, which damages every keyframe.
pub(crate) const RECV_BUFFER: usize = 4 * 1024 * 1024;

/// Bind a UDP socket with a [`RECV_BUFFER`] receive buffer, trying each
/// address `host` resolves to in turn like `UdpSocket::bind`. The system may
/// give a smaller buffer than asked; that is not an error.
async fn bind_large(host: &str, port: u16) -> std::io::Result<UdpSocket> {
    let mut last = None;
    for addr in tokio::net::lookup_host((host, port)).await? {
        match bind_large_at(addr) {
            Ok(s) => return Ok(s),
            Err(e) => last = Some(e),
        }
    }
    Err(last.unwrap_or_else(|| {
        std::io::Error::new(std::io::ErrorKind::InvalidInput, "no address to bind")
    }))
}

fn bind_large_at(addr: SocketAddr) -> std::io::Result<UdpSocket> {
    let sock = socket2::Socket::new(
        socket2::Domain::for_address(addr),
        socket2::Type::DGRAM,
        Some(socket2::Protocol::UDP),
    )?;
    if let Err(e) = sock.set_recv_buffer_size(RECV_BUFFER) {
        log::debug!("video: could not enlarge receive buffer on {addr}: {e}");
    }
    sock.bind(&addr.into())?;
    sock.set_nonblocking(true)?;
    UdpSocket::from_std(sock.into())
}

// ------------------------------------------------------------ shared ports

/// One packet heard on a shared port, or the reason the port stopped.
#[derive(Clone)]
enum Heard {
    Packet(SocketAddr, Arc<[u8]>),
    Failed(String),
}

/// Packets a slow view may fall behind by before it skips ahead (about two
/// seconds of 1080p video).
const HUB_BACKLOG: usize = 4096;

/// One UDP port, shared by every view that receives on it. Several vehicles
/// can send to the same port; each view shows one of them, so a sender can
/// be opened in a view of its own (`udp://0.0.0.0:5600?from=10.0.0.2`)
/// while the port's main view shows the others.
struct Hub {
    tx: broadcast::Sender<Heard>,
    /// Senders that have a view of their own, by name (address or
    /// `ip:port`), with how many views show each. The port's other views
    /// leave them out.
    pinned: Mutex<HashMap<String, usize>>,
    /// The receive task; the socket is freed when the last view lets go.
    task: tokio::task::AbortHandle,
    failed: std::sync::atomic::AtomicBool,
}

impl Drop for Hub {
    fn drop(&mut self) {
        self.task.abort();
    }
}

impl Hub {
    fn is_pinned(&self, from: SocketAddr) -> bool {
        let p = self.pinned.lock().unwrap();
        !p.is_empty() && p.keys().any(|w| names(w, from))
    }
}

type HubKey = (String, u16);

fn hubs() -> &'static Mutex<HashMap<HubKey, Weak<Hub>>> {
    static HUBS: std::sync::OnceLock<Mutex<HashMap<HubKey, Weak<Hub>>>> =
        std::sync::OnceLock::new();
    HUBS.get_or_init(Default::default)
}

/// Opening ports one at a time, so two views starting together share one socket.
fn opening() -> &'static tokio::sync::Mutex<()> {
    static OPENING: std::sync::OnceLock<tokio::sync::Mutex<()>> = std::sync::OnceLock::new();
    OPENING.get_or_init(Default::default)
}

fn live_hub(key: &HubKey) -> Option<Arc<Hub>> {
    hubs()
        .lock()
        .unwrap()
        .get(key)
        .and_then(Weak::upgrade)
        .filter(|h| !h.failed.load(std::sync::atomic::Ordering::Relaxed))
}

/// The hub for `host:port`, opening the port if no view has it open.
async fn hub(host: &str, port: u16) -> std::io::Result<Arc<Hub>> {
    hub_waiting(host, port, PORT_FREE_WAIT).await
}

/// [`hub`], waiting up to `wait` for a port in use to come free.
async fn hub_waiting(host: &str, port: u16, wait: Duration) -> std::io::Result<Arc<Hub>> {
    let key = (host.to_string(), port);
    if let Some(h) = live_hub(&key) {
        return Ok(h);
    }
    let _one = opening().lock().await;
    if let Some(h) = live_hub(&key) {
        return Ok(h);
    }
    let sock = match host.parse::<std::net::IpAddr>() {
        // Multicast: listen on the port and join the group.
        Ok(std::net::IpAddr::V4(g)) if g.is_multicast() => {
            let s = bind_port("0.0.0.0", port, wait).await?;
            s.join_multicast_v4(g, std::net::Ipv4Addr::UNSPECIFIED)?;
            s
        }
        Ok(std::net::IpAddr::V6(g)) if g.is_multicast() => {
            let s = bind_port("::", port, wait).await?;
            s.join_multicast_v6(&g, 0)?;
            s
        }
        _ => bind_port(host, port, wait).await?,
    };
    let (tx, _) = broadcast::channel(HUB_BACKLOG);
    let task_tx = tx.clone();
    let task = tokio::spawn(async move {
        let mut buf = vec![0u8; 65536];
        let mut resets = 0u32;
        loop {
            match sock.recv_from(&mut buf).await {
                Ok((n, from)) => {
                    resets = 0;
                    let _ = task_tx.send(Heard::Packet(from, Arc::from(&buf[..n])));
                }
                // Windows reports an ICMP "port unreachable" for an earlier
                // send as an error on the next receive; the socket is fine.
                Err(e) if e.kind() == std::io::ErrorKind::ConnectionReset && resets < 100 => {
                    resets += 1;
                }
                Err(e) => {
                    let _ = task_tx.send(Heard::Failed(e.to_string()));
                    return;
                }
            }
        }
    })
    .abort_handle();
    let h = Arc::new(Hub {
        tx,
        pinned: Mutex::new(HashMap::new()),
        task,
        failed: false.into(),
    });
    let mut all = hubs().lock().unwrap();
    all.retain(|_, w| w.strong_count() > 0);
    all.insert(key, Arc::downgrade(&h));
    Ok(h)
}

/// Marks a sender as shown in a view of its own while alive.
struct Pin {
    hub: Arc<Hub>,
    name: String,
}

impl Pin {
    fn new(hub: Arc<Hub>, name: &str) -> Self {
        *hub.pinned
            .lock()
            .unwrap()
            .entry(name.to_string())
            .or_default() += 1;
        Pin {
            hub,
            name: name.to_string(),
        }
    }
}

impl Drop for Pin {
    fn drop(&mut self) {
        let mut p = self.hub.pinned.lock().unwrap();
        if let Some(n) = p.get_mut(&self.name) {
            *n -= 1;
            if *n == 0 {
                p.remove(&self.name);
            }
        }
    }
}

/// The sender a URL shows on its own: `udp://0.0.0.0:5600?from=10.0.0.2`
/// (an address, or `ip:port` when one host sends more than one stream).
pub fn pinned_sender(url: &url::Url) -> Option<String> {
    url.query_pairs()
        .find(|(k, _)| k == "from")
        .map(|(_, v)| v.trim().to_string())
        .filter(|v| !v.is_empty())
}

/// [`run_udp_audio`] without sound.
#[cfg(test)]
pub async fn run_udp(
    url: &url::Url,
    tx: mpsc::Sender<VideoEvent>,
    pick: watch::Receiver<Option<String>>,
) -> Result<(), VideoError> {
    run_udp_audio(url, tx, pick, watch::channel(false).1).await
}

/// Receive raw RTP on the URL's port. `pick` names the sender to show when
/// several send there (an address, or `ip:port`); `None` keeps the first.
/// A URL with `?from=` shows only that sender, and the port's other views
/// leave it out. While `audio` is true, RTP audio from the sender shown is
/// received on the port + [`AUDIO_PORT_OFFSET`] and passed on too.
pub async fn run_udp_audio(
    url: &url::Url,
    tx: mpsc::Sender<VideoEvent>,
    mut pick: watch::Receiver<Option<String>>,
    mut audio: watch::Receiver<bool>,
) -> Result<(), VideoError> {
    let port = url.port().unwrap_or(5600);
    let host = match url.host_str() {
        Some(h) if !h.is_empty() => h.trim_matches(['[', ']']).to_string(),
        _ => "0.0.0.0".to_string(),
    };
    let only = pinned_sender(url);
    let hub = hub(&host, port)
        .await
        .map_err(|e| VideoError::Source(e.to_string()))?;
    let mut rx = hub.tx.subscribe();
    let _pin = only.as_deref().map(|w| Pin::new(hub.clone(), w));
    let _ = tx
        .send(VideoEvent::Status {
            code: "video.waiting",
            detail: Some(match &only {
                Some(w) => format!("udp {port} from {w}"),
                None => format!("udp {port}"),
            }),
        })
        .await;
    let mut d = Depack::None;
    let mut senders = Senders::default();
    let mut want = match &only {
        Some(w) => Some(w.clone()),
        None => pick.borrow_and_update().clone(),
    };
    let mut playing = false;
    let mut gate = crate::FrameGate::default();
    let mut stats = crate::stats::LinkStats::new("udp", Instant::now());
    // The sender whose picture is shown: its sound is the one played.
    let mut shown: Option<std::net::IpAddr> = None;
    // The SSRC of the shown RTP video: never taken as sound.
    let mut video_ssrc: Option<u32> = None;
    let mut sound: Option<SoundPort> = None;
    // The sound port being opened, on its own task so the video keeps flowing.
    let mut opening: Option<tokio::task::JoinHandle<std::io::Result<SoundPort>>> = None;
    // The sound port is in use (another view letting it go, or another
    // program): when to try again, and since when it has been busy.
    let mut retry: Option<tokio::time::Instant> = None;
    let mut busy = SoundBusy::default();
    if *audio.borrow_and_update() {
        opening = Some(spawn_open_sound(&host, port));
    }
    loop {
        let heard = tokio::select! {
            r = rx.recv() => r,
            opened = async { opening.as_mut().expect("guarded").await }, if opening.is_some() => {
                opening = None;
                let opened = opened.unwrap_or_else(|e| Err(std::io::Error::other(e.to_string())));
                let now = tokio::time::Instant::now();
                let (ev, again) = busy.opened(opened.as_ref().err(), port, now);
                sound = opened.ok();
                retry = again;
                if let Some(ev) = ev {
                    if tx.send(ev).await.is_err() {
                        return Ok(());
                    }
                }
                continue;
            }
            _ = async { tokio::time::sleep_until(retry.expect("guarded")).await }, if retry.is_some() && opening.is_none() => {
                retry = None;
                opening = Some(spawn_open_sound(&host, port));
                continue;
            }
            a = recv_sound(&mut sound) => {
                match a {
                    Ok(Heard::Packet(from, pkt)) => {
                        let events = match (&mut sound, shown) {
                            (Some(snd), Some(ip)) if from.ip() == ip => snd.push(&pkt, video_ssrc),
                            _ => Vec::new(),
                        };
                        for ev in events {
                            let r = match ev {
                                // A network hiccup brings many packets at once.
                                VideoEvent::Audio { .. } => {
                                    if crate::send_sound(&tx, ev).await {
                                        Ok(())
                                    } else {
                                        Err(())
                                    }
                                }
                                other => tx.send(other).await.map_err(|_| ()),
                            };
                            if r.is_err() {
                                return Ok(());
                            }
                        }
                    }
                    Ok(Heard::Failed(e)) => {
                        log::warn!("video: audio port failed: {e}");
                        sound = None;
                    }
                    Err(broadcast::error::RecvError::Lagged(_)) => {}
                    Err(broadcast::error::RecvError::Closed) => sound = None,
                }
                continue;
            }
            on = crate::audio_changed(&mut audio) => {
                if let Some(o) = opening.take() {
                    o.abort();
                }
                sound = None;
                retry = None;
                busy = SoundBusy::default();
                if on {
                    opening = Some(spawn_open_sound(&host, port));
                }
                continue;
            }
        };
        let (from, pkt) = match heard {
            Ok(Heard::Packet(from, pkt)) => (from, pkt),
            Ok(Heard::Failed(e)) => {
                hub.failed.store(true, std::sync::atomic::Ordering::Relaxed);
                return Err(VideoError::Source(e));
            }
            // Fell behind: the depacketiser treats the gap as packet loss.
            Err(broadcast::error::RecvError::Lagged(_)) => continue,
            Err(broadcast::error::RecvError::Closed) => {
                return Err(VideoError::Source("port closed".into()))
            }
        };
        let pkt = &pkt[..];
        let Some(format) = Format::of(pkt) else {
            continue;
        };
        match &only {
            Some(w) if !names(w, from) => continue,
            None if hub.is_pinned(from) => continue,
            _ => {}
        }
        if only.is_none() && pick.has_changed().unwrap_or(false) {
            want = pick.borrow_and_update().clone();
        }
        // Plain TS has no SSRC; the sender's address tells streams apart.
        let ssrc = match format {
            Format::Ts => 0,
            _ => u32::from_be_bytes([pkt[8], pkt[9], pkt[10], pkt[11]]),
        };
        let now = Instant::now();
        let verdict = senders.accept(from, ssrc, want.as_deref(), now);
        if let Some(detail) = senders.report(port, now) {
            let ev = VideoEvent::Status {
                code: "video.sources",
                detail: Some(detail),
            };
            if tx.send(ev).await.is_err() {
                return Ok(());
            }
        }
        match verdict {
            Verdict::Drop => continue,
            Verdict::Switched => {
                d = Depack::None;
                stats.restart();
                shown = Some(from.ip());
            }
            Verdict::Take => shown = Some(from.ip()),
        }
        video_ssrc = (format != Format::Ts).then_some(ssrc);
        if !d.fits(format) {
            // First packet, or the sender changed what it sends.
            d = Depack::new(format);
            stats.restart();
            stats.transport(match format {
                Format::Rtp => "udp",
                Format::RtpTs => "udp/rtp-ts",
                Format::Ts => "udp/ts",
            });
        }
        stats.from(from.to_string());
        let events = match (&mut d, format) {
            (Depack::Rtp(d), _) => {
                let seq = u16::from_be_bytes([pkt[2], pkt[3]]);
                let ts = u32::from_be_bytes([pkt[4], pkt[5], pkt[6], pkt[7]]);
                stats.packet(pkt.len(), seq, ts, now);
                d.push(pkt)
            }
            (Depack::Ts(d), Format::RtpTs) => {
                let seq = u16::from_be_bytes([pkt[2], pkt[3]]);
                let ts = u32::from_be_bytes([pkt[4], pkt[5], pkt[6], pkt[7]]);
                stats.packet(pkt.len(), seq, ts, now);
                d.push(crate::ts::rtp_ts_payload(pkt).unwrap_or_default())
            }
            (Depack::Ts(d), _) => {
                let ev = d.push(pkt);
                stats.datagram(pkt.len(), d.take_lost());
                for e in &ev {
                    if let VideoEvent::Frame { timestamp_us, .. } = e {
                        stats.arrived((*timestamp_us * 9 / 100) as u32, now);
                    }
                }
                ev
            }
            (Depack::None, _) => Vec::new(),
        };
        if let Some(ev) = stats.take(now) {
            if tx.send(ev).await.is_err() {
                return Ok(());
            }
        }
        for ev in events {
            if !playing && matches!(ev, VideoEvent::Frame { .. }) {
                playing = true;
                let _ = tx
                    .send(VideoEvent::Status {
                        code: "video.playing",
                        detail: None,
                    })
                    .await;
            }
            match ev {
                VideoEvent::Frame { .. } => {
                    if !gate.send(&tx, ev) {
                        return Ok(());
                    }
                }
                other => {
                    if tx.send(other).await.is_err() {
                        return Ok(());
                    }
                }
            }
        }
    }
}

// ------------------------------------------------------------------ sound

/// Where a UDP video stream's sound arrives: the video port + 2, as RTP.
/// UAVcast Pro sends Opus there (payload type 97) or AAC (payload type 98,
/// see [`aac_frames`]); G.711 (payload types 0 and 8) plays too. The port + 1
/// is left to RTCP.
pub const AUDIO_PORT_OFFSET: u16 = 2;

/// The biggest RTP payload taken as sound. An Opus packet is at most 1275
/// bytes; a sender with bigger packets on the port is sending video there.
const MAX_AUDIO_PAYLOAD: usize = 1275;

/// Listening for sound on a UDP stream's audio port.
struct SoundPort {
    /// Keeps the shared port open.
    _hub: Arc<Hub>,
    rx: broadcast::Receiver<Heard>,
    ssrc: Option<u32>,
    /// Payload type and format of the current sound.
    codec: Option<(u8, Sound)>,
    /// First RTP timestamp of the current sound, for the frame times.
    base: u32,
    /// Senders (by SSRC) on this port that turned out to send video.
    video: Vec<u32>,
}

/// How long a sound port may stay in use before the UI hears it is busy
/// (a view that just stopped lets it go within moments).
const SOUND_BUSY_SAY: Duration = PORT_FREE_WAIT;
/// How often a busy sound port is tried again: soon at first, then now and
/// then while sound stays on (another program may let it go later).
const SOUND_RETRY_SOON: Duration = Duration::from_millis(100);
const SOUND_RETRY: Duration = Duration::from_secs(3);

/// Whether a stream's sound port has been busy, and whether the UI was told.
#[derive(Default)]
struct SoundBusy {
    since: Option<tokio::time::Instant>,
    said: bool,
}

impl SoundBusy {
    /// An open of the sound port worked (`err` None) or failed at `now`:
    /// the status to send, if any, and when to try again.
    fn opened(
        &mut self,
        err: Option<&std::io::Error>,
        port: u16,
        now: tokio::time::Instant,
    ) -> (Option<VideoEvent>, Option<tokio::time::Instant>) {
        let Some(e) = err else {
            // Listening: the UI drops a "can't play" it still shows, also one
            // from before sound was turned off and on again.
            *self = Self::default();
            let ev = VideoEvent::Status {
                code: "audio.listening",
                detail: None,
            };
            return (Some(ev), None);
        };
        let p = port.saturating_add(AUDIO_PORT_OFFSET);
        if e.kind() != std::io::ErrorKind::AddrInUse {
            // Trying again can't help (no such port, no permission): say so once.
            *self = Self {
                since: None,
                said: true,
            };
            log::warn!("video: could not listen for sound on UDP {p}: {e}");
            let ev = VideoEvent::Status {
                code: "audio.failed",
                detail: Some(format!("{p}: {e}")),
            };
            return (Some(ev), None);
        }
        let since = *self.since.get_or_insert(now);
        let mut ev = None;
        if !self.said && now.duration_since(since) >= SOUND_BUSY_SAY {
            self.said = true;
            log::warn!("video: could not listen for sound on UDP {p}: {e}");
            ev = Some(VideoEvent::Status {
                code: "audio.portBusy",
                detail: Some(format!("{p}: {e}")),
            });
        }
        let wait = if self.said {
            SOUND_RETRY
        } else {
            SOUND_RETRY_SOON
        };
        (ev, Some(now + wait))
    }
}

/// Open the audio port of a stream on `host:port`, without waiting for it
/// to come free (the caller tries again, and other views opening their
/// ports aren't held up meanwhile).
async fn open_sound(host: &str, port: u16) -> std::io::Result<SoundPort> {
    let p = port.checked_add(AUDIO_PORT_OFFSET).ok_or_else(|| {
        std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "no sound port above this video port",
        )
    })?;
    let h = hub_waiting(host, p, Duration::ZERO).await?;
    let rx = h.tx.subscribe();
    Ok(SoundPort {
        _hub: h,
        rx,
        ssrc: None,
        codec: None,
        base: 0,
        video: Vec::new(),
    })
}

/// [`open_sound`] as a task of its own, so the caller isn't held up.
fn spawn_open_sound(host: &str, port: u16) -> tokio::task::JoinHandle<std::io::Result<SoundPort>> {
    let host = host.to_string();
    tokio::spawn(async move { open_sound(&host, port).await })
}

async fn recv_sound(sound: &mut Option<SoundPort>) -> Result<Heard, broadcast::error::RecvError> {
    match sound {
        Some(s) => s.rx.recv().await,
        None => std::future::pending().await,
    }
}

/// True if an RTP payload is H.264 or H.265 video rather than sound: big
/// enough (as [`crate::detect::MIN_VIDEO_PACKET`]) and starting with a
/// video NAL unit header (a fragment, an aggregate or a picture slice).
fn looks_like_video(payload: &[u8]) -> bool {
    if payload.len() < crate::detect::MIN_VIDEO_PACKET || payload[0] & 0x80 != 0 {
        return false;
    }
    let (b0, b1) = (payload[0], payload[1]);
    let h264 = match b0 & 0x1f {
        // FU-A: the fragment's own type must be a real NAL type.
        28 => matches!(b1 & 0x1f, 1..=23),
        1 | 5 | 24 => true,
        _ => false,
    };
    // H.265: layer 0, temporal id >= 1, an FU, aggregate or slice.
    let h265 =
        b0 & 1 == 0 && b1 >> 3 == 0 && b1 & 7 != 0 && matches!((b0 >> 1) & 0x3f, 0..=21 | 48 | 49);
    h264 || h265
}

/// How a sound stream is encoded.
#[derive(Clone, Copy, PartialEq, Debug)]
enum Sound {
    Ulaw,
    Alaw,
    Opus,
    /// AAC-LC in RFC 3640 packets. Without an SDP the rate can't be known:
    /// 48 kHz, as UAVcast Pro sends it.
    Aac {
        channels: u16,
    },
}

/// Samples in one AAC-LC frame.
const AAC_FRAME_SAMPLES: u32 = 1024;

impl Sound {
    /// Told from a stream's first packet; None if that packet can't tell yet.
    fn of(pt: u8, payload: &[u8]) -> Option<Sound> {
        match pt {
            0 => Some(Sound::Ulaw),
            8 => Some(Sound::Alaw),
            _ => match aac_frames(payload) {
                // The first element of a frame: one channel or a pair. Others
                // (filler, which some encoders start with) don't tell.
                Some(frames) => match frames[0].first()? >> 5 {
                    0 => Some(Sound::Aac { channels: 1 }),
                    1 => Some(Sound::Aac { channels: 2 }),
                    _ => None,
                },
                None => Some(Sound::Opus),
            },
        }
    }

    fn rate(self) -> u32 {
        match self {
            Sound::Ulaw | Sound::Alaw => 8000,
            Sound::Opus | Sound::Aac { .. } => 48000,
        }
    }

    fn config(self) -> VideoEvent {
        let (codec, channels, description) = match self {
            Sound::Ulaw => ("ulaw", 1, Vec::new()),
            Sound::Alaw => ("alaw", 1, Vec::new()),
            Sound::Opus => ("opus", 2, Vec::new()),
            // AudioSpecificConfig: AAC-LC (2), 48 kHz (index 3), channels.
            Sound::Aac { channels } => (
                "mp4a.40.2",
                channels,
                vec![0x11, 0x80 | (channels as u8) << 3],
            ),
        };
        VideoEvent::AudioConfig {
            codec: codec.to_string(),
            sample_rate: self.rate(),
            channels,
            description,
        }
    }
}

/// The AAC frames in an RFC 3640 (`mpeg4-generic`, AAC-hbr) payload: the
/// length of the headers in bits, a 16-bit header per frame (13 bits size, 3
/// bits index), then the frames. None if the payload isn't exactly that, which
/// is what tells AAC from Opus without an SDP. A frame split over several
/// packets isn't taken: at 48 kHz that needs over 500 kbit/s.
fn aac_frames(payload: &[u8]) -> Option<Vec<&[u8]>> {
    let bits = u16::from_be_bytes([*payload.first()?, *payload.get(1)?]) as usize;
    if bits == 0 || bits % 16 != 0 {
        return None;
    }
    let headers = payload.get(2..2 + bits / 8)?;
    let mut data = &payload[2 + bits / 8..];
    let mut frames = Vec::with_capacity(bits / 16);
    for h in headers.chunks_exact(2) {
        let h = u16::from_be_bytes([h[0], h[1]]);
        let size = (h >> 3) as usize;
        if h & 7 != 0 || size == 0 || size > data.len() {
            return None;
        }
        let (frame, rest) = data.split_at(size);
        frames.push(frame);
        data = rest;
    }
    data.is_empty().then_some(frames)
}

/// The payload (without padding) and timestamp of an RTP packet.
fn sound_payload(pkt: &[u8]) -> Option<(&[u8], u32)> {
    let (len, _, _, ts) = parse_rtp(pkt)?;
    let mut end = pkt.len();
    if pkt[0] & 0x20 != 0 {
        end = end.saturating_sub(pkt[end - 1] as usize).max(len);
    }
    Some((&pkt[len..end], ts))
}

/// True if `pkt` is an RTP packet of AAC frames.
pub(crate) fn is_aac(pkt: &[u8]) -> bool {
    sound_payload(pkt).is_some_and(|(p, _)| aac_frames(p).is_some())
}

impl SoundPort {
    /// One packet from the sender shown; returns the events to pass on.
    /// `video_ssrc` is the SSRC of the video being shown, if RTP.
    fn push(&mut self, pkt: &[u8], video_ssrc: Option<u32>) -> Vec<VideoEvent> {
        let mut out = Vec::new();
        if crate::ts::is_ts(pkt) || pkt.len() < 12 || is_rtcp(pkt) {
            return out;
        }
        let Some((payload, ts)) = sound_payload(pkt) else {
            return out;
        };
        let ssrc = u32::from_be_bytes([pkt[8], pkt[9], pkt[10], pkt[11]]);
        let aac = aac_frames(payload);
        if payload.is_empty() || (aac.is_none() && self.video.contains(&ssrc)) {
            return out;
        }
        let pt = pkt[1] & 0x7f;
        let known = self
            .codec
            .filter(|&(p, _)| p == pt && self.ssrc == Some(ssrc))
            .map(|(_, sound)| sound);
        // Several AAC frames in one packet can be bigger than any Opus packet,
        // and their headers can start like a video NAL unit. A damaged packet
        // of a sender already heard in AAC doesn't make it video either.
        let may_be_video = aac.is_none() && !matches!(known, Some(Sound::Aac { .. }));
        if video_ssrc == Some(ssrc)
            || (may_be_video && (payload.len() > MAX_AUDIO_PAYLOAD || looks_like_video(payload)))
        {
            self.video.push(ssrc);
            if self.ssrc == Some(ssrc) {
                self.ssrc = None;
                self.codec = None;
            }
            return out;
        }
        let sound = match known {
            // AAC whose first packet came damaged was taken for Opus.
            Some(sound) if aac.is_none() || sound != Sound::Opus => sound,
            _ => {
                // A new sound (or the sender started again): configure the decoder.
                let Some(sound) = Sound::of(pt, payload) else {
                    return out;
                };
                self.ssrc = Some(ssrc);
                self.codec = Some((pt, sound));
                self.base = ts;
                out.push(sound.config());
                sound
            }
        };
        let ticks = ts.wrapping_sub(self.base) as i64;
        let at = |ticks: i64| ticks * 1_000_000 / sound.rate() as i64;
        if let Sound::Aac { .. } = sound {
            // A packet that isn't whole frames (damaged) would only upset the decoder.
            for (i, frame) in aac.into_iter().flatten().enumerate() {
                out.push(VideoEvent::Audio {
                    timestamp_us: at(ticks + i as i64 * AAC_FRAME_SAMPLES as i64),
                    data: frame.to_vec(),
                });
            }
        } else {
            out.push(VideoEvent::Audio {
                timestamp_us: at(ticks),
                data: payload.to_vec(),
            });
        }
        out
    }
}

/// What a UDP port receives, told from each datagram.
#[derive(Clone, Copy, PartialEq, Debug)]
pub(crate) enum Format {
    /// RTP with H.264/H.265 payloads.
    Rtp,
    /// RTP carrying MPEG-TS (payload type 33).
    RtpTs,
    /// Plain MPEG-TS datagrams.
    Ts,
}

impl Format {
    pub(crate) fn of(pkt: &[u8]) -> Option<Format> {
        if crate::ts::is_ts(pkt) {
            Some(Format::Ts)
        } else if pkt.len() >= 12 && pkt[0] >> 6 == 2 && !is_rtcp(pkt) {
            Some(if crate::ts::rtp_ts_payload(pkt).is_some() {
                Format::RtpTs
            } else {
                Format::Rtp
            })
        } else {
            None
        }
    }
}

/// RTCP (sender reports and the like, RFC 3550) looks like RTP at first glance.
/// A sender writes it to the port above its video port, which is often the
/// next camera's port (5600 and 5601), so it must not count as video, or as a
/// second sender there. Its packet types are 192..=223 in the second byte
/// (RFC 5761 keeps RTP payload types clear of them).
fn is_rtcp(pkt: &[u8]) -> bool {
    matches!(pkt[1], 192..=223)
}

enum Depack {
    None,
    Rtp(H264Depacketizer),
    Ts(crate::ts::TsDemuxer),
}

impl Depack {
    fn new(f: Format) -> Self {
        match f {
            Format::Rtp => Depack::Rtp(H264Depacketizer::new()),
            Format::RtpTs | Format::Ts => Depack::Ts(crate::ts::TsDemuxer::new()),
        }
    }

    fn fits(&self, f: Format) -> bool {
        matches!(
            (self, f),
            (Depack::Rtp(_), Format::Rtp) | (Depack::Ts(_), Format::RtpTs | Format::Ts)
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rtp(seq: u16, ts: u32, marker: bool, payload: &[u8]) -> Vec<u8> {
        let mut p = vec![0x80, if marker { 0x80 | 96 } else { 96 }];
        p.extend_from_slice(&seq.to_be_bytes());
        p.extend_from_slice(&ts.to_be_bytes());
        p.extend_from_slice(&[0, 0, 0, 1]);
        p.extend_from_slice(payload);
        p
    }

    #[test]
    fn stap_and_fu() {
        let sps = [0x67u8, 0x42, 0xc0, 0x1f, 0xda];
        let pps = [0x68u8, 0xce, 0x3c, 0x80];
        let mut d = H264Depacketizer::new();
        // STAP-A with SPS + PPS
        let mut stap = vec![24u8];
        for n in [&sps[..], &pps[..]] {
            stap.extend_from_slice(&(n.len() as u16).to_be_bytes());
            stap.extend_from_slice(n);
        }
        assert!(d.push(&rtp(1, 1000, false, &stap)).is_empty());
        // IDR in two FU-A fragments
        let ev = d.push(&rtp(2, 1000, false, &[0x7c, 0x85, 1, 2, 3]));
        assert!(ev.is_empty());
        let ev = d.push(&rtp(3, 1000, true, &[0x7c, 0x45, 4, 5]));
        assert_eq!(ev.len(), 2);
        assert!(matches!(&ev[0], VideoEvent::Config { codec, .. } if codec == "avc1.42c01f"));
        match &ev[1] {
            VideoEvent::Frame { key, data, .. } => {
                assert!(key);
                assert_eq!(data, &[0, 0, 0, 6, 0x65, 1, 2, 3, 4, 5]);
            }
            _ => panic!(),
        }
        // A P frame after a lost packet is dropped until the next IDR.
        assert!(d.push(&rtp(5, 4000, true, &[0x41, 9, 9])).is_empty());
        let ev = d.push(&rtp(6, 7000, true, &[0x65, 1]));
        assert!(matches!(&ev[0], VideoEvent::Frame { key: true, .. }));
    }

    /// A depacketiser that has shown one whole keyframe (packets 1-2).
    fn playing() -> H264Depacketizer {
        let mut d = H264Depacketizer::new();
        let mut stap = vec![24u8];
        for n in [
            &[0x67u8, 0x42, 0xc0, 0x1f, 0xda][..],
            &[0x68u8, 0xce, 0x3c, 0x80][..],
        ] {
            stap.extend_from_slice(&(n.len() as u16).to_be_bytes());
            stap.extend_from_slice(n);
        }
        assert!(d.push(&rtp(1, 1000, false, &stap)).is_empty());
        assert_eq!(d.push(&rtp(2, 1000, true, &[0x65, 1])).len(), 2);
        d
    }

    fn frames(ev: &[VideoEvent]) -> usize {
        ev.iter()
            .filter(|e| matches!(e, VideoEvent::Frame { .. }))
            .count()
    }

    fn times(ev: &[VideoEvent]) -> Vec<i64> {
        ev.iter()
            .filter_map(|e| match e {
                VideoEvent::Frame { timestamp_us, .. } => Some(*timestamp_us),
                _ => None,
            })
            .collect()
    }

    #[test]
    fn frame_times_before_the_first_wrap_and_jump() {
        // playing() showed a keyframe at RTP time 1000.
        let mut d = playing();
        // A B-frame stamped one frame before the first: slightly negative, not 13 h.
        assert_eq!(
            times(&d.push(&rtp(3, 1000u32.wrapping_sub(3000), true, &[0x41, 1]))),
            [-33_333]
        );
        assert_eq!(times(&d.push(&rtp(4, 4000, true, &[0x41, 2]))), [33_333]);
        // The 32-bit RTP clock wrapping goes on counting forward.
        let mut w = H264Depacketizer::new();
        w.frame_time(u32::MAX - 1499);
        assert_eq!(w.frame_time(1500), 3_000);
        // A sender restart with a new random base counts as one frame step.
        assert_eq!(
            times(&d.push(&rtp(5, 2_000_000_000, true, &[0x41, 3]))),
            [66_666]
        );
        assert_eq!(
            times(&d.push(&rtp(6, 2_000_003_000, true, &[0x41, 4]))),
            [100_000]
        );
    }

    #[test]
    fn damaged_keyframe_is_not_shown() {
        let mut d = playing();
        // Packet 3 (one slice of this keyframe) is lost.
        assert_eq!(frames(&d.push(&rtp(4, 4000, true, &[0x65, 2]))), 0);
        // The P frames after it wait too.
        assert_eq!(frames(&d.push(&rtp(5, 7000, true, &[0x41, 3]))), 0);
        // The next whole keyframe plays.
        assert_eq!(frames(&d.push(&rtp(6, 10000, true, &[0x65, 4]))), 1);
        assert_eq!(frames(&d.push(&rtp(7, 13000, true, &[0x41, 5]))), 1);
    }

    #[test]
    fn a_keyframe_whose_start_was_lost_with_the_end_of_the_last_frame_is_not_shown() {
        let mut d = playing();
        // A P frame whose last packet (4) is lost, together with the first
        // slice of the keyframe after it (5): one gap over two frames.
        assert_eq!(frames(&d.push(&rtp(3, 4000, false, &[0x41, 0x9a]))), 0);
        // A slice that starts further down the picture (first_mb_in_slice 1).
        assert_eq!(frames(&d.push(&rtp(6, 7000, true, &[0x65, 0x40]))), 0);
        assert_eq!(frames(&d.push(&rtp(7, 10000, true, &[0x41, 0x9a]))), 0);
        // The next whole keyframe plays.
        assert_eq!(frames(&d.push(&rtp(8, 13000, true, &[0x65, 0x88]))), 1);
        assert_eq!(frames(&d.push(&rtp(9, 16000, true, &[0x41, 0x9a]))), 1);
    }

    #[test]
    fn damaged_keyframes_in_a_row_are_shown_in_the_end() {
        let mut d = playing();
        let mut seq = 2u16;
        let mut ts = 1000u32;
        for i in 0..SHOW_DAMAGED_KEY_AFTER + 1 {
            seq += 2; // one packet lost before each keyframe
            ts += 3000;
            let n = frames(&d.push(&rtp(seq, ts, true, &[0x65, 9])));
            assert_eq!(n, usize::from(i == SHOW_DAMAGED_KEY_AFTER), "keyframe {i}");
        }
    }

    #[test]
    fn h265_ap_and_fu() {
        let vps = [0x40u8, 0x01, 0x0c];
        let sps = crate::h265::tests_sps();
        let pps = [0x44u8, 0x01, 0xc1];
        let mut d = H264Depacketizer::new();
        // AP with VPS + SPS + PPS
        let mut ap = vec![0x60u8, 0x01];
        for n in [&vps[..], &sps[..], &pps[..]] {
            ap.extend_from_slice(&(n.len() as u16).to_be_bytes());
            ap.extend_from_slice(n);
        }
        assert!(d.push(&rtp(1, 1000, false, &ap)).is_empty());
        // IDR_W_RADL (19) in two FUs
        assert!(d
            .push(&rtp(2, 1000, false, &[0x62, 0x01, 0x80 | 19, 1, 2]))
            .is_empty());
        let ev = d.push(&rtp(3, 1000, true, &[0x62, 0x01, 0x40 | 19, 3]));
        assert_eq!(ev.len(), 2);
        match &ev[0] {
            VideoEvent::Config {
                codec,
                width,
                height,
                ..
            } => {
                assert!(codec.starts_with("hvc1.1."), "{codec}");
                assert_eq!((*width, *height), (1920, 1080));
            }
            _ => panic!(),
        }
        match &ev[1] {
            VideoEvent::Frame { key, data, .. } => {
                assert!(key);
                assert_eq!(data, &[0, 0, 0, 5, 19 << 1, 0x01, 1, 2, 3]);
            }
            _ => panic!(),
        }
    }
    #[tokio::test]
    async fn bind_waits_for_the_port_to_come_free() {
        let old = UdpSocket::bind("127.0.0.1:0").await.unwrap();
        let port = old.local_addr().unwrap().port();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(300)).await;
            drop(old);
        });
        let s = bind_port("127.0.0.1", port, Duration::from_secs(2))
            .await
            .unwrap();
        assert_eq!(s.local_addr().unwrap().port(), port);
    }

    #[tokio::test]
    async fn bind_gives_up_on_a_port_that_stays_in_use() {
        let old = UdpSocket::bind("127.0.0.1:0").await.unwrap();
        let port = old.local_addr().unwrap().port();
        let e = bind_port("127.0.0.1", port, Duration::from_millis(200))
            .await
            .unwrap_err();
        assert_eq!(e.kind(), std::io::ErrorKind::AddrInUse);
    }

    /// One camera pushing RTP H.264 to `port`: SPS/PPS + IDR, then P frames.
    async fn camera(port: u16, sps: &'static [u8], ms: u64) {
        let s = UdpSocket::bind("127.0.0.1:0").await.unwrap();
        let pps = [0x68u8, 0xce, 0x3c, 0x80];
        let (mut seq, mut ts) = (0u16, 0u32);
        for i in 0..200u32 {
            let mut pkts = Vec::new();
            if i % 10 == 0 {
                let mut stap = vec![24u8];
                for n in [sps, &pps[..]] {
                    stap.extend_from_slice(&(n.len() as u16).to_be_bytes());
                    stap.extend_from_slice(n);
                }
                pkts.push((false, stap));
                pkts.push((true, vec![0x65, 1, 2, 3]));
            } else {
                pkts.push((true, vec![0x41, 4, 5, 6]));
            }
            for (m, pl) in pkts {
                seq = seq.wrapping_add(1);
                let _ = s.send_to(&rtp(seq, ts, m, &pl), ("127.0.0.1", port)).await;
            }
            ts = ts.wrapping_add(3000);
            tokio::time::sleep(std::time::Duration::from_millis(ms)).await;
        }
    }

    /// A network hiccup hands over many frames at once. However many are
    /// skipped, what is passed on must decode: after a gap comes a keyframe.
    #[tokio::test]
    async fn after_a_burst_the_picture_starts_again_at_a_keyframe() {
        let port = 45_631;
        let url = format!("udp://127.0.0.1:{port}");
        let (tx, mut rx) = mpsc::channel(8);
        let run = tokio::spawn(async move { crate::run(&url, tx).await });
        tokio::time::sleep(Duration::from_millis(100)).await;
        let sock = std::net::UdpSocket::bind("127.0.0.1:0").unwrap();
        let mut seq = 0u16;
        // A keyframe every 30 frames, each frame carrying its number.
        let mut send = |n: u8| {
            let ts = u32::from(n) * 3000;
            let mut packet = |marker: bool, nal: &[u8]| {
                let p = rtp(seq, ts, marker, nal);
                sock.send_to(&p, ("127.0.0.1", port)).unwrap();
                seq = seq.wrapping_add(1);
            };
            if n.is_multiple_of(30) {
                packet(false, &[0x67, 0x42, 0xc0, 0x1f, 0xda]);
                packet(false, &[0x68, 0xce, 0x3c, 0x80]);
                packet(true, &[0x65, 0x88, n]);
            } else {
                packet(true, &[0x41, 0x9a, n]);
            }
        };
        // Without awaiting, so that the first 45 are there at once.
        (0..45).for_each(&mut send);
        let mut got: Vec<(bool, u8)> = Vec::new();
        for n in 45..100 {
            tokio::time::sleep(Duration::from_millis(5)).await;
            send(n);
            tokio::time::sleep(Duration::from_millis(5)).await;
            while let Ok(ev) = rx.try_recv() {
                if let VideoEvent::Frame { key, data, .. } = ev {
                    got.push((key, *data.last().unwrap()));
                }
            }
        }
        run.abort();
        assert_eq!(got.last(), Some(&(false, 99)), "{got:?}");
        for w in got.windows(2) {
            assert!(
                w[1].0 || w[1].1 == w[0].1 + 1,
                "a gap without a keyframe after it: {got:?}"
            );
        }
    }

    /// Codecs of the configs a UDP stream on `port` delivers while two
    /// cameras send to it, how many frames came through, and the last
    /// `video.sources` report. `pick` is set to `pick_later` after 400 ms.
    async fn two_cameras(
        port: u16,
        pick_later: Option<&str>,
    ) -> (Vec<String>, usize, Option<String>) {
        let (tx, mut rx) = mpsc::channel(64);
        let url = url::Url::parse(&format!("udp://127.0.0.1:{port}")).unwrap();
        let (pick_tx, pick) = watch::channel(None);
        let run = tokio::spawn(async move { run_udp(&url, tx, pick).await });
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        let a = tokio::spawn(camera(port, &[0x67, 0x42, 0xc0, 0x1f, 0xda], 5));
        tokio::time::sleep(std::time::Duration::from_millis(12)).await;
        let b = tokio::spawn(camera(port, &[0x67, 0x64, 0x00, 0x28, 0xac], 5));
        let (mut codecs, mut frames, mut sources) = (Vec::new(), 0, None);
        let start = tokio::time::Instant::now();
        let end = start + std::time::Duration::from_millis(900);
        let mut picked = pick_later.is_none();
        while let Ok(Some(ev)) = tokio::time::timeout_at(end, rx.recv()).await {
            if !picked && start.elapsed() > std::time::Duration::from_millis(400) {
                picked = true;
                pick_tx.send_replace(pick_later.map(String::from));
            }
            match ev {
                VideoEvent::Config { codec, .. } => codecs.push(codec),
                VideoEvent::Frame { .. } => frames += 1,
                VideoEvent::Status {
                    code: "video.sources",
                    detail,
                } => sources = detail,
                _ => {}
            }
        }
        a.abort();
        b.abort();
        run.abort();
        (codecs, frames, sources)
    }

    /// Two cameras sending to the same port must not take turns on screen.
    #[tokio::test]
    async fn two_senders_one_port_show_one_camera() {
        let (codecs, frames, sources) = two_cameras(45_611, None).await;
        assert_eq!(codecs, ["avc1.42c01f"], "{codecs:?}");
        // Every frame of the first camera, not just its keyframes.
        assert!(frames > 80, "frames {frames}");
        let s: serde_json::Value =
            serde_json::from_str(&sources.expect("sources reported")).unwrap();
        assert_eq!(s["port"], 45_611);
        assert_eq!(s["sources"].as_array().unwrap().len(), 2, "{s}");
    }

    /// Picking the other sender switches to it and stays there.
    #[tokio::test]
    async fn pick_the_other_sender() {
        // Both cameras send from 127.0.0.1, so they are told apart by port.
        let port = 45_613;
        let (tx, mut rx) = mpsc::channel(64);
        let url = url::Url::parse(&format!("udp://127.0.0.1:{port}")).unwrap();
        let (pick_tx, pick) = watch::channel(None);
        let run = tokio::spawn(async move { run_udp(&url, tx, pick).await });
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        let a = tokio::spawn(camera(port, &[0x67, 0x42, 0xc0, 0x1f, 0xda], 5));
        tokio::time::sleep(std::time::Duration::from_millis(12)).await;
        let b = tokio::spawn(camera(port, &[0x67, 0x64, 0x00, 0x28, 0xac], 5));
        let mut codecs = Vec::new();
        let mut other = None;
        let end = tokio::time::Instant::now() + std::time::Duration::from_millis(1200);
        while let Ok(Some(ev)) = tokio::time::timeout_at(end, rx.recv()).await {
            match ev {
                VideoEvent::Config { codec, .. } => codecs.push(codec),
                VideoEvent::Status {
                    code: "video.sources",
                    detail: Some(d),
                } if other.is_none() => {
                    let s: serde_json::Value = serde_json::from_str(&d).unwrap();
                    let shown = s["shown"].as_str().unwrap().to_string();
                    let o = s["sources"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .map(|v| v.as_str().unwrap().to_string())
                        .find(|v| *v != shown)
                        .unwrap();
                    pick_tx.send_replace(Some(o.clone()));
                    other = Some(o);
                }
                _ => {}
            }
        }
        a.abort();
        b.abort();
        run.abort();
        assert!(other.is_some(), "no sources report");
        assert_eq!(codecs, ["avc1.42c01f", "avc1.640028"], "{codecs:?}");
    }

    /// Codecs each view's configs carry, and its last `video.sources` report.
    async fn watch_view(
        url: &str,
        until: tokio::time::Instant,
    ) -> (Vec<String>, usize, Option<String>) {
        let (tx, mut rx) = mpsc::channel(64);
        let url = url::Url::parse(url).unwrap();
        let run = tokio::spawn(async move { run_udp(&url, tx, watch::channel(None).1).await });
        let (mut codecs, mut frames, mut sources) = (Vec::new(), 0, None);
        while let Ok(Some(ev)) = tokio::time::timeout_at(until, rx.recv()).await {
            match ev {
                VideoEvent::Config { codec, .. } => codecs.push(codec),
                VideoEvent::Frame { .. } => frames += 1,
                VideoEvent::Status {
                    code: "video.sources",
                    detail,
                } => sources = detail,
                _ => {}
            }
        }
        run.abort();
        (codecs, frames, sources)
    }

    /// One sender opened in a view of its own (`?from=`): that view shows
    /// only it, and the port's main view moves on to the other sender.
    #[tokio::test]
    async fn a_sender_in_its_own_view() {
        let port = 45_615;
        let a = tokio::spawn(camera(port, &[0x67, 0x42, 0xc0, 0x1f, 0xda], 5));
        tokio::time::sleep(std::time::Duration::from_millis(12)).await;
        let b = tokio::spawn(camera(port, &[0x67, 0x64, 0x00, 0x28, 0xac], 5));
        // Both cameras send from 127.0.0.1 (200 frames each); find their ports.
        let probe = watch_view(
            &format!("udp://127.0.0.1:{port}"),
            tokio::time::Instant::now() + std::time::Duration::from_millis(700),
        )
        .await;
        let s: serde_json::Value = serde_json::from_str(&probe.2.expect("sources")).unwrap();
        let shown = s["shown"].as_str().unwrap().to_string();
        let other = s["sources"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_str().unwrap().to_string())
            .find(|v| *v != shown)
            .unwrap();
        let end = tokio::time::Instant::now() + std::time::Duration::from_millis(2500);
        let own = tokio::spawn({
            let url = format!("udp://127.0.0.1:{port}?from={other}");
            async move { watch_view(&url, end).await }
        });
        let main = tokio::spawn({
            let url = format!("udp://127.0.0.1:{port}");
            async move { watch_view(&url, end).await }
        });
        let (own, main) = (own.await.unwrap(), main.await.unwrap());
        a.abort();
        b.abort();
        // The probe showed the other camera, so the main view keeps it.
        let probed = probe.0[0].clone();
        assert_eq!(own.0.len(), 1, "own view {own:?}");
        assert_ne!(own.0[0], probed, "own view {own:?}");
        assert_eq!(main.0, [probed], "main view {main:?}");
        assert!(own.1 > 50, "own view frames {}", own.1);
        assert!(main.1 > 50, "main view frames {}", main.1);
        // The main view never lists the sender that has its own view.
        assert!(main.2.is_none(), "main view sources {:?}", main.2);
    }

    /// RTCP from the camera on the port below (ffmpeg sends it to port + 1)
    /// is not video: it must not show up as a second sender here.
    #[test]
    fn rtcp_is_not_a_video_sender() {
        // Sender report: V=2, RC=0, PT=200, length 6, SSRC, NTP/RTP timestamps, counts.
        let mut sr = vec![0x80, 200, 0x00, 0x06, 0x12, 0x34, 0x56, 0x78];
        sr.extend_from_slice(&[0; 20]);
        assert_eq!(Format::of(&sr), None);
        // Receiver report, SDES and BYE too.
        for pt in [201u8, 202, 203] {
            let p = [0x81, pt, 0x00, 0x02, 0, 0, 0, 1, 0, 0, 0, 0];
            assert_eq!(Format::of(&p), None, "pt {pt}");
        }
        // H.264 RTP (dynamic payload type 96), with and without the marker bit.
        let rtp = [0x80, 96, 0x00, 0x01, 0, 0, 0, 0, 0, 0, 0, 1, 0x65];
        assert_eq!(Format::of(&rtp), Some(Format::Rtp));
        let marked = [0x80, 0x80 | 96, 0x00, 0x01, 0, 0, 0, 0, 0, 0, 0, 1, 0x65];
        assert_eq!(Format::of(&marked), Some(Format::Rtp));
    }

    fn addr(s: &str) -> SocketAddr {
        s.parse().unwrap()
    }

    /// The vehicle moves to another network (UAVcast interface failover):
    /// the same stream arrives from a new address. It takes over without a
    /// "several senders" notice.
    #[test]
    fn sender_address_change_is_not_a_second_camera() {
        let (wifi, modem) = (addr("192.168.1.20:40000"), addr("100.64.0.7:40000"));
        let t = Instant::now();
        let ms = |n| t + Duration::from_millis(n);
        let mut s = Senders::default();
        assert_eq!(s.accept(wifi, 1, None, t), Verdict::Switched);
        assert_eq!(s.report(5600, t), None);
        assert_eq!(s.accept(wifi, 1, None, ms(100)), Verdict::Take);
        assert_eq!(s.accept(modem, 1, None, ms(1700)), Verdict::Switched);
        assert_eq!(s.report(5600, ms(1700)), None);
        assert_eq!(s.accept(modem, 1, None, ms(1720)), Verdict::Take);
        assert_eq!(s.report(5600, ms(2300)), None);
    }

    #[test]
    fn senders_keep_one_and_fail_over() {
        let (a, b) = (addr("10.0.0.1:4000"), addr("10.0.0.2:4000"));
        let t = Instant::now();
        let ms = |n| t + Duration::from_millis(n);
        let mut s = Senders::default();
        assert_eq!(s.accept(a, 1, None, t), Verdict::Switched);
        assert_eq!(s.accept(b, 2, None, ms(10)), Verdict::Drop);
        assert_eq!(s.accept(a, 1, None, ms(20)), Verdict::Take);
        let r: serde_json::Value = serde_json::from_str(&s.report(5600, ms(20)).unwrap()).unwrap();
        assert_eq!(r["shown"], "10.0.0.1");
        assert_eq!(r["sources"], serde_json::json!(["10.0.0.1", "10.0.0.2"]));
        // Unchanged: not reported again.
        assert_eq!(s.report(5600, ms(600)), None);
        // The same sender restarting its stream starts the picture over.
        assert_eq!(s.accept(a, 9, None, ms(700)), Verdict::Switched);
        // A picked sender takes over at once, and keeps the picture.
        assert_eq!(s.accept(b, 2, Some("10.0.0.2"), ms(800)), Verdict::Switched);
        assert_eq!(s.accept(a, 9, Some("10.0.0.2"), ms(810)), Verdict::Drop);
        // The one shown goes quiet: the other takes over.
        assert_eq!(
            s.accept(a, 9, Some("10.0.0.2"), ms(2400)),
            Verdict::Switched
        );
        // Only one left sending: the notice clears, once.
        let r: serde_json::Value =
            serde_json::from_str(&s.report(5600, ms(6000)).unwrap()).unwrap();
        assert_eq!(r["sources"], serde_json::json!(["10.0.0.1"]));
        assert_eq!(s.accept(a, 9, None, ms(6100)), Verdict::Take);
        assert_eq!(s.report(5600, ms(6600)), None);
    }

    #[tokio::test]
    async fn mpeg_ts_over_udp_plays() {
        use crate::ts::tests::Mux;
        let port = 5718;
        let url = url::Url::parse(&format!("udp://127.0.0.1:{port}")).unwrap();
        let (tx, mut rx) = mpsc::channel(64);
        let (_pick_tx, pick) = watch::channel(None);
        let view = tokio::spawn(async move { run_udp(&url, tx, pick).await });
        let send = tokio::spawn(async move {
            let s = UdpSocket::bind("127.0.0.1:0").await.unwrap();
            let mut m = Mux::new(0x1b);
            let sps = [0x67u8, 0x42, 0xc0, 0x1f, 0xda];
            let pps = [0x68u8, 0xce, 0x3c, 0x80];
            for i in 0..40u64 {
                let mut es = Vec::new();
                for n in [&sps[..], &pps[..], &[0x65, 1, 2, 3][..]] {
                    es.extend_from_slice(&[0, 0, 0, 1]);
                    es.extend_from_slice(n);
                }
                let mut dgram = m.psi();
                for p in m.pes(i * 3000, &es, true) {
                    dgram.extend(p);
                }
                let _ = s.send_to(&dgram, ("127.0.0.1", port)).await;
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        });
        let mut got = (false, 0, None);
        let until = Instant::now() + Duration::from_secs(3);
        while Instant::now() < until && got.1 < 3 {
            match tokio::time::timeout(Duration::from_millis(500), rx.recv()).await {
                Ok(Some(VideoEvent::Config { codec, .. })) => got.0 = codec == "avc1.42c01f",
                Ok(Some(VideoEvent::Frame { .. })) => got.1 += 1,
                Ok(Some(VideoEvent::Status {
                    code: "video.stats",
                    detail,
                })) => got.2 = detail,
                _ => {}
            }
        }
        send.abort();
        view.abort();
        assert!(got.0, "no H.264 config");
        assert!(got.1 >= 3, "frames: {}", got.1);
        let _ = got.2;
    }

    /// RTP audio packets (payload type `pt`, 20 ms each) from 127.0.0.1 to `port`.
    async fn microphone(port: u16, pt: u8, n: u32) {
        let s = UdpSocket::bind("127.0.0.1:0").await.unwrap();
        let mut ts = 0u32;
        for i in 0..n {
            let mut p = rtp(i as u16, ts, false, &[0xfc, 0xff, 0xfe, i as u8]);
            p[1] = pt;
            p[8..12].copy_from_slice(&0xa0d1_0001u32.to_be_bytes());
            let _ = s.send_to(&p, ("127.0.0.1", port)).await;
            ts = ts.wrapping_add(960);
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
    }

    /// Audio configs and audio frames a UDP stream on `port` passes on while
    /// a camera sends video and sound, with sound on from `on_after` ms (never: None).
    async fn sound_run(port: u16, on_after: Option<u64>) -> (Vec<String>, usize, usize) {
        let (tx, mut rx) = mpsc::channel(256);
        let url = url::Url::parse(&format!("udp://127.0.0.1:{port}")).unwrap();
        let (audio_tx, audio) = watch::channel(on_after == Some(0));
        let run =
            tokio::spawn(
                async move { run_udp_audio(&url, tx, watch::channel(None).1, audio).await },
            );
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        let cam = tokio::spawn(camera(port, &[0x67, 0x42, 0xc0, 0x1f, 0xda], 5));
        let mic = tokio::spawn(microphone(port + AUDIO_PORT_OFFSET, 97, 60));
        if let Some(ms) = on_after.filter(|&ms| ms > 0) {
            tokio::spawn(async move {
                tokio::time::sleep(std::time::Duration::from_millis(ms)).await;
                audio_tx.send_replace(true);
                // Keep the switch held so it doesn't count as dropped.
                tokio::time::sleep(std::time::Duration::from_secs(5)).await;
                drop(audio_tx);
            });
        } else {
            std::mem::forget(audio_tx);
        }
        let (mut configs, mut audio_frames, mut video_frames) = (Vec::new(), 0, 0);
        let end = tokio::time::Instant::now() + std::time::Duration::from_millis(1000);
        while let Ok(Some(ev)) = tokio::time::timeout_at(end, rx.recv()).await {
            match ev {
                VideoEvent::AudioConfig {
                    codec, sample_rate, ..
                } => configs.push(format!("{codec}/{sample_rate}")),
                VideoEvent::Audio { data, .. } => {
                    assert_eq!(data.len(), 4);
                    audio_frames += 1
                }
                VideoEvent::Frame { .. } => video_frames += 1,
                _ => {}
            }
        }
        cam.abort();
        mic.abort();
        run.abort();
        (configs, audio_frames, video_frames)
    }

    #[tokio::test]
    async fn udp_sound_on_the_port_plus_two() {
        let (configs, audio, video) = sound_run(45_640, Some(0)).await;
        assert_eq!(configs, ["opus/48000"]);
        assert!(audio > 20, "{audio} audio frames");
        assert!(video > 20, "{video} video frames");
    }

    /// A sound port another program holds is tried again: the UI hears it
    /// is busy once, then that it is free once the program lets it go, and
    /// the sound plays.
    #[tokio::test]
    async fn udp_sound_port_busy_then_free() {
        let port = 45_670;
        let mut blocker =
            Some(std::net::UdpSocket::bind(("127.0.0.1", port + AUDIO_PORT_OFFSET)).unwrap());
        let (tx, mut rx) = mpsc::channel(256);
        let url = url::Url::parse(&format!("udp://127.0.0.1:{port}")).unwrap();
        let (audio_tx, audio) = watch::channel(true);
        let run =
            tokio::spawn(
                async move { run_udp_audio(&url, tx, watch::channel(None).1, audio).await },
            );
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        // Sound is taken only from the sender of the picture shown.
        let cam = tokio::spawn(camera(port, &[0x67, 0x42, 0xc0, 0x1f, 0xda], 30));
        let (mut busy, mut listening, mut audio_frames) = (0, 0, 0);
        let mut mic = None;
        let end = tokio::time::Instant::now() + std::time::Duration::from_secs(10);
        while let Ok(Some(ev)) = tokio::time::timeout_at(end, rx.recv()).await {
            match ev {
                VideoEvent::Status {
                    code: "audio.portBusy",
                    ..
                } => {
                    busy += 1;
                    // The other program lets the port go.
                    blocker = None;
                }
                VideoEvent::Status {
                    code: "audio.listening",
                    ..
                } => {
                    listening += 1;
                    mic = Some(tokio::spawn(microphone(port + AUDIO_PORT_OFFSET, 97, 40)));
                }
                VideoEvent::Audio { .. } => {
                    audio_frames += 1;
                    if audio_frames > 5 {
                        break;
                    }
                }
                _ => {}
            }
        }
        drop(blocker);
        cam.abort();
        if let Some(m) = mic {
            m.abort();
        }
        run.abort();
        drop(audio_tx);
        assert_eq!(busy, 1, "busy said once");
        assert_eq!(listening, 1);
        assert!(audio_frames > 5, "{audio_frames} audio frames");
    }

    /// A port busy only for a moment (a view letting it go) is not reported.
    #[test]
    fn sound_port_busy_for_a_moment_says_nothing() {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_time()
            .build()
            .unwrap();
        rt.block_on(async {
            let t0 = tokio::time::Instant::now();
            let e = std::io::Error::from(std::io::ErrorKind::AddrInUse);
            let mut b = SoundBusy::default();
            let (ev, again) = b.opened(Some(&e), 5600, t0);
            assert!(ev.is_none());
            assert_eq!(again, Some(t0 + SOUND_RETRY_SOON));
            // Free again before it was said: listening, no retry.
            let (ev, again) = b.opened(None, 5600, t0 + Duration::from_millis(500));
            assert!(matches!(ev, Some(VideoEvent::Status { code: "audio.listening", .. })));
            assert!(again.is_none());
            // Busy past SOUND_BUSY_SAY: said once, then tried every SOUND_RETRY.
            let (ev, _) = b.opened(Some(&e), 5600, t0);
            assert!(ev.is_none());
            let t1 = t0 + SOUND_BUSY_SAY;
            let (ev, again) = b.opened(Some(&e), 5600, t1);
            assert!(matches!(ev, Some(VideoEvent::Status { code: "audio.portBusy", detail: Some(ref d) }) if d.starts_with("5602:")));
            assert_eq!(again, Some(t1 + SOUND_RETRY));
            assert!(b.opened(Some(&e), 5600, t1 + SOUND_RETRY).0.is_none());
            let (ev, _) = b.opened(None, 5600, t1 + SOUND_RETRY * 2);
            assert!(matches!(ev, Some(VideoEvent::Status { code: "audio.listening", .. })));
            // Not a busy port (no port above 65533): said once, never tried again.
            let e = std::io::Error::from(std::io::ErrorKind::InvalidInput);
            let (ev, again) = SoundBusy::default().opened(Some(&e), 65_534, t0);
            assert!(matches!(ev, Some(VideoEvent::Status { code: "audio.failed", .. })));
            assert!(again.is_none());
        });
    }

    #[tokio::test]
    async fn udp_sound_off_passes_no_audio() {
        let (configs, audio, video) = sound_run(45_650, None).await;
        assert!(configs.is_empty() && audio == 0, "{configs:?} {audio}");
        assert!(video > 20);
    }

    #[tokio::test]
    async fn udp_sound_turned_on_while_playing() {
        let (configs, audio, video) = sound_run(45_660, Some(400)).await;
        assert_eq!(configs, ["opus/48000"]);
        assert!(audio > 5 && audio < 45, "{audio} audio frames");
        assert!(video > 20);
    }

    #[test]
    fn sound_port_tells_codecs_and_skips_video() {
        let (tx, _) = broadcast::channel(4);
        let hub = Arc::new(Hub {
            tx: tx.clone(),
            pinned: Mutex::new(HashMap::new()),
            task: tokio::runtime::Builder::new_current_thread()
                .build()
                .unwrap()
                .block_on(async { tokio::spawn(async {}).abort_handle() }),
            failed: false.into(),
        });
        let mut snd = SoundPort {
            _hub: hub,
            rx: tx.subscribe(),
            ssrc: None,
            codec: None,
            base: 0,
            video: Vec::new(),
        };
        let pkt = |pt: u8, ssrc: u32, ts: u32, len: usize| {
            let mut p = rtp(1, ts, false, &vec![0x11; len]);
            p[1] = pt;
            p[8..12].copy_from_slice(&ssrc.to_be_bytes());
            p
        };
        // G.711 µ-law: config, then a frame 20 ms later.
        let ev = snd.push(&pkt(0, 1, 1000, 160), None);
        assert!(
            matches!(&ev[0], VideoEvent::AudioConfig { codec, sample_rate: 8000, channels: 1, .. } if codec == "ulaw")
        );
        let ev = snd.push(&pkt(0, 1, 1160, 160), None);
        assert!(matches!(
            &ev[..],
            [VideoEvent::Audio {
                timestamp_us: 20_000,
                ..
            }]
        ));
        // A sender with video-sized packets is left out from then on.
        assert!(snd.push(&pkt(96, 2, 0, 1400), None).is_empty());
        assert!(snd.push(&pkt(96, 2, 0, 100), None).is_empty());
        // RTCP is not sound.
        let mut rtcp = pkt(0, 1, 0, 20);
        rtcp[1] = 200;
        assert!(snd.push(&rtcp, None).is_empty());
        // Video in packets small enough to pass as sound: an H.264 FU-A
        // fragment of 900 bytes, or the SSRC of the video being shown.
        let mut fu = pkt(96, 4, 0, 900);
        fu[12] = 0x7c;
        fu[13] = 0x85;
        assert!(snd.push(&fu, None).is_empty());
        assert!(snd.push(&pkt(96, 4, 0, 100), None).is_empty());
        assert!(snd.push(&pkt(0, 5, 0, 160), Some(5)).is_empty());
        let mut h265 = pkt(96, 6, 0, 800);
        h265[12] = 49 << 1;
        h265[13] = 1;
        assert!(snd.push(&h265, None).is_empty());
        // Big Opus frames are still sound.
        let mut big = pkt(97, 7, 0, 1000);
        big[12] = 0xfc;
        assert!(matches!(
            &snd.push(&big, None)[0],
            VideoEvent::AudioConfig { .. }
        ));
        // AAC as UAVcast Pro sends it: one stereo frame per packet, its header
        // taken off. The config is the AudioSpecificConfig of 48 kHz stereo.
        let aac = |pt: u8, ssrc: u32, ts: u32, frames: &[&[u8]]| {
            let mut body = ((frames.len() * 16) as u16).to_be_bytes().to_vec();
            for f in frames {
                body.extend_from_slice(&((f.len() as u16) << 3).to_be_bytes());
            }
            body.extend(frames.concat());
            let mut p = rtp(1, ts, true, &body);
            p[1] = 0x80 | pt;
            p[8..12].copy_from_slice(&ssrc.to_be_bytes());
            p
        };
        let stereo = [0x21u8, 0x10, 0x05, 0x40];
        let ev = snd.push(&aac(98, 8, 5000, &[&stereo]), None);
        assert!(matches!(
            &ev[..],
            [VideoEvent::AudioConfig { codec, sample_rate: 48000, channels: 2, description },
             VideoEvent::Audio { timestamp_us: 0, data }]
                if codec == "mp4a.40.2" && description == &[0x11, 0x90] && data == &stereo
        ));
        let ev = snd.push(&aac(98, 8, 5000 + 48 * 1024, &[&stereo]), None);
        assert!(matches!(
            &ev[..],
            [VideoEvent::Audio {
                timestamp_us: 1_024_000,
                ..
            }]
        ));
        // A damaged packet is left out and doesn't turn the sound into Opus.
        assert!(snd.push(&pkt(98, 8, 6000, 90), None).is_empty());
        assert_eq!(snd.push(&aac(98, 8, 7000, &[&stereo]), None).len(), 1);
        // Also when it is bigger than any Opus packet, or looks like video.
        assert!(snd.push(&pkt(98, 8, 8000, 1400), None).is_empty());
        let mut nal = pkt(98, 8, 9000, 900);
        nal[12] = 0x01;
        assert!(snd.push(&nal, None).is_empty());
        assert_eq!(snd.push(&aac(98, 8, 10000, &[&stereo]), None).len(), 1);
        // The first packet came damaged: taken for Opus, or for video when big,
        // until a whole one comes.
        for (ssrc, len) in [(20, 90), (21, 1400)] {
            snd.push(&pkt(98, ssrc, 0, len), None);
            let ev = snd.push(&aac(98, ssrc, 1024, &[&stereo]), None);
            assert!(
                matches!(&ev[0], VideoEvent::AudioConfig { codec, .. } if codec == "mp4a.40.2")
            );
            assert_eq!(ev.len(), 2);
            assert!(snd.push(&pkt(98, ssrc, 2048, len), None).is_empty());
        }
        // 16 frames in one packet: the headers' length reads as an H.264 slice.
        let small: &[u8] = &[0x21; 50];
        let ev = snd.push(&aac(98, 22, 0, &[small; 16]), None);
        assert_eq!(ev.len(), 17);
        // Another sender: mono, a first frame that opens with filler, then
        // several frames in one packet bigger than any Opus packet.
        let filler = [0xdeu8, 0x02, 0x00];
        assert!(snd.push(&aac(97, 9, 0, &[&filler]), None).is_empty());
        let mono = [0x01u8; 500];
        let ev = snd.push(&aac(97, 9, 1024, &[&mono, &mono, &mono]), None);
        assert!(
            matches!(&ev[0], VideoEvent::AudioConfig { channels: 1, description, .. } if description == &[0x11, 0x88])
        );
        assert_eq!(ev.len(), 4);
        assert!(matches!(
            &ev[3],
            VideoEvent::Audio { timestamp_us: 42_666, data } if data == &mono
        ));
        // Another sender with Opus: configured again.
        let ev = snd.push(&pkt(97, 3, 5, 80), None);
        assert!(
            matches!(&ev[0], VideoEvent::AudioConfig { codec, sample_rate: 48000, channels: 2, .. } if codec == "opus")
        );
    }
}
