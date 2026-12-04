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
    /// Human readable form, also accepted by [`LinkConfig::parse`].
    pub fn to_url(&self) -> String {
        match self {
            LinkConfig::Udp { bind, port } => format!("udpin:{bind}:{port}"),
            LinkConfig::UdpOut { host, port } => format!("udpout:{host}:{port}"),
            LinkConfig::Tcp { host, port } => format!("tcpout:{host}:{port}"),
            LinkConfig::Serial { port, baud } => format!("serial:{port}:{baud}"),
        }
    }

    /// Parse `udpin:0.0.0.0:14550`, `udpout:host:port`, `tcpout:host:port`,
    /// `tcp:host:port`, `udp:port` or `serial:/dev/ttyUSB0:57600`.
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
            _ => return Err(Error::BadAddress(s.into())),
        })
    }

    /// Open the transport. The returned connection has a short read timeout so the
    /// reader thread can notice a disconnect request.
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
        }
        .map_err(|e| Error::Open(self.to_url(), e.to_string()))?;
        Ok(conn)
    }
}

/// A serial port the user can pick.
#[derive(Debug, Clone, Serialize)]
pub struct SerialPortInfo {
    pub name: String,
    pub description: String,
}

/// List serial ports on this machine (USB autopilots and telemetry radios).
pub fn list_serial_ports() -> Vec<SerialPortInfo> {
    serialport::available_ports()
        .unwrap_or_default()
        .into_iter()
        .map(|p| {
            let description = match &p.port_type {
                serialport::SerialPortType::UsbPort(u) => {
                    let mut d = u.product.clone().unwrap_or_default();
                    if d.is_empty() {
                        d = format!("USB {:04x}:{:04x}", u.vid, u.pid);
                    }
                    d
                }
                serialport::SerialPortType::BluetoothPort => "Bluetooth".into(),
                _ => String::new(),
            };
            SerialPortInfo {
                name: p.port_name,
                description,
            }
        })
        .collect()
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
    }
}
