//! Link configuration and opening of MAVLink transports.

use std::net::{SocketAddr, TcpStream, ToSocketAddrs, UdpSocket};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use mavlink::dialects::ardupilotmega::MavMessage;
use mavlink::error::{MessageReadError, MessageWriteError};
use mavlink::{MAVLinkMessageRaw, MAVLinkV2MessageRaw, MavHeader, SigningConfig, SigningData};
use serde::{Deserialize, Serialize};

use crate::net_link::NetLink;
use crate::serial_link::SerialLink;
use crate::signing::LinkId;
use crate::Error;

/// Accepted unsigned with signing on, and in MAVLink 1: telemetry radios
/// report their signal themselves, have no key, and older SiK firmware only
/// knows MAVLink 1. ArduPilot takes it unsigned too.
pub(crate) const RADIO_STATUS_ID: u32 = 109;

/// An open link in the ArduPilot dialect (a superset of common), with the
/// signing settings in force when it opened.
///
/// Signatures are checked here, not by the mavlink crate: that skips refused
/// frames inside one read call, so while a vehicle with another key keeps
/// sending, its read never returns, a closed link's reader never ends and
/// the serial port stays taken.
pub struct Connection {
    mav: Mav,
    signing: Option<Signing>,
    /// The next sequence number, for every message we send. Held until the
    /// bytes are out: a receiver refuses a message signed before one it
    /// already has.
    sequence: Mutex<u8>,
    /// See [`Connection::take_unread`].
    unread: Mutex<Vec<MAVLinkMessageRaw>>,
}

enum Mav {
    Net(NetLink),
    Serial(SerialLink),
}

struct Signing {
    data: SigningData,
    allow_unsigned: bool,
    /// Keeps the link id in `data` ours while the link is open.
    _id: Option<LinkId>,
}

impl Connection {
    fn new(mav: Mav, signing: Option<(SigningConfig, bool, Option<LinkId>)>) -> Self {
        Self {
            mav,
            signing: signing.map(|(config, allow_unsigned, id)| Signing {
                data: SigningData::from_config(config),
                allow_unsigned,
                _id: id,
            }),
            sequence: Mutex::new(0),
            unread: Mutex::default(),
        }
    }

    /// The next frame. A frame that is refused (by signing, or a vehicle's
    /// MAVLink 1) is an `Interrupted` error, so the caller gets to look at
    /// its stop flag.
    pub fn recv_raw(&self) -> Result<MAVLinkMessageRaw, MessageReadError> {
        let mut unread = Vec::new();
        let got = match &self.mav {
            Mav::Net(net) => net.recv_raw(&mut unread),
            Mav::Serial(port) => port.recv_raw(&mut unread),
        };
        unread.retain(|raw| self.accepts(raw));
        if !unread.is_empty() {
            self.unread.lock().unwrap().append(&mut unread);
        }
        let raw = got?;
        if self.accepts(&raw) {
            Ok(raw)
        } else {
            Err(MessageReadError::Io(std::io::ErrorKind::Interrupted.into()))
        }
    }

    /// The frames that came before the last one `recv_raw` returned, of
    /// messages our dialect doesn't have. They can't be decoded, but they did
    /// arrive: they aren't lost packets.
    pub fn take_unread(&self) -> Vec<MAVLinkMessageRaw> {
        std::mem::take(&mut *self.unread.lock().unwrap())
    }

    fn accepts(&self, raw: &MAVLinkMessageRaw) -> bool {
        let radio = raw.message_id() == RADIO_STATUS_ID;
        match (raw, &self.signing) {
            // Only MAVLink 2 is read from vehicles.
            (MAVLinkMessageRaw::V1(_), _) => radio,
            (MAVLinkMessageRaw::V2(_), None) => true,
            (MAVLinkMessageRaw::V2(m), Some(s)) if is_signed(m) => s.data.verify_signature(m),
            (MAVLinkMessageRaw::V2(_), Some(s)) => s.allow_unsigned || radio,
        }
    }

    /// Send a message, signed when signing is on. Returns the bytes written.
    pub fn send(&self, header: &MavHeader, msg: &MavMessage) -> Result<usize, MessageWriteError> {
        let mut next = self.sequence.lock().unwrap();
        let header = MavHeader {
            sequence: *next,
            ..*header
        };
        *next = next.wrapping_add(1);
        let signing = self.signing.as_ref();
        let mut raw = crate::newcmd::frame(&header, msg, signing.is_some()).unwrap_or_else(|| {
            let mut raw = MAVLinkV2MessageRaw::new();
            if signing.is_some() {
                raw.serialize_message_for_signing(header, msg);
            } else {
                raw.serialize_message(header, msg);
            }
            raw
        });
        if let Some(s) = signing {
            s.data.sign_message(&mut raw);
        }
        let raw = MAVLinkMessageRaw::V2(raw);
        match &self.mav {
            Mav::Net(net) => net.send_raw(&raw),
            Mav::Serial(port) => port.send_raw(&raw),
        }
    }

    /// The link's reader has ended: give its serial port back.
    pub(crate) fn reader_ended(&self) {
        if let Mav::Serial(port) = &self.mav {
            port.close();
        }
    }
}

fn is_signed(m: &MAVLinkV2MessageRaw) -> bool {
    m.incompatibility_flags() & 1 != 0
}

/// How to reach a vehicle.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum LinkConfig {
    /// Listen for UDP packets (SITL, mavlink-router, telemetry over IP). Default port 14550.
    Udp { bind: String, port: u16 },
    /// Send UDP to a known endpoint (vehicle listens).
    UdpOut { host: String, port: u16 },
    /// Connect over TCP (SITL uses 5760).
    Tcp { host: String, port: u16 },
    /// Serial port / USB / telemetry radio.
    Serial { port: String, baud: u32 },
    /// A drone running UAVcast-Pro, by its Connect ID, over the UAVcast
    /// direct link (any network, no port forwarding). See [`crate::uavlink`].
    Uavlink { id: String },
    /// An iNav or Betaflight board over MSP on a serial port (USB or UART).
    /// See [`crate::msp`].
    MspSerial { port: String, baud: u32 },
    /// An iNav or Betaflight board over MSP on TCP (their SITLs).
    MspTcp { host: String, port: u16 },
}

/// What must live as long as a link: the UAVcast direct link's tunnel or
/// the MSP bridge. Dropping it closes that too.
pub enum LinkGuard {
    Uavlink(crate::uavlink::Guard),
    Msp(crate::msp::Guard),
    /// The relay that holds a listening UDP port (see [`crate::udp_hub`]).
    UdpHub(crate::udp_hub::Hub),
}

impl Default for LinkConfig {
    fn default() -> Self {
        LinkConfig::Udp {
            bind: "0.0.0.0".into(),
            port: 14550,
        }
    }
}

impl LinkConfig {
    /// Links that can fail and come back (a USB radio unplugged, a TCP server
    /// restarted). UDP never fails, so it isn't reopened, except on iPhone
    /// and iPad: iOS takes the sockets of an app in the background away.
    pub fn can_reconnect(&self) -> bool {
        if cfg!(target_os = "ios") && self.reopens_after_freeze() {
            return true;
        }
        matches!(
            self,
            LinkConfig::Tcp { .. }
                | LinkConfig::Serial { .. }
                | LinkConfig::MspSerial { .. }
                | LinkConfig::MspTcp { .. }
        )
    }

    /// Links whose sockets are gone after iOS froze the app: every network
    /// link, the direct link included (it reaches the drone through sockets
    /// on this device, and the drone checks its access again).
    pub fn reopens_after_freeze(&self) -> bool {
        matches!(
            self,
            LinkConfig::Udp { .. }
                | LinkConfig::UdpOut { .. }
                | LinkConfig::Tcp { .. }
                | LinkConfig::MspTcp { .. }
                | LinkConfig::Uavlink { .. }
        )
    }

    /// The MSP transport, for an iNav or Betaflight link.
    pub fn msp(&self) -> Option<crate::msp::Transport> {
        match self {
            LinkConfig::MspSerial { port, baud } => Some(crate::msp::Transport::Serial {
                port: port.clone(),
                baud: *baud,
            }),
            LinkConfig::MspTcp { host, port } => Some(crate::msp::Transport::Tcp {
                host: host.clone(),
                port: *port,
            }),
            _ => None,
        }
    }

    /// A serial port this link holds, MAVLink or MSP.
    pub fn serial_port(&self) -> Option<&str> {
        match self {
            LinkConfig::Serial { port, .. } | LinkConfig::MspSerial { port, .. } => Some(port),
            _ => None,
        }
    }

    /// Human readable form, also accepted by [`LinkConfig::parse`].
    pub fn to_url(&self) -> String {
        match self {
            LinkConfig::Udp { bind, port } => format!("udpin:{bind}:{port}"),
            LinkConfig::UdpOut { host, port } => format!("udpout:{host}:{port}"),
            LinkConfig::Tcp { host, port } => format!("tcpout:{host}:{port}"),
            LinkConfig::Serial { port, baud } => format!("serial:{port}:{baud}"),
            LinkConfig::Uavlink { id } => format!("uavlink:{id}"),
            LinkConfig::MspSerial { port, baud } => format!("msp:serial:{port}:{baud}"),
            LinkConfig::MspTcp { host, port } => format!("msp:tcp:{host}:{port}"),
        }
    }

    /// Parse `udpin:0.0.0.0:14550`, `udpout:host:port`, `tcpout:host:port`,
    /// `tcp:host:port`, `udp:port` or `serial:/dev/ttyUSB0:57600`, and for
    /// iNav/Betaflight boards `msp:serial:COM3:115200` or `msp:tcp:host:port`.
    pub fn parse(s: &str) -> Result<Self, Error> {
        let s = s.trim();
        let (scheme, rest) = s
            .split_once(':')
            .ok_or_else(|| Error::BadAddress(s.into()))?;
        let host_port = |rest: &str| -> Result<(String, u16), Error> {
            let (h, p) = rest
                .rsplit_once(':')
                .ok_or_else(|| Error::BadAddress(s.into()))?;
            let p = p.parse().map_err(|_| Error::BadAddress(s.into()))?;
            Ok((h.to_string(), p))
        };
        Ok(match scheme {
            "udp" | "udpin" => {
                if let Ok(port) = rest.parse::<u16>() {
                    LinkConfig::Udp {
                        bind: "0.0.0.0".into(),
                        port,
                    }
                } else {
                    let (bind, port) = host_port(rest)?;
                    LinkConfig::Udp { bind, port }
                }
            }
            "udpout" => {
                let (host, port) = host_port(rest)?;
                LinkConfig::UdpOut { host, port }
            }
            "tcp" | "tcpout" => {
                let (host, port) = host_port(rest)?;
                LinkConfig::Tcp { host, port }
            }
            "serial" => {
                let (port, baud) = rest
                    .rsplit_once(':')
                    .ok_or_else(|| Error::BadAddress(s.into()))?;
                LinkConfig::Serial {
                    port: port.to_string(),
                    baud: baud.parse().map_err(|_| Error::BadAddress(s.into()))?,
                }
            }
            "msp" => match LinkConfig::parse(rest)? {
                LinkConfig::Serial { port, baud } => LinkConfig::MspSerial { port, baud },
                LinkConfig::Tcp { host, port } => LinkConfig::MspTcp { host, port },
                _ => return Err(Error::BadAddress(s.into())),
            },
            "uavlink" => LinkConfig::Uavlink {
                id: crate::uavlink::normalize_id(rest)
                    .ok_or_else(|| Error::BadAddress(s.into()))?,
            },
            _ => return Err(Error::BadAddress(s.into())),
        })
    }

    /// Open the transport, with whatever must live as long as the link (the
    /// UAVcast direct link's tunnel). Dropping the guard closes that too.
    pub fn open_guarded(&self) -> Result<(Connection, Option<LinkGuard>), Error> {
        let (conn, guard, _) = self.open_waking()?;
        Ok((conn, guard))
    }

    /// `open_guarded`, with a [`Waker`] that gets the link's reader back to
    /// its stop flag when the link is closed.
    pub fn open_waking(&self) -> Result<(Connection, Option<LinkGuard>, Waker), Error> {
        match self {
            LinkConfig::Uavlink { id } => {
                let (conn, guard) = crate::uavlink::open(id)?;
                Ok((conn, Some(LinkGuard::Uavlink(guard)), Waker(Wake::Nothing)))
            }
            LinkConfig::MspSerial { .. } | LinkConfig::MspTcp { .. } => {
                let t = self.msp().expect("msp link");
                let (conn, guard) = crate::msp::bridge::open(&t)?;
                Ok((conn, Some(LinkGuard::Msp(guard)), Waker(Wake::Nothing)))
            }
            LinkConfig::Tcp { host, port } => {
                let (link, wake) = tcp_connect(format!("{host}:{port}"), TCP_CONNECT, TCP_READ)
                    .and_then(|s| Ok((s.try_clone()?, s)))
                    .and_then(|(s, wake)| Ok((NetLink::tcp(s)?, wake)))
                    .map_err(|e| Error::Open(self.to_url(), e.to_string()))?;
                Ok((signed(Mav::Net(link)), None, Waker(Wake::Tcp(wake))))
            }
            LinkConfig::Udp { bind, port } => {
                // Several vehicles may send to this port: a relay answers
                // each at its own address (see `udp_hub`).
                let err = |e: std::io::Error| Error::Open(self.to_url(), e.to_string());
                let (sock, hub) = crate::udp_hub::open(
                    &format!("{bind}:{port}"),
                    crate::signing::key(),
                    crate::signing::allows_unsigned(),
                )
                .map_err(err)?;
                sock.set_read_timeout(Some(READ_TIMEOUT)).map_err(err)?;
                let link = NetLink::udp_connected(sock).map_err(err)?;
                Ok((
                    signed(Mav::Net(link)),
                    Some(LinkGuard::UdpHub(hub)),
                    Waker(Wake::Nothing),
                ))
            }
            _ => {
                let conn = self.open()?;
                let wake = match &conn.mav {
                    Mav::Serial(port) => Wake::Serial(port.stop_flag()),
                    Mav::Net(_) => Wake::Nothing,
                };
                Ok((conn, None, Waker(wake)))
            }
        }
    }

    /// Open the transport. The returned connection has a short read timeout so the
    /// reader thread can notice a disconnect request. A `uavlink:` link needs
    /// [`LinkConfig::open_guarded`], which keeps its tunnel running.
    pub fn open(&self) -> Result<Connection, Error> {
        let link = match self {
            LinkConfig::Udp { bind, port } => udp_socket(&format!("{bind}:{port}"))
                .and_then(NetLink::udp_in)
                .map(Mav::Net),
            LinkConfig::UdpOut { host, port } => udp_target(&format!("{host}:{port}"))
                .and_then(|to| NetLink::udp_out(udp_socket(any_port_for(&to))?, to))
                .map(Mav::Net),
            LinkConfig::Tcp { host, port } => {
                tcp_connect(format!("{host}:{port}"), TCP_CONNECT, TCP_READ)
                    .and_then(NetLink::tcp)
                    .map(Mav::Net)
            }
            LinkConfig::Serial { port, baud } => {
                SerialLink::open(port, *baud, READ_TIMEOUT).map(Mav::Serial)
            }
            LinkConfig::Uavlink { .. }
            | LinkConfig::MspSerial { .. }
            | LinkConfig::MspTcp { .. } => {
                return Err(Error::Open(self.to_url(), "needs open_guarded".into()))
            }
        };
        link.map(signed)
            .map_err(|e| Error::Open(self.to_url(), e.to_string()))
    }
}

/// How often a waiting reader gets to look at its stop flag.
const READ_TIMEOUT: Duration = Duration::from_millis(200);

fn udp_socket(bind: &str) -> std::io::Result<UdpSocket> {
    let s = UdpSocket::bind(bind)?;
    s.set_read_timeout(Some(READ_TIMEOUT))?;
    Ok(s)
}

/// The connection with the signing settings in force now.
fn signed(conn: Mav) -> Connection {
    let config = crate::signing::config();
    Connection::new(
        conn,
        config.map(|(c, id)| (c, crate::signing::allows_unsigned(), Some(id))),
    )
}

/// How long a TCP address may take to answer. The system's own limit is up to
/// two minutes, with longer and longer pauses between its tries: a drone back
/// in range would be noticed that much later (`Gcs` tries again by itself).
const TCP_CONNECT: Duration = Duration::from_secs(5);
const TCP_READ: Duration = Duration::from_millis(100);

/// Connect to the first address behind `host:port` that answers within
/// `timeout`, with `read` as its read timeout. A name can have several:
/// `localhost` is `::1` and then `127.0.0.1` on most computers, and many
/// programs listen on the second only.
pub(crate) fn tcp_connect(
    addr: impl ToSocketAddrs,
    timeout: Duration,
    read: Duration,
) -> std::io::Result<TcpStream> {
    let mut last = std::io::Error::other("no address");
    for a in addr.to_socket_addrs()? {
        match TcpStream::connect_timeout(&a, timeout) {
            Ok(s) => {
                s.set_read_timeout(Some(read))?;
                return Ok(s);
            }
            Err(e) => last = e,
        }
    }
    Err(last)
}

/// Where UDP for `host:port` goes: the name's IPv4 address if it has one,
/// else its IPv6 one. UDP can't tell which of them somebody listens on, and
/// ground stations and vehicles listen on IPv4 (`0.0.0.0`), while `localhost`
/// is `::1` first on most computers.
pub(crate) fn udp_target(addr: &str) -> std::io::Result<SocketAddr> {
    prefer_v4(addr.to_socket_addrs()?).ok_or_else(|| std::io::Error::other("no address"))
}

fn prefer_v4(addrs: impl Iterator<Item = SocketAddr>) -> Option<SocketAddr> {
    addrs.min_by_key(SocketAddr::is_ipv6)
}

/// The address to bind a socket to that sends to `to`: any free port, of the
/// same kind (IPv4 or IPv6).
pub(crate) fn any_port_for(to: &SocketAddr) -> &'static str {
    if to.is_ipv6() {
        "[::]:0"
    } else {
        "0.0.0.0:0"
    }
}

/// Gets a link's reader back to its stop flag when the link closes.
///
/// Most readers return every read timeout; a TCP one is woken by shutting
/// its socket, a serial one by a flag it looks at between reads.
pub struct Waker(Wake);

enum Wake {
    Nothing,
    /// Shut the socket: the read fails at once.
    Tcp(TcpStream),
    Serial(Arc<AtomicBool>),
}

impl Waker {
    pub fn wake(&self) {
        match &self.0 {
            Wake::Nothing => {}
            Wake::Tcp(s) => {
                let _ = s.shutdown(std::net::Shutdown::Both);
            }
            Wake::Serial(stop) => stop.store(true, Ordering::SeqCst),
        }
    }
}

/// A serial port the user can pick.
#[derive(Debug, Clone, Serialize)]
pub struct SerialPortInfo {
    pub name: String,
    pub description: String,
    /// The port a flight controller talks MAVLink on over its own USB plug:
    /// not its second port, and not while it is still in its bootloader.
    pub autopilot: bool,
}

/// USB vendor ids of flight controllers (ArduPilot, 3DR/PX4, CubePilot, Holybro, mRo, CUAV...).
pub(crate) const AUTOPILOT_VIDS: &[u16] = &[0x1209, 0x26ac, 0x2dae, 0x3162, 0x35a7, 0x3185, 0x27ac];

/// vid, pid, serial number, interface, product name.
type UsbIds = (u16, u16, Option<String>, Option<u8>, String);

/// One USB serial port as the OS reports it, before naming.
#[derive(Debug, Clone)]
struct RawPort {
    name: String,
    usb: Option<UsbIds>,
    bluetooth: bool,
}

/// Windows appends the port to the friendly name ("ArduPilot (COM5)").
fn strip_com_suffix(s: &str, port: &str) -> String {
    let s = s.trim();
    s.strip_suffix(&format!("({port})"))
        .unwrap_or(s)
        .trim()
        .to_string()
}

/// Whether a USB product name is a board's bootloader ("CubeOrange-BL",
/// "PX4 BL FMU v5.x"), which it shows for a few seconds after it is plugged in.
fn is_bootloader_name(product: &str) -> bool {
    let p = product.trim().to_ascii_lowercase();
    ["-bl", "_bl", " bl"].iter().any(|e| p.ends_with(e))
        || p.starts_with("px4 bl ")
        || p.contains("bootloader")
}

/// Name the ports. A flight controller with two USB serial interfaces (dual
/// CDC) shows up as two ports from one device: both get the board's name,
/// the first interface (the main MAVLink port) is listed first and marked.
fn describe(raw: Vec<RawPort>) -> Vec<SerialPortInfo> {
    type Key = (u16, u16, String);
    let key = |r: &RawPort| -> Option<Key> {
        let (vid, pid, sn, _, _) = r.usb.as_ref()?;
        Some((*vid, *pid, sn.clone()?))
    };
    let mut groups: std::collections::HashMap<Key, Vec<usize>> = Default::default();
    for (i, r) in raw.iter().enumerate() {
        if let Some(k) = key(r) {
            groups.entry(k).or_default().push(i);
        }
    }
    let mut out: Vec<(u8, u8, SerialPortInfo)> = raw
        .iter()
        .map(|r| {
            let Some((vid, pid, _, iface, product)) = &r.usb else {
                let d = if r.bluetooth { "Bluetooth" } else { "" };
                return (
                    2,
                    0,
                    SerialPortInfo {
                        name: r.name.clone(),
                        description: d.into(),
                        autopilot: false,
                    },
                );
            };
            let siblings = key(r)
                .and_then(|k| groups.get(&k))
                .map(|g| g.as_slice())
                .unwrap_or(&[]);
            // A name from whichever interface of the device has one.
            let mut d = siblings
                .iter()
                .map(|&j| {
                    raw[j]
                        .usb
                        .as_ref()
                        .map(|u| strip_com_suffix(&u.4, &raw[j].name))
                        .unwrap_or_default()
                })
                .chain(std::iter::once(strip_com_suffix(product, &r.name)))
                .find(|d| !d.is_empty() && !d.starts_with("USB Serial Device"))
                .unwrap_or_else(|| strip_com_suffix(product, &r.name));
            if d.is_empty() {
                d = format!("USB {vid:04x}:{pid:04x}");
            }
            let bootloader = is_bootloader_name(&d);
            let mut order = 0;
            if siblings.len() > 1 {
                let first = siblings
                    .iter()
                    .filter_map(|&j| raw[j].usb.as_ref().and_then(|u| u.3))
                    .min();
                let main = iface.is_some() && *iface == first;
                order = u8::from(!main);
                d = format!("{d} · {}", if main { "MAVLink" } else { "2nd port" });
            }
            let known = u8::from(!AUTOPILOT_VIDS.contains(vid));
            (
                known,
                order,
                SerialPortInfo {
                    name: r.name.clone(),
                    description: d,
                    autopilot: known == 0 && order == 0 && !bootloader,
                },
            )
        })
        .collect();
    // Flight controllers first, their main interface before the second one.
    out.sort_by_key(|a| (a.0, a.1));
    out.into_iter().map(|(_, _, p)| p).collect()
}

/// Whether a serial port on this machine is a flight controller's own USB
/// port (by USB vendor id), not a telemetry radio or adapter.
pub fn is_autopilot_usb(name: &str) -> bool {
    serialport::available_ports()
        .unwrap_or_default()
        .into_iter()
        .any(|p| {
            p.port_name == name
                && matches!(p.port_type, serialport::SerialPortType::UsbPort(ref u) if AUTOPILOT_VIDS.contains(&u.vid))
        })
}

/// List serial ports on this machine (USB autopilots and telemetry radios).
pub fn list_serial_ports() -> Vec<SerialPortInfo> {
    let raw = serialport::available_ports()
        .unwrap_or_default()
        .into_iter()
        .map(|p| match p.port_type {
            serialport::SerialPortType::UsbPort(u) => RawPort {
                name: p.port_name,
                usb: Some((
                    u.vid,
                    u.pid,
                    u.serial_number,
                    u.interface,
                    u.product.unwrap_or_default(),
                )),
                bluetooth: false,
            },
            serialport::SerialPortType::BluetoothPort => RawPort {
                name: p.port_name,
                usb: None,
                bluetooth: true,
            },
            _ => RawPort {
                name: p.port_name,
                usb: None,
                bluetooth: false,
            },
        })
        .collect();
    describe(raw)
}

#[cfg(test)]
mod tests {
    use super::*;
    use mavlink::Message as _;
    use std::sync::atomic::Ordering;

    /// A drone that is off or out of range doesn't refuse the connection, it
    /// says nothing. Here: a listener whose queue is full.
    #[test]
    fn tcp_gives_up_on_an_address_that_never_answers() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let mut queue = Vec::new();
        while let Ok(s) = std::net::TcpStream::connect_timeout(&addr, Duration::from_millis(200)) {
            queue.push(s);
            assert!(queue.len() < 10_000, "the queue never fills");
        }
        let (tell, told) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let cfg = LinkConfig::parse(&format!("tcpout:{addr}")).unwrap();
            let _ = tell.send(cfg.open_guarded().is_err());
        });
        assert_eq!(told.recv_timeout(Duration::from_secs(10)), Ok(true));
    }

    /// `localhost` as most computers have it.
    fn localhost(port: u16) -> [SocketAddr; 2] {
        [
            ([0u16, 0, 0, 0, 0, 0, 0, 1], port).into(),
            ([127, 0, 0, 1], port).into(),
        ]
    }

    #[test]
    fn udp_goes_to_the_ipv4_address_of_a_name_that_has_both() {
        let [v6, v4] = localhost(14445);
        assert_eq!(prefer_v4([v6, v4].into_iter()), Some(v4));
        assert_eq!(prefer_v4([v4, v6].into_iter()), Some(v4));
        assert_eq!(any_port_for(&v4), "0.0.0.0:0");
        // Only an IPv6 address: the socket has to be one too.
        assert_eq!(prefer_v4([v6].into_iter()), Some(v6));
        assert_eq!(any_port_for(&v6), "[::]:0");
        assert_eq!(prefer_v4([].into_iter()), None);
    }

    /// SITL, an NMEA server: many listen on the second address only.
    #[test]
    fn tcp_tries_every_address_of_a_name() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addrs = localhost(listener.local_addr().unwrap().port());
        let s = tcp_connect(&addrs[..], Duration::from_secs(2), TCP_READ).unwrap();
        assert_eq!(s.peer_addr().unwrap(), addrs[1]);
        assert!(tcp_connect(&addrs[..0], TCP_CONNECT, TCP_READ).is_err());
    }

    #[test]
    fn parse_roundtrip() {
        for s in [
            "udpin:0.0.0.0:14550",
            "udpout:10.0.0.2:14555",
            "tcpout:127.0.0.1:5760",
            "serial:/dev/ttyACM0:115200",
            "serial:COM3:57600",
            &format!("uavlink:{}", "ab".repeat(32)),
        ] {
            assert_eq!(LinkConfig::parse(s).unwrap().to_url(), s);
        }
        assert_eq!(
            LinkConfig::parse("udp:14551").unwrap(),
            LinkConfig::Udp {
                bind: "0.0.0.0".into(),
                port: 14551
            }
        );
        assert!(LinkConfig::parse("nope").is_err());
        assert!(LinkConfig::parse("uavlink:1234").is_err());
    }

    /// A listening link that checks signatures, and an address to send to it.
    fn signing_link(allow_unsigned: bool) -> (Connection, String) {
        let sock = std::net::UdpSocket::bind("127.0.0.1:0").unwrap();
        let to = sock.local_addr().unwrap().to_string();
        sock.set_read_timeout(Some(READ_TIMEOUT)).unwrap();
        let mav = NetLink::udp_in(sock).unwrap();
        let config = SigningConfig::new([7; 32], 0, true, allow_unsigned);
        (
            Connection::new(Mav::Net(mav), Some((config, allow_unsigned, None))),
            to,
        )
    }

    fn sender(to: &str, key: Option<[u8; 32]>) -> Connection {
        let sock = udp_socket("127.0.0.1:0").unwrap();
        let mav = NetLink::udp_out(sock, to.parse().unwrap()).unwrap();
        Connection::new(
            Mav::Net(mav),
            key.map(|k| (SigningConfig::new(k, 0, true, false), false, None)),
        )
    }

    const HEARTBEAT_ID: u32 = 0;

    #[test]
    fn signing_takes_our_key_and_radio_status_only() {
        let (link, to) = signing_link(false);
        let h = MavHeader::default();
        let heartbeat = MavMessage::HEARTBEAT(Default::default());
        let radio = MavMessage::RADIO_STATUS(Default::default());
        assert_eq!(radio.message_id(), RADIO_STATUS_ID);

        sender(&to, Some([7; 32])).send(&h, &heartbeat).unwrap();
        assert_eq!(link.recv_raw().unwrap().message_id(), HEARTBEAT_ID);
        sender(&to, None).send(&h, &heartbeat).unwrap();
        assert!(link.recv_raw().is_err());
        // A telemetry radio has no key: its signal report still gets in.
        sender(&to, None).send(&h, &radio).unwrap();
        assert_eq!(link.recv_raw().unwrap().message_id(), RADIO_STATUS_ID);
        // Also in MAVLink 1, which nothing else may use.
        let v1 = |msg: &MavMessage| {
            let mut b = Vec::new();
            mavlink::write_v1_msg(&mut b, h, msg).unwrap();
            let s = std::net::UdpSocket::bind("127.0.0.1:0").unwrap();
            s.send_to(&b, &to).unwrap();
        };
        v1(&radio);
        assert_eq!(link.recv_raw().unwrap().message_id(), RADIO_STATUS_ID);
        v1(&heartbeat);
        assert!(link.recv_raw().is_err());
        // Signed with another key is refused whatever it is.
        sender(&to, Some([8; 32])).send(&h, &radio).unwrap();
        assert!(link.recv_raw().is_err());

        let (link, to) = signing_link(true);
        sender(&to, None).send(&h, &heartbeat).unwrap();
        assert_eq!(link.recv_raw().unwrap().message_id(), HEARTBEAT_ID);
        sender(&to, Some([8; 32])).send(&h, &heartbeat).unwrap();
        assert!(link.recv_raw().is_err());
    }

    #[test]
    fn without_signing_mavlink1_is_for_radio_status_only() {
        let sock = std::net::UdpSocket::bind("127.0.0.1:0").unwrap();
        let to = sock.local_addr().unwrap();
        sock.set_read_timeout(Some(READ_TIMEOUT)).unwrap();
        let mav = NetLink::udp_in(sock).unwrap();
        let link = Connection::new(Mav::Net(mav), None);
        let h = MavHeader::default();
        let heartbeat = MavMessage::HEARTBEAT(Default::default());
        let radio = MavMessage::RADIO_STATUS(Default::default());
        let v1 = |msg: &MavMessage| {
            let mut b = Vec::new();
            mavlink::write_v1_msg(&mut b, h, msg).unwrap();
            let s = std::net::UdpSocket::bind("127.0.0.1:0").unwrap();
            s.send_to(&b, to).unwrap();
        };
        v1(&radio);
        assert_eq!(link.recv_raw().unwrap().message_id(), RADIO_STATUS_ID);
        v1(&heartbeat);
        assert!(link.recv_raw().is_err());
        for msg in [&radio, &heartbeat] {
            sender(&to.to_string(), None).send(&h, msg).unwrap();
            assert_eq!(link.recv_raw().unwrap().message_id(), msg.message_id());
        }
    }

    #[test]
    fn signed_messages_from_many_threads_all_arrive() {
        // Heartbeats, terrain and commands share a link. A message signed
        // first but sent last would be refused as a replay.
        let (link, to) = signing_link(false);
        let c = sender(&to, Some([7; 32]));
        // Bursts small enough for the socket's buffer, all threads at once.
        const THREADS: usize = 8;
        const EACH: usize = 20;
        for round in 0..30 {
            let start = std::sync::Barrier::new(THREADS);
            std::thread::scope(|s| {
                for _ in 0..THREADS {
                    s.spawn(|| {
                        let m = MavMessage::HEARTBEAT(Default::default());
                        start.wait();
                        for _ in 0..EACH {
                            c.send(&MavHeader::default(), &m).unwrap();
                        }
                    });
                }
            });
            for i in 0..THREADS * EACH {
                let r = link.recv_raw();
                assert!(r.is_ok(), "round {round}, message {i}: {:?}", r.err());
            }
        }
    }

    #[test]
    fn a_wrong_key_never_holds_the_reader() {
        // A vehicle with another key that never stops talking: each read
        // returns, so a closed link's reader ends and frees its port.
        let (link, to) = signing_link(false);
        let stop = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let done = stop.clone();
        let t = std::thread::spawn(move || {
            let c = sender(&to, Some([8; 32]));
            while !done.load(Ordering::SeqCst) {
                let _ = c.send(
                    &MavHeader::default(),
                    &MavMessage::HEARTBEAT(Default::default()),
                );
                std::thread::sleep(Duration::from_millis(5));
            }
        });
        let start = std::time::Instant::now();
        for _ in 0..5 {
            assert!(link.recv_raw().is_err());
        }
        assert!(start.elapsed() < Duration::from_secs(2));
        stop.store(true, Ordering::SeqCst);
        t.join().unwrap();
    }

    #[test]
    fn dual_cdc_ports() {
        let usb = |name: &str, iface: u8, product: &str| RawPort {
            name: name.into(),
            usb: Some((
                0x1209,
                0x5741,
                Some("ABC".into()),
                Some(iface),
                product.into(),
            )),
            bluetooth: false,
        };
        let ports = describe(vec![
            RawPort {
                name: "COM1".into(),
                usb: None,
                bluetooth: false,
            },
            usb("COM5", 2, ""),
            usb("COM4", 0, "ArduPilot (COM4)"),
        ]);
        let got: Vec<_> = ports
            .iter()
            .map(|p| format!("{} {}", p.name, p.description))
            .collect();
        assert_eq!(
            got,
            vec![
                "COM4 ArduPilot · MAVLink",
                "COM5 ArduPilot · 2nd port",
                "COM1 "
            ]
        );
    }

    #[test]
    fn autopilot_ports() {
        let port = |name: &str, vid: u16, iface: Option<u8>, product: &str| RawPort {
            name: name.into(),
            usb: Some((vid, 0x5740, Some(name[..4].into()), iface, product.into())),
            bluetooth: false,
        };
        let found = |raw: Vec<RawPort>| -> Vec<String> {
            describe(raw)
                .into_iter()
                .filter(|p| p.autopilot)
                .map(|p| p.name)
                .collect()
        };
        assert_eq!(
            found(vec![port("COM5", 0x1209, None, "Pixhawk1-1M")]),
            ["COM5"]
        );
        // Windows' own driver names no board.
        assert_eq!(
            found(vec![port("COM5", 0x1209, None, "USB Serial Device (COM5)")]),
            ["COM5"]
        );
        // One board with two ports: only the one that talks MAVLink.
        assert_eq!(
            found(vec![
                port("COM4-2", 0x2dae, Some(2), "CubeOrange"),
                port("COM4-0", 0x2dae, Some(0), "CubeOrange"),
            ]),
            ["COM4-0"]
        );
        // A telemetry radio, a GPS, and boards still in their bootloader.
        for p in [
            port("COM7", 0x10c4, None, "CP2102 USB to UART Bridge"),
            port("COM8", 0x1546, None, "u-blox GNSS receiver"),
            port("COM9", 0x2dae, None, "CubeOrange-BL (COM9)"),
            port("COM3", 0x26ac, None, "PX4 BL FMU v5.x"),
        ] {
            assert!(found(vec![p.clone()]).is_empty(), "{p:?}");
        }
    }
}
