//! Find a vehicle without asking the user: probe the usual links in parallel
//! and return the first one that carries an autopilot heartbeat.
//!
//! Probes look at raw bytes for a MAVLink v1/v2 HEARTBEAT whose autopilot field
//! is not `MAV_AUTOPILOT_INVALID` and whose type is not a GCS, so they don't
//! need a full MAVLink connection and every probe ends by its deadline.

use std::io::Read;
use std::net::{IpAddr, SocketAddr, TcpStream, UdpSocket};
use std::sync::mpsc;
use std::thread;
use std::time::{Duration, Instant};

use crate::link::LinkConfig;

/// USB vendor ids of flight controllers (USB CDC: baud is ignored).
const AUTOPILOT_VIDS: [u16; 6] = [
    0x1209, // ArduPilot / pid.codes
    0x26ac, // 3D Robotics / PX4
    0x2dae, // CubePilot (Hex)
    0x3162, // Holybro
    0x27ac, // Vertical Technologies
    0x1fc9, // NXP (FMUK66 and other PX4 boards)
];
/// USB-serial bridges used by telemetry radios (SiK, RFD900).
const RADIO_VIDS: [u16; 2] = [
    0x0403, // FTDI
    0x10c4, // Silicon Labs CP210x
];

/// What the probes try, in order of preference when several answer.
pub fn candidates() -> Vec<LinkConfig> {
    let mut v = vec![
        LinkConfig::Udp {
            bind: "0.0.0.0".into(),
            port: 14550,
        },
        LinkConfig::Tcp {
            host: "127.0.0.1".into(),
            port: 5760,
        },
    ];
    for p in serialport::available_ports().unwrap_or_default() {
        if let serialport::SerialPortType::UsbPort(u) = &p.port_type {
            let baud = if AUTOPILOT_VIDS.contains(&u.vid) {
                115_200
            } else if RADIO_VIDS.contains(&u.vid) {
                57_600
            } else {
                continue;
            };
            v.push(LinkConfig::Serial {
                port: p.port_name.clone(),
                baud,
            });
        }
    }
    v
}

/// A link with a vehicle on it, and the vehicle's network address if known.
#[derive(Debug, Clone)]
pub struct Detected {
    pub link: LinkConfig,
    pub peer: Option<IpAddr>,
}

/// Probe all candidates for up to `timeout`; the first link with a vehicle wins.
pub fn autodetect(timeout: Duration) -> Option<Detected> {
    let deadline = Instant::now() + timeout;
    let (tx, rx) = mpsc::channel();
    let list = candidates();
    let n = list.len();
    for cfg in list {
        let tx = tx.clone();
        thread::Builder::new()
            .name("autodetect".into())
            .spawn(move || {
                let found = probe(&cfg, deadline);
                let _ = tx.send(found.map(|peer| Detected { link: cfg, peer }));
            })
            .ok();
    }
    drop(tx);
    for _ in 0..n {
        match rx.recv_timeout(
            deadline.saturating_duration_since(Instant::now()) + Duration::from_millis(300),
        ) {
            Ok(Some(cfg)) => return Some(cfg),
            Ok(None) => continue,
            Err(_) => break,
        }
    }
    None
}

/// `Some(peer address)` if a vehicle answered.
fn probe(cfg: &LinkConfig, deadline: Instant) -> Option<Option<IpAddr>> {
    let res = match cfg {
        LinkConfig::Udp { bind, port } => probe_udp(bind, *port, deadline),
        LinkConfig::Tcp { host, port } => {
            probe_tcp(host, *port, deadline).map(|ok| ok.then(|| host.parse().ok()))
        }
        LinkConfig::Serial { port, baud } => {
            probe_serial(port, *baud, deadline).map(|ok| ok.then_some(None))
        }
        LinkConfig::UdpOut { .. }
        | LinkConfig::Uavlink { .. }
        | LinkConfig::MspSerial { .. }
        | LinkConfig::MspTcp { .. } => Ok(None),
    };
    res.ok().flatten()
}

fn remaining(deadline: Instant) -> Option<Duration> {
    let d = deadline.saturating_duration_since(Instant::now());
    (d > Duration::from_millis(5)).then_some(d.min(Duration::from_millis(250)))
}

fn probe_udp(bind: &str, port: u16, deadline: Instant) -> std::io::Result<Option<Option<IpAddr>>> {
    let sock = UdpSocket::bind((bind, port))?;
    let mut buf = [0u8; 2048];
    while let Some(t) = remaining(deadline) {
        sock.set_read_timeout(Some(t))?;
        if let Ok((n, from)) = sock.recv_from(&mut buf) {
            if has_vehicle_heartbeat(&buf[..n]) {
                return Ok(Some(Some(from.ip())));
            }
        }
    }
    Ok(None)
}

fn probe_tcp(host: &str, port: u16, deadline: Instant) -> std::io::Result<bool> {
    let addr: SocketAddr = format!("{host}:{port}")
        .parse()
        .map_err(|_| std::io::Error::other("bad address"))?;
    let Some(t) = remaining(deadline) else {
        return Ok(false);
    };
    let mut s = TcpStream::connect_timeout(&addr, t)?;
    read_stream(&mut s, deadline, |s, t| s.set_read_timeout(Some(t)))
}

fn probe_serial(port: &str, baud: u32, deadline: Instant) -> std::io::Result<bool> {
    let mut p = serialport::new(port, baud)
        .timeout(Duration::from_millis(250))
        .open()
        .map_err(std::io::Error::other)?;
    read_stream(&mut p, deadline, |p, t| {
        p.set_timeout(t).map_err(std::io::Error::other)
    })
}

fn read_stream<S: Read>(
    s: &mut S,
    deadline: Instant,
    set_timeout: impl Fn(&mut S, Duration) -> std::io::Result<()>,
) -> std::io::Result<bool> {
    let mut acc: Vec<u8> = Vec::with_capacity(4096);
    let mut buf = [0u8; 1024];
    while let Some(t) = remaining(deadline) {
        set_timeout(s, t)?;
        match s.read(&mut buf) {
            Ok(0) => return Ok(false),
            Ok(n) => {
                acc.extend_from_slice(&buf[..n]);
                if has_vehicle_heartbeat(&acc) {
                    return Ok(true);
                }
                if acc.len() > 8192 {
                    acc.drain(..acc.len() - 512);
                }
            }
            Err(e)
                if matches!(
                    e.kind(),
                    std::io::ErrorKind::TimedOut | std::io::ErrorKind::WouldBlock
                ) => {}
            Err(e) => return Err(e),
        }
    }
    Ok(false)
}

const MAV_AUTOPILOT_INVALID: u8 = 8;
const MAV_TYPE_GCS: u8 = 6;

/// True if `b` holds a HEARTBEAT from something that is a vehicle.
pub fn has_vehicle_heartbeat(b: &[u8]) -> bool {
    let mut i = 0;
    while i < b.len() {
        let (hdr, msgid, len) = match b[i] {
            0xfe if i + 6 <= b.len() => (6, b[i + 5] as u32, b[i + 1] as usize),
            0xfd if i + 10 <= b.len() => (
                10,
                b[i + 7] as u32 | (b[i + 8] as u32) << 8 | (b[i + 9] as u32) << 16,
                b[i + 1] as usize,
            ),
            _ => {
                i += 1;
                continue;
            }
        };
        let sysid = b[i + if hdr == 6 { 3 } else { 5 }];
        // HEARTBEAT payload: custom_mode u32, type u8, autopilot u8, ...
        // (v2 may truncate trailing zeros, so a short payload means zeros.)
        if msgid == 0 && (5..=9).contains(&len) && i + hdr + len <= b.len() && sysid != 255 {
            let p = &b[i + hdr..i + hdr + len];
            let mavtype = p.get(4).copied().unwrap_or(0);
            let autopilot = p.get(5).copied().unwrap_or(0);
            if autopilot != MAV_AUTOPILOT_INVALID && mavtype != MAV_TYPE_GCS {
                return true;
            }
        }
        i += 1;
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn heartbeat_bytes() {
        // v2 heartbeat from sys 1 comp 1: quadrotor (2), ArduPilot (3).
        let v2 = [
            0xfd, 9, 0, 0, 7, 1, 1, 0, 0, 0, 0, 0, 0, 0, 2, 3, 81, 3, 3, 0xaa, 0xbb,
        ];
        assert!(has_vehicle_heartbeat(&v2));
        // A GCS heartbeat (type 6, autopilot invalid) is not a vehicle.
        let gcs = [
            0xfd, 9, 0, 0, 7, 255, 190, 0, 0, 0, 0, 0, 0, 0, 6, 8, 0, 0, 3, 0xaa, 0xbb,
        ];
        assert!(!has_vehicle_heartbeat(&gcs));
        // v1 heartbeat from PX4 (12) fixed wing (1).
        let v1 = [0xfe, 9, 0, 1, 1, 0, 0, 0, 0, 0, 1, 12, 0, 0, 3, 0xaa, 0xbb];
        assert!(has_vehicle_heartbeat(&v1));
        assert!(!has_vehicle_heartbeat(&[0x00, 0x11, 0xfd]));
    }

    #[test]
    fn gives_up_by_deadline() {
        // Whatever answers, the call returns shortly after its deadline.
        let t = Instant::now();
        let _ = autodetect(Duration::from_millis(400));
        assert!(t.elapsed() < Duration::from_secs(2));
    }
}
