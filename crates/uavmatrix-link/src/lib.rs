//! Ground-station side of the UAVmatrix direct link: connects to a drone
//! running UAVcast-Pro over iroh (QUIC, hole-punched, relay fallback), with no
//! port forwarding or VPN. Used by the MavCraft ground station and Fleet Connect.
//!
//! Both ends are identified by a public key, the "Connect ID". The drone side
//! is part of UAVcast-Pro; this crate holds the ground side, [`Link::start`],
//! and the wire format both sides share. MAVLink and video are carried as
//! unreliable QUIC datagrams so nothing queues behind a lost packet.
//!
//! Datagram layout: one channel byte followed by the raw UDP payload. A packet
//! too large for one datagram is split into fragments (see [`split`]), so the
//! camera's RTP packet size never has to be tuned for the link. The full
//! protocol is described in this crate's README.
//!
//! The UAVcast web dashboard is reachable through the same connection: each TCP
//! connection the browser makes becomes one reliable QUIC stream to a fixed list
//! of local ports on the drone (see [`DRONE_WEB_PORTS`]).
use std::{
    collections::HashMap,
    net::{Ipv4Addr, SocketAddr},
    path::Path,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use anyhow::{Context, Result};
use bytes::{BufMut, Bytes, BytesMut};
use iroh::{
    endpoint::{presets, Connection, QuicTransportConfig, RecvStream, SendStream},
    Endpoint, EndpointAddr, EndpointId, RelayMode, RelayUrl, SecretKey,
};
pub use iroh::{Endpoint as LinkEndpoint, EndpointId as LinkId};
use serde::Serialize;
use tokio::{
    net::{TcpListener, TcpStream, UdpSocket},
    task::{JoinHandle, JoinSet},
};
use tracing::{info, warn};

pub const ALPN: &[u8] = b"uavmatrix/link/0";

/// MAVLink, both directions.
pub const CH_MAVLINK: u8 = 0;
/// Video RTP, drone -> GCS. Camera N uses `CH_VIDEO + N`.
pub const CH_VIDEO: u8 = 1;
/// Sound RTP (Opus or AAC), drone -> GCS. Camera N's sound uses `CH_AUDIO + N`,
/// sent with the same access as its video.
pub const CH_AUDIO: u8 = 0x21;
/// A display name (UTF-8). GCS -> drone: this device's name, shown in the
/// approval list. Drone -> GCS: the board name the owner set in UAVcast, sent
/// only once this device is approved.
pub const CH_HELLO: u8 = 0x7d;
/// Drone -> GCS: the device's current [`LinkAccess`], then 1 if it is view
/// only, then 1 if the web dashboard is shared with it, then (while pending)
/// the approval code as a little-endian u32.
pub const CH_CTRL: u8 = 0x7e;
/// Drone -> GCS: the brand of the drone's software ("UAVcast", "Acme"), UTF-8,
/// sent only once this device is approved. Drones from before brands never
/// send it.
pub const CH_BRAND: u8 = 0x7b;
/// GCS to drone: MAVLink with a send-time stamp (u32 LE, ms since this
/// connection started on the ground, wrapping), so the drone can drop commands
/// that arrive late. Sent only to a drone that announces [`CAP_STAMPED`].
pub const CH_STAMPED: u8 = 0x7c;
/// Control flag (byte 7 of a control payload): the drone accepts [`CH_STAMPED`].
pub const CAP_STAMPED: u8 = 1;
/// A stamped command older than this (relative to the fastest the path has
/// been lately) is dropped by the drone.
pub const MAX_COMMAND_AGE_MS: i64 = 1500;

/// First byte of a ground-opened stream: a TCP connection to a drone port,
/// which follows as a big-endian u16.
const STREAM_TCP: u8 = 1;

/// Drone ports the web dashboard needs: only the UAVcast web interface. It
/// serves the Rust API and camera pages on its own origin (`/rust-api`,
/// `/media`), so each drone is one origin on the ground computer and one
/// drone's page can never call another drone. Nothing else on the drone is
/// reachable through the link.
pub const DRONE_WEB_PORTS: [u16; 1] = [80];

/// Default local ports. The drone side listens on these; mavlink-router and
/// the camera pipeline send to them.
pub const DRONE_MAVLINK_PORT: u16 = 12552;
pub const DRONE_VIDEO_PORT: u16 = 12560;

/// Relay both ends use to find each other and as fallback when no direct path
/// exists: UAVmatrix's own `iroh-relay` server.
/// `None` would use the iroh project's public servers.
/// `UAVCAST_LINK_RELAY` overrides it at runtime, e.g. for a development relay.
pub const DEFAULT_RELAY: Option<&str> = Some("https://rs.srv1.uavmatrix.com");

/// The relay to use, from `UAVCAST_LINK_RELAY` or [`DEFAULT_RELAY`]. The
/// value `off` uses no relay at all (tests, or a LAN with known addresses).
pub fn configured_relay() -> Result<Option<RelayUrl>> {
    let from_env = std::env::var("UAVCAST_LINK_RELAY")
        .ok()
        .filter(|v| !v.trim().is_empty());
    if from_env.as_deref().map(str::trim) == Some("off") {
        return Ok(None);
    }
    match from_env.as_deref().or(DEFAULT_RELAY) {
        Some(url) => Ok(Some(
            url.trim()
                .parse()
                .with_context(|| format!("invalid relay URL {url}"))?,
        )),
        None => Ok(None),
    }
}

/// `UAVCAST_LINK_RELAY=off`: no relay and no address lookup service.
fn relay_off() -> bool {
    std::env::var("UAVCAST_LINK_RELAY").is_ok_and(|v| v.trim() == "off")
}

/// Outgoing datagrams beyond this are dropped oldest-first. Stale video is
/// worse than lost video, so it is not large, but it must hold one full video
/// frame: the camera hands a frame over in a single burst.
const DATAGRAM_SEND_BUFFER: usize = 384 * 1024;
const RECONNECT_DELAY: Duration = Duration::from_secs(2);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(20);
/// When nothing has come from the drone for this long, the path is taken to be
/// stalled, and what the GCS sends is dropped rather than queued: QUIC (and the
/// relay's stream) would deliver it late, in a burst, when the path returns.
pub const STALL: Duration = Duration::from_millis(1500);

/// Load the endpoint's secret key, creating it on first run.
pub fn load_or_create_key(path: &Path) -> Result<SecretKey> {
    match std::fs::read(path) {
        Ok(bytes) => {
            let bytes: [u8; 32] = bytes
                .as_slice()
                .try_into()
                .ok()
                .with_context(|| format!("link key {} is corrupt", path.display()))?;
            Ok(SecretKey::from_bytes(&bytes))
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            let key = SecretKey::generate();
            if let Some(dir) = path.parent() {
                std::fs::create_dir_all(dir)?;
            }
            // Private from the first byte: the key is this computer's identity.
            let mut options = std::fs::OpenOptions::new();
            options.write(true).create_new(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                options.mode(0o600);
            }
            let mut file = options
                .open(path)
                .with_context(|| format!("creating link key {}", path.display()))?;
            std::io::Write::write_all(&mut file, &key.to_bytes())?;
            file.sync_all()?;
            Ok(key)
        }
        Err(e) => Err(e).with_context(|| format!("reading link key {}", path.display())),
    }
}

/// Bind an iroh endpoint. `accept` is true on the drone.
pub async fn bind(key: SecretKey, accept: bool) -> Result<Endpoint> {
    let transport = QuicTransportConfig::builder()
        .keep_alive_interval(Duration::from_secs(3))
        .max_idle_timeout(Some(Duration::from_secs(15).try_into()?))
        .datagram_send_buffer_size(DATAGRAM_SEND_BUFFER)
        .build();
    // With our own relay there is no public lookup service involved: both ends
    // know the relay, and the ground side dials the drone through it.
    let builder = match configured_relay()? {
        None if relay_off() => Endpoint::builder(presets::Minimal).relay_mode(RelayMode::Disabled),
        Some(relay) => {
            Endpoint::builder(presets::Minimal).relay_mode(RelayMode::Custom(relay.into()))
        }
        None => Endpoint::builder(presets::N0),
    };
    let mut builder = builder
        .secret_key(key)
        .transport_config(transport)
        .crypto_provider(crypto_provider());
    if accept {
        builder = builder.alpns(vec![ALPN.to_vec()]);
    }
    Ok(builder.bind().await?)
}

/// TLS for the link: aws-lc-rs with the post-quantum hybrid X25519MLKEM768
/// offered first. Drones on iroh 1.7+ offer it too (ring ML-KEM); an older
/// drone (iroh 1.6 and earlier, plain ring) falls back to a classical group.
pub fn crypto_provider() -> Arc<rustls::crypto::CryptoProvider> {
    Arc::new(rustls::crypto::aws_lc_rs::default_provider())
}

fn frame(channel: u8, payload: &[u8]) -> Bytes {
    let mut buf = BytesMut::with_capacity(payload.len() + 1);
    buf.put_u8(channel);
    buf.put_slice(payload);
    buf.freeze()
}

/// Set on the channel byte of a fragment. Fragment layout:
/// `[channel | FRAG_FLAG, packet id (u16 LE), index | 0x80 if last, data...]`.
const FRAG_FLAG: u8 = 0x80;
const FRAG_HEADER: usize = 4;
const FRAG_LAST: u8 = 0x80;

/// Split a frame (`[channel, payload...]`) that exceeds `max` bytes into
/// fragments of at most `max` bytes. None if it cannot be split.
fn split(frame: &[u8], max: usize, id: u16) -> Option<Vec<Bytes>> {
    let (&channel, payload) = frame.split_first()?;
    let chunk = max.checked_sub(FRAG_HEADER).filter(|c| *c > 0)?;
    let count = payload.len().div_ceil(chunk);
    if count > 0x7f {
        return None;
    }
    Some(
        payload
            .chunks(chunk)
            .enumerate()
            .map(|(i, data)| {
                let mut buf = BytesMut::with_capacity(data.len() + FRAG_HEADER);
                buf.put_u8(channel | FRAG_FLAG);
                buf.put_u16_le(id);
                buf.put_u8(i as u8 | if i + 1 == count { FRAG_LAST } else { 0 });
                buf.put_slice(data);
                buf.freeze()
            })
            .collect(),
    )
}

/// Send a frame, fragmenting it if needed. Returns false if it was dropped.
fn send_frame(conn: &Connection, frame: Bytes, next_id: &mut u16) -> bool {
    let max = conn.max_datagram_size().unwrap_or(0);
    if frame.len() <= max {
        return conn.send_datagram(frame).is_ok();
    }
    *next_id = next_id.wrapping_add(1);
    match split(&frame, max, *next_id) {
        Some(parts) => parts.into_iter().all(|p| conn.send_datagram(p).is_ok()),
        None => false,
    }
}

/// Rebuilds packets from received datagrams. Fragments must arrive in order;
/// a packet with a lost or reordered fragment is dropped, like any lost packet.
#[derive(Default)]
struct Reassembler {
    /// Per channel: packet id, next expected index, data so far.
    parts: HashMap<u8, (u16, u8, Vec<u8>)>,
}

impl Reassembler {
    /// Returns the channel and payload once `datagram` completes a packet.
    fn push<'a>(&'a mut self, datagram: &'a [u8]) -> Option<(u8, &'a [u8])> {
        let (&head, rest) = datagram.split_first()?;
        if head & FRAG_FLAG == 0 {
            return Some((head, rest));
        }
        if rest.len() < FRAG_HEADER - 1 {
            return None;
        }
        let id = u16::from_le_bytes([rest[0], rest[1]]);
        let (index, last) = (rest[2] & !FRAG_LAST, rest[2] & FRAG_LAST != 0);
        let part = self.parts.entry(head & !FRAG_FLAG).or_default();
        if index == 0 {
            part.0 = id;
            part.1 = 0;
            part.2.clear();
        }
        if part.0 != id || part.1 != index {
            part.1 = u8::MAX; // never matches an index, so the rest is skipped
            return None;
        }
        part.2.extend_from_slice(&rest[3..]);
        part.1 = if last { u8::MAX } else { index + 1 };
        last.then_some((head & !FRAG_FLAG, part.2.as_slice()))
    }
}

async fn pipe(send: SendStream, recv: RecvStream, mut tcp: TcpStream) {
    let _ = tcp.set_nodelay(true);
    let mut quic = tokio::io::join(recv, send);
    let _ = tokio::io::copy_bidirectional(&mut quic, &mut tcp).await;
}

// ---------------------------------------------------------------------------
// Ground side
// ---------------------------------------------------------------------------

pub struct ConnectConfig {
    /// Where the GCS listens for MAVLink (QGC / Mission Planner: 14550).
    pub mavlink_target: SocketAddr,
    /// Where each camera's RTP is delivered (QGC: 5600).
    pub video_targets: Vec<SocketAddr>,
    /// Where each camera's sound (RTP) is delivered: by convention its video
    /// port + 2, where players listen for a UDP stream's sound.
    pub audio_targets: Vec<SocketAddr>,
    /// How this device is listed on the drone when it asks for approval.
    pub device_name: String,
    /// Drone ports to tunnel for the web dashboard; the first is the page itself.
    pub web_ports: Vec<u16>,
    /// Addresses the drone is known to listen on (same LAN), tried alongside
    /// the relay. Usually empty: the relay finds the drone.
    pub direct_addrs: Vec<SocketAddr>,
}

impl Default for ConnectConfig {
    fn default() -> Self {
        Self {
            mavlink_target: ([127, 0, 0, 1], 14550).into(),
            video_targets: vec![([127, 0, 0, 1], 5600).into(), ([127, 0, 0, 1], 5601).into()],
            audio_targets: vec![([127, 0, 0, 1], 5602).into(), ([127, 0, 0, 1], 5603).into()],
            device_name: "Ground station".to_string(),
            web_ports: DRONE_WEB_PORTS.to_vec(),
            direct_addrs: Vec::new(),
        }
    }
}

/// Whether the drone's owner lets this device exchange telemetry and video.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
#[repr(u8)]
pub enum LinkAccess {
    /// Connected, waiting for the owner to approve it in UAVcast.
    #[default]
    Pending = 0,
    Granted = 1,
    /// Blocked by the owner.
    Denied = 2,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum LinkState {
    #[default]
    Connecting,
    Connected,
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LinkStatus {
    pub state: LinkState,
    /// "direct" or "relay" while connected.
    pub path: Option<&'static str>,
    pub rtt_ms: Option<f64>,
    pub rx_bytes: u64,
    pub tx_bytes: u64,
    /// Telemetry is arriving from the drone (its flight controller is talking).
    pub telemetry_active: bool,
    /// Video is arriving from the drone.
    pub video_active: bool,
    /// Per camera (by index into `ConnectConfig::video_targets`): its video is arriving.
    pub cameras_active: Vec<bool>,
    /// Ground-station software on this machine is answering on the MAVLink port.
    /// It can only answer once telemetry arrives, so this needs `telemetry_active`.
    pub gcs_active: bool,
    /// Whether the drone's owner has approved this device.
    pub access: LinkAccess,
    /// Approved to watch only: what this machine sends is not passed to the vehicle.
    pub view_only: bool,
    /// While pending: the six-digit code the drone shows next to this request.
    /// Show it to the user, who approves the request with the same code in
    /// UAVcast. A device name is chosen by the device and proves nothing.
    pub approval_code: Option<String>,
    /// Where to open the drone's web dashboard on this machine, while the drone
    /// shares it with this device.
    pub dashboard_url: Option<String>,
    /// The board name the drone's owner set in UAVcast ("DF1"), once the drone
    /// has sent it. Older drones never do. A label chosen on the drone, not
    /// proof of which drone this is: the Connect ID is.
    pub drone_name: Option<String>,
    /// The brand of the drone's software ("UAVcast", "Acme"), once the drone
    /// has sent it. Older drones never do. Like the board name, a label chosen
    /// on the drone.
    pub brand_name: Option<String>,
    /// Why the last attempt or connection ended.
    pub error: Option<String>,
}

/// The drone's board or brand name from its frame: one line of text, no control
/// characters, at most 64 characters. `None` when nothing is left.
fn drone_name(raw: &[u8]) -> Option<String> {
    let name: String = String::from_utf8_lossy(raw)
        .chars()
        .filter(|c| !c.is_control())
        .take(64)
        .collect();
    let name = name.trim();
    (!name.is_empty()).then(|| name.to_string())
}

/// A running ground-side link. Reconnects until stopped or dropped.
pub struct Link {
    status: Arc<Mutex<LinkStatus>>,
    task: JoinHandle<()>,
}

impl Link {
    pub fn start(endpoint: Endpoint, remote: EndpointId, cfg: ConnectConfig) -> Self {
        let status = Arc::new(Mutex::new(LinkStatus::default()));
        let task = tokio::spawn(run_link(endpoint, remote, cfg, status.clone()));
        Self { status, task }
    }

    pub fn status(&self) -> LinkStatus {
        self.status.lock().unwrap().clone()
    }
}

impl Drop for Link {
    fn drop(&mut self) {
        self.task.abort();
    }
}

async fn run_link(
    endpoint: Endpoint,
    remote: EndpointId,
    cfg: ConnectConfig,
    status: Arc<Mutex<LinkStatus>>,
) {
    // Bound once so the GCS sees the same source port across reconnects.
    let (mav, video) = match (
        UdpSocket::bind("127.0.0.1:0").await,
        UdpSocket::bind("127.0.0.1:0").await,
    ) {
        (Ok(mav), Ok(video)) => (mav, video),
        (Err(e), _) | (_, Err(e)) => {
            status.lock().unwrap().error = Some(format!("local UDP socket: {e}"));
            return;
        }
    };

    // The dashboard tunnel listens for the whole life of the link; connections
    // made while the drone is unreachable or not sharing are closed at once.
    let current: Arc<Mutex<Option<Connection>>> = Arc::new(Mutex::new(None));
    let mut tunnel = JoinSet::new();
    let dashboard = open_tunnel(&remote, &cfg.web_ports, &current, &status, &mut tunnel).await;

    loop {
        let mut addr = match configured_relay() {
            Ok(Some(relay)) => EndpointAddr::new(remote).with_relay_url(relay),
            _ => EndpointAddr::new(remote),
        };
        for ip in &cfg.direct_addrs {
            addr = addr.with_ip_addr(*ip);
        }
        // What the GCS sends while there is no connection is dropped, so a
        // command it has given up on never reaches the drone later.
        let attempt = tokio::select! {
            a = tokio::time::timeout(CONNECT_TIMEOUT, endpoint.connect(addr, ALPN)) => a,
            never = discard(&mav) => match never {},
        };
        let error = match attempt {
            Ok(Ok(conn)) => {
                {
                    let mut s = status.lock().unwrap();
                    s.state = LinkState::Connected;
                    s.access = LinkAccess::Pending;
                    s.view_only = false;
                    s.approval_code = None;
                    s.dashboard_url = None;
                    s.error = None;
                }
                discard_queued(&mav);
                *current.lock().unwrap() = Some(conn.clone());
                let reason =
                    run_connection(&conn, &cfg, &mav, &video, &status, dashboard.as_deref()).await;
                *current.lock().unwrap() = None;
                reason
            }
            Ok(Err(e)) => format!("{e}"),
            Err(_) => "drone not reachable (is it online?)".to_string(),
        };
        {
            let mut s = status.lock().unwrap();
            s.state = LinkState::Connecting;
            s.path = None;
            s.rtt_ms = None;
            s.gcs_active = false;
            s.telemetry_active = false;
            s.video_active = false;
            s.cameras_active.clear();
            s.approval_code = None;
            s.dashboard_url = None;
            s.error = Some(error);
        }
        // A blocked device keeps asking, but slowly.
        let denied = status.lock().unwrap().access == LinkAccess::Denied;
        let delay = if denied {
            RECONNECT_DELAY * 5
        } else {
            RECONNECT_DELAY
        };
        tokio::select! {
            _ = tokio::time::sleep(delay) => {}
            never = discard(&mav) => match never {},
        }
    }
}

/// Drone side: whether a stamped command is fresh enough to pass on.
///
/// The offset between the drone's clock and the stamp is the one-way delay
/// plus a constant; the smallest offset seen lately is the path at its
/// fastest. A packet more than [`MAX_COMMAND_AGE_MS`] behind that waited
/// somewhere (a stalled path, a relay backlog) and is dropped. One per
/// connection; the clocks need not agree.
#[derive(Debug, Default)]
pub struct Freshness {
    /// Smallest offset in the current and the previous 15 s bucket.
    current: Option<i64>,
    previous: Option<i64>,
    bucket_start: u32,
}

impl Freshness {
    const BUCKET_MS: u32 = 15_000;

    /// `now_ms`: ms since the drone accepted this connection, when the
    /// (reassembled) packet was received. `stamp`: the packet's stamp.
    pub fn check(&mut self, now_ms: u32, stamp: u32) -> bool {
        if now_ms.wrapping_sub(self.bucket_start) >= Self::BUCKET_MS {
            self.previous = self.current.take();
            self.bucket_start = now_ms;
        }
        let offset = now_ms.wrapping_sub(stamp) as i32 as i64;
        self.current = Some(self.current.map_or(offset, |c| c.min(offset)));
        let base = self
            .previous
            .map_or(offset, |p| p.min(offset))
            .min(self.current.unwrap());
        offset - base <= MAX_COMMAND_AGE_MS
    }
}

/// Read and drop everything the GCS sends, for as long as it is polled.
async fn discard(socket: &UdpSocket) -> std::convert::Infallible {
    let mut buf = vec![0u8; 65536];
    loop {
        let _ = socket.recv_from(&mut buf).await;
    }
}

/// Drop whatever the GCS has queued but not yet had read.
fn discard_queued(socket: &UdpSocket) {
    let mut buf = vec![0u8; 65536];
    loop {
        match socket.try_recv_from(&mut buf) {
            Ok(_) => {}
            // Windows reports an earlier "port unreachable" here; more may follow.
            Err(e) if e.kind() == std::io::ErrorKind::ConnectionReset => {}
            Err(_) => break,
        }
    }
}

/// Runs until the connection closes; returns the reason.
async fn run_connection(
    conn: &Connection,
    cfg: &ConnectConfig,
    mav: &UdpSocket,
    video: &UdpSocket,
    status: &Mutex<LinkStatus>,
    dashboard: Option<&str>,
) -> String {
    let mut buf = vec![0u8; 65536];
    let mut tick = tokio::time::interval(Duration::from_secs(1));
    let (mut rx_bytes, mut tx_bytes) = (0u64, 0u64);
    let mut next_id = 0u16;
    let mut reassembler = Reassembler::default();
    let (mut last_gcs, mut last_telemetry, mut last_video): (
        Option<Instant>,
        Option<Instant>,
        Option<Instant>,
    ) = (None, None, None);
    let mut last_camera: Vec<Option<Instant>> = vec![None; cfg.video_targets.len()];
    let recent = |t: Option<Instant>| t.is_some_and(|t| t.elapsed() < Duration::from_secs(3));
    let mut ticks = 0u32;
    // Once the drone has said where this device stands, only its word counts.
    let mut told = false;
    // Counted from the start, so the first commands are not lost to the wait
    // for the drone's first packet.
    let mut last_heard = Instant::now();
    let started = Instant::now();
    // Once the drone says it takes stamped MAVLink, every command is stamped,
    // for the rest of this connection.
    let mut stamped = false;
    let mut dropped = 0u32;
    loop {
        tokio::select! {
            dgram = conn.read_datagram() => match dgram {
                Ok(d) => {
                    rx_bytes += d.len() as u64;
                    last_heard = Instant::now();
                    if dropped > 0 {
                        info!(dropped, "drone heard again; GCS packets sent while it was silent were dropped");
                        dropped = 0;
                    }
                    match reassembler.push(&d) {
                        Some((CH_CTRL, payload)) => {
                            let access = match payload.first() {
                                Some(1) => LinkAccess::Granted,
                                Some(2) => LinkAccess::Denied,
                                _ => LinkAccess::Pending,
                            };
                            told = true;
                            stamped |= payload.get(7).is_some_and(|f| f & CAP_STAMPED != 0);
                            let mut s = status.lock().unwrap();
                            s.access = access;
                            s.view_only = payload.get(1) == Some(&1);
                            s.approval_code = match (access, payload.get(3..7)) {
                                (LinkAccess::Pending, Some(c)) => {
                                    Some(format!("{:06}", u32::from_le_bytes([c[0], c[1], c[2], c[3]]) % 1_000_000))
                                }
                                _ => None,
                            };
                            // Drones from before the tunnel send no third byte.
                            let shared = access == LinkAccess::Granted && payload.get(2) == Some(&1);
                            s.dashboard_url = dashboard.filter(|_| shared).map(str::to_string);
                        }
                        Some((CH_HELLO, payload)) => {
                            let mut s = status.lock().unwrap();
                            // Only approved links get it; ignore one out of order.
                            if s.access == LinkAccess::Granted {
                                if let Some(name) = drone_name(payload) {
                                    s.drone_name = Some(name);
                                }
                            }
                        }
                        Some((CH_BRAND, payload)) => {
                            let mut s = status.lock().unwrap();
                            if s.access == LinkAccess::Granted {
                                if let Some(brand) = drone_name(payload) {
                                    s.brand_name = Some(brand);
                                }
                            }
                        }
                        Some((channel, payload)) => {
                            {
                                let mut s = status.lock().unwrap();
                                if !told {
                                    // A drone that predates approvals sends data without a notice.
                                    s.access = LinkAccess::Granted;
                                } else if s.access != LinkAccess::Granted {
                                    // Arrived out of order around a notice that withholds access.
                                    continue;
                                }
                            }
                            if channel == CH_MAVLINK {
                                last_telemetry = Some(Instant::now());
                                let _ = mav.send_to(payload, cfg.mavlink_target).await;
                            } else if let Some(target) = channel
                                .checked_sub(CH_AUDIO)
                                .and_then(|i| cfg.audio_targets.get(i as usize))
                            {
                                // From the video's socket: players take a stream's
                                // sound only from the sender of its video.
                                let _ = video.send_to(payload, target).await;
                            } else if let Some((i, target)) = channel
                                .checked_sub(CH_VIDEO)
                                .and_then(|i| cfg.video_targets.get(i as usize).map(|t| (i as usize, t)))
                            {
                                last_video = Some(Instant::now());
                                last_camera[i] = last_video;
                                let _ = video.send_to(payload, target).await;
                            }
                        }
                        None => {}
                    }
                }
                Err(e) => return format!("{e}"),
            },
            // Errors here are ICMP "port unreachable" (no GCS listening yet), which
            // Windows surfaces on the next recv. Not fatal.
            local = mav.recv_from(&mut buf) => if let Ok((n, _)) = local {
                last_gcs = Some(Instant::now());
                // A command must reach the drone now or not at all.
                if last_heard.elapsed() < STALL {
                    tx_bytes += n as u64;
                    let packet = if stamped {
                        let stamp = (started.elapsed().as_millis() as u32).to_le_bytes();
                        frame(CH_STAMPED, &[&stamp[..], &buf[..n]].concat())
                    } else {
                        frame(CH_MAVLINK, &buf[..n])
                    };
                    send_frame(conn, packet, &mut next_id);
                } else {
                    dropped += 1;
                }
            },
            _ = tick.tick() => {
                // Repeated in case the first one is lost; it is tiny.
                if ticks % 5 == 0 {
                    send_frame(conn, frame(CH_HELLO, cfg.device_name.as_bytes()), &mut next_id);
                }
                ticks += 1;
                let (path, rtt) = {
                    let paths = conn.paths();
                    let selected = paths.iter().find(|p| p.is_selected());
                    (
                        selected.as_ref().map(|p| if p.is_relay() { "relay" } else { "direct" }),
                        selected.as_ref().map(|p| p.rtt().as_secs_f64() * 1000.0),
                    )
                };
                let mut s = status.lock().unwrap();
                s.path = path;
                s.rtt_ms = rtt;
                s.rx_bytes = rx_bytes;
                s.tx_bytes = tx_bytes;
                s.gcs_active = recent(last_gcs);
                s.telemetry_active = recent(last_telemetry);
                s.video_active = recent(last_video);
                s.cameras_active = last_camera.iter().map(|t| recent(*t)).collect();
            }
        }
    }
}

/// Loopback address the dashboard tunnel for `remote` listens on. The
/// dashboard calls its API and camera ports on whatever host it was opened
/// from, so every drone gets its own address and the ports keep their numbers.
/// Windows and Linux route all of 127.0.0.0/8 to loopback; macOS only has
/// 127.0.0.1.
fn tunnel_ip(remote: &EndpointId) -> Ipv4Addr {
    if cfg!(target_os = "macos") {
        return Ipv4Addr::LOCALHOST;
    }
    let b = remote.as_bytes();
    Ipv4Addr::new(127, 1 + b[0] % 254, b[1], 1 + b[2] % 254)
}

/// Bind the dashboard listener and start forwarding. Returns the URL to open,
/// or None if no listener could be bound.
///
/// One listener per drone, on a port the system picks, so every drone is its
/// own origin in the browser (on macOS all drones share 127.0.0.1, and the port
/// is what keeps them apart). Only the first of `ports`, the drone's web page,
/// is forwarded: the page reaches everything else on its own origin.
async fn open_tunnel(
    remote: &EndpointId,
    ports: &[u16],
    current: &Arc<Mutex<Option<Connection>>>,
    status: &Arc<Mutex<LinkStatus>>,
    tasks: &mut JoinSet<()>,
) -> Option<String> {
    let web_port = *ports.first()?;
    for ip in [tunnel_ip(remote), Ipv4Addr::LOCALHOST] {
        let Ok(listener) = TcpListener::bind((ip, 0)).await else {
            if ip != Ipv4Addr::LOCALHOST {
                warn!(%ip, "cannot listen on the dashboard address; falling back to 127.0.0.1");
            }
            continue;
        };
        let Ok(port) = listener.local_addr().map(|a| a.port()) else {
            continue;
        };
        let authority = format!("{ip}:{port}");
        let url = format!("http://{authority}/");
        tasks.spawn(tunnel_listener(
            listener,
            web_port,
            authority,
            current.clone(),
            status.clone(),
        ));
        info!(%url, "dashboard tunnel ready");
        return Some(url);
    }
    None
}

/// The first request on a dashboard connection is read (up to this much)
/// before anything goes to the drone.
const MAX_REQUEST_HEAD: usize = 16 * 1024;

/// Whether a request head is from the dashboard page itself: the Host is this
/// tunnel's address, and the Origin, if any, is the tunnel too. Stops other web
/// pages open in the same browser, including ones that point their own DNS name
/// at this address (DNS rebinding), from reaching the drone.
///
/// Browsers also say where a request comes from in `Sec-Fetch-Site`. Only
/// `same-origin` (the dashboard itself) and `none` (opened directly, as the
/// dashboard window is) pass. A request without Origin or Fetch Metadata
/// cannot come from a current browser page, and is let through: any program
/// on this computer can reach the port anyway.
///
/// Only the head is read; a body that came in the same read is not.
fn head_is_from_dashboard(head: &[u8], authority: &str) -> bool {
    let Some(end) = head.windows(4).position(|w| w == b"\r\n\r\n") else {
        return false;
    };
    let Ok(text) = std::str::from_utf8(&head[..end]) else {
        return false;
    };
    let mut host = None;
    let mut origin = None;
    let mut fetch_site = None;
    for line in text.split("\r\n").skip(1) {
        let Some((name, value)) = line.split_once(':') else {
            continue;
        };
        let (name, value) = (name.trim(), value.trim());
        if name.eq_ignore_ascii_case("host") {
            if host.is_some() {
                return false;
            }
            host = Some(value);
        } else if name.eq_ignore_ascii_case("origin") {
            if origin.is_some() {
                return false;
            }
            origin = Some(value);
        } else if name.eq_ignore_ascii_case("sec-fetch-site") {
            if fetch_site.is_some() {
                return false;
            }
            fetch_site = Some(value);
        }
    }
    let ours = |v: &str| v.eq_ignore_ascii_case(authority);
    host.is_some_and(ours)
        && origin.is_none_or(|o| o.strip_prefix("http://").is_some_and(ours))
        && fetch_site
            .is_none_or(|f| f.eq_ignore_ascii_case("same-origin") || f.eq_ignore_ascii_case("none"))
}

/// Read the head of the first request (through the blank line). None if the
/// client closes, sends too much, or takes too long.
async fn read_request_head(tcp: &mut TcpStream) -> Option<Vec<u8>> {
    use tokio::io::AsyncReadExt;
    let mut head = Vec::with_capacity(1024);
    let mut buf = [0u8; 2048];
    let read = async {
        loop {
            let n = tcp.read(&mut buf).await.ok()?;
            if n == 0 {
                return None;
            }
            head.extend_from_slice(&buf[..n]);
            if head.windows(4).any(|w| w == b"\r\n\r\n") {
                return Some(());
            }
            if head.len() > MAX_REQUEST_HEAD {
                return None;
            }
        }
    };
    tokio::time::timeout(Duration::from_secs(10), read)
        .await
        .ok()??;
    Some(head)
}

/// Ground side: turn each local TCP connection into a stream to `drone_port`,
/// once its first request shows it comes from the dashboard page.
async fn tunnel_listener(
    listener: TcpListener,
    drone_port: u16,
    authority: String,
    current: Arc<Mutex<Option<Connection>>>,
    status: Arc<Mutex<LinkStatus>>,
) {
    // Owned here, so aborting this task also ends its connections.
    let mut connections = JoinSet::new();
    let authority = Arc::new(authority);
    loop {
        tokio::select! {
            accepted = listener.accept() => {
                let Ok((mut tcp, _)) = accepted else { continue };
                let (current, status, authority) = (current.clone(), status.clone(), authority.clone());
                connections.spawn(async move {
                    use tokio::io::AsyncWriteExt;
                    let Some(head) = read_request_head(&mut tcp).await else { return };
                    if !head_is_from_dashboard(&head, &authority) {
                        warn!("refused a dashboard request that did not come from the dashboard page");
                        let _ = tcp.write_all(b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").await;
                        return;
                    }
                    let shared = status.lock().unwrap().dashboard_url.is_some();
                    let conn = current.lock().unwrap().clone();
                    let Some(conn) = conn.filter(|_| shared) else { return };
                    let Ok((mut send, recv)) = conn.open_bi().await else { return };
                    let [hi, lo] = drone_port.to_be_bytes();
                    if send.write_all(&[STREAM_TCP, hi, lo]).await.is_ok() && send.write_all(&head).await.is_ok() {
                        pipe(send, recv, tcp).await;
                    }
                });
            }
            Some(_) = connections.join_next(), if !connections.is_empty() => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dashboard_check_reads_host_and_origin() {
        let a = "127.1.2.3:4567";
        let ok = |h: &str| head_is_from_dashboard(h.as_bytes(), a);
        assert!(ok("GET / HTTP/1.1\r\nHost: 127.1.2.3:4567\r\n\r\n"));
        assert!(ok(
            "GET / HTTP/1.1\r\nhost:127.1.2.3:4567\r\norigin: http://127.1.2.3:4567\r\n\r\n"
        ));
        assert!(!ok("GET / HTTP/1.1\r\nHost: 127.1.2.3:4568\r\n\r\n"));
        assert!(!ok("GET / HTTP/1.1\r\nHost: 127.1.2.3:4567\r\nOrigin: http://127.1.2.3:4567.evil.example\r\n\r\n"));
        assert!(!ok(
            "GET / HTTP/1.1\r\nHost: 127.1.2.3:4567\r\nOrigin: null\r\n\r\n"
        ));
        assert!(!ok(
            "GET / HTTP/1.1\r\nHost: 127.1.2.3:4567\r\nHost: evil\r\n\r\n"
        ));
        assert!(!ok("GET / HTTP/1.1\r\n\r\n"));
        // An image or link on another page: no Origin, but Fetch Metadata.
        assert!(!ok(
            "GET /api HTTP/1.1\r\nHost: 127.1.2.3:4567\r\nSec-Fetch-Site: cross-site\r\n\r\n"
        ));
        // Another drone's dashboard on the same IP is the same site.
        assert!(!ok(
            "GET /api HTTP/1.1\r\nHost: 127.1.2.3:4567\r\nSec-Fetch-Site: same-site\r\n\r\n"
        ));
        assert!(ok(
            "GET / HTTP/1.1\r\nHost: 127.1.2.3:4567\r\nSec-Fetch-Site: none\r\n\r\n"
        ));
        assert!(ok(
            "GET /x HTTP/1.1\r\nHost: 127.1.2.3:4567\r\nSec-Fetch-Site: same-origin\r\n\r\n"
        ));
        // A binary body read along with the head, with lines that look like headers.
        let mut upload =
            b"POST /up HTTP/1.1\r\nHost: 127.1.2.3:4567\r\nContent-Length: 20\r\n\r\n".to_vec();
        upload.extend_from_slice(b"\xff\xfe\r\nHost: evil\r\nOrigin: x");
        assert!(head_is_from_dashboard(&upload, a));
        // No end of head yet: not checked as complete.
        assert!(!ok("GET / HTTP/1.1\r\nHost: 127.1.2.3:4567\r\n"));
    }

    #[test]
    fn post_quantum_key_exchange_is_offered_first() {
        let groups: Vec<_> = crypto_provider()
            .kx_groups
            .iter()
            .map(|g| g.name())
            .collect();
        assert_eq!(
            groups.first(),
            Some(&rustls::NamedGroup::X25519MLKEM768),
            "{groups:?}"
        );
        assert!(
            groups.contains(&rustls::NamedGroup::X25519),
            "classic fallback: {groups:?}"
        );
    }

    #[test]
    fn late_commands_are_not_fresh() {
        let mut f = Freshness::default();
        // A steady 80 ms path, with a constant clock difference.
        for t in (0..5_000u32).step_by(100) {
            assert!(f.check(t + 1_080, t));
        }
        // Held 1.4 s: still passes. Held 3 s: dropped.
        assert!(f.check(6_480, 5_000));
        assert!(!f.check(8_080, 5_000));
        // The path is fast again.
        assert!(f.check(9_080, 8_000));
    }

    #[test]
    fn freshness_survives_the_stamp_wrapping() {
        let mut f = Freshness::default();
        let near = u32::MAX - 500;
        assert!(f.check(10_000, near));
        // The ground's clock wrapped; the delay is unchanged.
        assert!(f.check(10_600, near.wrapping_add(600)));
        assert!(!f.check(13_000, near.wrapping_add(700)));
    }

    #[test]
    fn the_base_ages_out() {
        let mut f = Freshness::default();
        assert!(f.check(0, 0));
        // The path gets 2 s slower for good: dropped at first, then accepted
        // again once the old, fast samples are more than 30 s old.
        assert!(!f.check(1_000, 0u32.wrapping_sub(1_000)));
        let mut t = 1_000u32;
        while !f.check(t + 2_000, t) {
            t += 1_000;
            assert!(t < 31_000, "base never aged out");
        }
    }

    #[test]
    fn small_frames_pass_through() {
        let f = frame(CH_VIDEO, b"abc");
        let mut r = Reassembler::default();
        assert_eq!(r.push(&f), Some((CH_VIDEO, &b"abc"[..])));
    }

    #[test]
    fn large_frames_are_split_and_rebuilt() {
        let payload: Vec<u8> = (0..3000u32).map(|i| i as u8).collect();
        let parts = split(&frame(CH_VIDEO, &payload), 1162, 7).unwrap();
        assert_eq!(parts.len(), 3);
        assert!(parts.iter().all(|p| p.len() <= 1162));

        let mut r = Reassembler::default();
        assert_eq!(r.push(&parts[0]), None);
        assert_eq!(r.push(&parts[1]), None);
        assert_eq!(r.push(&parts[2]), Some((CH_VIDEO, payload.as_slice())));
    }

    #[test]
    fn a_lost_fragment_drops_only_that_packet() {
        let a = split(&frame(CH_VIDEO, &[1u8; 2500]), 1162, 1).unwrap();
        let b = split(&frame(CH_VIDEO, &[2u8; 2500]), 1162, 2).unwrap();
        let mut r = Reassembler::default();
        assert_eq!(r.push(&a[0]), None);
        // a[1] lost
        assert_eq!(r.push(&a[2]), None);
        assert_eq!(r.push(&b[0]), None);
        assert_eq!(r.push(&b[1]), None);
        assert_eq!(r.push(&b[2]), Some((CH_VIDEO, &[2u8; 2500][..])));
    }
}
