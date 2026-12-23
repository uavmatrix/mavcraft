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
use std::sync::{Arc, Mutex, Weak};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use mavlink::dialects::ardupilotmega::MavMessage;
use mavlink::{MAVLinkV2MessageRaw, MavlinkVersion, Message, SigningConfig, SigningData};

/// An address not heard from for this long gets no more broadcasts.
const PEER_TTL: Duration = Duration::from_secs(60);
const POLL: Duration = Duration::from_millis(100);
const RECV_BUFFER: usize = 4 * 1024 * 1024;
/// Most addresses remembered: a sender rotating its port can't make every
/// broadcast go out thousands of times.
const MAX_PEERS: usize = 64;

#[derive(Default)]
struct Peers {
    /// Where each system id last spoke from.
    by_sysid: HashMap<u8, SocketAddr>,
    /// Every address heard from, and when.
    seen: HashMap<SocketAddr, Instant>,
    /// Addresses whose messages have our signature but an old time (see
    /// [`signed_by`]). They get our heartbeat, which sets their clock, and
    /// nothing else.
    behind: HashMap<SocketAddr, Instant>,
}

impl Peers {
    /// `from` sent valid frames from `sysids`.
    fn heard(&mut self, from: SocketAddr, sysids: &[u8], now: Instant) {
        if !self.seen.contains_key(&from) && self.seen.len() >= MAX_PEERS {
            if let Some(old) = self.seen.iter().min_by_key(|(_, t)| **t).map(|(a, _)| *a) {
                self.seen.remove(&old);
                self.by_sysid.retain(|_, a| *a != old);
            }
        }
        self.behind.remove(&from);
        self.seen.insert(from, now);
        for s in sysids {
            self.by_sysid.insert(*s, from);
        }
    }

    /// `from` sent a message signed with our key long ago.
    fn heard_behind(&mut self, from: SocketAddr, now: Instant) {
        if self.seen.contains_key(&from) {
            return;
        }
        if !self.behind.contains_key(&from) && self.behind.len() >= MAX_PEERS {
            if let Some(old) = self.behind.iter().min_by_key(|(_, t)| **t).map(|(a, _)| *a) {
                self.behind.remove(&old);
            }
        }
        self.behind.insert(from, now);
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

    /// Where our heartbeat goes: to everyone, also those with an old time.
    fn route_heartbeat(&mut self, now: Instant) -> Vec<SocketAddr> {
        self.behind.retain(|_, t| now.duration_since(*t) < PEER_TTL);
        let mut to = self.route(None, now);
        to.extend(self.behind.keys());
        to
    }
}

/// Every open relay's peers, for [`learned_peers`].
static HUBS: Mutex<Vec<Weak<Mutex<Peers>>>> = Mutex::new(Vec::new());

/// The addresses vehicles were heard from lately on every listening UDP
/// link: what is sent there reaches a vehicle (so a plugin's device port
/// may not be one of them).
pub fn learned_peers() -> Vec<SocketAddr> {
    let now = Instant::now();
    let mut hubs = HUBS.lock().unwrap();
    hubs.retain(|w| w.strong_count() > 0);
    hubs.iter()
        .filter_map(Weak::upgrade)
        .flat_map(|p| {
            p.lock()
                .unwrap()
                .seen
                .iter()
                .filter(|(_, t)| now.duration_since(**t) < PEER_TTL)
                .map(|(a, _)| *a)
                .collect::<Vec<_>>()
        })
        .collect()
}

/// The senders of the complete, checksum-valid frames at the start of a
/// datagram (a router may pack several), in order. With message signing
/// on, only frames whose signature checks out (or unsigned ones, when the
/// link takes them). Reading stops at the first frame that isn't valid.
fn valid_sources(d: &[u8], signing: Option<&SigningData>, allow_unsigned: bool) -> Vec<u8> {
    let mut out = Vec::new();
    let mut i = 0;
    while i < d.len() {
        let f = &d[i..];
        let (head, len, signed, msgid, sysid) = match f[0] {
            0xFD if f.len() >= 10 => (
                10,
                usize::from(f[1]),
                f[2] & 1 != 0,
                u32::from(f[7]) | u32::from(f[8]) << 8 | u32::from(f[9]) << 16,
                f[5],
            ),
            0xFE if f.len() >= 6 => (6, usize::from(f[1]), false, u32::from(f[5]), f[3]),
            _ => break,
        };
        let end = head + len + 2;
        let total = end + if signed { 13 } else { 0 };
        if f.len() < total {
            break;
        }
        let crc = u16::from_le_bytes([f[end - 2], f[end - 1]]);
        if mavlink::calculate_crc(&f[1..end - 2], MavMessage::extra_crc(msgid)) != crc {
            break;
        }
        if let Some(sd) = signing {
            let ok = if f[0] == 0xFD {
                let mut raw = [0u8; mavlink::consts::MAX_FRAME_SIZE];
                raw[..total].copy_from_slice(&f[..total]);
                sd.verify_signature(&MAVLinkV2MessageRaw::from_bytes_unparsed(raw))
            } else {
                allow_unsigned
            };
            if !ok {
                // A telemetry radio's own report comes unsigned among the
                // vehicle's signed frames: skip it, it names no peer.
                if !signed && msgid == crate::link::RADIO_STATUS_ID {
                    i += total;
                    continue;
                }
                break;
            }
        }
        out.push(sysid);
        i += total;
    }
    out
}

/// Whether a datagram holds a message signed with `key`, whatever time it was
/// signed at. An autopilot without a clock signs with the time it saved last
/// until its GPS has a fix or it hears a signed message from us. Signed more
/// than a minute ago is refused as a replay, so a vehicle on the bench that
/// only sends to our port was never answered, and never set its clock.
fn signed_by(d: &[u8], key: &[u8; 32]) -> bool {
    let mut d = d;
    // A telemetry radio's own report comes unsigned among the vehicle's frames.
    loop {
        let (total, msgid) = match d.first() {
            Some(0xFD) if d.len() >= 10 => {
                if d[2] & 1 != 0 {
                    break;
                }
                let id = u32::from(d[7]) | u32::from(d[8]) << 8 | u32::from(d[9]) << 16;
                (12 + usize::from(d[1]), id)
            }
            Some(0xFE) if d.len() >= 6 => (8 + usize::from(d[1]), u32::from(d[5])),
            _ => return false,
        };
        if msgid != crate::link::RADIO_STATUS_ID || d.len() <= total {
            return false;
        }
        d = &d[total..];
    }
    let total = 10 + usize::from(d[1]) + 2 + 13;
    if d.len() < total {
        return false;
    }
    let mut raw = [0u8; mavlink::consts::MAX_FRAME_SIZE];
    raw[..total].copy_from_slice(&d[..total]);
    let m = MAVLinkV2MessageRaw::from_bytes_unparsed(raw);
    let mut want = [0u8; mavlink::consts::v2::SIGNATURE_VALUE_SIZE];
    m.calculate_signature(key, &mut want);
    m.signature_value() == want
}

/// Whether a frame we send is our heartbeat (message 0).
fn is_heartbeat(d: &[u8]) -> bool {
    d.len() >= 10 && d[0] == 0xFD && d[7..10] == [0, 0, 0]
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
/// talks to the relay only) and the relay. With a signing `key`, a vehicle's
/// address is learned only from frames signed with it.
pub fn open(
    addr: &str,
    key: Option<[u8; 32]>,
    allow_unsigned: bool,
) -> std::io::Result<(UdpSocket, Hub)> {
    let public = UdpSocket::bind(addr)?;
    let inner = UdpSocket::bind("127.0.0.1:0")?;
    let link = UdpSocket::bind("127.0.0.1:0")?;
    // A log download comes in thousands of packets a second. What doesn't fit
    // while we are busy is lost, and the system's own size is small.
    for s in [&public, &link] {
        if let Err(e) = socket2::SockRef::from(s).set_recv_buffer_size(RECV_BUFFER) {
            log::debug!("could not enlarge a receive buffer: {e}");
        }
    }
    link.connect(inner.local_addr()?)?;
    inner.connect(link.local_addr()?)?;
    public.set_read_timeout(Some(POLL))?;
    inner.set_read_timeout(Some(POLL))?;
    let peers = Arc::new(Mutex::new(Peers::default()));
    HUBS.lock().unwrap().push(Arc::downgrade(&peers));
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
                let signing = key.map(|k| {
                    SigningData::from_config(SigningConfig::new(k, 0, false, allow_unsigned))
                });
                let mut buf = [0u8; 65536];
                while !stop.load(Ordering::SeqCst) {
                    match public.recv_from(&mut buf) {
                        Ok((n, from)) => {
                            let d = &buf[..n];
                            // Only a valid frame makes its sender a peer: noise
                            // or a forged header can't divert a vehicle's commands.
                            let ids = valid_sources(d, signing.as_ref(), allow_unsigned);
                            if !ids.is_empty() {
                                peers.lock().unwrap().heard(from, &ids, Instant::now());
                            } else if key.is_some_and(|k| signed_by(d, &k)) {
                                peers.lock().unwrap().heard_behind(from, Instant::now());
                            }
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
        let stop_out = stop.clone();
        let spawned = thread::Builder::new()
            .name("udp-hub-out".into())
            .spawn(move || {
                let mut buf = [0u8; 65536];
                while !stop_out.load(Ordering::SeqCst) {
                    match inner.recv(&mut buf) {
                        Ok(n) => {
                            let d = &buf[..n];
                            let to = {
                                let mut p = peers.lock().unwrap();
                                if is_heartbeat(d) {
                                    p.route_heartbeat(Instant::now())
                                } else {
                                    p.route(target_sysid(d), Instant::now())
                                }
                            };
                            for a in to {
                                let _ = public.send_to(d, a);
                            }
                        }
                        Err(e) if gone(&e) => break,
                        Err(_) => {}
                    }
                }
            });
        match spawned {
            Ok(t) => t,
            Err(e) => {
                // Don't leave the in-thread holding the port.
                drop(Hub {
                    stop: stop.clone(),
                    threads: vec![up],
                });
                return Err(e);
            }
        }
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
        assert_eq!(valid_sources(&d, None, true), vec![255]);
        assert_eq!(target_sysid(&d), Some(7));
        let rtcm = MavMessage::GPS_RTCM_DATA(GPS_RTCM_DATA_DATA::default());
        assert_eq!(target_sysid(&frame(255, &rtcm)), None);
        assert_eq!(target_sysid(&[0xFD, 1]), None);
        assert!(valid_sources(&[], None, true).is_empty());
        // A bare header or a bad checksum makes no one a peer.
        assert!(valid_sources(&[0xFD, 0, 0, 0, 0, 4], None, true).is_empty());
        let mut bad = d.clone();
        let n = bad.len();
        bad[n - 1] ^= 0xFF;
        assert!(valid_sources(&bad, None, true).is_empty());
        // Every frame of a packed datagram counts.
        let hb = MavMessage::HEARTBEAT(Default::default());
        let mut two = frame(3, &hb);
        two.extend(frame(7, &hb));
        assert_eq!(valid_sources(&two, None, true), vec![3, 7]);
        // With signing on, an unsigned frame counts only if the link takes those.
        let cfg = SigningConfig::new([7; 32], 0, true, false);
        assert!(valid_sources(&two, Some(&SigningData::from_config(cfg)), false).is_empty());
        let cfg = SigningConfig::new([7; 32], 0, true, true);
        assert_eq!(
            valid_sources(&two, Some(&SigningData::from_config(cfg)), true),
            vec![3, 7]
        );
    }

    #[test]
    fn routes_by_target_and_broadcasts_the_rest() {
        let mut p = Peers::default();
        let now = Instant::now();
        let a: SocketAddr = "10.0.0.1:14550".parse().unwrap();
        let b: SocketAddr = "10.0.0.2:14550".parse().unwrap();
        p.heard(a, &[1], now);
        p.heard(b, &[2], now);
        assert_eq!(p.route(Some(2), now), vec![b]);
        let mut all = p.route(None, now);
        all.sort();
        assert_eq!(all, vec![a, b]);
        // Unknown or broadcast target: everyone.
        assert_eq!(p.route(Some(9), now).len(), 2);
        assert_eq!(p.route(Some(0), now).len(), 2);
        // Quiet for a minute: no more broadcasts, and not routed to.
        let later = now + PEER_TTL + Duration::from_secs(1);
        p.heard(a, &[1], later);
        assert_eq!(p.route(None, later), vec![a]);
        assert_eq!(p.route(Some(2), later), vec![a]);
    }

    #[test]
    fn remembers_a_bounded_number_of_addresses() {
        let mut p = Peers::default();
        let t0 = Instant::now();
        for i in 0..(MAX_PEERS as u16 + 10) {
            let a = SocketAddr::from(([10, 0, 0, 1], 1000 + i));
            p.heard(
                a,
                &[(i % 200) as u8],
                t0 + Duration::from_millis(u64::from(i)),
            );
        }
        assert_eq!(p.seen.len(), MAX_PEERS);
        // The oldest went, with its route.
        assert!(!p
            .seen
            .contains_key(&SocketAddr::from(([10, 0, 0, 1], 1000))));
        assert!(!p.by_sysid.contains_key(&0));
    }

    #[test]
    fn each_vehicle_gets_its_own_commands_and_all_get_broadcasts() {
        let port = UdpSocket::bind("127.0.0.1:0")
            .unwrap()
            .local_addr()
            .unwrap()
            .port();
        let addr = format!("127.0.0.1:{port}");
        let (sock, _hub) = open(&addr, None, true).unwrap();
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
    fn a_vehicle_with_its_clock_behind_gets_our_heartbeat() {
        const KEY: [u8; 32] = [7; 32];
        // A heartbeat signed at the start of 2015.
        let old = |key: &[u8; 32]| {
            let hb = MavMessage::HEARTBEAT(Default::default());
            let h = MavHeader {
                system_id: 4,
                component_id: 1,
                sequence: 0,
            };
            let mut raw = MAVLinkV2MessageRaw::new();
            raw.serialize_message_for_signing(h, &hb);
            let mut sig = [0u8; mavlink::consts::v2::SIGNATURE_VALUE_SIZE];
            raw.calculate_signature(key, &mut sig);
            raw.signature_value_mut().copy_from_slice(&sig);
            raw.raw_bytes().to_vec()
        };
        assert!(signed_by(&old(&KEY), &KEY));
        assert!(!signed_by(&old(&[8; 32]), &KEY));
        // Behind a radio's report in the same datagram too, but nothing else.
        let after = |first: &MavMessage| [frame(51, first), old(&KEY)].concat();
        assert!(signed_by(
            &after(&MavMessage::RADIO_STATUS(Default::default())),
            &KEY
        ));
        assert!(!signed_by(
            &after(&MavMessage::HEARTBEAT(Default::default())),
            &KEY
        ));
        assert!(!signed_by(
            &frame(4, &MavMessage::HEARTBEAT(Default::default())),
            &KEY
        ));

        let probe = UdpSocket::bind("127.0.0.1:0").unwrap();
        let addr = probe.local_addr().unwrap();
        drop(probe);
        let (sock, _hub) = open(&addr.to_string(), Some(KEY), false).unwrap();
        let gcs = UdpConfig::from_socket(sock, UdpMode::Udpout)
            .unwrap()
            .connect::<MavMessage>()
            .unwrap();
        let vehicle = |key: &[u8; 32]| {
            let s = UdpSocket::bind("127.0.0.1:0").unwrap();
            s.set_read_timeout(Some(Duration::from_millis(300)))
                .unwrap();
            s.send_to(&old(key), addr).unwrap();
            s
        };
        let (ours, other) = (vehicle(&KEY), vehicle(&[8; 32]));
        std::thread::sleep(Duration::from_millis(200));
        let h = MavHeader::default();
        // The heartbeat only: it hasn't shown yet that it is there now.
        // No command, and no other broadcast.
        let cmd = MavMessage::COMMAND_LONG(COMMAND_LONG_DATA {
            target_system: 4,
            ..Default::default()
        });
        gcs.send(&h, &cmd).unwrap();
        gcs.send(
            &h,
            &MavMessage::GPS_RTCM_DATA(GPS_RTCM_DATA_DATA::default()),
        )
        .unwrap();
        gcs.send(&h, &MavMessage::HEARTBEAT(Default::default()))
            .unwrap();
        let mut buf = [0u8; 2048];
        let n = ours.recv(&mut buf).unwrap();
        assert!(is_heartbeat(&buf[..n]));
        assert!(ours.recv(&mut buf).is_err());
        assert!(other.recv(&mut buf).is_err());
    }

    #[test]
    fn dropping_the_hub_frees_the_port() {
        let probe = UdpSocket::bind("127.0.0.1:0").unwrap();
        let addr = probe.local_addr().unwrap().to_string();
        drop(probe);
        let (_s, hub) = open(&addr, None, true).unwrap();
        assert!(UdpSocket::bind(&addr).is_err());
        drop(hub);
        UdpSocket::bind(&addr).unwrap();
    }
}
