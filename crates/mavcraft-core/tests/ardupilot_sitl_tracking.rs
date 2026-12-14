//! Camera object tracking against real ArduCopter SITL with ArduPilot's
//! ViewPro gimbal driver (`MNT1_TYPE 11`, `CAM1_TYPE 4` Mount, gimbal on
//! SERIAL2). ArduPilot's driver needs no gimbal to answer before it sends,
//! so the test listens on SERIAL2's TCP port as the gimbal and decodes what
//! ArduPilot writes to it:
//!
//! * CAMERA_INFORMATION from ArduPilot offers point and rectangle tracking;
//! * a box from MavCraft (0..1 from the top left) reaches the gimbal as
//!   ViewPro E2 "set rectangle" packets in its own frame (±960 x ±540 from
//!   the centre, `(v - 0.5) * 2 * 960`, from `AP_Mount_Viewpro::set_tracking`);
//! * a point as an E2 "set point" packet, and Stop as an E1 "stop" packet.
//!
//! The ViewPro packet layout is taken from ArduPilot's driver
//! (libraries/AP_Mount/AP_Mount_Viewpro.*): 0x55 0xAA 0xDC, a byte with the
//! frame counter (top 2 bits) and data length + 2 (low 6 bits), the data
//! starting with the frame id, then an XOR checksum.
//!
//! Runs only when `ARDUPILOT_SITL` points at an `arducopter` SITL binary
//! (and `ARDUPILOT_PARAMS` at copter.parm); otherwise it skips.

use std::io::Read;
use std::net::TcpStream;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread::{self, sleep};
use std::time::{Duration, Instant};

use mavcraft_core::camera_track::TrackKind;
use mavcraft_core::payload::{PartRef, Search};
use mavcraft_core::{CoreEvent, Gcs, LinkConfig};

const INSTANCE: u16 = 61;

const EXTRA_PARAMS: &str = "\
MNT1_TYPE 11
SERIAL2_PROTOCOL 8
SERIAL2_BAUD 115
CAM1_TYPE 4
";

fn wait_until(what: &str, timeout: Duration, mut f: impl FnMut() -> bool) {
    let t = Instant::now();
    while t.elapsed() < timeout {
        if f() {
            return;
        }
        sleep(Duration::from_millis(100));
    }
    panic!("timed out after {timeout:?} waiting for {what}");
}

struct Sitl {
    child: Child,
    dir: PathBuf,
}

impl Sitl {
    fn start(bin: &str) -> Sitl {
        let dir =
            std::env::temp_dir().join(format!("mavcraft-sitl-tracking-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let extra = dir.join("extra.parm");
        std::fs::write(&extra, EXTRA_PARAMS).unwrap();
        let mut defaults = vec![extra.display().to_string()];
        if let Ok(p) = std::env::var("ARDUPILOT_PARAMS") {
            defaults.insert(0, p);
        }
        let child = Command::new(bin)
            .current_dir(&dir)
            .args(["--model", "+", "--speedup", "1", "-w"])
            .arg(format!("-I{INSTANCE}"))
            .args(["--home", "-35.363261,149.165230,584,353"])
            .args(["--defaults", &defaults.join(",")])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("start arducopter SITL");
        Sitl { child, dir }
    }
}

impl Drop for Sitl {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

/// One ViewPro packet's data: frame id first.
type Packet = Vec<u8>;

/// Splits the byte stream ArduPilot writes to the gimbal into packets.
#[derive(Default)]
struct Parser {
    buf: Vec<u8>,
}

impl Parser {
    fn push(&mut self, bytes: &[u8], out: &mut Vec<Packet>) {
        self.buf.extend_from_slice(bytes);
        loop {
            let Some(start) = self.buf.windows(3).position(|w| w == [0x55, 0xAA, 0xDC]) else {
                let keep = self.buf.len().saturating_sub(2);
                self.buf.drain(..keep);
                return;
            };
            self.buf.drain(..start);
            if self.buf.len() < 4 {
                return;
            }
            // Length counts itself and the checksum.
            let len = (self.buf[3] & 0x3F) as usize;
            if len < 2 {
                self.buf.drain(..3);
                continue;
            }
            let total = 3 + len;
            if self.buf.len() < total {
                return;
            }
            let body = &self.buf[3..total - 1];
            let crc = body.iter().fold(0u8, |a, b| a ^ b);
            if crc == self.buf[total - 1] {
                out.push(body[1..].to_vec());
            }
            self.buf.drain(..total);
        }
    }
}

fn be16(p: &[u8], at: usize) -> i16 {
    i16::from_be_bytes([p[at], p[at + 1]])
}

#[test]
fn parser_reads_a_viewpro_frame() {
    // Built the way AP_Mount_Viewpro::send_packet builds one: E2 set point (100, -50).
    let data = [0x2E, 0x0A, 0x00, 0x64, 0xFF, 0xCE];
    let mut frame = vec![0x55, 0xAA, 0xDC, (1 << 6) | (data.len() as u8 + 2)];
    frame.extend_from_slice(&data);
    let crc = frame[3..].iter().fold(0u8, |a, b| a ^ b);
    frame.push(crc);
    let mut p = Parser::default();
    let mut out = Vec::new();
    p.push(&[0x00, 0x55], &mut out);
    p.push(&frame[1..5], &mut out);
    p.push(&frame[5..], &mut out);
    assert_eq!(out, vec![data.to_vec()]);
    assert_eq!((be16(&out[0], 2), be16(&out[0], 4)), (100, -50));
}

#[test]
fn ardupilot_viewpro_tracking_sitl() {
    let Ok(bin) = std::env::var("ARDUPILOT_SITL") else {
        eprintln!("ARDUPILOT_SITL not set: skipping");
        return;
    };
    let _sitl = Sitl::start(&bin);

    let loaded = Arc::new(Mutex::new(false));
    let l = loaded.clone();
    let gcs = Gcs::new(Arc::new(move |e| {
        if let CoreEvent::ParamsLoaded { .. } = e {
            *l.lock().unwrap() = true;
        }
    }));
    let tcp = LinkConfig::Tcp {
        host: "127.0.0.1".into(),
        port: 5760 + 10 * INSTANCE,
    };
    wait_until("TCP connect", Duration::from_secs(30), || {
        gcs.connect(&tcp).is_ok()
    });
    wait_until("vehicle", Duration::from_secs(30), || gcs.target().0 == 1);
    wait_until("params", Duration::from_secs(180), || {
        *loaded.lock().unwrap()
    });

    // Be the gimbal on SERIAL2 (TCP 5763 + 10 * instance).
    let packets: Arc<Mutex<Vec<Packet>>> = Arc::default();
    let p = packets.clone();
    let mut gimbal = None;
    wait_until("gimbal port", Duration::from_secs(20), || {
        gimbal = TcpStream::connect(("127.0.0.1", 5763 + 10 * INSTANCE)).ok();
        gimbal.is_some()
    });
    let mut gimbal = gimbal.unwrap();
    thread::spawn(move || {
        let mut parser = Parser::default();
        let mut buf = [0u8; 512];
        while let Ok(n) = gimbal.read(&mut buf) {
            if n == 0 {
                return;
            }
            let mut out = Vec::new();
            parser.push(&buf[..n], &mut out);
            p.lock().unwrap().extend(out);
        }
    });
    // ArduPilot talks to the gimbal (handshake, vehicle attitude) on its own.
    wait_until(
        "ViewPro packets from ArduPilot",
        Duration::from_secs(10),
        || !packets.lock().unwrap().is_empty(),
    );

    // The camera ArduPilot reports for the mount offers both kinds of tracking.
    wait_until("camera found", Duration::from_secs(20), || {
        let p = gcs.payload();
        p.search == Search::Done && !p.cameras.is_empty()
    });
    let cam = gcs.payload().cameras[0].clone();
    eprintln!(
        "camera: comp {} device {} {:?}",
        cam.comp, cam.device, cam.name
    );
    assert!(cam.can_track_point && cam.can_track_rect, "{cam:?}");
    let c = PartRef {
        comp: cam.comp,
        device: cam.device,
    };

    let e2 = |cmd: u8| -> Vec<(i16, i16)> {
        packets
            .lock()
            .unwrap()
            .iter()
            .filter(|p| p.len() >= 6 && p[0] == 0x2E && p[1] == cmd)
            .map(|p| (be16(p, 2), be16(p, 4)))
            .collect()
    };
    let e1 = |cmd: u8| -> usize {
        packets
            .lock()
            .unwrap()
            .iter()
            .filter(|p| p.len() >= 3 && p[0] == 0x1E && p[2] == cmd)
            .count()
    };

    // A box: top left (0.25, 0.25), bottom right (0.75, 0.5).
    packets.lock().unwrap().clear();
    gcs.camera_track_rect(c, 0.75, 0.5, 0.25, 0.25).unwrap();
    wait_until("rectangle packets", Duration::from_secs(5), || {
        !e2(0x0B).is_empty() && !e2(0x0C).is_empty()
    });
    assert!(e1(0x03) >= 1, "start packet");
    assert_eq!(e2(0x0B), vec![(-480, -270)]);
    assert_eq!(e2(0x0C), vec![(480, 0)]);
    assert_eq!(
        gcs.payload().cameras[0].tracking.requested,
        Some(TrackKind::Rectangle)
    );

    // A point, right of centre and near the bottom.
    packets.lock().unwrap().clear();
    gcs.camera_track_point(c, 0.75, 0.875, 0.02).unwrap();
    wait_until("point packet", Duration::from_secs(5), || {
        !e2(0x0A).is_empty()
    });
    assert_eq!(e2(0x0A), vec![(480, 405)]);

    // Stop.
    packets.lock().unwrap().clear();
    gcs.camera_stop_tracking(c).unwrap();
    wait_until("stop packet", Duration::from_secs(5), || e1(0x01) >= 1);
    assert_eq!(gcs.payload().cameras[0].tracking.requested, None);
}
