//! Send a stream on to other apps: RTP over UDP to one address, an RTSP
//! server they can play, a live service ([`crate::live`]), and a recording. It
//! takes the same events the UI decodes (an avcC/hvcC config, then
//! length-prefixed access units), so a received stream passes through
//! untouched and the UI's HUD encoder only has to hand over what WebCodecs
//! produced. Nothing here decodes or encodes.

use std::net::{IpAddr, SocketAddr, UdpSocket};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;

use base64::Engine;
use serde::Serialize;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{broadcast, mpsc, watch};

use crate::live::{Live, LiveOptions, LiveStatus};
use crate::record::Recorder;
use crate::{h264, h265, VideoError, VideoEvent};

/// RTP payload size: fits a 1500-byte Ethernet frame with room for VPN and
/// tunnel headers.
const MTU: usize = 1200;
/// Dynamic RTP payload type, as every camera and GCS expects.
const PT: u8 = 96;

/// One video track: codec, its parameter sets and how NALs are framed.
#[derive(Debug, Clone, PartialEq)]
pub struct Track {
    pub codec: String,
    pub hevc: bool,
    /// The avcC/hvcC record as received.
    pub config: Vec<u8>,
    pub width: u32,
    pub height: u32,
    /// Bytes in each NAL length prefix.
    len_size: usize,
    /// Parameter set NALs (VPS, SPS, PPS order as in the record).
    params: Vec<Vec<u8>>,
}

impl Track {
    pub fn new(codec: &str, config: &[u8], width: u32, height: u32) -> Option<Self> {
        let hevc = codec.starts_with("hvc1") || codec.starts_with("hev1");
        if !hevc && !codec.starts_with("avc1") {
            return None;
        }
        let (len_size, params) = if hevc {
            parse_hvcc(config)?
        } else {
            parse_avcc(config)?
        };
        Some(Self {
            codec: codec.to_string(),
            hevc,
            config: config.to_vec(),
            width,
            height,
            len_size,
            params,
        })
    }

    fn param(&self, t: u8) -> Option<&[u8]> {
        self.params
            .iter()
            .find(|n| self.nal_type(n) == t)
            .map(|n| n.as_slice())
    }

    fn nal_type(&self, nal: &[u8]) -> u8 {
        if self.hevc {
            h265::nal_type(nal)
        } else {
            h264::nal_type(nal)
        }
    }

    fn is_param(&self, nal: &[u8]) -> bool {
        let t = self.nal_type(nal);
        if self.hevc {
            matches!(t, h265::NAL_VPS | h265::NAL_SPS | h265::NAL_PPS)
        } else {
            matches!(t, h264::NAL_SPS | h264::NAL_PPS)
        }
    }

    /// The NALs of one access unit, without the length prefixes.
    fn nals<'a>(&self, au: &'a [u8]) -> Vec<&'a [u8]> {
        let mut out = Vec::new();
        let mut i = 0;
        while i + self.len_size <= au.len() {
            let mut n = 0usize;
            for b in &au[i..i + self.len_size] {
                n = (n << 8) | *b as usize;
            }
            i += self.len_size;
            if n == 0 || i + n > au.len() {
                break;
            }
            out.push(&au[i..i + n]);
            i += n;
        }
        out
    }

    /// Append an access unit with start codes instead of lengths: a delimiter
    /// first, and the parameter sets in front of a keyframe that has none.
    pub(crate) fn annex_b(&self, key: bool, au: &[u8], out: &mut Vec<u8>) {
        const START: [u8; 4] = [0, 0, 0, 1];
        out.extend_from_slice(&START);
        if self.hevc {
            out.extend_from_slice(&[h265::NAL_AUD << 1, 1, 0x50]);
        } else {
            out.extend_from_slice(&[h264::NAL_AUD, 0xf0]);
        }
        let nals = self.nals(au);
        let mut put = |n: &[u8]| {
            out.extend_from_slice(&START);
            out.extend_from_slice(n);
        };
        if key && !nals.iter().any(|n| self.is_param(n)) {
            self.params.iter().for_each(|p| put(p));
        }
        let aud = if self.hevc {
            h265::NAL_AUD
        } else {
            h264::NAL_AUD
        };
        for n in nals {
            if self.nal_type(n) != aud {
                put(n);
            }
        }
    }

    /// SDP media description for this track. `port` is 0 for RTSP.
    pub fn sdp(&self, conn: &str, port: u16, control: Option<&str>) -> String {
        let b64 = |b: &[u8]| base64::engine::general_purpose::STANDARD.encode(b);
        let ip6 = conn.contains(':');
        let mut s = format!(
            "v=0\r\no=- 0 0 IN {v} {conn}\r\ns=MavCraft\r\nc=IN {v} {conn}\r\nt=0 0\r\n",
            v = if ip6 { "IP6" } else { "IP4" }
        );
        s += &format!("m=video {port} RTP/AVP {PT}\r\n");
        if self.hevc {
            s += &format!("a=rtpmap:{PT} H265/90000\r\na=fmtp:{PT} ");
            let parts: Vec<String> = [
                ("sprop-vps", h265::NAL_VPS),
                ("sprop-sps", h265::NAL_SPS),
                ("sprop-pps", h265::NAL_PPS),
            ]
            .iter()
            .filter_map(|(k, t)| self.param(*t).map(|p| format!("{k}={}", b64(p))))
            .collect();
            s += &parts.join(";");
            s += "\r\n";
        } else {
            let sps = self.param(h264::NAL_SPS).unwrap_or(&[]);
            let pps = self.param(h264::NAL_PPS).unwrap_or(&[]);
            let pli = if sps.len() >= 4 {
                format!("{:02X}{:02X}{:02X}", sps[1], sps[2], sps[3])
            } else {
                "42E01F".into()
            };
            s += &format!(
                "a=rtpmap:{PT} H264/90000\r\na=fmtp:{PT} packetization-mode=1;profile-level-id={pli};sprop-parameter-sets={},{}\r\n",
                b64(sps),
                b64(pps)
            );
        }
        if let Some(c) = control {
            s += &format!("a=control:{c}\r\n");
        }
        if self.width > 0 {
            s += &format!("a=framesize:{PT} {}-{}\r\n", self.width, self.height);
        }
        s
    }
}

fn parse_avcc(c: &[u8]) -> Option<(usize, Vec<Vec<u8>>)> {
    if c.len() < 7 || c[0] != 1 {
        return None;
    }
    let len_size = (c[4] & 3) as usize + 1;
    let mut params = Vec::new();
    let mut i = 5;
    for count_mask in [0x1f, 0xff] {
        let n = (*c.get(i)? & count_mask) as usize;
        i += 1;
        for _ in 0..n {
            let l = u16::from_be_bytes([*c.get(i)?, *c.get(i + 1)?]) as usize;
            params.push(c.get(i + 2..i + 2 + l)?.to_vec());
            i += 2 + l;
        }
    }
    Some((len_size, params))
}

fn parse_hvcc(c: &[u8]) -> Option<(usize, Vec<Vec<u8>>)> {
    if c.len() < 23 {
        return None;
    }
    let len_size = (c[21] & 3) as usize + 1;
    let arrays = c[22] as usize;
    let mut params = Vec::new();
    let mut i = 23;
    for _ in 0..arrays {
        let n = u16::from_be_bytes([*c.get(i + 1)?, *c.get(i + 2)?]) as usize;
        i += 3;
        for _ in 0..n {
            let l = u16::from_be_bytes([*c.get(i)?, *c.get(i + 1)?]) as usize;
            params.push(c.get(i + 2..i + 2 + l)?.to_vec());
            i += 2 + l;
        }
    }
    Some((len_size, params))
}

/// One access unit as RTP packets.
#[derive(Debug)]
pub struct Au {
    pub key: bool,
    pub packets: Vec<Vec<u8>>,
}

/// RTP packetiser (RFC 6184 / RFC 7798): single NAL units, and
/// fragmentation units for NALs bigger than [`MTU`]. Parameter sets go in
/// front of every keyframe, so a player can join at any keyframe.
pub struct Packetizer {
    ssrc: u32,
    seq: u16,
}

impl Packetizer {
    pub fn new(ssrc: u32) -> Self {
        Self {
            ssrc,
            seq: (ssrc >> 16) as u16,
        }
    }

    pub fn packetize(&mut self, t: &Track, key: bool, ts_us: i64, au: &[u8]) -> Au {
        let ts = (ts_us.wrapping_mul(9) / 100) as u32;
        let mut nals = t.nals(au);
        if key && !nals.iter().any(|n| t.is_param(n)) {
            let mut with: Vec<&[u8]> = t.params.iter().map(|p| p.as_slice()).collect();
            with.append(&mut nals);
            nals = with;
        }
        // Access unit delimiters mean nothing to an RTP receiver.
        nals.retain(|n| {
            let ty = t.nal_type(n);
            ty != if t.hevc { h265::NAL_AUD } else { h264::NAL_AUD }
        });
        let mut payloads: Vec<Vec<u8>> = Vec::new();
        for nal in nals {
            if nal.len() <= MTU {
                payloads.push(nal.to_vec());
                continue;
            }
            let hdr = if t.hevc { 2 } else { 1 };
            if nal.len() <= hdr {
                continue;
            }
            let body = &nal[hdr..];
            let chunks: Vec<&[u8]> = body.chunks(MTU - hdr - 1).collect();
            let last = chunks.len() - 1;
            for (i, c) in chunks.into_iter().enumerate() {
                let se = if i == 0 { 0x80 } else { 0 } | if i == last { 0x40 } else { 0 };
                let mut p = Vec::with_capacity(c.len() + 3);
                if t.hevc {
                    p.push((nal[0] & 0x81) | (49 << 1));
                    p.push(nal[1]);
                    p.push(se | ((nal[0] >> 1) & 0x3f));
                } else {
                    p.push((nal[0] & 0xe0) | 28);
                    p.push(se | (nal[0] & 0x1f));
                }
                p.extend_from_slice(c);
                payloads.push(p);
            }
        }
        let n = payloads.len();
        let packets = payloads
            .into_iter()
            .enumerate()
            .map(|(i, p)| {
                let mut b = Vec::with_capacity(12 + p.len());
                b.push(0x80);
                b.push(PT | if i + 1 == n { 0x80 } else { 0 });
                b.extend_from_slice(&self.seq.to_be_bytes());
                b.extend_from_slice(&ts.to_be_bytes());
                b.extend_from_slice(&self.ssrc.to_be_bytes());
                b.extend_from_slice(&p);
                self.seq = self.seq.wrapping_add(1);
                b
            })
            .collect();
        Au { key, packets }
    }
}

/// Where the stream goes.
#[derive(Debug, Clone, Default, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OutputOptions {
    /// `host:port` to send RTP to (unicast or multicast).
    pub udp: Option<String>,
    pub rtsp: Option<RtspOptions>,
    /// Publish to an RTMP(S) or SRT server.
    pub live: Option<LiveOptions>,
}

#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RtspOptions {
    pub port: u16,
    /// Listen on every network, not only this computer.
    pub lan: bool,
    /// Path of the stream, e.g. `/hud`.
    pub path: String,
}

/// Counters for the UI.
#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OutputStats {
    pub frames: u64,
    pub bytes: u64,
    pub rtsp_clients: usize,
    pub width: u32,
    pub height: u32,
    pub codec: Option<String>,
    pub recording: Option<String>,
    /// Why recording stopped, if it failed.
    pub error: Option<String>,
    pub live: Option<LiveStatus>,
}

/// A running output. Feed it with [`Output::event`]; drop it to stop.
pub struct Output {
    track: Option<Track>,
    track_tx: watch::Sender<Option<Track>>,
    aus: broadcast::Sender<Arc<Au>>,
    pack: Packetizer,
    udp: Option<(UdpSocket, SocketAddr)>,
    rtsp: Option<tokio::task::JoinHandle<()>>,
    live: Option<Live>,
    clients: Arc<AtomicUsize>,
    frames: AtomicU64,
    bytes: AtomicU64,
    recorder: Option<Recorder>,
    /// Names the next recording file; `None` when not recording.
    record_name: Option<Box<dyn Fn() -> PathBuf + Send>>,
    saved: Vec<PathBuf>,
    error: Option<String>,
}

impl Output {
    /// Open the sockets. Must run inside a Tokio runtime (the RTSP server is a task).
    pub async fn start(
        opts: &OutputOptions,
        record_name: Option<Box<dyn Fn() -> PathBuf + Send>>,
    ) -> Result<Self, VideoError> {
        let io = |what: &str, e: std::io::Error| VideoError::Source(format!("{what}: {e}"));
        let udp = match opts.udp.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            Some(target) => {
                // Players listen on IPv4 (`udp://@:5600`), while `localhost`
                // is `::1` first on most computers.
                let to = tokio::net::lookup_host(target)
                    .await
                    .map_err(|e| io(target, e))?
                    .min_by_key(SocketAddr::is_ipv6)
                    .ok_or_else(|| VideoError::Source(format!("{target}: no address")))?;
                let bind: SocketAddr = if to.is_ipv6() {
                    "[::]:0".parse().unwrap()
                } else {
                    "0.0.0.0:0".parse().unwrap()
                };
                let s = UdpSocket::bind(bind).map_err(|e| io("udp", e))?;
                if let IpAddr::V4(v4) = to.ip() {
                    if v4.is_multicast() {
                        let _ = s.set_multicast_ttl_v4(4);
                    }
                }
                let _ = s.set_nonblocking(true);
                Some((s, to))
            }
            None => None,
        };
        let live = match &opts.live {
            Some(l) => Some(Live::start(l).map_err(VideoError::Live)?),
            None => None,
        };
        let (track_tx, _) = watch::channel(None);
        // A few frames of slack per client; a client further behind skips to
        // the next keyframe rather than adding delay.
        let (aus, _) = broadcast::channel(16);
        let clients = Arc::new(AtomicUsize::new(0));
        let rtsp = match &opts.rtsp {
            Some(r) => {
                let ip: IpAddr = if r.lan {
                    IpAddr::from([0, 0, 0, 0])
                } else {
                    IpAddr::from([127, 0, 0, 1])
                };
                let l = TcpListener::bind((ip, r.port))
                    .await
                    .map_err(|e| io(&format!("RTSP port {}", r.port), e))?;
                Some(tokio::spawn(serve(
                    l,
                    track_tx.subscribe(),
                    aus.clone(),
                    clients.clone(),
                    normalise_path(&r.path),
                )))
            }
            None => None,
        };
        Ok(Self {
            track: None,
            track_tx,
            aus,
            pack: Packetizer::new(ssrc()),
            udp,
            rtsp,
            live,
            clients,
            frames: AtomicU64::new(0),
            bytes: AtomicU64::new(0),
            recorder: None,
            record_name,
            saved: Vec::new(),
            error: None,
        })
    }

    pub fn event(&mut self, ev: &VideoEvent) -> Result<(), VideoError> {
        match ev {
            VideoEvent::Config {
                codec,
                description,
                width,
                height,
            } => self.config(codec, description, *width, *height),
            VideoEvent::Frame {
                key,
                timestamp_us,
                data,
            } => self.frame(*key, *timestamp_us, data),
            // Sound goes to a live service only.
            VideoEvent::AudioConfig { .. } | VideoEvent::Audio { .. } => {
                if let Some(l) = &self.live {
                    l.sound(ev);
                }
                Ok(())
            }
            VideoEvent::Status { .. } => Ok(()),
        }
    }

    pub fn config(
        &mut self,
        codec: &str,
        desc: &[u8],
        width: u32,
        height: u32,
    ) -> Result<(), VideoError> {
        let t = Track::new(codec, desc, width, height)
            .ok_or_else(|| VideoError::Source(format!("can't send {codec} on")))?;
        if self.track.as_ref() == Some(&t) {
            return Ok(());
        }
        // An MP4 track has one config: a new one starts a new file.
        self.close_recording();
        if let Some(l) = &self.live {
            l.track(&t);
        }
        self.track_tx.send_replace(Some(t.clone()));
        self.track = Some(t);
        self.open_recording()
    }

    fn open_recording(&mut self) -> Result<(), VideoError> {
        let (Some(name), Some(t)) = (&self.record_name, &self.track) else {
            return Ok(());
        };
        let r = Recorder::create(&name(), &t.codec, &t.config, t.width, t.height);
        match r {
            Ok(r) => {
                self.recorder = Some(r);
                Ok(())
            }
            Err(e) => {
                self.record_name = None;
                self.error = Some(e.to_string());
                Err(e)
            }
        }
    }

    fn close_recording(&mut self) {
        if let Some(r) = self.recorder.take() {
            match r.finish() {
                Ok((p, n)) if n > 0 => self.saved.push(p),
                Ok((p, _)) => {
                    let _ = std::fs::remove_file(p);
                }
                Err(e) => log::warn!("output recording: {e}"),
            }
        }
    }

    pub fn frame(&mut self, key: bool, ts_us: i64, data: &[u8]) -> Result<(), VideoError> {
        let Some(t) = &self.track else {
            return Ok(());
        };
        self.frames.fetch_add(1, Ordering::Relaxed);
        self.bytes.fetch_add(data.len() as u64, Ordering::Relaxed);
        if self.udp.is_some() || self.rtsp.is_some() {
            let au = Arc::new(self.pack.packetize(t, key, ts_us, data));
            if let Some((s, to)) = &self.udp {
                for p in &au.packets {
                    // Never block the video path: a full socket buffer drops the packet.
                    let _ = s.send_to(p, to);
                }
            }
            if self.clients.load(Ordering::Relaxed) > 0 {
                let _ = self.aus.send(au);
            }
        }
        if let Some(l) = &self.live {
            l.frame(key, ts_us, data);
        }
        if let Some(r) = self.recorder.as_mut() {
            if let Err(e) = r.push(key, ts_us, data) {
                self.close_recording();
                self.record_name = None;
                self.error = Some(e.to_string());
                return Err(e);
            }
        }
        Ok(())
    }

    /// Sound from a capture device: interleaved 16-bit samples.
    pub fn pcm(&self, rate: u32, channels: u16, data: &[u8]) {
        if let Some(l) = &self.live {
            l.pcm(rate, channels, data);
        }
    }

    /// Forget the sound so far: it comes from another camera from now on, or
    /// was turned off.
    pub fn clear_sound(&self) {
        if let Some(l) = &self.live {
            l.clear_sound();
        }
    }

    /// The file being recorded to.
    pub fn recording(&self) -> Option<PathBuf> {
        Some(self.recorder.as_ref()?.path().to_path_buf())
    }

    pub fn stats(&self) -> OutputStats {
        OutputStats {
            frames: self.frames.load(Ordering::Relaxed),
            bytes: self.bytes.load(Ordering::Relaxed),
            rtsp_clients: self.clients.load(Ordering::Relaxed),
            width: self.track.as_ref().map(|t| t.width).unwrap_or(0),
            height: self.track.as_ref().map(|t| t.height).unwrap_or(0),
            codec: self.track.as_ref().map(|t| t.codec.clone()),
            recording: self.recording().map(|p| p.display().to_string()),
            error: self.error.clone(),
            live: self.live.as_ref().map(|l| l.status()),
        }
    }

    /// SDP that players (VLC, ffplay) open to receive the UDP output.
    pub fn udp_sdp(&self) -> Option<String> {
        let (_, to) = self.udp.as_ref()?;
        Some(
            self.track
                .as_ref()?
                .sdp(&to.ip().to_string(), to.port(), None),
        )
    }

    /// Stop. Returns the recordings it finished.
    pub fn finish(mut self) -> Vec<PathBuf> {
        self.close_recording();
        std::mem::take(&mut self.saved)
    }
}

impl Drop for Output {
    fn drop(&mut self) {
        if let Some(h) = self.rtsp.take() {
            h.abort();
        }
        self.close_recording();
    }
}

fn ssrc() -> u32 {
    let t = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.subsec_nanos() ^ d.as_secs() as u32)
        .unwrap_or(0x4d43);
    t.wrapping_mul(2_654_435_761) | 1
}

fn normalise_path(p: &str) -> String {
    let p = p.trim().trim_matches('/');
    if p.is_empty() {
        "/".into()
    } else {
        format!("/{p}")
    }
}

// ------------------------------------------------------------------ RTSP

/// Accept RTSP clients until aborted. Aborting drops the client tasks too.
async fn serve(
    l: TcpListener,
    track: watch::Receiver<Option<Track>>,
    aus: broadcast::Sender<Arc<Au>>,
    clients: Arc<AtomicUsize>,
    path: String,
) {
    let mut set = tokio::task::JoinSet::new();
    loop {
        tokio::select! {
            r = l.accept() => match r {
                Ok((s, peer)) => {
                    let _ = s.set_nodelay(true);
                    let (t, a, c, p) = (track.clone(), aus.clone(), clients.clone(), path.clone());
                    set.spawn(async move {
                        if let Err(e) = client(s, peer, t, a, c, p).await {
                            log::debug!("rtsp out: {peer}: {e}");
                        }
                    });
                }
                Err(e) => {
                    log::warn!("rtsp out: accept: {e}");
                    tokio::time::sleep(Duration::from_millis(200)).await;
                }
            },
            Some(_) = set.join_next(), if !set.is_empty() => {}
        }
    }
}

#[derive(Debug, Default)]
struct Request {
    method: String,
    url: String,
    headers: Vec<(String, String)>,
}

impl Request {
    fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.as_str())
    }
}

/// Read requests, skipping interleaved data (RTCP receiver reports) the
/// client sends on the same connection.
async fn read_requests(
    rd: tokio::net::tcp::OwnedReadHalf,
    tx: mpsc::Sender<Request>,
) -> std::io::Result<()> {
    let mut rd = BufReader::new(rd);
    loop {
        let first = {
            let buf = rd.fill_buf().await?;
            if buf.is_empty() {
                return Ok(());
            }
            buf[0]
        };
        if first == b'$' {
            let mut hdr = [0u8; 4];
            rd.read_exact(&mut hdr).await?;
            let n = u16::from_be_bytes([hdr[2], hdr[3]]) as usize;
            let mut skip = vec![0u8; n];
            rd.read_exact(&mut skip).await?;
            continue;
        }
        let Some(line) = read_line_bounded(&mut rd).await? else {
            return Ok(());
        };
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        let mut parts = line.split_whitespace();
        let mut req = Request {
            method: parts.next().unwrap_or("").to_string(),
            url: parts.next().unwrap_or("").to_string(),
            headers: Vec::new(),
        };
        let mut body = 0usize;
        loop {
            let Some(h) = read_line_bounded(&mut rd).await? else {
                return Ok(());
            };
            let h = h.trim_end();
            if h.is_empty() {
                break;
            }
            if req.headers.len() >= 64 {
                return Err(std::io::Error::other("too many headers"));
            }
            if let Some((k, v)) = h.split_once(':') {
                let (k, v) = (k.trim().to_string(), v.trim().to_string());
                if k.eq_ignore_ascii_case("content-length") {
                    body = v.parse().unwrap_or(0).min(64 * 1024);
                }
                req.headers.push((k, v));
            }
        }
        if body > 0 {
            let mut skip = vec![0u8; body];
            rd.read_exact(&mut skip).await?;
        }
        if tx.send(req).await.is_err() {
            return Ok(());
        }
    }
}

/// Longest request or header line accepted. Reading stops there, so a
/// client that never sends a newline can't grow the buffer.
const MAX_LINE: u64 = 4096;

/// One line (with its newline), at most [`MAX_LINE`] bytes; `None` at the end.
async fn read_line_bounded(
    rd: &mut BufReader<tokio::net::tcp::OwnedReadHalf>,
) -> std::io::Result<Option<String>> {
    let mut buf = Vec::new();
    let n = (&mut *rd)
        .take(MAX_LINE + 1)
        .read_until(b'\n', &mut buf)
        .await?;
    if n == 0 {
        return Ok(None);
    }
    if !buf.ends_with(b"\n") {
        return Err(std::io::Error::other(if n as u64 > MAX_LINE {
            "request line too long"
        } else {
            "connection closed mid-line"
        }));
    }
    Ok(Some(String::from_utf8_lossy(&buf).into_owned()))
}

/// A viewer that stops reading for this long is dropped, so a stalled TCP
/// connection can't hold its session open.
const WRITE_TIMEOUT: Duration = Duration::from_secs(3);

async fn write_all_timeout(
    wr: &mut tokio::net::tcp::OwnedWriteHalf,
    b: &[u8],
) -> std::io::Result<()> {
    tokio::time::timeout(WRITE_TIMEOUT, wr.write_all(b))
        .await
        .map_err(|_| std::io::Error::other("viewer stopped reading"))?
}

enum Transport {
    Tcp { channel: u8 },
    Udp { sock: UdpSocket, to: SocketAddr },
}

/// The path part of an RTSP URL, without a trailing slash or track control.
fn url_path(url: &str) -> String {
    let rest = url
        .strip_prefix("rtsp://")
        .or_else(|| url.strip_prefix("rtsps://"))
        .unwrap_or(url);
    let p = match rest.find('/') {
        Some(i) if url.starts_with("rtsp") => &rest[i..],
        Some(_) => rest,
        None => "/",
    };
    let p = p.split('?').next().unwrap_or("/");
    let p = p.trim_end_matches('/');
    let p = p.strip_suffix("/trackID=0").unwrap_or(p);
    if p.is_empty() {
        "/".into()
    } else {
        p.into()
    }
}

/// Track the client counter for as long as a client plays.
struct Playing(Arc<AtomicUsize>);
impl Playing {
    fn new(c: Arc<AtomicUsize>) -> Self {
        c.fetch_add(1, Ordering::Relaxed);
        Self(c)
    }
}
impl Drop for Playing {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::Relaxed);
    }
}

async fn client(
    s: TcpStream,
    peer: SocketAddr,
    mut track: watch::Receiver<Option<Track>>,
    aus: broadcast::Sender<Arc<Au>>,
    clients: Arc<AtomicUsize>,
    path: String,
) -> std::io::Result<()> {
    let local = s.local_addr()?;
    let (rd, mut wr) = s.into_split();
    let (tx, mut reqs) = mpsc::channel(4);
    let reader = tokio::spawn(read_requests(rd, tx));
    let _reader = AbortHandle(reader);
    let session = format!("{:08X}", ssrc());
    let mut transport: Option<Transport> = None;
    let mut playing: Option<(broadcast::Receiver<Arc<Au>>, Playing)> = None;
    let mut wait_key = true;
    loop {
        tokio::select! {
            req = reqs.recv() => {
                let Some(req) = req else { return Ok(()) };
                let cseq = req.header("CSeq").unwrap_or("0").to_string();
                let mut extra = String::new();
                let mut body = String::new();
                let mut code = "200 OK";
                let mut close = false;
                let ours = url_path(&req.url) == path || path == "/";
                match req.method.as_str() {
                    "OPTIONS" => extra += "Public: OPTIONS, DESCRIBE, SETUP, PLAY, PAUSE, TEARDOWN, GET_PARAMETER, SET_PARAMETER\r\n",
                    "DESCRIBE" if !ours => code = "404 Not Found",
                    "DESCRIBE" => {
                        // The encoder may still be starting: wait a little for its first config.
                        let t = tokio::time::timeout(Duration::from_secs(5), track.wait_for(|t| t.is_some()))
                            .await
                            .ok()
                            .and_then(|r| r.ok().map(|t| t.clone()))
                            .flatten();
                        // Remember what this viewer was told: a later change ends its session.
                        track.borrow_and_update();
                        match t {
                            Some(t) => {
                                body = t.sdp(&local.ip().to_string(), 0, Some("trackID=0"));
                                let base = req.url.trim_end_matches('/');
                                extra += &format!("Content-Base: {base}/\r\nContent-Type: application/sdp\r\n");
                            }
                            None => code = "503 Service Unavailable",
                        }
                    }
                    "SETUP" => {
                        let th = req.header("Transport").unwrap_or("").to_string();
                        if th.contains("RTP/AVP/TCP") || th.contains("interleaved") {
                            let ch = th
                                .split(';')
                                .find_map(|p| p.trim().strip_prefix("interleaved="))
                                .and_then(|v| v.split('-').next()?.parse().ok())
                                .unwrap_or(0u8);
                            transport = Some(Transport::Tcp { channel: ch });
                            extra += &format!("Transport: RTP/AVP/TCP;unicast;interleaved={}-{}\r\n", ch, ch.wrapping_add(1));
                        } else if th.contains("multicast") {
                            code = "461 Unsupported Transport";
                        } else if let Some(port) = th
                            .split(';')
                            .find_map(|p| p.trim().strip_prefix("client_port="))
                            .and_then(|v| v.split('-').next()?.parse::<u16>().ok())
                        {
                            let bind = SocketAddr::new(local.ip(), 0);
                            let sock = UdpSocket::bind(bind)?;
                            let _ = sock.set_nonblocking(true);
                            let sp = sock.local_addr()?.port();
                            extra += &format!(
                                "Transport: RTP/AVP;unicast;client_port={}-{};server_port={}-{}\r\n",
                                port, port.wrapping_add(1), sp, sp.wrapping_add(1)
                            );
                            transport = Some(Transport::Udp { sock, to: SocketAddr::new(peer.ip(), port) });
                        } else {
                            code = "461 Unsupported Transport";
                        }
                        if code.starts_with("200") {
                            extra += &format!("Session: {session};timeout=60\r\n");
                        }
                    }
                    "PLAY" if transport.is_none() => code = "455 Method Not Valid in This State",
                    "PLAY" => {
                        extra += &format!("Session: {session}\r\nRange: npt=0.000-\r\n");
                        if playing.is_none() {
                            playing = Some((aus.subscribe(), Playing::new(clients.clone())));
                            wait_key = true;
                        }
                    }
                    "PAUSE" => {
                        extra += &format!("Session: {session}\r\n");
                        playing = None;
                    }
                    "GET_PARAMETER" | "SET_PARAMETER" => extra += &format!("Session: {session}\r\n"),
                    "TEARDOWN" => {
                        extra += &format!("Session: {session}\r\n");
                        close = true;
                    }
                    _ => code = "501 Not Implemented",
                }
                let mut resp = format!("RTSP/1.0 {code}\r\nCSeq: {cseq}\r\nServer: MavCraft\r\n{extra}");
                if !body.is_empty() {
                    resp += &format!("Content-Length: {}\r\n", body.len());
                }
                resp += "\r\n";
                resp += &body;
                write_all_timeout(&mut wr, resp.as_bytes()).await?;
                if close {
                    return Ok(());
                }
            }
            // A new codec or parameter sets: this viewer's SDP no longer fits.
            // Close so the player connects again and gets the new one.
            r = track.changed(), if playing.is_some() => {
                if r.is_err() || track.borrow_and_update().is_some() {
                    return Ok(());
                }
            }
            au = async {
                match playing.as_mut() {
                    Some((rx, _)) => rx.recv().await,
                    None => std::future::pending().await,
                }
            } => {
                let au = match au {
                    Ok(au) => au,
                    // Too far behind: skip to the next keyframe instead of adding delay.
                    Err(broadcast::error::RecvError::Lagged(_)) => {
                        wait_key = true;
                        continue;
                    }
                    Err(broadcast::error::RecvError::Closed) => return Ok(()),
                };
                if wait_key && !au.key {
                    continue;
                }
                wait_key = false;
                match &transport {
                    Some(Transport::Tcp { channel }) => {
                        let mut buf = Vec::with_capacity(au.packets.iter().map(|p| p.len() + 4).sum());
                        for p in &au.packets {
                            buf.push(b'$');
                            buf.push(*channel);
                            buf.extend_from_slice(&(p.len() as u16).to_be_bytes());
                            buf.extend_from_slice(p);
                        }
                        write_all_timeout(&mut wr, &buf).await?;
                    }
                    Some(Transport::Udp { sock, to }) => {
                        for p in &au.packets {
                            let _ = sock.send_to(p, to);
                        }
                    }
                    None => {}
                }
            }
        }
    }
}

struct AbortHandle(tokio::task::JoinHandle<std::io::Result<()>>);
impl Drop for AbortHandle {
    fn drop(&mut self) {
        self.0.abort();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::rtp::H264Depacketizer;
    use tokio::io::AsyncReadExt;

    // From x264, 320x240 baseline.
    const SPS: [u8; 24] = [
        0x67, 0x42, 0xc0, 0x0d, 0xd9, 0x01, 0x41, 0xfb, 0x01, 0x10, 0x00, 0x00, 0x03, 0x00, 0x10,
        0x00, 0x00, 0x03, 0x03, 0x20, 0xf1, 0x42, 0xa4, 0x80,
    ];
    const PPS: [u8; 5] = [0x68, 0xcb, 0x83, 0xcb, 0x20];

    fn track() -> Track {
        Track::new(
            "avc1.42c00d",
            &h264::avcc_from_sps_pps(&SPS, &PPS),
            320,
            240,
        )
        .unwrap()
    }

    fn au(nals: &[&[u8]]) -> Vec<u8> {
        let mut v = Vec::new();
        for n in nals {
            v.extend_from_slice(&(n.len() as u32).to_be_bytes());
            v.extend_from_slice(n);
        }
        v
    }

    #[test]
    fn avcc_parses() {
        let t = track();
        assert_eq!(t.len_size, 4);
        assert_eq!(t.params, vec![SPS.to_vec(), PPS.to_vec()]);
    }

    #[test]
    fn keyframe_gets_parameter_sets_and_big_nals_fragment() {
        let t = track();
        let mut idr = vec![0x65u8];
        idr.extend((0..5000).map(|i| (i % 251) as u8));
        let p = Packetizer::new(1).packetize(&t, true, 1_000_000, &au(&[&idr]));
        assert!(p.key);
        // SPS, PPS, then the IDR in FU-A pieces.
        assert_eq!(p.packets[0][12], 0x67);
        assert_eq!(p.packets[1][12], 0x68);
        assert_eq!(p.packets[2][12] & 0x1f, 28);
        assert!(p.packets.iter().all(|x| x.len() <= MTU + 12));
        // Marker only on the last packet.
        let marks: Vec<bool> = p.packets.iter().map(|x| x[1] & 0x80 != 0).collect();
        assert_eq!(marks.iter().filter(|m| **m).count(), 1);
        assert!(marks[marks.len() - 1]);
        // 1 s at 90 kHz.
        assert_eq!(
            u32::from_be_bytes(p.packets[0][4..8].try_into().unwrap()),
            90_000
        );
    }

    #[test]
    fn round_trip_through_our_own_receiver() {
        let t = track();
        let mut idr = vec![0x65u8];
        idr.extend((0..3000).map(|i| (i % 200) as u8));
        let slice = [0x41u8, 1, 2, 3, 4];
        let mut pk = Packetizer::new(7);
        let mut d = H264Depacketizer::new();
        let mut events = Vec::new();
        for (k, ts, a) in [
            (true, 0, au(&[&idr])),
            (false, 40_000, au(&[&slice])),
            (false, 80_000, au(&[&slice])),
        ] {
            for p in pk.packetize(&t, k, ts, &a).packets {
                events.extend(d.push(&p));
            }
        }
        let frames: Vec<_> = events
            .iter()
            .filter_map(|e| match e {
                VideoEvent::Frame { key, data, .. } => Some((*key, data.clone())),
                _ => None,
            })
            .collect();
        assert!(events
            .iter()
            .any(|e| matches!(e, VideoEvent::Config { .. })));
        assert!(frames[0].0, "first frame is the keyframe");
        assert!(frames[0].1.windows(idr.len()).any(|w| w == idr.as_slice()));
    }

    #[test]
    fn sdp_has_parameter_sets() {
        let s = track().sdp("127.0.0.1", 5700, None);
        assert!(s.contains("m=video 5700 RTP/AVP 96"));
        assert!(s.contains("profile-level-id=42C00D"));
        assert!(s.contains("sprop-parameter-sets=Z0LADdkBQfsBEAAAAwAQAAADAyDxQqSA,aMuDyyA="));
    }

    #[test]
    fn paths() {
        assert_eq!(url_path("rtsp://1.2.3.4:8554/hud"), "/hud");
        assert_eq!(url_path("rtsp://1.2.3.4:8554/hud/"), "/hud");
        assert_eq!(url_path("rtsp://1.2.3.4:8554/hud/trackID=0"), "/hud");
        assert_eq!(url_path("rtsp://1.2.3.4:8554"), "/");
        assert_eq!(normalise_path("hud"), "/hud");
    }

    /// A real RTSP client (retina, the one MavCraft plays with) receives the output.
    #[tokio::test]
    async fn rtsp_server_plays_in_retina() {
        let port = {
            let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            l.local_addr().unwrap().port()
        };
        let opts = OutputOptions {
            udp: None,
            live: None,
            rtsp: Some(RtspOptions {
                port,
                lan: false,
                path: "/hud".into(),
            }),
        };
        let mut out = Output::start(&opts, None).await.unwrap();
        let t = track();
        out.config(&t.codec, &t.config, 1280, 720).unwrap();
        let feeder = tokio::spawn(async move {
            let mut idr = vec![0x65u8, 0x88];
            idr.extend((0..4000).map(|i| (i % 255) as u8));
            for i in 0..200i64 {
                let key = i % 10 == 0;
                let a = if key {
                    au(&[&idr])
                } else {
                    au(&[&[0x41, 0x9a, 1, 2, 3]])
                };
                out.frame(key, i * 40_000, &a).unwrap();
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            out
        });
        let (tx, mut rx) = mpsc::channel(64);
        let url = format!("rtsp://127.0.0.1:{port}/hud");
        let run = tokio::spawn(async move { crate::run(&url, tx).await });
        let got = tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                match rx.recv().await {
                    Some(VideoEvent::Frame { key: true, .. }) => return true,
                    Some(_) => {}
                    None => return false,
                }
            }
        })
        .await
        .unwrap_or(false);
        run.abort();
        let out = feeder.await.unwrap();
        assert!(got, "retina got a keyframe from the RTSP output");
        assert_eq!(out.stats().frames, 200);
    }

    async fn rtsp_out(port: u16) -> Output {
        let opts = OutputOptions {
            udp: None,
            live: None,
            rtsp: Some(RtspOptions {
                port,
                lan: false,
                path: "/hud".into(),
            }),
        };
        Output::start(&opts, None).await.unwrap()
    }

    fn free_port() -> u16 {
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        l.local_addr().unwrap().port()
    }

    /// A request line with no end is cut off, not buffered without limit.
    #[tokio::test]
    async fn endless_request_line_is_dropped() {
        let port = free_port();
        let _out = rtsp_out(port).await;
        let mut s = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        let junk = vec![b'A'; 64 * 1024];
        let _ = s.write_all(&junk).await;
        let mut buf = [0u8; 64];
        let n = tokio::time::timeout(Duration::from_secs(3), s.read(&mut buf))
            .await
            .expect("server closed the connection");
        assert!(matches!(n, Ok(0) | Err(_)), "{n:?}");
    }

    /// A playing viewer is disconnected when the codec changes, so it can
    /// fetch the new SDP.
    #[tokio::test]
    async fn codec_change_ends_rtsp_sessions() {
        let port = free_port();
        let mut out = rtsp_out(port).await;
        let t = track();
        out.config(&t.codec, &t.config, 320, 240).unwrap();
        let mut s = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        let url = format!("rtsp://127.0.0.1:{port}/hud");
        let reqs = [
            format!("DESCRIBE {url} RTSP/1.0\r\nCSeq: 1\r\n\r\n"),
            format!("SETUP {url}/trackID=0 RTSP/1.0\r\nCSeq: 2\r\nTransport: RTP/AVP/TCP;unicast;interleaved=0-1\r\n\r\n"),
            format!("PLAY {url} RTSP/1.0\r\nCSeq: 3\r\n\r\n"),
        ];
        let mut buf = vec![0u8; 4096];
        for r in reqs {
            s.write_all(r.as_bytes()).await.unwrap();
            let n = s.read(&mut buf).await.unwrap();
            assert!(
                buf[..n].starts_with(b"RTSP/1.0 200"),
                "{}",
                String::from_utf8_lossy(&buf[..n])
            );
        }
        // Same SPS/PPS but a different size: a new track.
        out.config(&t.codec, &t.config, 640, 480).unwrap();
        let closed = tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                match s.read(&mut buf).await {
                    Ok(0) | Err(_) => return true,
                    Ok(_) => {}
                }
            }
        })
        .await
        .unwrap_or(false);
        assert!(closed);
    }

    /// The UDP output plays in our own UDP receiver.
    #[tokio::test]
    async fn udp_output_plays() {
        let port = {
            let s = std::net::UdpSocket::bind("127.0.0.1:0").unwrap();
            s.local_addr().unwrap().port()
        };
        let (tx, mut rx) = mpsc::channel(64);
        let url = format!("udp://127.0.0.1:{port}");
        let run = tokio::spawn(async move { crate::run(&url, tx).await });
        tokio::time::sleep(Duration::from_millis(200)).await;
        let opts = OutputOptions {
            udp: Some(format!("127.0.0.1:{port}")),
            rtsp: None,
            live: None,
        };
        let mut out = Output::start(&opts, None).await.unwrap();
        let t = track();
        out.config(&t.codec, &t.config, 1280, 720).unwrap();
        assert!(out.udp_sdp().unwrap().contains(&format!("m=video {port} ")));
        let got = tokio::time::timeout(Duration::from_secs(5), async {
            let mut i = 0i64;
            loop {
                let key = i % 5 == 0;
                let a = if key {
                    au(&[&[0x65, 0x88, 1, 2, 3]])
                } else {
                    au(&[&[0x41, 0x9a, 1]])
                };
                out.frame(key, i * 40_000, &a).unwrap();
                i += 1;
                tokio::time::sleep(Duration::from_millis(20)).await;
                while let Ok(ev) = rx.try_recv() {
                    if matches!(ev, VideoEvent::Frame { key: true, .. }) {
                        return true;
                    }
                }
            }
        })
        .await
        .unwrap_or(false);
        run.abort();
        assert!(got);
    }
}
