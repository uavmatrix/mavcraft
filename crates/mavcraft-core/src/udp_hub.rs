//! A UDP listening link that several vehicles send to (a mesh radio, a
//! router, several simulators on one port).
//!
//! The MAVLink library's `udpin` answers only the address it heard from
//! last, so with two vehicles on one port the commands for one went to the
//! other, and RTK corrections reached one vehicle only. Here the port is
//! held by a small relay: what arrives goes on to the link unchanged, and
//! the relay remembers which address each system id speaks from. What the
//! link sends goes to the address of the vehicle it is for, and a message
//! for no one in particular (heartbeat, RTK corrections) to every address
//! heard from.

use std::collections::HashMap;
use std::io::ErrorKind;
use std::net::{SocketAddr, UdpSocket};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use mavlink::dialects::ardupilotmega::MavMessage;
use mavlink::{MavlinkVersion, Message};

/// An address not heard from for this long gets no more broadcasts.
const PEER_TTL: Duration = Duration::from_secs(60);
const POLL: Duration = Duration::from_millis(100);

#[derive(Default)]
struct Peers {
    /// Where each system id last spoke from.
    by_sysid: HashMap<u8, SocketAddr>,
    /// Every address heard from, and when.
    seen: HashMap<SocketAddr, Instant>,
}

impl Peers {
    fn heard(&mut self, from: SocketAddr, sysid: Option<u8>, now: Instant) {
        self.seen.insert(from, now);
        if let Some(s) = sysid {
            self.by_sysid.insert(s, from);
        }
    }

    /// Where a frame for `target` goes: its vehicle's address when known,
    /// otherwise every address heard from lately.
    fn route(&mut self, target: Option<u8>, now: Instant) -> Vec<SocketAddr> {
        self.seen.retain(|_, t| now.duration_since(*t) < PEER_TTL);
        if let Some(a) = target
            .filter(|t| *t != 0)
            .and_then(|t| self.by_sysid.get(&t))
            .filter(|a| self.seen.contains_key(a))
        {
            return vec![*a];
        }
        self.seen.keys().copied().collect()
    }
}

/// The sender's system id of the first MAVLink frame in a datagram.
fn source_sysid(d: &[u8]) -> Option<u8> {
    match d.first()? {
        0xFD => d.get(5).copied(),
        0xFE => d.get(3).copied(),
        _ => None,
    }
}

/// The system a frame is addressed to; `None` for a broadcast or a frame
/// that can't be read (it then goes to everyone, as before).
fn target_sysid(d: &[u8]) -> Option<u8> {
    let (version, msgid, start, len) = match *d.first()? {
        0xFD if d.len() >= 10 => {
            let id = u32::from(d[7]) | u32::from(d[8]) << 8 | u32::from(d[9]) << 16;
            (MavlinkVersion::V2, id, 10, usize::from(d[1]))
        }
        0xFE if d.len() >= 6 => (MavlinkVersion::V1, u32::from(d[5]), 6, usize::from(d[1])),
        _ => return None,
    };
    let payload = d.get(start..start + len)?;
    MavMessage::parse(version, msgid, payload)
        .ok()?
        .target_system_id()
}

/// The relay. Dropping it stops its threads and frees the port.
pub struct Hub {
    stop: Arc<AtomicBool>,
    threads: Vec<JoinHandle<()>>,
}

impl Drop for Hub {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        for t in self.threads.drain(..) {
            let _ = t.join();
        }
    }
}

fn gone(e: &std::io::Error) -> bool {
    !matches!(
        e.kind(),
        ErrorKind::WouldBlock
            | ErrorKind::TimedOut
            | ErrorKind::Interrupted
            // Windows reports an earlier send to a closed port on the next read.
            | ErrorKind::ConnectionReset
            | ErrorKind::ConnectionRefused
    )
}

/// Listen on `addr`. Returns the socket the MAVLink connection uses (it
/// talks to the relay only) and the relay.
pub fn open(addr: &str) -> std::io::Result<(UdpSocket, Hub)> {
    let public = UdpSocket::bind(addr)?;
    let inner = UdpSocket::bind("127.0.0.1:0")?;
    let link = UdpSocket::bind("127.0.0.1:0")?;
    link.connect(inner.local_addr()?)?;
    inner.connect(link.local_addr()?)?;
    public.set_read_timeout(Some(POLL))?;
    inner.set_read_timeout(Some(POLL))?;
    let peers = Arc::new(Mutex::new(Peers::default()));
    let stop = Arc::new(AtomicBool::new(false));

    // In: vehicles to the link.
    let up = {
        let (public, inner, peers, stop) = (
            public.try_clone()?,
            inner.try_clone()?,
            peers.clone(),
            stop.clone(),
        );
        thread::Builder::new()
            .name("udp-hub-in".into())
            .spawn(move || {
                let mut buf = [0u8; 65536];
                while !stop.load(Ordering::SeqCst) {
                    match public.recv_from(&mut buf) {
                        Ok((n, from)) => {
                            let d = &buf[..n];
                            peers
                                .lock()
                                .unwrap()
                                .heard(from, source_sysid(d), Instant::now());
                            let _ = inner.send(d);
                        }
                        Err(e) if gone(&e) => break,
                        Err(_) => {}
                    }
                }
            })?
    };
    // Out: the link to the vehicle each frame is for.
    let down = {
        let stop = stop.clone();
        thread::Builder::new()
            .name("udp-hub-out".into())
            .spawn(move || {
                let mut buf = [0u8; 65536];
                while !stop.load(Ordering::SeqCst) {
                    match inner.recv(&mut buf) {
                        Ok(n) => {
                            let d = &buf[..n];
                            let to = peers.lock().unwrap().route(target_sysid(d), Instant::now());
                            for a in to {
                                let _ = public.send_to(d, a);
                            }
                        }
                        Err(e) if gone(&e) => break,
                        Err(_) => {}
                    }
                }
            })?
    };
    Ok((
        link,
        Hub {
            stop,
            threads: vec![up, down],
        },
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use mavlink::dialects::ardupilotmega::{COMMAND_LONG_DATA, GPS_RTCM_DATA_DATA};
    use mavlink::{Connectable, MavConnection, MavHeader, UdpConfig, UdpMode};

    fn frame(sysid: u8, msg: &MavMessage) -> Vec<u8> {
        let mut out = Vec::new();
        let h = MavHeader {
            system_id: sysid.into(),
            component_id: 1,
            sequence: 0,
        };
        mavlink::write_v2_msg(&mut out, h, msg).unwrap();
        out
    }

    #[test]
    fn reads_source_and_target() {
        let cmd = MavMessage::COMMAND_LONG(COMMAND_LONG_DATA {
            target_system: 7,
            ..Default::default()
        });
        let d = frame(255, &cmd);
        assert_eq!(source_sysid(&d), Some(255));
        assert_eq!(target_sysid(&d), Some(7));
        let rtcm = MavMessage::GPS_RTCM_DATA(GPS_RTCM_DATA_DATA::default());
        assert_eq!(target_sysid(&frame(255, &rtcm)), None);
        assert_eq!(target_sysid(&[0xFD, 1]), None);
        assert_eq!(source_sysid(&[]), None);
    }

    #[test]
    fn routes_by_target_and_broadcasts_the_rest() {
        let mut p = Peers::default();
        let now = Instant::now();
        let a: SocketAddr = "10.0.0.1:14550".parse().unwrap();
        let b: SocketAddr = "10.0.0.2:14550".parse().unwrap();
        p.heard(a, Some(1), now);
        p.heard(b, Some(2), now);
        assert_eq!(p.route(Some(2), now), vec![b]);
        let mut all = p.route(None, now);
        all.sort();
        assert_eq!(all, vec![a, b]);
        // Unknown or broadcast target: everyone.
        assert_eq!(p.route(Some(9), now).len(), 2);
        assert_eq!(p.route(Some(0), now).len(), 2);
        // Quiet for a minute: no more broadcasts, and not routed to.
        let later = now + PEER_TTL + Duration::from_secs(1);
        p.heard(a, Some(1), later);
        assert_eq!(p.route(None, later), vec![a]);
        assert_eq!(p.route(Some(2), later), vec![a]);
    }

    #[test]
    fn each_vehicle_gets_its_own_commands_and_all_get_broadcasts() {
        let port = UdpSocket::bind("127.0.0.1:0")
            .unwrap()
            .local_addr()
            .unwrap()
            .port();
        let addr = format!("127.0.0.1:{port}");
        let (sock, _hub) = open(&addr).unwrap();
        let gcs = UdpConfig::from_socket(sock, UdpMode::Udpout)
            .unwrap()
            .connect::<MavMessage>()
            .unwrap();
        // Two vehicles, each on its own socket, both sending to the one port.
        let v: Vec<UdpSocket> = (0..2)
            .map(|_| {
                let s = UdpSocket::bind("127.0.0.1:0").unwrap();
                s.connect(&addr).unwrap();
                s.set_read_timeout(Some(Duration::from_millis(500)))
                    .unwrap();
                s
            })
            .collect();
        for (i, s) in v.iter().enumerate() {
            let hb = MavMessage::HEARTBEAT(Default::default());
            s.send(&frame(i as u8 + 1, &hb)).unwrap();
            // The link hears both.
            let (h, _) = gcs.recv().unwrap();
            assert_eq!(h.system_id, i as u32 + 1);
        }
        // What each vehicle got, by the system each frame was addressed to.
        let got = |s: &UdpSocket| -> Vec<Option<u8>> {
            let mut out = Vec::new();
            let mut buf = [0u8; 2048];
            while let Ok(n) = s.recv(&mut buf) {
                out.push(target_sysid(&buf[..n]));
            }
            out
        };
        let h = MavHeader {
            system_id: 255,
            component_id: 190,
            sequence: 0,
        };
        let cmd = |t: u8| {
            MavMessage::COMMAND_LONG(COMMAND_LONG_DATA {
                target_system: t,
                ..Default::default()
            })
        };
        gcs.send(&h, &cmd(1)).unwrap();
        gcs.send(&h, &cmd(2)).unwrap();
        gcs.send(
            &h,
            &MavMessage::GPS_RTCM_DATA(GPS_RTCM_DATA_DATA::default()),
        )
        .unwrap();
        assert_eq!(got(&v[0]), vec![Some(1), None]);
        assert_eq!(got(&v[1]), vec![Some(2), None]);
    }

    #[test]
    fn dropping_the_hub_frees_the_port() {
        let probe = UdpSocket::bind("127.0.0.1:0").unwrap();
        let addr = probe.local_addr().unwrap().to_string();
        drop(probe);
        let (_s, hub) = open(&addr).unwrap();
        assert!(UdpSocket::bind(&addr).is_err());
        drop(hub);
        UdpSocket::bind(&addr).unwrap();
    }
}
