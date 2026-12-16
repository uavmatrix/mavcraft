//! RTK corrections end to end: a fake NTRIP caster on localhost, the core's
//! client, and simulated vehicles that put `GPS_RTCM_DATA` back together.

use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::{self, sleep};
use std::time::{Duration, Instant};

use mavcraft_core::rtk::ntrip::{fetch_sourcetable, Version};
use mavcraft_core::rtk::rtcm;
use mavcraft_core::rtk::{ErrorCode, Source, State};
use mavcraft_core::{Gcs, LinkConfig};
use mavcraft_sim::{fleet_home, Sim, SimOptions};

fn wait_until(what: &str, timeout: Duration, mut f: impl FnMut() -> bool) {
    let t = Instant::now();
    while t.elapsed() < timeout {
        if f() {
            return;
        }
        sleep(Duration::from_millis(50));
    }
    panic!("timed out waiting for {what}");
}

/// RTCM frames of many sizes: one message, two fragments, an exact
/// multiple of 180 bytes (needs the empty last fragment), four fragments.
fn frames() -> Vec<Vec<u8>> {
    let mut out = vec![
        rtcm::frame(&rtcm::build_1005(2001, 59.91, 10.75, 80.0)),
        rtcm::frame(&rtcm::build_msm_header(1077, 14)),
        rtcm::frame(&rtcm::build_msm_header(1087, 9)),
    ];
    for (t, total) in [(1097u16, 400usize), (1127, 360), (1230, 700), (1019, 180)] {
        let mut p = rtcm::build_msm_header(t, 6);
        p.resize(total - rtcm::OVERHEAD, 0);
        for (i, b) in p.iter_mut().enumerate().skip(20) {
            *b = (i * 31 + t as usize) as u8;
        }
        out.push(rtcm::frame(&p));
    }
    out
}

const SOURCETABLE: &str = "STR;MOUNT;Oslo;RTCM 3.3;1005(10),1077(1);2;GPS+GLO+GAL+BDS;TEST;NOR;59.91;10.75;1;0;fake;none;B;N;9600;\r\nSTR;OTHER;Bergen;RTCM 3.2;;2;GPS;TEST;NOR;60.39;5.32;0;0;fake;none;N;N;0;\r\nENDSOURCETABLE\r\n";

/// A caster on localhost. User "rover", password "s3cret", mountpoint "MOUNT".
struct Caster {
    port: u16,
    gga: Arc<Mutex<Vec<String>>>,
    connections: Arc<AtomicU32>,
}

impl Caster {
    /// `drop_first`: the first stream ends after a few frames (to test reconnecting).
    fn start(drop_first: bool) -> Caster {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = l.local_addr().unwrap().port();
        let gga = Arc::new(Mutex::new(Vec::new()));
        let connections = Arc::new(AtomicU32::new(0));
        {
            let (gga, connections) = (gga.clone(), connections.clone());
            thread::spawn(move || {
                for s in l.incoming().flatten() {
                    let n = connections.fetch_add(1, Ordering::SeqCst);
                    let gga = gga.clone();
                    thread::spawn(move || serve(s, gga, drop_first && n == 0));
                }
            });
        }
        Caster {
            port,
            gga,
            connections,
        }
    }
}

fn serve(mut s: TcpStream, gga: Arc<Mutex<Vec<String>>>, drop_early: bool) {
    let mut r = BufReader::new(s.try_clone().unwrap());
    let mut head = Vec::new();
    loop {
        let mut line = String::new();
        if r.read_line(&mut line).unwrap_or(0) == 0 {
            return;
        }
        if line == "\r\n" {
            break;
        }
        head.push(line.trim_end().to_string());
    }
    let path = head[0].split_whitespace().nth(1).unwrap_or("").to_string();
    let v2 = head
        .iter()
        .any(|h| h.starts_with("Ntrip-Version: Ntrip/2.0"));
    // "rover:s3cret"
    let authed = head
        .iter()
        .any(|h| h == "Authorization: Basic cm92ZXI6czNjcmV0");
    if path == "/" {
        let _ = write!(
            s,
            "SOURCETABLE 200 OK\r\nContent-Type: text/plain\r\n\r\n{SOURCETABLE}"
        );
        return;
    }
    if !authed {
        let _ = s
            .write_all(b"HTTP/1.1 401 Unauthorized\r\nWWW-Authenticate: Basic realm=\"x\"\r\n\r\n");
        return;
    }
    if path != "/MOUNT" {
        let _ = write!(s, "SOURCETABLE 200 OK\r\n\r\n{SOURCETABLE}");
        return;
    }
    if v2 {
        let _ = s.write_all(
            b"HTTP/1.1 200 OK\r\nNtrip-Version: Ntrip/2.0\r\nTransfer-Encoding: chunked\r\n\r\n",
        );
    } else {
        let _ = s.write_all(b"ICY 200 OK\r\n");
    }
    // Collect what the client sends (GGA) on another thread.
    {
        let mut r = r;
        thread::spawn(move || {
            let mut line = String::new();
            while r.read_line(&mut line).unwrap_or(0) > 0 {
                gga.lock().unwrap().push(line.trim_end().to_string());
                line.clear();
            }
        });
    }
    let all = frames();
    let mut sent = 0;
    'outer: loop {
        for f in &all {
            // Split every frame over two writes, as a network would.
            let (a, b) = f.split_at(f.len() / 3);
            for part in [a, b] {
                let ok = if v2 {
                    write!(s, "{:x}\r\n", part.len()).is_ok()
                        && s.write_all(part).is_ok()
                        && s.write_all(b"\r\n").is_ok()
                } else {
                    s.write_all(part).is_ok()
                };
                if !ok {
                    break 'outer;
                }
            }
            sent += 1;
            if drop_early && sent == 3 {
                // The GGA reader holds a clone of the socket: close it for real.
                let _ = s.shutdown(std::net::Shutdown::Both);
                return;
            }
            sleep(Duration::from_millis(20));
        }
    }
}

fn udp(port: u16) -> LinkConfig {
    LinkConfig::Udp {
        bind: "127.0.0.1".into(),
        port,
    }
}

fn sim(port: u16, sysid: u8, index: usize) -> Sim {
    Sim::start_with(
        &format!("udpout:127.0.0.1:{port}"),
        SimOptions {
            sysid,
            home: fleet_home(index),
            ..Default::default()
        },
    )
    .unwrap()
}

fn ntrip(port: u16, mount: &str, password: &str, version: Version) -> Source {
    Source::Ntrip {
        host: "127.0.0.1".into(),
        port,
        mountpoint: mount.into(),
        username: "rover".into(),
        password: password.into(),
        version,
        send_position: true,
    }
}

/// Every test frame arrived whole at the vehicle.
fn got_all(sim: &Sim) -> bool {
    let c = sim.corrections.lock().unwrap();
    frames().iter().all(|f| c.blocks.contains(f))
}

#[test]
fn corrections_reach_every_vehicle_on_every_link() {
    let caster = Caster::start(false);
    let gcs = Gcs::new(Arc::new(|_| {}));
    gcs.pair_trusted(&[1, 2]);
    gcs.connect(&udp(15201)).unwrap();
    gcs.add_link(&udp(15202)).unwrap();
    let s1 = sim(15201, 1, 0);
    let s2 = sim(15202, 2, 1);
    wait_until("two vehicles", Duration::from_secs(5), || {
        gcs.fleet().len() == 2
    });

    gcs.rtk(
        Some(ntrip(caster.port, "MOUNT", "s3cret", Version::V2)),
        "MavCraftTest/1",
    );
    wait_until(
        "corrections on both vehicles",
        Duration::from_secs(10),
        || got_all(&s1) && got_all(&s2),
    );
    let st = gcs.rtk_status();
    assert_eq!(st.state, State::Streaming);
    assert_eq!(st.links, 2);
    assert!(st.bytes > 0 && st.rate_bps > 0.0);
    assert!(st.age_ms.unwrap() < 2000);
    assert_eq!(st.crc_errors, 0);
    assert_eq!(st.too_long, 0);
    let types: Vec<u16> = st.messages.iter().map(|m| m.msg_type).collect();
    assert_eq!(types, vec![1005, 1019, 1077, 1087, 1097, 1127, 1230]);
    let station = st.station.unwrap();
    assert_eq!(station.station_id, 2001);
    assert!((station.lat - 59.91).abs() < 1e-6);
    assert!(st.satellites.iter().any(|s| s.count == 14));
    // The caster heard where the rover is.
    wait_until("a GGA sentence", Duration::from_secs(5), || {
        caster
            .gga
            .lock()
            .unwrap()
            .iter()
            .any(|l| l.starts_with("$GPGGA,"))
    });
    assert!(gcs.rtk_status().gga_sent >= 1);

    // Stopping ends the stream and clears the status.
    gcs.rtk(None, "");
    assert_eq!(gcs.rtk_status().state, State::Off);
    let n = s1.corrections.lock().unwrap().messages;
    sleep(Duration::from_millis(300));
    assert_eq!(s1.corrections.lock().unwrap().messages, n);
}

#[test]
fn ntrip_1_stream_and_reconnect_after_the_caster_drops() {
    let caster = Caster::start(true);
    let gcs = Gcs::new(Arc::new(|_| {}));
    gcs.connect(&udp(15211)).unwrap();
    let s = sim(15211, 1, 0);
    wait_until("vehicle", Duration::from_secs(5), || gcs.target().0 == 1);
    gcs.rtk(
        Some(ntrip(caster.port, "/MOUNT", "s3cret", Version::V1)),
        "MavCraftTest/1",
    );
    // The first connection ends after three frames; the client comes back on its own.
    wait_until("a second connection", Duration::from_secs(10), || {
        caster.connections.load(Ordering::SeqCst) >= 2
    });
    wait_until("every frame", Duration::from_secs(10), || got_all(&s));
    assert_eq!(gcs.rtk_status().state, State::Streaming);
    gcs.rtk(None, "");
}

#[test]
fn wrong_password_and_unknown_mountpoint_are_reported() {
    let caster = Caster::start(false);
    let gcs = Gcs::new(Arc::new(|_| {}));
    gcs.rtk(
        Some(ntrip(caster.port, "MOUNT", "wrong", Version::V2)),
        "MavCraftTest/1",
    );
    wait_until(
        "unauthorized",
        Duration::from_secs(5),
        || matches!(gcs.rtk_status().state, State::Error { code: ErrorCode::Unauthorized, retry_s, .. } if retry_s > 20),
    );
    gcs.rtk(
        Some(ntrip(caster.port, "NOPE", "s3cret", Version::V2)),
        "MavCraftTest/1",
    );
    wait_until("no such mountpoint", Duration::from_secs(5), || {
        matches!(
            gcs.rtk_status().state,
            State::Error {
                code: ErrorCode::Mountpoint,
                ..
            }
        )
    });
    // Nothing listening: a connection error, retried soon.
    let free = TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port();
    gcs.rtk(
        Some(ntrip(free, "MOUNT", "s3cret", Version::V2)),
        "MavCraftTest/1",
    );
    wait_until(
        "connect error",
        Duration::from_secs(5),
        || matches!(gcs.rtk_status().state, State::Error { code: ErrorCode::Connect, retry_s, .. } if retry_s <= 2),
    );
    gcs.rtk(None, "");
}

#[test]
fn sourcetable_lists_mountpoints() {
    let caster = Caster::start(false);
    let t = fetch_sourcetable(
        "127.0.0.1",
        caster.port,
        "",
        "",
        Version::V2,
        "MavCraftTest/1",
    )
    .unwrap();
    assert_eq!(t.len(), 2);
    assert_eq!(t[0].name, "MOUNT");
    assert_eq!(t[0].nav_system, "GPS+GLO+GAL+BDS");
    assert!(t[0].nmea);
    assert_eq!(t[1].name, "OTHER");
}

#[test]
fn reads_are_bounded_when_a_caster_sends_garbage() {
    // A "caster" that answers 200 and then sends noise: no frames, no crash,
    // and after the stall timeout the client would reconnect.
    let l = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = l.local_addr().unwrap().port();
    thread::spawn(move || {
        if let Ok((mut s, _)) = l.accept() {
            let mut buf = [0u8; 1024];
            let _ = s.read(&mut buf);
            let _ = s.write_all(b"ICY 200 OK\r\n");
            let noise: Vec<u8> = (0..200_000u32)
                .map(|i| (i.wrapping_mul(2_654_435_761) >> 13) as u8)
                .collect();
            let _ = s.write_all(&noise);
            sleep(Duration::from_secs(2));
        }
    });
    let gcs = Gcs::new(Arc::new(|_| {}));
    gcs.rtk(
        Some(ntrip(port, "MOUNT", "x", Version::V1)),
        "MavCraftTest/1",
    );
    sleep(Duration::from_millis(800));
    let st = gcs.rtk_status();
    assert_eq!(st.state, State::Waiting);
    assert_eq!(st.bytes, 0);
    gcs.rtk(None, "");
}
