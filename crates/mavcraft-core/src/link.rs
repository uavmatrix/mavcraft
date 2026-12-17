//! Link configuration and opening of MAVLink transports.

use std::time::Duration;

use mavlink::dialects::ardupilotmega::MavMessage;
use mavlink::{Connectable, SerialConfig, TcpConfig, TcpMode, UdpConfig, UdpMode};
use serde::{Deserialize, Serialize};

use crate::Error;

/// The concrete connection type for the ArduPilot dialect (a superset of common).
pub type Connection = mavlink::Connection<MavMessage>;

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
    /// restarted). UDP listening never fails, so it isn't reopened.
    pub fn can_reconnect(&self) -> bool {
        matches!(
            self,
            LinkConfig::Tcp { .. }
                | LinkConfig::Serial { .. }
                | LinkConfig::MspSerial { .. }
                | LinkConfig::MspTcp { .. }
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
                let open = || -> std::io::Result<(TcpConfig, std::net::TcpStream)> {
                    let s = std::net::TcpStream::connect(format!("{host}:{port}"))?;
                    s.set_read_timeout(Some(Duration::from_millis(100)))?;
                    let wake = s.try_clone()?;
                    Ok((TcpConfig::from_stream(s)?, wake))
                };
                let (cfg, wake) = open().map_err(|e| Error::Open(self.to_url(), e.to_string()))?;
                let conn = cfg
                    .connect::<MavMessage>()
                    .map_err(|e| Error::Open(self.to_url(), e.to_string()))?;
                Ok((signed(conn), None, Waker(Wake::Tcp(wake))))
            }
            LinkConfig::Udp { bind, port } => {
                // Several vehicles may send to this port: a relay answers
                // each at its own address (see `udp_hub`).
                let err = |e: std::io::Error| Error::Open(self.to_url(), e.to_string());
                let (sock, hub) = crate::udp_hub::open(
                    &format!("{bind}:{port}"),
                    crate::signing::config(),
                    crate::signing::allows_unsigned(),
                )
                .map_err(err)?;
                let conn = UdpConfig::from_socket(sock, UdpMode::Udpout)
                    .map_err(err)?
                    .read_timeout(Duration::from_millis(200))
                    .connect::<MavMessage>()
                    .map_err(err)?;
                let wake = match crate::signing::config() {
                    Some(c) => Wake::UdpIn(*port, c),
                    None => Wake::Nothing,
                };
                Ok((signed(conn), Some(LinkGuard::UdpHub(hub)), Waker(wake)))
            }
            _ => Ok((self.open()?, None, Waker(Wake::Nothing))),
        }
    }

    /// Open the transport. The returned connection has a short read timeout so the
    /// reader thread can notice a disconnect request. A `uavlink:` link needs
    /// [`LinkConfig::open_guarded`], which keeps its tunnel running.
    pub fn open(&self) -> Result<Connection, Error> {
        let timeout = Duration::from_millis(200);
        let conn = match self {
            LinkConfig::Udp { bind, port } => {
                UdpConfig::new(format!("{bind}:{port}"), UdpMode::Udpin)
                    .read_timeout(timeout)
                    .connect::<MavMessage>()
            }
            LinkConfig::UdpOut { host, port } => {
                UdpConfig::new(format!("{host}:{port}"), UdpMode::Udpout)
                    .read_timeout(timeout)
                    .connect::<MavMessage>()
            }
            LinkConfig::Tcp { host, port } => {
                TcpConfig::new(format!("{host}:{port}"), TcpMode::TcpOut).connect::<MavMessage>()
            }
            LinkConfig::Serial { port, baud } => SerialConfig::new(port.clone(), *baud)
                .timeout(timeout)
                .connect::<MavMessage>(),
            LinkConfig::Uavlink { .. }
            | LinkConfig::MspSerial { .. }
            | LinkConfig::MspTcp { .. } => {
                return Err(Error::Open(self.to_url(), "needs open_guarded".into()))
            }
        }
        .map_err(|e| Error::Open(self.to_url(), e.to_string()))?;
        Ok(signed(conn))
    }
}

/// The connection with the signing settings in force now.
fn signed(mut conn: Connection) -> Connection {
    use mavlink::MavConnection;
    conn.setup_signing(crate::signing::config());
    conn
}

/// Gets a link's reader back to its stop flag when the link closes.
///
/// The reader normally returns every read timeout. But with signing on,
/// mavlink-core skips frames that fail the signature check inside one read
/// call: while a vehicle keeps sending with another key, the read never
/// returns and closing the link would wait forever.
pub struct Waker(Wake);

enum Wake {
    Nothing,
    /// Shut the socket: the read fails at once.
    Tcp(std::net::TcpStream),
    /// Send ourselves one frame signed with our own key, the one frame the
    /// reader accepts.
    UdpIn(u16, mavlink::SigningConfig),
}

impl Waker {
    pub fn wake(&self) {
        match &self.0 {
            Wake::Nothing => {}
            Wake::Tcp(s) => {
                let _ = s.shutdown(std::net::Shutdown::Both);
            }
            Wake::UdpIn(port, key) => {
                use mavlink::MavConnection;
                let to = UdpConfig::new(format!("127.0.0.1:{port}"), UdpMode::Udpout);
                if let Ok(mut c) = to.connect::<MavMessage>() {
                    c.setup_signing(Some(key.clone()));
                    let _ = c.send(
                        &mavlink::MavHeader::default(),
                        &MavMessage::HEARTBEAT(Default::default()),
                    );
                }
            }
        }
    }
}

/// A serial port the user can pick.
#[derive(Debug, Clone, Serialize)]
pub struct SerialPortInfo {
    pub name: String,
    pub description: String,
}

/// USB vendor ids of flight controllers (ArduPilot, 3DR/PX4, CubePilot, Holybro, mRo, CUAV...).
const AUTOPILOT_VIDS: &[u16] = &[0x1209, 0x26ac, 0x2dae, 0x3162, 0x35a7, 0x3185, 0x27ac];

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
}
