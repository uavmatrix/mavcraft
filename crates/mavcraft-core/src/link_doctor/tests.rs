use std::collections::VecDeque;
use std::net::{TcpListener, UdpSocket};
use std::thread;

use super::sniff::{frame_v1, frame_v2, gcs_heartbeat, sign_v2, vehicle_heartbeat_payload};
use super::*;
use crate::sik::sim::SimPair;

/// A serial port in virtual time: at `baud` it sends `chunk` every 100 ms;
/// after a write at `answer.0` it sends `answer.1` once. Other rates are quiet.
struct FakePort {
    baud: u32,
    now: u64,
    talks_at: Option<u32>,
    chunk: Vec<u8>,
    next: u64,
    answer: Option<(u32, Vec<u8>)>,
    pending: VecDeque<u8>,
    written: Vec<u8>,
    noise_everywhere: bool,
    /// Time between chunks, ms.
    every: u64,
}

impl FakePort {
    fn new(baud: u32) -> Self {
        FakePort {
            baud,
            now: 0,
            talks_at: None,
            chunk: Vec::new(),
            next: 0,
            answer: None,
            pending: VecDeque::new(),
            written: Vec::new(),
            noise_everywhere: false,
            every: 100,
        }
    }
    fn talks(mut self, baud: u32, chunk: Vec<u8>) -> Self {
        self.talks_at = Some(baud);
        self.chunk = chunk;
        self
    }
}

impl Port for FakePort {
    fn write_all(&mut self, data: &[u8]) -> io::Result<()> {
        self.written.extend_from_slice(data);
        if let Some((b, a)) = &self.answer {
            if *b == self.baud {
                self.pending.extend(a.iter().copied());
            }
        }
        Ok(())
    }
    fn read(&mut self, buf: &mut [u8], timeout: Duration) -> io::Result<usize> {
        if !self.pending.is_empty() {
            let n = self.pending.len().min(buf.len());
            for b in buf.iter_mut().take(n) {
                *b = self.pending.pop_front().unwrap();
            }
            return Ok(n);
        }
        let end = self.now + timeout.as_millis() as u64;
        let talking = self.talks_at == Some(self.baud);
        if (talking || self.noise_everywhere) && self.next <= end {
            self.now = self.next.max(self.now);
            self.next = self.now + self.every;
            let chunk: Vec<u8> = if talking {
                self.chunk.clone()
            } else {
                (0..60u32)
                    .map(|i| ((i * 37 + self.now as u32) % 251) as u8 | 0x80)
                    .collect()
            };
            let n = chunk.len().min(buf.len());
            buf[..n].copy_from_slice(&chunk[..n]);
            return Ok(n);
        }
        self.now = end;
        Ok(0)
    }
    fn set_baud(&mut self, baud: u32) -> io::Result<()> {
        self.baud = baud;
        Ok(())
    }
    fn baud(&self) -> u32 {
        self.baud
    }
    fn clear_input(&mut self) -> io::Result<()> {
        self.pending.clear();
        Ok(())
    }
    fn sleep(&mut self, d: Duration) {
        self.now += d.as_millis() as u64;
    }
    fn now_ms(&self) -> u64 {
        self.now
    }
}

fn opts() -> Options {
    Options {
        gcs_sysid: 255,
        key: None,
        allow_unsigned: true,
        ..Default::default()
    }
}

fn adapter(name: &str) -> Device {
    classify(
        name,
        Some((0x10c4, 0xea60, "CP2102 USB to UART", "Silicon Labs")),
        false,
    )
}

fn run_fake(port: FakePort, dev: &Device, baud: Option<u32>, opt: &Options) -> Report {
    let mut r = Report::new(&Target::Serial {
        port: dev.name.clone(),
        baud,
    });
    diagnose_serial(&mut r, Box::new(port), dev, baud, opt, &mut |_| {});
    r
}

fn codes(r: &Report) -> Vec<&str> {
    r.findings.iter().map(|f| f.code.as_str()).collect()
}

fn hb(sys: u8, comp: u8, seq: u8, kind: u8, ap: u8) -> Vec<u8> {
    frame_v2(sys, comp, seq, 0, &vehicle_heartbeat_payload(kind, ap))
}

#[test]
fn devices_are_named_by_usb_ids() {
    assert_eq!(
        classify("COM3", Some((0x1209, 0x5741, "CubeOrange", "")), false).kind,
        DeviceKind::Autopilot
    );
    assert_eq!(
        classify("COM3", Some((0x2dae, 0x1016, "CubeOrange-BL", "")), false).kind,
        DeviceKind::Bootloader
    );
    assert_eq!(
        classify("COM3", Some((0x26ac, 0x0011, "PX4 BL FMU v5.x", "")), false).kind,
        DeviceKind::Bootloader
    );
    assert_eq!(
        classify(
            "COM3",
            Some((0x0483, 0x5740, "STM32 Virtual ComPort", "")),
            false
        )
        .kind,
        DeviceKind::StmVcp
    );
    assert_eq!(
        classify(
            "COM3",
            Some((0x1546, 0x01a8, "u-blox GNSS receiver", "")),
            false
        )
        .kind,
        DeviceKind::Gps
    );
    let d = classify("COM3", Some((0x1a86, 0x7523, "USB2.0-Serial", "")), false);
    assert_eq!(
        (d.kind, d.chip.as_deref()),
        (DeviceKind::Adapter, Some("CH340"))
    );
    assert_eq!(classify("/dev/ttyS0", None, false).kind, DeviceKind::Other);
}

#[test]
fn finds_mavlink_at_another_baud_rate() {
    let mut chunk = hb(1, 1, 0, 2, 3);
    chunk.extend(hb(1, 1, 1, 2, 3));
    let dev = adapter("COM7");
    // Asked at 115200, the radio runs at 57600.
    let port = FakePort::new(115_200).talks(57_600, chunk);
    let r = run_fake(port, &dev, Some(115_200), &opts());
    assert_eq!(r.connect.as_deref(), Some("serial:COM7:57600"));
    let c = codes(&r);
    assert!(
        c.contains(&"vehicleFound") && c.contains(&"wrongBaud"),
        "{c:?}"
    );
    assert_eq!(r.attempts.len(), 2);
    assert_eq!(r.attempts[1].protocol, Protocol::Mavlink);
}

#[test]
fn usb_autopilot_is_tried_once_and_silence_is_explained() {
    let dev = classify(
        "COM5",
        Some((0x1209, 0x5741, "MatekH743", "ArduPilot")),
        false,
    );
    let r = run_fake(FakePort::new(115_200), &dev, None, &opts());
    assert_eq!(r.attempts.len(), 1);
    assert!(r.attempts[0].poked);
    assert_eq!(codes(&r), vec!["silentUsb"]);
}

#[test]
fn quiet_adapter_scans_every_rate() {
    let dev = classify("/dev/ttyUSB0", Some((0x1a86, 0x7523, "", "")), false);
    // Not a SiK radio either: the SiK check finds nothing and the scan goes on.
    let r = run_fake(FakePort::new(57_600), &dev, None, &opts());
    assert_eq!(r.attempts.len(), BAUDS.len());
    assert_eq!(codes(&r), vec!["silentUart"]);
    assert!(r.sik.is_none());
}

#[test]
fn noise_at_every_rate_is_no_protocol() {
    let dev = adapter("COM9");
    let mut p = FakePort::new(57_600);
    p.noise_everywhere = true;
    let r = run_fake(p, &dev, None, &opts());
    assert_eq!(codes(&r), vec!["noProtocol"]);
    assert!(r.findings[0].args["bauds"].contains("57600"));
}

#[test]
fn msp_board_answers_the_request() {
    let dev = classify(
        "COM4",
        Some((0x0483, 0x5740, "STM32 Virtual ComPort", "")),
        false,
    );
    let mut msp = b"$M>".to_vec();
    msp.extend([4, 2]);
    msp.extend(b"BTFL");
    msp.push(b"BTFL".iter().fold(4 ^ 2, |a, &x| a ^ x));
    let mut p = FakePort::new(115_200);
    p.answer = Some((115_200, msp));
    let r = run_fake(p, &dev, None, &opts());
    assert_eq!(r.connect.as_deref(), Some("msp:serial:COM4:115200"));
    assert_eq!(codes(&r), vec!["isMsp"]);
    assert_eq!(r.findings[0].args["variant"], "BTFL");
}

#[test]
fn gps_on_the_port_is_named() {
    let nmea = b"$GNGGA,123519,4807.038,N,01131.000,E,1,08,0.9,545.4,M,46.9,M,,*59\r\n".to_vec();
    let dev = adapter("COM8");
    let r = run_fake(FakePort::new(57_600).talks(9600, nmea), &dev, None, &opts());
    assert_eq!(codes(&r), vec!["isNmea"]);
    assert_eq!(r.findings[0].args["baud"], "9600");
    assert!(r.connect.is_none());
}

#[test]
fn sik_radio_without_its_air_radio() {
    let pair = SimPair::new();
    pair.with(|s| s.air_powered = false);
    let dev = adapter("COM6");
    let mut r = Report::new(&Target::Serial {
        port: "COM6".into(),
        baud: None,
    });
    diagnose_serial(
        &mut r,
        Box::new(pair.port(57_600)),
        &dev,
        None,
        &opts(),
        &mut |_| {},
    );
    let sik = r.sik.clone().expect("radio found");
    assert!(!sik.remote);
    assert_eq!(sik.netid, Some(25));
    assert_eq!(codes(&r), vec!["sikNoRemote"]);
    // Both radios up but nothing from the flight controller.
    let pair = SimPair::new();
    let mut r = Report::new(&r.target);
    diagnose_serial(
        &mut r,
        Box::new(pair.port(57_600)),
        &dev,
        None,
        &opts(),
        &mut |_| {},
    );
    assert_eq!(codes(&r), vec!["sikNoData"]);
    assert!(r.sik.unwrap().remote);
}

/// What a listen that heard `bytes` finds.
fn check(bytes: Vec<u8>, o: &Options) -> Report {
    let s = sniff(&bytes, o.key.as_ref());
    let mut r = Report::new(&Target::Udp { port: 14550 });
    explain_traffic(&mut r, &s, o);
    r
}

#[test]
fn mavlink_problems() {
    let o = opts();
    // A vehicle using our ID.
    let mut b = Vec::new();
    for i in 0..4 {
        b.extend(hb(255, 1, i, 2, 3));
    }
    assert!(check(b, &o).has("sameIdAsGcs"));
    // Two vehicles on one ID: numbering interleaves.
    let mut b = Vec::new();
    for i in 0..20u8 {
        b.extend(hb(1, 1, i, 2, 3));
        b.extend(hb(1, 1, i.wrapping_add(128), 2, 3));
    }
    assert!(check(b, &o).has("sysidClash"));
    // A plane and a copter both on ID 1.
    let mut b = Vec::new();
    for i in 0..4 {
        b.extend(hb(1, 1, i * 2, 2, 3));
        b.extend(hb(1, 1, i * 2 + 1, 1, 3));
    }
    let r = check(b, &o);
    assert!(r.has("sysidClash"), "{:?}", codes(&r));
    // Only another ground station.
    let mut b = Vec::new();
    for i in 0..3 {
        b.extend(gcs_heartbeat(200, i));
    }
    assert_eq!(codes(&check(b, &o)), vec!["onlyGcs"]);
    // Messages but no HEARTBEAT (e.g. ATTITUDE only).
    let mut b = Vec::new();
    for i in 0..3 {
        b.extend(frame_v2(1, 1, i, 30, &[0u8; 28]));
    }
    assert_eq!(codes(&check(b, &o)), vec!["noVehicleHeartbeat"]);
    // Signed by the vehicle: no key, wrong key, right key.
    let key = [9u8; 32];
    let mut b = Vec::new();
    for i in 0..3u8 {
        b.extend(sign_v2(hb(1, 1, i, 2, 3), &key, 5000 + u64::from(i)));
    }
    assert!(check(b.clone(), &o).has("signedNoKey"));
    let wrong = Options {
        key: Some([1; 32]),
        ..opts()
    };
    assert!(check(b.clone(), &wrong).has("signedWrongKey"));
    let right = Options {
        key: Some(key),
        ..opts()
    };
    let r = check(b, &right);
    assert!(r.has("signedOk") && r.has("vehicleFound"));
    // Every message twice: two routes to one drone.
    let mut b = Vec::new();
    for i in 0..12u8 {
        b.extend(hb(1, 1, i, 2, 3));
        b.extend(hb(1, 1, i, 2, 3));
    }
    assert!(check(b, &o).has("duplicates"));
    // Two vehicles signing with different keys, only one ours: still a
    // wrong key for the other.
    let mut b = Vec::new();
    for i in 0..3u8 {
        b.extend(sign_v2(hb(1, 1, i, 2, 3), &key, 6000 + u64::from(i)));
        b.extend(sign_v2(hb(2, 1, i, 2, 3), &[3; 32], 6000 + u64::from(i)));
    }
    let r = check(b, &right);
    assert!(
        r.has("signedWrongKey") && !r.has("signedOk"),
        "{:?}",
        codes(&r)
    );
    // Our links sign and drop unsigned messages: an unsigned vehicle is
    // shut out.
    let strict = Options {
        key: Some(key),
        allow_unsigned: false,
        ..opts()
    };
    let mut b = Vec::new();
    for i in 0..3u8 {
        b.extend(hb(1, 1, i, 2, 3));
    }
    assert!(check(b.clone(), &strict).has("unsignedRejected"));
    assert!(!check(b, &right).has("unsignedRejected"));
    // A telemetry radio's own unsigned report among signed messages is taken.
    let mut b = Vec::new();
    for i in 0..3u8 {
        b.extend(sign_v2(hb(1, 1, i, 2, 3), &key, 7000 + u64::from(i)));
        let header = mavlink::MavHeader {
            system_id: 51,
            component_id: 68,
            sequence: i,
        };
        let radio = mavlink::dialects::ardupilotmega::MavMessage::RADIO_STATUS(Default::default());
        mavlink::write_v1_msg(&mut b, header, &radio).unwrap();
    }
    assert!(!check(b, &strict).has("unsignedRejected"));
}

#[test]
fn a_vehicle_only_in_mavlink1_is_a_problem_but_a_radio_is_not() {
    let vehicle = |ap: u8| -> Vec<u8> {
        (0..3u8)
            .flat_map(|i| frame_v1(1, 1, i, 0, &vehicle_heartbeat_payload(2, ap)))
            .collect()
    };
    let level = |r: &Report| {
        r.findings
            .iter()
            .find(|f| f.code == "mavlink1")
            .map(|f| f.level)
    };
    // ArduPilot (3) stays on what its port is set to, PX4 (12) may go over
    // to MAVLink 2 once connected.
    assert_eq!(level(&check(vehicle(3), &opts())), Some(Level::Error));
    assert_eq!(level(&check(vehicle(12), &opts())), Some(Level::Warn));
    // A telemetry radio's own MAVLink 1 reports are read: alone (the drone
    // is off) or next to a MAVLink 2 vehicle they are no problem.
    let radio: Vec<u8> = (0..3u8)
        .flat_map(|i| frame_v1(51, 68, i, 109, &[0; 9]))
        .collect();
    let r = check(radio.clone(), &opts());
    assert!(r.has("noVehicleHeartbeat"), "{:?}", codes(&r));
    assert_eq!(level(&r), None);
    let mut both = radio;
    for i in 0..3u8 {
        both.extend(hb(1, 1, i, 2, 3));
    }
    assert_eq!(level(&check(both.clone(), &opts())), None);
    // Newer radios report in MAVLink 2 next to a MAVLink 1 vehicle, which
    // still can't be read; nor can it next to a MAVLink 2 vehicle.
    let mut b = vehicle(3);
    for i in 0..3u8 {
        b.extend(frame_v2(51, 68, i, 109, &[0; 9]));
    }
    assert_eq!(level(&check(b, &opts())), Some(Level::Error));
    for i in 0..3u8 {
        both.extend(frame_v1(2, 1, i, 0, &vehicle_heartbeat_payload(2, 3)));
    }
    assert_eq!(level(&check(both, &opts())), Some(Level::Error));
}

fn fast() -> Options {
    Options {
        udp_listen: Duration::from_millis(1500),
        long: Duration::from_millis(800),
        tcp_timeout: Duration::from_millis(800),
        ..opts()
    }
}

#[test]
fn udp_listen_hears_a_vehicle_and_a_busy_port() {
    let port = {
        let s = UdpSocket::bind("127.0.0.1:0").unwrap();
        s.local_addr().unwrap().port()
    };
    let sender = thread::spawn(move || {
        let s = UdpSocket::bind("127.0.0.1:0").unwrap();
        for i in 0..20u8 {
            let _ = s.send_to(&hb(1, 1, i, 2, 3), ("127.0.0.1", port));
            thread::sleep(Duration::from_millis(50));
        }
    });
    let r = run(&Target::Udp { port }, &fast(), &mut |_| {});
    sender.join().unwrap();
    assert_eq!(r.connect, Some(format!("udpin:0.0.0.0:{port}")));
    assert!(r.has("vehicleFound"));
    assert_eq!(r.senders.len(), 1);

    let held = UdpSocket::bind("0.0.0.0:0").unwrap();
    let busy = held.local_addr().unwrap().port();
    let r = run(&Target::Udp { port: busy }, &fast(), &mut |_| {});
    assert_eq!(codes(&r), vec!["udpBusy"]);

    let r = run(&Target::Udp { port }, &fast(), &mut |_| {});
    assert_eq!(codes(&r), vec!["udpSilent"]);
}

#[test]
fn tcp_refused_silent_closed_and_a_vehicle_after_our_heartbeat() {
    let free = {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        l.local_addr().unwrap().port()
    };
    let r = run(
        &Target::Tcp {
            host: "127.0.0.1".into(),
            port: free,
        },
        &fast(),
        &mut |_| {},
    );
    assert_eq!(codes(&r), vec!["tcpRefused"]);

    // A server that only talks once it hears a ground station.
    let l = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = l.local_addr().unwrap().port();
    let srv = thread::spawn(move || {
        let (mut c, _) = l.accept().unwrap();
        let mut b = [0u8; 64];
        let n = io::Read::read(&mut c, &mut b).unwrap();
        assert!(sniff(&b[..n], None).heartbeats.iter().any(|h| h.is_gcs()));
        for i in 0..10u8 {
            let _ = io::Write::write_all(&mut c, &hb(1, 1, i, 2, 3));
            thread::sleep(Duration::from_millis(30));
        }
    });
    let r = run(
        &Target::Tcp {
            host: "localhost".into(),
            port,
        },
        &fast(),
        &mut |_| {},
    );
    srv.join().unwrap();
    assert_eq!(r.connect, Some(format!("tcpout:localhost:{port}")));
    assert!(r.attempts[0].poked);

    // Accepts and closes at once (a server that takes one client).
    let l = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = l.local_addr().unwrap().port();
    let srv = thread::spawn(move || drop(l.accept().unwrap()));
    let r = run(
        &Target::Tcp {
            host: "127.0.0.1".into(),
            port,
        },
        &fast(),
        &mut |_| {},
    );
    srv.join().unwrap();
    assert_eq!(codes(&r), vec!["tcpClosed"]);

    // Accepts and says nothing.
    let l = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = l.local_addr().unwrap().port();
    let srv = thread::spawn(move || {
        let c = l.accept().unwrap();
        thread::sleep(Duration::from_millis(1500));
        drop(c);
    });
    let r = run(
        &Target::Tcp {
            host: "127.0.0.1".into(),
            port,
        },
        &fast(),
        &mut |_| {},
    );
    srv.join().unwrap();
    assert_eq!(codes(&r), vec!["tcpSilent"]);
}

#[test]
fn udp_out_answered_and_refused() {
    let vehicle = UdpSocket::bind("127.0.0.1:0").unwrap();
    let port = vehicle.local_addr().unwrap().port();
    let t = thread::spawn(move || {
        let mut b = [0u8; 300];
        let (_, from) = vehicle.recv_from(&mut b).unwrap();
        for i in 0..10u8 {
            let _ = vehicle.send_to(&hb(1, 1, i, 1, 3), from);
            thread::sleep(Duration::from_millis(40));
        }
    });
    let r = run(
        &Target::Udpout {
            host: "127.0.0.1".into(),
            port,
        },
        &fast(),
        &mut |_| {},
    );
    t.join().unwrap();
    assert_eq!(r.connect, Some(format!("udpout:127.0.0.1:{port}")));

    let free = {
        let s = UdpSocket::bind("127.0.0.1:0").unwrap();
        s.local_addr().unwrap().port()
    };
    let r = run(
        &Target::Udpout {
            host: "127.0.0.1".into(),
            port: free,
        },
        &fast(),
        &mut |_| {},
    );
    // Linux reports the ICMP "port unreachable"; elsewhere it may stay silent.
    let c = codes(&r);
    assert!(
        c == vec!["udpoutRefused"] || c == vec!["udpoutSilent"],
        "{c:?}"
    );
}

#[test]
fn missing_port_lists_what_is_there() {
    let r = run(
        &Target::Serial {
            port: "/dev/does-not-exist-42".into(),
            baud: None,
        },
        &fast(),
        &mut |_| {},
    );
    assert!(r.has("portMissing") || r.has("noPorts"), "{:?}", codes(&r));
}

#[test]
fn targets_from_link_urls() {
    assert_eq!(
        Target::from_url("serial:COM3:57600"),
        Some(Target::Serial {
            port: "COM3".into(),
            baud: Some(57600)
        })
    );
    assert_eq!(
        Target::from_url("udpin:0.0.0.0:14550"),
        Some(Target::Udp { port: 14550 })
    );
    assert_eq!(
        Target::from_url("msp:tcp:127.0.0.1:5761"),
        Some(Target::Tcp {
            host: "127.0.0.1".into(),
            port: 5761
        })
    );
    let t = Target::Serial {
        port: "COM3".into(),
        baud: None,
    };
    assert!(t.held_by("serial:COM3:115200") && t.held_by("msp:serial:COM3:115200"));
    assert!(!t.held_by("serial:COM4:115200"));
    assert!(Target::Udp { port: 14550 }.held_by("udpin:0.0.0.0:14550"));
}

#[test]
fn open_errors_are_named() {
    let code =
        |msg: &str, no_dev: bool, win: bool| classify_open_error(msg, no_dev, win, false, "X").code;
    // Linux with another program holding the port (TIOCEXCL).
    assert_eq!(code("Device or resource busy", false, false), "portBusy");
    // Windows says access denied when another program holds the port.
    assert_eq!(code("Access is denied.", false, true), "portBusy");
    // On Linux and macOS a denied open is a permission problem (dialout group).
    assert_eq!(code("Permission denied", false, false), "permissionDenied");
    assert_eq!(
        code("No such file or directory", false, false),
        "portMissing"
    );
    assert_eq!(
        code("The system cannot find the file specified.", false, true),
        "portMissing"
    );
    assert_eq!(code("whatever", true, false), "portMissing");
    assert_eq!(code("Input/output error", false, false), "openFailed");
    // Windows in another language: serialport files access denied under
    // NoDevice, so a port Windows still lists is held, not missing.
    let listed = |msg: &str| classify_open_error(msg, true, true, true, "COM5").code;
    assert_eq!(listed("Zugriff verweigert"), "portBusy");
    assert_eq!(listed("Accès refusé."), "portBusy");
    // Not listed: really gone.
    assert_eq!(
        classify_open_error(
            "Das System kann die angegebene Datei nicht finden.",
            true,
            true,
            false,
            "COM5"
        )
        .code,
        "portMissing"
    );
    // Listed but NoDevice on Linux stays missing (a by-id link that vanished).
    assert_eq!(
        classify_open_error(
            "No such file or directory",
            true,
            false,
            true,
            "/dev/ttyACM0"
        )
        .code,
        "portMissing"
    );
    let f = classify_open_error(
        "Device or resource busy",
        false,
        false,
        false,
        "/dev/ttyACM0",
    );
    assert_eq!(f.args.get("port").map(String::as_str), Some("/dev/ttyACM0"));
}

#[test]
fn a_vehicle_sending_one_heartbeat_a_second_is_heard() {
    // The first heartbeat lands at 1000 ms (after the GCS poke), the next a
    // second later: past the normal dwell, so the doctor must wait on.
    let mut port = FakePort::new(57600).talks(57600, hb(1, 1, 0, 2, 3));
    port.every = 1000;
    port.next = 1000;
    let o = Options {
        long: Duration::from_millis(2500),
        ..opts()
    };
    let dev = adapter("/dev/ttyUSB0");
    let r = run_fake(port, &dev, Some(57600), &o);
    assert!(r.has("vehicleFound"), "{:?}", codes(&r));
}

#[test]
fn noise_claiming_a_long_frame_hides_nothing() {
    let mut b = vec![0xfd, 0xff, 0x00, 0x00, 0x00, 0x01, 0x01, 0x00, 0x00, 0x00];
    b.extend(hb(1, 1, 0, 2, 3));
    b.extend(hb(1, 1, 1, 2, 3));
    let s = sniff::sniff(&b, None);
    assert_eq!(s.mav_v2, 2);
    assert_eq!(s.vehicles().count(), 1);
}

#[test]
fn tcp_and_udp_send_links_are_held() {
    let t = Target::Tcp {
        host: "127.0.0.1".into(),
        port: 5760,
    };
    assert!(t.held_by("tcpout:127.0.0.1:5760"));
    assert!(t.held_by("msp:tcp:127.0.0.1:5760"));
    assert!(!t.held_by("tcpout:127.0.0.1:5761"));
    let u = Target::Udpout {
        host: "10.0.0.2".into(),
        port: 14550,
    };
    assert!(u.held_by("udpout:10.0.0.2:14550"));
    assert!(!u.held_by("udpin:0.0.0.0:14550"));
}

#[test]
fn windows_port_names_ignore_case() {
    assert!(same_port("COM5", "com5", true));
    assert!(!same_port("COM5", "COM6", true));
    assert!(!same_port("/dev/ttyACM0", "/dev/TTYACM0", false));
    assert!(same_port("/dev/ttyACM0", "/dev/ttyACM0", false));
}

#[test]
fn udp_port_unreachable_is_refused_on_every_os() {
    use std::io::ErrorKind;
    // Linux/macOS.
    assert!(nothing_listens(ErrorKind::ConnectionRefused));
    // Windows reports ICMP port unreachable as WSAECONNRESET.
    assert!(nothing_listens(ErrorKind::ConnectionReset));
    assert!(!nothing_listens(ErrorKind::WouldBlock));
    assert!(!nothing_listens(ErrorKind::TimedOut));
}
