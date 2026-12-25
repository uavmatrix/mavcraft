//! Messages that arrive but can't be read (an autopilot's own ones, or a value
//! we don't know in one we have) aren't lost packets, on any kind of link.
//! Packets that really are missing still count.

use std::io::{Read, Write};
use std::net::{TcpListener, UdpSocket};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::{sleep, spawn, JoinHandle};
use std::time::{Duration, Instant};

use mavcraft_core::logging::{LogOptions, Tlog};
use mavcraft_core::{Gcs, LinkConfig};
use mavlink::dialects::ardupilotmega as apm;
use mavlink::{MAVLinkV2MessageRaw, MavHeader, Message as _};

/// Not in any dialect.
const OWN_ID: u32 = 50_123;
const OWN_EXTRA: u8 = 99;

fn wait_until(what: &str, timeout: Duration, mut f: impl FnMut() -> bool) {
    let t = Instant::now();
    while t.elapsed() < timeout {
        if f() {
            return;
        }
        sleep(Duration::from_millis(20));
    }
    panic!("timed out waiting for {what}");
}

/// The vehicle's packet number `n`: one in ten is a message of its own, one in
/// ten a BATTERY_STATUS whose battery function isn't in the enum.
fn packet(n: u32) -> Vec<u8> {
    let msg = match n % 10 {
        0 => apm::MavMessage::HEARTBEAT(apm::HEARTBEAT_DATA {
            autopilot: apm::MavAutopilot::MAV_AUTOPILOT_ARDUPILOTMEGA,
            mavtype: apm::MavType::MAV_TYPE_QUADROTOR,
            ..Default::default()
        }),
        7 => apm::MavMessage::BATTERY_STATUS(Default::default()),
        _ => apm::MavMessage::ATTITUDE(apm::ATTITUDE_DATA {
            time_boot_ms: 1000 + n,
            ..Default::default()
        }),
    };
    let header = MavHeader {
        system_id: 1,
        component_id: 1,
        sequence: n as u8,
    };
    let mut raw = MAVLinkV2MessageRaw::new();
    raw.serialize_message(header, &msg);
    let mut b = raw.raw_bytes().to_vec();
    let mut extra = apm::MavMessage::extra_crc(msg.message_id());
    match n % 10 {
        3 => {
            b[7..10].copy_from_slice(&OWN_ID.to_le_bytes()[..3]);
            extra = OWN_EXTRA;
        }
        7 => {
            const FUNCTION_AT: usize = 10 + 33;
            b.resize(10 + 36, 0);
            b[1] = 36;
            b[FUNCTION_AT] = 200;
            b.extend([0, 0]);
            assert!(apm::MavMessage::parse(mavlink::MavlinkVersion::V2, 147, &b[10..46]).is_err());
        }
        _ => {}
    }
    let end = b.len() - 2;
    let crc = mavlink::calculate_crc(&b[1..end], extra);
    b[end..].copy_from_slice(&crc.to_le_bytes());
    b
}

/// Sends a packet every 2 ms, but not those that are `lost`.
struct Vehicle {
    sent: Arc<AtomicU32>,
    stop: Arc<AtomicBool>,
    thread: Option<JoinHandle<()>>,
}

impl Vehicle {
    fn start(mut out: impl FnMut(&[u8]) + Send + 'static, lost: fn(u32) -> bool) -> Self {
        let sent = Arc::new(AtomicU32::new(0));
        let stop = Arc::new(AtomicBool::new(false));
        let (count, off) = (sent.clone(), stop.clone());
        let thread = spawn(move || {
            for n in 0.. {
                if off.load(Ordering::SeqCst) {
                    break;
                }
                if !lost(n) {
                    out(&packet(n));
                }
                count.store(n, Ordering::SeqCst);
                sleep(Duration::from_millis(2));
            }
        });
        Self {
            sent,
            stop,
            thread: Some(thread),
        }
    }
}

impl Drop for Vehicle {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        let _ = self.thread.take().unwrap().join();
    }
}

fn no_loss(_: u32) -> bool {
    false
}

/// 5 %: some of every kind but the heartbeat.
fn some_loss(n: u32) -> bool {
    n % 40 == 13 || n % 40 == 26
}

/// The loss shown for the vehicle, active and in the fleet list, once it has
/// sent enough.
fn loss_shown(gcs: &Gcs, vehicle: &Vehicle) -> f32 {
    wait_until("the vehicle", Duration::from_secs(20), || {
        gcs.target().0 == 1 && !gcs.fleet().is_empty()
    });
    let from = vehicle.sent.load(Ordering::SeqCst);
    wait_until("its packets", Duration::from_secs(20), || {
        vehicle.sent.load(Ordering::SeqCst) > from + 800
    });
    let (active, fleet) = (gcs.telemetry().link_loss_pct, gcs.fleet()[0].link_loss_pct);
    assert!((active - fleet).abs() < 1.0, "{active} {fleet}");
    active
}

fn check(kind: &str, loss: f32, lost: bool) {
    // The first packet of an unknown message only tells what to expect.
    let want = if lost { 4.0..6.0 } else { 0.0..0.5 };
    assert!(want.contains(&loss), "{kind}: {loss} %, lost: {lost}");
}

fn gcs() -> Gcs {
    Gcs::new(Arc::new(|_| {}))
}

fn free_udp_port() -> u16 {
    let s = UdpSocket::bind("127.0.0.1:0").unwrap();
    s.local_addr().unwrap().port()
}

fn udp_to(port: u16) -> impl FnMut(&[u8]) + Send + 'static {
    let s = UdpSocket::bind("127.0.0.1:0").unwrap();
    move |b| {
        let _ = s.send_to(b, ("127.0.0.1", port));
    }
}

#[test]
fn over_udp_and_in_the_log_of_it() {
    for (lost, really) in [(no_loss as fn(u32) -> bool, false), (some_loss, true)] {
        let dir =
            std::env::temp_dir().join(format!("mavcraft-unread-{}-{really}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let gcs = gcs();
        gcs.configure_logging(
            true,
            Some(dir.clone()),
            LogOptions {
                after_flight: false,
                keep_unarmed: true,
                ..LogOptions::default()
            },
        );
        let port = free_udp_port();
        gcs.connect(&LinkConfig::parse(&format!("udpin:127.0.0.1:{port}")).unwrap())
            .unwrap();
        let vehicle = Vehicle::start(udp_to(port), lost);
        check("udp", loss_shown(&gcs, &vehicle), really);
        let path = gcs.log_status().path.expect("a log");
        gcs.disconnect();
        drop(vehicle);

        let log = Tlog::open(path.as_ref()).unwrap();
        let own = log.frames.iter().filter(|f| f.msgid == OWN_ID).count();
        assert!(own > 50, "{own} of its own messages in the log");
        drop(log);
        // Played back, the log tells the same.
        gcs.open_replay(path.as_ref()).unwrap();
        gcs.replay_speed(5.0).unwrap();
        let end = gcs.replay_play(true).unwrap().end_us;
        wait_until("the end of the log", Duration::from_secs(20), || {
            gcs.replay_state().is_some_and(|s| s.pos_us + 1000 >= end)
        });
        check("log", gcs.telemetry().link_loss_pct, really);
        gcs.disconnect();
        let _ = std::fs::remove_dir_all(&dir);
    }
}

#[test]
fn over_tcp() {
    for (lost, really) in [(no_loss as fn(u32) -> bool, false), (some_loss, true)] {
        let server = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = server.local_addr().unwrap();
        let gcs = gcs();
        gcs.connect(&LinkConfig::parse(&format!("tcp:{addr}")).unwrap())
            .unwrap();
        let (mut s, _) = server.accept().unwrap();
        let vehicle = Vehicle::start(
            move |b| {
                let _ = s.write_all(b);
            },
            lost,
        );
        check("tcp", loss_shown(&gcs, &vehicle), really);
        gcs.disconnect();
    }
}

/// To a vehicle that listens: it answers whoever spoke to it.
#[test]
fn over_udp_to_a_known_address() {
    let listening = UdpSocket::bind("127.0.0.1:0").unwrap();
    let addr = listening.local_addr().unwrap();
    let gcs = gcs();
    gcs.connect(&LinkConfig::parse(&format!("udpout:{addr}")).unwrap())
        .unwrap();
    let (_, from) = listening.recv_from(&mut [0; 512]).unwrap();
    let vehicle = Vehicle::start(
        move |b| {
            let _ = listening.send_to(b, from);
        },
        no_loss,
    );
    check("udpout", loss_shown(&gcs, &vehicle), false);
    gcs.disconnect();
}

/// With noise on the line, which is never a packet.
#[cfg(target_os = "linux")]
#[test]
fn over_a_noisy_serial_port() {
    use serialport::{SerialPort, TTYPort};
    for (lost, really) in [(no_loss as fn(u32) -> bool, false), (some_loss, true)] {
        let (mut master, slave) = TTYPort::pair().unwrap();
        let gcs = gcs();
        gcs.connect(&LinkConfig::Serial {
            port: slave.name().unwrap(),
            baud: 115_200,
        })
        .unwrap();
        // What we send to the vehicle is read, or the port fills up.
        let mut other = master.try_clone_native().unwrap();
        let stop = Arc::new(Mutex::new(false));
        let done = stop.clone();
        let reader = spawn(move || {
            let mut buf = [0; 4096];
            while !*done.lock().unwrap() {
                let _ = other.read(&mut buf);
            }
        });
        let mut x = 1u32;
        let vehicle = Vehicle::start(
            move |b| {
                x = x.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
                let mut bytes = b.to_vec();
                if x >> 28 == 0 {
                    // The start of a frame that never comes to its end.
                    bytes.extend([0xFD, 4, 0, 0, x as u8, 1, 1, (x >> 8) as u8, 0, 0]);
                    bytes.extend(x.to_le_bytes());
                }
                let _ = master.write_all(&bytes);
            },
            lost,
        );
        check("serial", loss_shown(&gcs, &vehicle), really);
        gcs.disconnect();
        drop(vehicle);
        *stop.lock().unwrap() = true;
        let _ = reader.join();
    }
}

#[cfg(feature = "uavmatrix")]
#[path = "support/uavlink_drone.rs"]
mod drone;

#[cfg(feature = "uavmatrix")]
#[test]
fn over_the_direct_link() {
    std::env::set_var("UAVCAST_LINK_RELAY", "off");
    let rt = tokio::runtime::Runtime::new().unwrap();
    let (id, addr, port) =
        drone::start_drone(&rt, Duration::from_millis(100), Arc::new(Mutex::new(None)));
    mavcraft_core::uavlink::add_address_hint(&id, vec![addr]);
    let gcs = gcs();
    gcs.connect(&LinkConfig::parse(&format!("uavlink:{id}")).unwrap())
        .unwrap();
    let vehicle = Vehicle::start(udp_to(port), no_loss);
    check("direct link", loss_shown(&gcs, &vehicle), false);
    gcs.disconnect();
}
