//! UAVcast direct link: reach a drone running UAVcast-Pro by its Connect ID,
//! over 4G/5G or any NAT, with no port forwarding or VPN (iroh QUIC, see the
//! `uavmatrix-link` crate).
//!
//! The link delivers the drone's MAVLink and camera RTP to loopback UDP ports
//! picked for it, so the rest of MavCraft treats it like any UDP link and any
//! UDP video source. One iroh endpoint (this computer's Connect ID) carries the
//! links to every drone; its key is kept so the drone's owner approves this
//! computer once.
//!
//! Off unless the user connects: nothing here runs, and no UAVmatrix server is
//! contacted, until a `uavlink:` link is opened.

// Builds without the feature keep the types and stubs, not the machinery.
#![cfg_attr(not(feature = "uavmatrix"), allow(unused_imports, dead_code))]

/// How a direct link URL starts: `uavlink:<Connect ID>`.
pub const PREFIX: &str = "uavlink:";

use std::collections::HashMap;
use std::net::{Ipv4Addr, SocketAddr};
use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock, Weak};

use serde::Serialize;

use crate::link::{Connection, LinkConfig};
use crate::Error;

/// Cameras a drone can send; matches the most streams MavCraft shows at once.
pub const CAMERAS: usize = 3;

/// A Connect ID: 64 lowercase hex characters.
pub fn normalize_id(id: &str) -> Option<String> {
    let id = id.trim().to_ascii_lowercase();
    (id.len() == 64 && id.bytes().all(|b| b.is_ascii_hexdigit())).then_some(id)
}

#[cfg(feature = "uavmatrix")]
mod imp {
    use super::*;
    use uavmatrix_link::{ConnectConfig, Link, LinkEndpoint, LinkId};

    fn runtime() -> &'static tokio::runtime::Runtime {
        static RT: OnceLock<tokio::runtime::Runtime> = OnceLock::new();
        RT.get_or_init(|| {
            tokio::runtime::Builder::new_multi_thread()
                .worker_threads(2)
                .thread_name("uavlink")
                .enable_all()
                .build()
                .expect("uavlink runtime")
        })
    }

    static KEY_PATH: Mutex<Option<PathBuf>> = Mutex::new(None);
    static ENDPOINT: Mutex<Option<LinkEndpoint>> = Mutex::new(None);

    /// Where this computer's link key is kept. Without one (tests), a new
    /// identity is made each run.
    pub fn set_key_path(path: PathBuf) {
        *KEY_PATH.lock().unwrap() = Some(path);
    }

    /// Run a future on the link runtime from any thread, including a thread
    /// that is itself inside another tokio runtime.
    fn block_on<T: Send + 'static>(f: impl std::future::Future<Output = T> + Send + 'static) -> T {
        std::thread::spawn(move || runtime().block_on(f))
            .join()
            .expect("uavlink thread")
    }

    pub(super) fn endpoint() -> Result<LinkEndpoint, Error> {
        let mut slot = ENDPOINT.lock().unwrap();
        if let Some(ep) = slot.as_ref() {
            return Ok(ep.clone());
        }
        let path = KEY_PATH.lock().unwrap().clone();
        let ep = block_on(async move {
            let key = match path {
                Some(p) => uavmatrix_link::load_or_create_key(&p)?,
                None => iroh::SecretKey::generate(),
            };
            uavmatrix_link::bind(key, false).await
        })
        .map_err(|e| Error::Open("uavlink".into(), format!("{e:#}")))?;
        *slot = Some(ep.clone());
        Ok(ep)
    }

    /// Have the link endpoint, if there is one, look at its network again.
    pub(super) fn network_changed() {
        let ep = ENDPOINT.lock().unwrap().clone();
        if let Some(ep) = ep {
            runtime().spawn(async move { ep.network_change().await });
        }
    }

    pub(super) struct Entry {
        pub id: String,
        pub link: Link,
        pub video_ports: Vec<u16>,
    }

    pub(super) fn start(
        id: &str,
        mavlink_port: u16,
        video_ports: Vec<u16>,
    ) -> Result<Arc<Entry>, Error> {
        let remote: LinkId = id
            .parse()
            .map_err(|_| Error::BadAddress(format!("uavlink:{id}")))?;
        let ep = endpoint()?;
        let cfg = ConnectConfig {
            mavlink_target: (Ipv4Addr::LOCALHOST, mavlink_port).into(),
            video_targets: video_ports
                .iter()
                .map(|p| SocketAddr::from((Ipv4Addr::LOCALHOST, *p)))
                .collect(),
            // Where the video player listens for a UDP stream's sound.
            audio_targets: video_ports
                .iter()
                .map(|p| SocketAddr::from((Ipv4Addr::LOCALHOST, sound_port(*p))))
                .collect(),
            device_name: device_name(),
            web_ports: uavmatrix_link::DRONE_WEB_PORTS.to_vec(),
            direct_addrs: hints().lock().unwrap().get(id).cloned().unwrap_or_default(),
        };
        let _rt = runtime().enter();
        Ok(Arc::new(Entry {
            id: id.to_string(),
            link: Link::start(ep, remote, cfg),
            video_ports,
        }))
    }

    pub(super) fn status_of(e: &Entry) -> uavmatrix_link::LinkStatus {
        e.link.status()
    }
}

#[cfg(feature = "uavmatrix")]
pub use imp::set_key_path;

fn hints() -> &'static Mutex<HashMap<String, Vec<SocketAddr>>> {
    static H: OnceLock<Mutex<HashMap<String, Vec<SocketAddr>>>> = OnceLock::new();
    H.get_or_init(Default::default)
}

/// Addresses drone `id` is known to listen on (same network), tried next to
/// the relay the next time a link to it opens.
pub fn add_address_hint(id: &str, addrs: Vec<SocketAddr>) {
    if let Some(id) = normalize_id(id) {
        hints().lock().unwrap().insert(id, addrs);
    }
}

/// This computer's Connect ID, which the drone's owner sees when approving it.
pub fn my_id() -> Result<String, Error> {
    #[cfg(feature = "uavmatrix")]
    {
        Ok(imp::endpoint()?.id().to_string())
    }
    #[cfg(not(feature = "uavmatrix"))]
    Err(disabled())
}

#[cfg(not(feature = "uavmatrix"))]
fn disabled() -> Error {
    Error::Open(
        "uavlink".into(),
        "this build has no UAVcast direct link".into(),
    )
}

/// The name this computer is listed under on the drone.
fn device_name() -> String {
    let host = if cfg!(windows) {
        std::env::var("COMPUTERNAME").ok()
    } else if cfg!(target_os = "macos") {
        std::process::Command::new("scutil")
            .args(["--get", "ComputerName"])
            .output()
            .ok()
            .and_then(|o| String::from_utf8(o.stdout).ok())
    } else {
        std::fs::read_to_string("/etc/hostname").ok()
    };
    match host.map(|h| h.trim().to_string()).filter(|h| !h.is_empty()) {
        Some(h) => format!("MavCraft on {h}"),
        None => "MavCraft".to_string(),
    }
}

/// Keeps a drone link running; dropping it (when MavCraft closes the link)
/// stops the link.
pub struct Guard {
    #[cfg(feature = "uavmatrix")]
    _entry: Arc<imp::Entry>,
}

#[cfg(feature = "uavmatrix")]
fn registry() -> &'static Mutex<HashMap<String, Weak<imp::Entry>>> {
    static R: OnceLock<Mutex<HashMap<String, Weak<imp::Entry>>>> = OnceLock::new();
    R.get_or_init(Default::default)
}

/// A loopback UDP port nobody is using right now.
fn free_udp_port() -> Result<u16, Error> {
    std::net::UdpSocket::bind((Ipv4Addr::LOCALHOST, 0))
        .and_then(|s| s.local_addr())
        .map(|a| a.port())
        .map_err(crate::view_only::io_err)
}

/// Where camera video on `port` gets its sound: the port + 2, where the video
/// player listens for a UDP stream's sound (`mavcraft_video::AUDIO_PORT_OFFSET`).
fn sound_port(port: u16) -> u16 {
    port.wrapping_add(2)
}

/// Loopback ports for this link's cameras: all different, and none that
/// another open drone link or `mavlink_port` already uses. Each camera's
/// sound port (its port + 2) is free too and clashes with no other port. The
/// ports are picked while every socket is still held, so the system cannot
/// hand out the same one twice. They are free again once picked, for the video player to
/// bind; the system hands out recently freed ports last, so another program
/// taking one in between is unlikely.
#[cfg(feature = "uavmatrix")]
fn camera_ports(mavlink_port: u16) -> Result<Vec<u16>, Error> {
    let mut taken: std::collections::HashSet<u16> = registry()
        .lock()
        .unwrap()
        .values()
        .filter_map(Weak::upgrade)
        .flat_map(|e| e.video_ports.clone())
        .flat_map(|p| [p, sound_port(p)])
        .collect();
    taken.insert(mavlink_port);
    let mut held = Vec::new();
    let mut ports = Vec::new();
    let mut tries = 0;
    while ports.len() < CAMERAS {
        tries += 1;
        if tries > 64 {
            return Err(Error::Io("no free loopback ports for video".into()));
        }
        let socket = std::net::UdpSocket::bind((Ipv4Addr::LOCALHOST, 0))
            .map_err(crate::view_only::io_err)?;
        let port = socket
            .local_addr()
            .map_err(crate::view_only::io_err)?
            .port();
        let sound = sound_port(port);
        if !taken.contains(&port) && !taken.contains(&sound) && sound > port {
            // Held too, so nothing else is handed it meanwhile; skipped if busy.
            if let Ok(s) = std::net::UdpSocket::bind((Ipv4Addr::LOCALHOST, sound)) {
                taken.insert(port);
                taken.insert(sound);
                ports.push(port);
                held.push(s);
            }
        }
        held.push(socket);
    }
    Ok(ports)
}

/// Open the link to drone `id`: MAVLink arrives on the returned connection.
pub(crate) fn open(id: &str) -> Result<(Connection, Guard), Error> {
    #[cfg(feature = "uavmatrix")]
    {
        let id = normalize_id(id).ok_or_else(|| Error::BadAddress(format!("uavlink:{id}")))?;
        // MavCraft listens on a free loopback port; the link sends there and
        // MavCraft's replies go back to whoever sent, which is the link.
        let mut last = None;
        for _ in 0..5 {
            let port = free_udp_port()?;
            let cfg = LinkConfig::Udp {
                bind: "127.0.0.1".into(),
                port,
            };
            match cfg.open() {
                Ok(conn) => {
                    let video = camera_ports(port)?;
                    let entry = imp::start(&id, port, video)?;
                    registry()
                        .lock()
                        .unwrap()
                        .insert(id.clone(), Arc::downgrade(&entry));
                    return Ok((conn, Guard { _entry: entry }));
                }
                Err(e) => last = Some(e),
            }
        }
        Err(last.unwrap_or_else(|| Error::Io("no free port".into())))
    }
    #[cfg(not(feature = "uavmatrix"))]
    {
        let _ = (id, LinkConfig::default());
        Err(disabled())
    }
}

/// One open drone link, for the UI.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UavlinkInfo {
    pub id: String,
    /// "connecting" or "connected" (the drone answered).
    pub state: &'static str,
    /// "direct" or "relay" while connected.
    pub path: Option<&'static str>,
    pub rtt_ms: Option<f64>,
    pub rx_bytes: u64,
    pub tx_bytes: u64,
    pub telemetry_active: bool,
    pub video_active: bool,
    /// "pending" (waiting for the owner to approve this computer in UAVcast),
    /// "granted" or "denied".
    pub access: &'static str,
    pub view_only: bool,
    /// While pending: the six-digit code UAVcast shows next to this request.
    /// The owner should approve only the request with the same code.
    pub approval_code: Option<String>,
    /// The drone's web dashboard on this computer, while the drone shares it.
    pub dashboard_url: Option<String>,
    /// The name the drone's owner gave the board in UAVcast ("DF1"), once the
    /// drone has sent it (approved links, UAVcast with board names).
    pub drone_name: Option<String>,
    /// The brand of the drone's software ("UAVcast", "Acme"), once the drone
    /// has sent it (approved links, UAVcast with brands). Shown in place of
    /// "UAVcast".
    pub brand_name: Option<String>,
    /// Video source URL for each camera, in order.
    pub video_urls: Vec<String>,
    /// Per camera: its video is arriving.
    pub cameras_active: Vec<bool>,
    pub error: Option<String>,
}

/// The network, or the sockets on it, may have changed while the app was
/// frozen. Starts nothing: without a direct link this does nothing.
pub(crate) fn network_changed() {
    #[cfg(feature = "uavmatrix")]
    imp::network_changed();
}

/// The open link to drone `id` has only view-only access: the drone drops
/// anything that would change it.
pub fn is_view_only(id: &str) -> bool {
    #[cfg(feature = "uavmatrix")]
    {
        let Some(id) = normalize_id(id) else {
            return false;
        };
        let e = registry().lock().unwrap().get(&id).and_then(Weak::upgrade);
        e.is_some_and(|e| {
            let s = imp::status_of(&e);
            s.access == uavmatrix_link::LinkAccess::Granted && s.view_only
        })
    }
    #[cfg(not(feature = "uavmatrix"))]
    {
        let _ = id;
        false
    }
}

/// Every drone link that is open.
pub fn links() -> Vec<UavlinkInfo> {
    #[cfg(feature = "uavmatrix")]
    {
        let mut reg = registry().lock().unwrap();
        reg.retain(|_, w| w.strong_count() > 0);
        let mut out: Vec<UavlinkInfo> = reg
            .values()
            .filter_map(Weak::upgrade)
            .map(|e| {
                let s = imp::status_of(&e);
                UavlinkInfo {
                    id: e.id.clone(),
                    state: match s.state {
                        uavmatrix_link::LinkState::Connecting => "connecting",
                        uavmatrix_link::LinkState::Connected => "connected",
                    },
                    path: s.path,
                    rtt_ms: s.rtt_ms,
                    rx_bytes: s.rx_bytes,
                    tx_bytes: s.tx_bytes,
                    telemetry_active: s.telemetry_active,
                    video_active: s.video_active,
                    access: match s.access {
                        uavmatrix_link::LinkAccess::Pending => "pending",
                        uavmatrix_link::LinkAccess::Granted => "granted",
                        uavmatrix_link::LinkAccess::Denied => "denied",
                    },
                    view_only: s.view_only,
                    approval_code: s.approval_code,
                    dashboard_url: s.dashboard_url,
                    drone_name: s.drone_name,
                    brand_name: s.brand_name,
                    video_urls: e
                        .video_ports
                        .iter()
                        .map(|p| format!("udp://127.0.0.1:{p}"))
                        .collect(),
                    cameras_active: s.cameras_active,
                    error: s.error,
                }
            })
            .collect();
        out.sort_by(|a, b| a.id.cmp(&b.id));
        out
    }
    #[cfg(not(feature = "uavmatrix"))]
    Vec::new()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ids() {
        let id = "A".repeat(64);
        assert_eq!(normalize_id(&format!(" {id} ")), Some("a".repeat(64)));
        assert_eq!(normalize_id("abc"), None);
        assert_eq!(normalize_id(&"g".repeat(64)), None);
    }

    /// Every camera gets a port and a sound port (+ 2) that clash with no
    /// other camera's, the MAVLink port's or each other.
    #[cfg(feature = "uavmatrix")]
    #[test]
    fn camera_ports_leave_room_for_sound() {
        let mavlink = free_udp_port().unwrap();
        let ports = camera_ports(mavlink).unwrap();
        assert_eq!(ports.len(), CAMERAS);
        let mut all: Vec<u16> = ports.iter().flat_map(|p| [*p, sound_port(*p)]).collect();
        all.push(mavlink);
        let n = all.len();
        all.sort_unstable();
        all.dedup();
        assert_eq!(all.len(), n, "{ports:?}");
    }
}
