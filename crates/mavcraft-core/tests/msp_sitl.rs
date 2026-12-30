//! iNav and Betaflight boards over MSP, against their real SITL builds.
//!
//! Runs only when `INAV_SITL` points at an iNav SITL binary
//! (`cmake -DSITL=ON` build, `inav_<version>_SITL`) and/or `BETAFLIGHT_SITL`
//! at a Betaflight one (`make TARGET=SITL`, `obj/betaflight_<version>_SITL`);
//! otherwise each test skips.
//!
//! iNav SITL gets its sensors from X-Plane over UDP; [`FakeXPlane`] answers
//! its data-ref subscriptions with a level aircraft parked at a fixed
//! position, enough for attitude, GPS, barometer and battery. The pilot
//! uses the second MSP port: switch ranges, receiver/GPS/battery settings
//! (saved, then the SITL reboots), then sticks and switches over MSP RX.
//!
//! Betaflight SITL takes Gazebo-style FDM packets ([`FakeFdm`], UDP 9003)
//! and RC packets (UDP 9004); its one MSP port gets the switch ranges before
//! MavCraft connects there.
//!
//! Each test checks that MavCraft shows exactly what the board reports.

use std::io::{Read, Write};
use std::net::{TcpStream, UdpSocket};
use std::path::PathBuf;
use std::process::{Child, Command};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::sleep;
use std::time::{Duration, Instant};

use mavcraft_core::autopilot::{Firmware, VehicleClass};
use mavcraft_core::mission::{MissionItem, MissionType};
use mavcraft_core::msp::codec::{encode_v2, Decoder};
use mavcraft_core::{CoreEvent, Gcs, LinkConfig};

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

struct Proc(Child, PathBuf);

impl Drop for Proc {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
        // A failed test shows what the SITL said, to tell its side apart
        // from ours.
        if std::thread::panicking() {
            for f in ["sitl.log", "sitl.err"] {
                let text = std::fs::read_to_string(self.1.join(f)).unwrap_or_default();
                let tail: Vec<&str> = text.lines().rev().take(40).collect();
                eprintln!(
                    "--- {} {f} (last {} lines) ---",
                    self.1.display(),
                    tail.len()
                );
                for l in tail.iter().rev() {
                    eprintln!("{l}");
                }
            }
        }
    }
}

fn start(bin: &str, args: &[&str], name: &str) -> (Proc, PathBuf) {
    let dir = std::env::temp_dir().join(format!("mavcraft-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let child = Command::new(bin)
        .current_dir(&dir)
        .args(args)
        .stdout(std::fs::File::create(dir.join("sitl.log")).unwrap())
        .stderr(std::fs::File::create(dir.join("sitl.err")).unwrap())
        .spawn()
        .unwrap_or_else(|e| panic!("start {bin}: {e}"));
    (Proc(child, dir.clone()), dir)
}

/// A second MSP port on the SITL, to play the pilot.
struct Pilot {
    s: TcpStream,
    dec: Decoder,
}

impl Pilot {
    fn connect(port: u16) -> Pilot {
        let mut s = None;
        wait_until("SITL MSP port", Duration::from_secs(20), || {
            s = TcpStream::connect(("127.0.0.1", port)).ok();
            s.is_some()
        });
        let s = s.unwrap();
        s.set_read_timeout(Some(Duration::from_millis(50))).unwrap();
        Pilot {
            s,
            dec: Decoder::new(),
        }
    }

    fn req(&mut self, cmd: u16, payload: &[u8]) -> Option<Vec<u8>> {
        self.s.write_all(&encode_v2(cmd, payload)).ok()?;
        let t = Instant::now();
        let mut buf = [0u8; 1024];
        while t.elapsed() < Duration::from_secs(1) {
            if let Ok(n) = self.s.read(&mut buf) {
                for f in self.dec.push(&buf[..n]) {
                    if f.cmd == cmd {
                        return (!f.error).then_some(f.payload);
                    }
                }
            }
        }
        None
    }

    /// MSP_SET_MODE_RANGE (35): slot, permanent box id, aux channel
    /// (0 = channel 5), start and end step ((pwm - 900) / 25).
    fn mode_range(&mut self, slot: u8, box_id: u8, aux: u8) {
        let p = [
            slot,
            box_id,
            aux,
            ((1700 - 900) / 25) as u8,
            ((2100 - 900) / 25) as u8,
        ];
        // The SITL answers MSP only once its simulator link is up.
        wait_until(
            "MSP_SET_MODE_RANGE accepted",
            Duration::from_secs(30),
            || self.req(35, &p).is_some(),
        );
    }
}

impl Pilot {
    /// iNav MSP2_COMMON_SET_SETTING (0x1004): name, NUL, value (u8 here).
    fn setting_u8(&mut self, name: &str, v: u8) {
        let mut p = name.as_bytes().to_vec();
        p.push(0);
        p.push(v);
        assert!(self.req(0x1004, &p).is_some(), "setting {name} refused");
    }

    /// MSP_EEPROM_WRITE (250), then MSP_REBOOT (68): the SITL restarts itself.
    fn save_and_reboot(&mut self) {
        assert!(self.req(250, &[]).is_some(), "EEPROM write refused");
        let _ = self.req(68, &[]);
    }
}

/// Sends the pilot's sticks and switches 20 times a second (MSP_SET_RAW_RC).
struct Sticks {
    ch: Arc<Mutex<[u16; 8]>>,
    stop: Arc<AtomicBool>,
    /// The pilot's MSP port, when the sticks go over MSP: shared with
    /// [`Sticks::msp`] for checks of what the board holds.
    pilot: Option<Arc<Mutex<Pilot>>>,
}

impl Sticks {
    fn start(pilot: Pilot) -> Sticks {
        let pilot = Arc::new(Mutex::new(pilot));
        let p2 = pilot.clone();
        let mut s = Sticks::with(move |ch| {
            let p: Vec<u8> = ch.iter().flat_map(|v: &u16| v.to_le_bytes()).collect();
            let _ = p2.lock().unwrap().req(200, &p);
        });
        s.pilot = Some(pilot);
        s
    }

    /// One MSP request on the pilot's port, between stick updates.
    fn msp(&self, cmd: u16, payload: &[u8]) -> Option<Vec<u8>> {
        self.pilot.as_ref()?.lock().unwrap().req(cmd, payload)
    }

    /// Betaflight SITL's UDP receiver (RX_UDP, port 9004): `rc_packet` is
    /// a double timestamp and 16 u16 channels (SITL target.h).
    fn udp(port: u16) -> Sticks {
        let sock = UdpSocket::bind("127.0.0.1:0").unwrap();
        let t0 = Instant::now();
        Sticks::with(move |ch| {
            let mut p = t0.elapsed().as_secs_f64().to_le_bytes().to_vec();
            for i in 0..16 {
                p.extend_from_slice(&ch.get(i).copied().unwrap_or(1500).to_le_bytes());
            }
            let _ = sock.send_to(&p, ("127.0.0.1", port));
        })
    }

    fn with(mut send: impl FnMut(&[u16; 8]) + Send + 'static) -> Sticks {
        // Roll, pitch, yaw centred, throttle low, switches low (AETR order:
        // channel 3 is throttle).
        let ch = Arc::new(Mutex::new([1500, 1500, 1000, 1500, 1000, 1000, 1000, 1000]));
        let stop = Arc::new(AtomicBool::new(false));
        let (c, s) = (ch.clone(), stop.clone());
        std::thread::spawn(move || {
            while !s.load(Ordering::SeqCst) {
                let now = *c.lock().unwrap();
                send(&now);
                sleep(Duration::from_millis(50));
            }
        });
        Sticks {
            ch,
            stop,
            pilot: None,
        }
    }

    fn set(&self, channel: usize, v: u16) {
        self.ch.lock().unwrap()[channel - 1] = v;
    }
}

impl Drop for Sticks {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
    }
}

/// The X-Plane end of iNav SITL's simulator link: answers every data-ref
/// the SITL subscribes to (RREF: freq, index, name) with RREF packets of
/// (index, value) pairs.
struct FakeXPlane {
    stop: Arc<AtomicBool>,
    /// X-Plane's phi and theta (degrees: right wing down, nose up).
    att: Arc<Mutex<(f32, f32)>>,
    /// g_axil, g_side, g_nrml (the SITL's accelerometer, in g).
    acc: Arc<Mutex<[f32; 3]>>,
    /// While set, the magnetometer (INAV-XITL refs) turns through every
    /// direction around this offset instead of pointing north.
    mag_spin: Arc<Mutex<Option<[f32; 3]>>>,
}

const LAT: f32 = 59.9139;
const LON: f32 = 10.7522;
const ELEV_M: f32 = 120.0;
const HEADING: f32 = 90.0;

impl FakeXPlane {
    fn start(port: u16) -> FakeXPlane {
        let sock = UdpSocket::bind(("127.0.0.1", port)).expect("bind X-Plane port");
        sock.set_read_timeout(Some(Duration::from_millis(5)))
            .unwrap();
        let stop = Arc::new(AtomicBool::new(false));
        let att = Arc::new(Mutex::new((0.0f32, 0.0f32)));
        let acc = Arc::new(Mutex::new([0.0f32, 0.0, 1.0]));
        let mag_spin = Arc::new(Mutex::new(None::<[f32; 3]>));
        let (s, a, ac, ms) = (stop.clone(), att.clone(), acc.clone(), mag_spin.clone());
        let t0 = Instant::now();
        std::thread::spawn(move || {
            let mut subs: Vec<(i32, String)> = Vec::new();
            let mut peer = None;
            let mut buf = [0u8; 1024];
            while !s.load(Ordering::SeqCst) {
                while let Ok((n, from)) = sock.recv_from(&mut buf) {
                    peer = Some(from);
                    if n >= 13 && &buf[..4] == b"RREF" {
                        let freq = i32::from_le_bytes(buf[5..9].try_into().unwrap());
                        let idx = i32::from_le_bytes(buf[9..13].try_into().unwrap());
                        let end = buf[13..n].iter().position(|&b| b == 0).unwrap_or(n - 13);
                        let name = String::from_utf8_lossy(&buf[13..13 + end]).to_string();
                        subs.retain(|(i, _)| *i != idx);
                        if freq > 0 {
                            subs.push((idx, name));
                        }
                    }
                }
                if let Some(p) = peer {
                    let (phi, theta) = *a.lock().unwrap();
                    let g = *ac.lock().unwrap();
                    // A field of 0.5 turning through every direction (spinning
                    // in azimuth, nodding in elevation) around the offset.
                    let mag = ms.lock().unwrap().map(|o| {
                        let t = t0.elapsed().as_secs_f32();
                        let (az, el) = (2.0 * t, 1.3 * (0.37 * t).sin());
                        [
                            o[0] + 0.5 * az.cos() * el.cos(),
                            o[1] + 0.5 * az.sin() * el.cos(),
                            o[2] + 0.5 * el.sin(),
                        ]
                    });
                    let mut out = b"RREF\0".to_vec();
                    for (i, name) in &subs {
                        let v = match name.as_str() {
                            "sim/flightmodel/position/phi" => Some(phi),
                            "sim/flightmodel/position/theta" => Some(theta),
                            "sim/flightmodel/forces/g_axil" => Some(g[0]),
                            "sim/flightmodel/forces/g_side" => Some(g[1]),
                            "sim/flightmodel/forces/g_nrml" => Some(g[2]),
                            "inav_xitl/sensors/magnetometer[0]" if mag.is_some() => {
                                mag.map(|m| m[0])
                            }
                            "inav_xitl/sensors/magnetometer[1]" if mag.is_some() => {
                                mag.map(|m| m[1])
                            }
                            "inav_xitl/sensors/magnetometer[2]" if mag.is_some() => {
                                mag.map(|m| m[2])
                            }
                            n => value(n),
                        };
                        if let Some(v) = v {
                            out.extend_from_slice(&i.to_le_bytes());
                            out.extend_from_slice(&v.to_le_bytes());
                        }
                    }
                    if out.len() > 5 {
                        let _ = sock.send_to(&out, p);
                    }
                }
                sleep(Duration::from_millis(10));
            }
        });
        FakeXPlane {
            stop,
            att,
            acc,
            mag_spin,
        }
    }

    fn set_attitude(&self, roll_deg: f32, pitch_deg: f32) {
        *self.att.lock().unwrap() = (roll_deg, pitch_deg);
    }
}

impl Drop for FakeXPlane {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
    }
}

/// Values for the data-refs iNav 9.1 asks for (target/SITL/sim/xplane.c).
/// Version 2 of the INAV-XITL refs, so GPS fix, satellites and the battery
/// come from here too.
fn value(name: &str) -> Option<f32> {
    Some(match name {
        "inav_xitl/plugin/xitlDrefVersion" => 2.0,
        "sim/flightmodel/position/phi" | "sim/flightmodel/position/theta" => 0.0,
        "sim/flightmodel/position/psi" | "sim/flightmodel/position/hpath" => HEADING,
        "sim/flightmodel/forces/g_axil" | "sim/flightmodel/forces/g_side" => 0.0,
        "sim/flightmodel/forces/g_nrml" => 1.0,
        "sim/flightmodel/position/P"
        | "sim/flightmodel/position/Q"
        | "sim/flightmodel/position/R" => 0.0,
        "sim/weather/barometer_current_inhg" => 29.92,
        "sim/joystick/has_joystick" => 0.0,
        "inav_xitl/gps/numSats" => 12.0,
        "inav_xitl/gps/fix" => 2.0, // GPS_FIX_3D
        "inav_xitl/gps/latitude" | "sim/flightmodel/position/latitude" => LAT,
        "inav_xitl/gps/longitude" | "sim/flightmodel/position/longitude" => LON,
        "inav_xitl/gps/elevation" | "sim/flightmodel/position/elevation" => ELEV_M,
        "inav_xitl/sensors/battery_voltage" => 16.2,
        "inav_xitl/sensors/battery_current" => 1.5,
        "inav_xitl/rc/rssi" => 800.0,
        "inav_xitl/rc/failsafe" => 0.0,
        "inav_xitl/sensors/rangefinder" => 65535.0,
        "inav_xitl/sensors/magnetometer[0]" => 1.0,
        n if n.starts_with("inav_xitl/") || n.starts_with("sim/") => 0.0,
        _ => return None,
    })
}

/// Both SITLs bind TCP 5761, so the tests take turns.
static ONE_SITL: Mutex<()> = Mutex::new(());

/// A Gcs that remembers the parameter counts it announced.
fn gcs_with_params_log() -> (Gcs, Arc<Mutex<Vec<usize>>>) {
    let loaded = Arc::new(Mutex::new(Vec::new()));
    let l = loaded.clone();
    let gcs = Gcs::new(Arc::new(move |e| {
        if let CoreEvent::ParamsLoaded { count, .. } = e {
            l.lock().unwrap().push(count);
        }
    }));
    (gcs, loaded)
}

/// No MAVLink parameters over MSP: the automatic download on connect
/// finishes at once with none, and so does a refresh.
fn assert_no_params(gcs: &Gcs, loaded: &Mutex<Vec<usize>>) {
    wait_until("parameters loaded", Duration::from_secs(3), || {
        !loaded.lock().unwrap().is_empty()
    });
    assert_eq!(*loaded.lock().unwrap(), vec![0]);
    let t = Instant::now();
    assert_eq!(gcs.fetch_params().unwrap(), 0);
    assert!(t.elapsed() < Duration::from_millis(100));
}

fn texts(gcs: &Gcs) -> Vec<String> {
    gcs.status_messages().into_iter().map(|m| m.text).collect()
}

#[test]
fn inav_sitl_over_msp() {
    let Ok(bin) = std::env::var("INAV_SITL") else {
        eprintln!("INAV_SITL not set: skipping the iNav SITL test");
        return;
    };
    let _one = ONE_SITL.lock().unwrap_or_else(|e| e.into_inner());
    let xp = FakeXPlane::start(49000);
    let (mut sitl, _dir) = start(
        &bin,
        &["--sim=xp", "--simip=127.0.0.1", "--simport=49000"],
        "inav",
    );

    // UART2 (TCP 5761) plays the pilot; MavCraft takes UART1 (5760).
    let mut pilot = Pilot::connect(5761);
    pilot.mode_range(0, 0, 0); // ARM on channel 5
    pilot.mode_range(1, 1, 1); // ANGLE on channel 6
    pilot.mode_range(2, 3, 2); // NAV ALTHOLD on channel 7
                               // The SITL's battery comes from the simulator only with the FAKE
                               // voltage and current meters (voltageSensor_e / currentSensor_e 3).
                               // receiver_type defaults to NONE on the SITL target (rx.c
                               // DEFAULT_RX_TYPE); MSP (2) takes the pilot's MSP_SET_RAW_RC.
    pilot.setting_u8("receiver_type", 2);
    // gps_provider defaults to UBLOX; FAKE (2) takes the simulator's GPS
    // (gps_fake.c), which home and navigation need.
    pilot.setting_u8("gps_provider", 2);
    // gpsInit() clears FEATURE_GPS (config.h, 1 << 7) while the provider is
    // UBLOX with no GPS port, so turn it back on (MSP_FEATURE 36 / SET 37).
    let features = pilot.req(36, &[]).expect("MSP_FEATURE");
    let features = u32::from_le_bytes(features[..4].try_into().unwrap()) | 1 << 7;
    assert!(
        pilot.req(37, &features.to_le_bytes()).is_some(),
        "MSP_SET_FEATURE refused"
    );
    pilot.setting_u8("vbat_meter_type", 3);
    pilot.setting_u8("current_meter_type", 3);
    // The SITL target has no motor mixer: give it a quad X for the motor
    // test (MSP2_COMMON_SET_MOTOR_MIXER 0x1006: index, then throttle, roll,
    // pitch, yaw each as (value + 2) * 1000). mixerInit counts them at boot.
    for (i, (r, p, y)) in [(-1i32, 1i32, -1i32), (-1, -1, 1), (1, 1, 1), (1, -1, -1)]
        .into_iter()
        .enumerate()
    {
        let mut m = vec![i as u8];
        for v in [1, r, p, y] {
            m.extend_from_slice(&(((v + 2) * 1000) as u16).to_le_bytes());
        }
        assert!(pilot.req(0x1006, &m).is_some(), "motor mixer refused");
    }
    // A servo rule at boot, so the board drives servos (computeServoCount
    // runs once): servo 1 follows RC channel 8 (input 11) at 100 %
    // (MSP2_INAV_SET_SERVO_MIXER 0x2021: index, target, input, rate i16,
    // speed, logic condition).
    assert!(
        pilot.req(0x2021, &[0, 0, 11, 100, 0, 0, 0xff]).is_some(),
        "servo mixer refused"
    );
    pilot.save_and_reboot();
    drop(pilot);
    // The reboot re-executes the SITL in place, so a socket opened just before
    // it goes dead: reconnect on every attempt until the new process answers.
    let mut back = None;
    wait_until("SITL back", Duration::from_secs(30), || {
        sleep(Duration::from_millis(500));
        let mut p = Pilot::connect(5761);
        if p.req(1, &[]).is_some() {
            back = Some(p);
        }
        back.is_some()
    });
    let pilot = back.unwrap();
    let sticks = Sticks::start(pilot);

    let (gcs, loaded) = gcs_with_params_log();
    let link = LinkConfig::parse("msp:tcp:127.0.0.1:5760").unwrap();
    wait_until("MSP link", Duration::from_secs(20), || {
        gcs.connect(&link).is_ok()
    });
    wait_until("iNav vehicle", Duration::from_secs(10), || {
        gcs.telemetry().firmware == Some(Firmware::Inav)
    });
    assert_no_params(&gcs, &loaded);
    // The fleet list names it too, not "MAVLink" from the GENERIC heartbeat.
    wait_until("fleet entry", Duration::from_secs(5), || {
        gcs.fleet().iter().any(|v| v.firmware == Firmware::Inav)
    });
    // No geofence or rally lists on iNav: refused at once.
    let t = std::time::Instant::now();
    assert!(gcs.mission_download_of(MissionType::Fence).is_err());
    assert!(
        gcs.mission_clear().is_err(),
        "no MSP message clears a mission"
    );
    assert!(t.elapsed() < Duration::from_millis(200));
    let t = gcs.telemetry();
    assert_eq!(t.class, Some(VehicleClass::Copter));
    assert!(!t.armed);
    assert!(
        texts(&gcs)
            .iter()
            .any(|m| m.starts_with("INAV 9.") && m.ends_with("over MSP")),
        "{:?}",
        texts(&gcs)
    );

    // The parked aircraft from the simulator, as iNav reports it.
    wait_until("GPS position", Duration::from_secs(30), || {
        let t = gcs.telemetry();
        t.has_position && t.gps_sats == 12 && t.gps_fix == 3
    });
    let t = gcs.telemetry();
    assert!((t.lat - LAT as f64).abs() < 1e-5, "lat {}", t.lat);
    assert!((t.lon - LON as f64).abs() < 1e-5, "lon {}", t.lon);
    assert!((t.gps_alt - ELEV_M).abs() < 1.5, "gps alt {}", t.gps_alt);
    assert!((t.heading - HEADING).abs() < 2.0, "heading {}", t.heading);
    assert!(t.roll.abs() < 0.05 && t.pitch.abs() < 0.05);
    // iNav's own convention is pitch positive nose down (the X-Plane SITL
    // negates theta); MavCraft shows right wing down and nose up positive.
    xp.set_attitude(15.0, 10.0);
    wait_until(
        "rolled right 15°, nose up 10°",
        Duration::from_secs(5),
        || {
            let t = gcs.telemetry();
            (t.roll.to_degrees() - 15.0).abs() < 0.5 && (t.pitch.to_degrees() - 10.0).abs() < 0.5
        },
    );
    xp.set_attitude(0.0, 0.0);
    wait_until("level again", Duration::from_secs(5), || {
        let t = gcs.telemetry();
        t.roll.abs() < 0.01 && t.pitch.abs() < 0.01
    });
    wait_until("battery", Duration::from_secs(10), || {
        let t = gcs.telemetry();
        (t.battery_voltage - 16.2).abs() < 0.15 && (t.battery_current - 1.5).abs() < 0.1
    });

    // Modes follow the board's switches; MavCraft can't change them.
    assert_eq!(gcs.telemetry().mode, "ACRO");
    sticks.set(6, 2000);
    wait_until("ANGLE", Duration::from_secs(5), || {
        gcs.telemetry().mode == "ANGLE"
    });
    assert!(gcs.set_mode("RTL").is_err());
    assert!(
        gcs.arm(true, false).is_err(),
        "MavCraft must not arm an MSP board"
    );
    assert!(!gcs.telemetry().armed);

    // Arming from the switch, once nothing blocks it.
    wait_until("ready to arm", Duration::from_secs(30), || {
        texts(&gcs).iter().any(|m| m == "Ready to arm")
    });
    sticks.set(5, 2000);
    wait_until("armed", Duration::from_secs(10), || gcs.telemetry().armed);

    // iNav switches navigation modes only while armed (navigation.c
    // selectNavEventFromBoxModeInput).
    sticks.set(7, 2000);
    wait_until("ANGLE + ALTHOLD", Duration::from_secs(5), || {
        gcs.telemetry().mode == "ANGLE_ALTHOLD"
    });
    sticks.set(7, 1000);
    wait_until("back to ANGLE", Duration::from_secs(5), || {
        gcs.telemetry().mode == "ANGLE"
    });
    sticks.set(5, 1000);
    wait_until("disarmed", Duration::from_secs(10), || {
        !gcs.telemetry().armed
    });

    // Home: iNav sets it when it arms with a 3D fix.
    wait_until("home", Duration::from_secs(10), || gcs.telemetry().has_home);
    let t = gcs.telemetry();
    assert!((t.home_lat - LAT as f64).abs() < 1e-5 && (t.home_lon - LON as f64).abs() < 1e-5);
    assert!((t.home_alt - ELEV_M).abs() < 2.0, "home alt {}", t.home_alt);

    inav_missions(&gcs, &sticks);
    mode_ranges(&gcs, &sticks, Some(&sticks));
    inav_ports(&gcs, &sticks);
    inav_receiver(&gcs, &sticks);
    inav_tuning(&gcs, &sticks);
    motor_test(&gcs, Some(&sticks));
    inav_frame(&gcs, &sticks);
    inav_servos(&gcs, &sticks);
    inav_osd(&gcs, &sticks);
    inav_calibration(&gcs, &xp);
    // Closing the link mid-test: the bridge stops the motors before it goes.
    let stop = gcs.msp_motors().expect("motors").outputs;
    gcs.msp_motor_test(stop.clone(), vec![25.0]).expect("test");
    let m1 = |b: &Sticks| {
        let p = b.msp(104, &[]).unwrap();
        u16::from_le_bytes([p[0], p[1]])
    };
    assert!(m1(&sticks) > stop[0]);
    gcs.disconnect();
    assert_eq!(m1(&sticks), stop[0], "motor left running after disconnect");

    // Firmware page: what the board runs, then a restart into DFU mode
    // (the SITL's systemResetToBootloader exits the process).
    wait_until("MSP link again", Duration::from_secs(20), || {
        gcs.connect(&link).is_ok()
    });
    wait_until("iNav vehicle again", Duration::from_secs(10), || {
        gcs.telemetry().firmware == Some(Firmware::Inav)
    });
    // The Reboot button: a normal restart (the SITL starts itself again).
    let restarts = || {
        std::fs::read_to_string(sitl.1.join("sitl.err"))
            .unwrap_or_default()
            .matches("[SYSTEM] Reset\n")
            .count()
    };
    let before = restarts();
    gcs.reboot().expect("reboot");
    wait_until("board restarted", Duration::from_secs(10), || {
        restarts() > before
    });
    wait_until("iNav after its restart", Duration::from_secs(30), || {
        gcs.msp_board_info().is_ok()
    });
    reboot_dfu(&gcs, &mut sitl, "inav");
}

/// Tools › Firmware › DFU mode: the board's target and version, then
/// MSP_REBOOT into the ROM bootloader. A SITL has no bootloader: both
/// firmwares print it and exit (iNav target/SITL/target.c, Betaflight
/// platform/SIMULATOR/sitl.c systemResetToBootloader).
fn reboot_dfu(gcs: &Gcs, sitl: &mut Proc, firmware: &str) {
    let b = gcs.msp_board_info().expect("board info");
    assert_eq!(b.firmware, firmware);
    assert_eq!(b.target, "SITL", "{b:?}");
    assert!(!b.version.is_empty(), "{b:?}");
    assert!(sitl.0.try_wait().unwrap().is_none());
    gcs.msp_reboot_dfu().expect("restart into DFU");
    wait_until(
        "SITL left for its bootloader",
        Duration::from_secs(10),
        || sitl.0.try_wait().unwrap().is_some(),
    );
    let log = std::fs::read_to_string(sitl.1.join("sitl.err")).unwrap_or_default()
        + &std::fs::read_to_string(sitl.1.join("sitl.log")).unwrap_or_default();
    assert!(
        log.contains("Reset to bootloader") || log.contains("ResetToBootloader"),
        "{log}"
    );
}

/// The Modes page: read the board's modes and ranges, add a range, see the
/// mode follow its switch, clear it and save.
fn mode_ranges(gcs: &Gcs, sticks: &Sticks, board: Option<&Sticks>) {
    use mavcraft_core::msp::setup::ModeRange;
    let m = gcs.msp_modes().expect("modes");
    let id = |name: &str| m.modes.iter().find(|b| b.name == name).map(|b| b.id);
    assert_eq!(
        (id("ARM"), id("ANGLE"), id("HORIZON")),
        (Some(0), Some(1), Some(2)),
        "{:?}",
        m.modes
    );
    // What the pilot set up over MSP before MavCraft connected.
    let arm = ModeRange {
        mode: 0,
        aux: 0,
        start_us: 1700,
        end_us: 2100,
        linked: None,
    };
    assert_eq!(m.ranges[0], arm);
    assert_eq!((m.ranges[1].mode, m.ranges[1].aux), (1, 1));
    assert!(m.ranges[3..].iter().all(|r| !r.taken()));
    if gcs.telemetry().firmware == Some(Firmware::Betaflight) {
        // The linked slot shows as taken and can't be written.
        assert_eq!((m.ranges[2].mode, m.ranges[2].linked), (13, Some(1)));
        assert!(!m.ranges[2].used() && m.ranges[2].taken());
        let e = gcs.msp_set_mode_range(2, ModeRange::UNUSED).unwrap_err();
        assert!(e.to_string().contains("linked"), "{e}");
        assert_eq!(gcs.msp_modes().unwrap().ranges[2].linked, Some(1));
    }

    // HORIZON on channel 8, middle position.
    let horizon = ModeRange {
        mode: 2,
        aux: 3,
        start_us: 1300,
        end_us: 1700,
        linked: None,
    };
    gcs.msp_set_mode_range(3, horizon).expect("set range");
    assert_eq!(gcs.msp_modes().unwrap().ranges[3], horizon);
    if let Some(b) = board {
        // The board's own answer on the pilot's port: slot 3 = 2, 3, 16, 32.
        assert_eq!(&b.msp(34, &[]).unwrap()[12..16], &[2, 3, 16, 32]);
    }
    sticks.set(6, 1000);
    sticks.set(8, 1500);
    wait_until("HORIZON from the new range", Duration::from_secs(5), || {
        gcs.telemetry().mode == "HORIZON"
    });
    sticks.set(8, 1000);
    wait_until("HORIZON off", Duration::from_secs(5), || {
        gcs.telemetry().mode != "HORIZON"
    });
    gcs.msp_set_mode_range(3, ModeRange::UNUSED)
        .expect("clear range");
    assert!(!gcs.msp_modes().unwrap().ranges[3].used());
    gcs.msp_save().expect("save");
}

/// Setup › Ports on iNav: functions written whole, checked on the board,
/// iNav's sharing rules refused before anything is written, kept through a
/// save (iNav re-checks them when it reloads its settings).
fn inav_ports(gcs: &Gcs, board: &Sticks) {
    use mavcraft_core::msp::ports::inav_fn::*;
    let ports = gcs.msp_inav_ports().expect("ports");
    let ids: Vec<u8> = ports.iter().map(|p| p.id).collect();
    assert!(ids.starts_with(&[0, 1, 2]), "{ids:?}");
    // MavCraft is on UART1 (TCP 5760), the pilot on UART2: both MSP.
    assert_eq!(ports[0].functions & MSP, MSP);
    assert_eq!(ports[1].functions & MSP, MSP);
    let mut uart3 = ports[2];
    assert_eq!(uart3.functions, 0, "{uart3:?}");
    uart3.functions = RX_SERIAL | TELEMETRY_IBUS;
    uart3.peripheral_baud = 8;
    gcs.msp_set_inav_ports(vec![uart3]).expect("set ports");
    // The board's own answer on the pilot's port: UART3's 9 bytes.
    let raw = board.msp(0x1009, &[]).unwrap();
    assert_eq!(
        &raw[18..27],
        &[
            2,
            0x40,
            0x02,
            0,
            0,
            uart3.msp_baud,
            uart3.gps_baud,
            uart3.telemetry_baud,
            8
        ]
    );
    // GPS and the receiver can't share: refused, nothing written.
    let mut bad = uart3;
    bad.functions = GPS | RX_SERIAL;
    let e = gcs.msp_set_inav_ports(vec![bad]).unwrap_err();
    assert!(e.to_string().contains("can't share UART3"), "{e}");
    // Taking MSP off every port is refused too.
    let none: Vec<_> = gcs
        .msp_inav_ports()
        .unwrap()
        .into_iter()
        .map(|mut p| {
            p.functions &= !MSP;
            p
        })
        .collect();
    assert!(gcs.msp_set_inav_ports(none).is_err());
    assert_eq!(gcs.msp_inav_ports().unwrap()[2], uart3);
    // Saved and reloaded by iNav: still there.
    let back = gcs.msp_apply_inav_ports(vec![]).expect("save");
    assert_eq!(back[2], uart3);
    let mut clear = uart3;
    clear.functions = 0;
    let back = gcs.msp_apply_inav_ports(vec![clear]).expect("clear port");
    assert_eq!(back[2].functions, 0);
}

/// Setup › Ports on Betaflight: one setting per feature, by name.
fn bf_ports(gcs: &Gcs) {
    let names = ["msp_1_uart", "gps_uart", "gps_baud", "telemetry_1_uart"];
    let s = gcs
        .msp_settings(names.iter().map(|s| s.to_string()).collect())
        .expect("settings");
    assert_eq!(s[0].value.as_deref(), Some("UART1"), "MavCraft's own port");
    assert_eq!(s[1].value.as_deref(), Some("NONE"));
    assert!(
        s[1].values.iter().any(|v| v == "UART3"),
        "{:?}",
        s[1].values
    );
    assert!(
        s[2].values.iter().any(|v| v == "115200"),
        "{:?}",
        s[2].values
    );
    // Not in the SITL build: no value.
    assert_eq!(s[3].value, None);
    gcs.msp_set_setting("gps_uart", "UART3")
        .expect("gps on UART3");
    gcs.msp_set_setting("gps_baud", "115200").expect("gps baud");
    let s = gcs
        .msp_settings(vec!["gps_uart".into(), "gps_baud".into()])
        .unwrap();
    assert_eq!(
        (s[0].value.as_deref(), s[1].value.as_deref()),
        (Some("UART3"), Some("115200"))
    );
    let e = gcs.msp_set_setting("gps_uart", "UART9").unwrap_err();
    assert!(e.to_string().contains("refused gps_uart = UART9"), "{e}");
    assert!(gcs.msp_set_setting("gps_uart", "UART3\nsave").is_err());
    let names = vec!["gps_uart".to_string(), "msp_2_uart".to_string()];
    let back = gcs.msp_apply_settings(vec![], names.clone()).expect("save");
    assert_eq!(back[0].value.as_deref(), Some("UART3"));
    // MSP 2 onto GPS's port: Betaflight keeps MSP and drops the GPS claim
    // when it reloads its settings (serialDropConflictingAssignments).
    let back = gcs
        .msp_apply_settings(vec![("msp_2_uart".into(), "UART3".into())], names.clone())
        .expect("clash");
    assert_eq!(
        (back[0].value.as_deref(), back[1].value.as_deref()),
        (Some("NONE"), Some("UART3")),
        "{back:?}"
    );
    let back = gcs
        .msp_apply_settings(vec![("msp_2_uart".into(), "NONE".into())], names)
        .expect("msp 2 off");
    assert_eq!(back[1].value.as_deref(), Some("NONE"));
}

fn names(n: &[&str]) -> Vec<String> {
    n.iter().map(|s| s.to_string()).collect()
}

fn rx_value(r: &mavcraft_core::msp::settings::RxSetup, name: &str) -> Option<String> {
    r.settings
        .iter()
        .find(|s| s.name == name)
        .and_then(|s| s.value.clone())
}

/// Setup › Receiver on iNav: settings by name (MSP2_COMMON_SETTING_INFO /
/// SET_SETTING), the channel map, checked on the board over the pilot port.
fn inav_receiver(gcs: &Gcs, board: &Sticks) {
    use mavcraft_core::msp::settings::RxChange;
    let n = names(&[
        "receiver_type",
        "serialrx_provider",
        "min_check",
        "rssi_channel",
        "no_such_setting",
    ]);
    let r = gcs.msp_receiver(n.clone()).expect("receiver");
    // The test drives the sticks over MSP (receiver_type MSP).
    assert_eq!(rx_value(&r, "receiver_type").as_deref(), Some("MSP"));
    assert!(
        r.settings[0].values.iter().any(|v| v == "SERIAL"),
        "{:?}",
        r.settings[0]
    );
    assert!(
        r.settings[1].values.iter().any(|v| v == "CRSF"),
        "{:?}",
        r.settings[1]
    );
    assert_eq!(rx_value(&r, "min_check").as_deref(), Some("1100"));
    // PWM_RANGE_MIN..PWM_RANGE_MAX (settings.yaml).
    assert_eq!(
        (r.settings[2].min, r.settings[2].max),
        (Some(1000.0), Some(2000.0))
    );
    assert_eq!(r.settings[4].value, None);
    assert_eq!(r.map, [0, 1, 3, 2], "AETR");
    assert_eq!(r.rx_type, None);

    let r = gcs
        .msp_apply_receiver(
            RxChange {
                settings: vec![
                    ("serialrx_provider".into(), "CRSF".into()),
                    ("min_check".into(), "1050".into()),
                ],
                map: Some(vec![1, 0, 3, 2]),
                rx_type: None,
            },
            n.clone(),
        )
        .expect("apply");
    assert_eq!(rx_value(&r, "serialrx_provider").as_deref(), Some("CRSF"));
    assert_eq!(rx_value(&r, "min_check").as_deref(), Some("1050"));
    assert_eq!(r.map, [1, 0, 3, 2]);
    // The board's own answers on the pilot's port: MSP_RX_CONFIG (min_check
    // at bytes 5-6) and MSP_RX_MAP.
    let rc = board.msp(44, &[]).unwrap();
    assert_eq!(u16::from_le_bytes([rc[5], rc[6]]), 1050);
    assert_eq!(board.msp(64, &[]).unwrap(), [1, 0, 3, 2]);
    // Out of range or broken: refused before anything is written.
    let bad = |c: RxChange| {
        gcs.msp_apply_receiver(c, n.clone())
            .unwrap_err()
            .to_string()
    };
    assert!(bad(RxChange {
        settings: vec![("min_check".into(), "5000".into())],
        ..Default::default()
    })
    .contains("invalid value"));
    assert!(bad(RxChange {
        map: Some(vec![0, 0, 1, 2]),
        ..Default::default()
    })
    .contains("invalid channel map"));
    let r = gcs
        .msp_apply_receiver(
            RxChange {
                settings: vec![
                    ("serialrx_provider".into(), r.settings[1].values[0].clone()),
                    ("min_check".into(), "1100".into()),
                ],
                map: Some(vec![0, 1, 3, 2]),
                rx_type: None,
            },
            n,
        )
        .expect("restore");
    assert_eq!(r.map, [0, 1, 3, 2]);
}

/// Setup › Receiver on Betaflight: settings by name, channel map (8
/// entries) and the receiver type from the feature bits.
fn bf_receiver(gcs: &Gcs) {
    use mavcraft_core::msp::settings::RxChange;
    let n = names(&["serialrx_provider", "min_check", "rx_min_usec"]);
    let r = gcs.msp_receiver(n.clone()).expect("receiver");
    assert_eq!(r.map, [0, 1, 3, 2, 4, 5, 6, 7], "AETR1234");
    // The SITL build takes its sticks over UDP (FEATURE_RX_UDP).
    let was = r.rx_type.clone().expect("rx type");
    assert_eq!(was, "UDP");
    // The SITL target leaves out serial receivers (USE_SERIALRX): no setting.
    assert_eq!(r.settings[0].value, None);
    let min = rx_value(&r, "min_check").expect("min_check");
    assert!(r.settings[1].min.is_some() && r.settings[1].max.is_some());
    let r = gcs
        .msp_apply_receiver(
            RxChange {
                settings: vec![("min_check".into(), "1040".into())],
                map: Some(vec![1, 0, 3, 2, 4, 5, 6, 7]),
                rx_type: Some("MSP".into()),
            },
            n.clone(),
        )
        .expect("apply");
    assert_eq!(rx_value(&r, "min_check").as_deref(), Some("1040"));
    assert_eq!(r.map, [1, 0, 3, 2, 4, 5, 6, 7]);
    assert_eq!(r.rx_type.as_deref(), Some("MSP"));
    let r = gcs
        .msp_apply_receiver(
            RxChange {
                settings: vec![("min_check".into(), min.clone())],
                map: Some(vec![0, 1, 3, 2, 4, 5, 6, 7]),
                rx_type: Some(was.clone()),
            },
            n,
        )
        .expect("restore");
    assert_eq!(r.rx_type, Some(was));
    assert_eq!(rx_value(&r, "min_check"), Some(min));
}

fn tu_value(t: &mavcraft_core::msp::tuning::Tuning, name: &str) -> Option<String> {
    t.settings
        .iter()
        .find(|s| s.name == name)
        .and_then(|s| s.value.clone())
}

/// Setup › Tuning on iNav: PIDs and rates by name in the config profile,
/// checked on the board (MSP2_PID), profile switching, and a write refused
/// once the board is on another profile than the page read.
fn inav_tuning(gcs: &Gcs, board: &Sticks) {
    let n = names(&[
        "mc_p_roll",
        "mc_i_roll",
        "roll_rate",
        "rc_expo",
        "ez_enabled",
    ]);
    let t = gcs.msp_tuning(n.clone()).expect("tuning");
    assert_eq!((t.profiles.profile, t.profiles.profiles), (0, 3));
    assert_eq!(t.profiles.rate_profile, None);
    // settings.yaml defaults.
    assert_eq!(tu_value(&t, "mc_p_roll").as_deref(), Some("40"));
    assert_eq!(tu_value(&t, "roll_rate").as_deref(), Some("20"));
    assert_eq!(tu_value(&t, "ez_enabled").as_deref(), Some("OFF"));
    let p0 = t.profiles;
    let t = gcs
        .msp_apply_tuning(
            vec![
                ("mc_p_roll".into(), "52".into()),
                ("roll_rate".into(), "45".into()),
            ],
            n.clone(),
            p0,
        )
        .expect("apply");
    assert_eq!(tu_value(&t, "mc_p_roll").as_deref(), Some("52"));
    assert_eq!(tu_value(&t, "roll_rate").as_deref(), Some("45"));
    // MSP2_PID: P, I, D, FF per axis, roll first (the multirotor bank).
    assert_eq!(board.msp(0x2030, &[]).unwrap()[0], 52);
    // Profile 2 keeps its own (default) values.
    let t = gcs.msp_select_profile(false, 1, n.clone()).expect("select");
    assert_eq!(t.profiles.profile, 1);
    assert_eq!(tu_value(&t, "mc_p_roll").as_deref(), Some("40"));
    assert_eq!(board.msp(0x2030, &[]).unwrap()[0], 40);
    // A page still showing profile 1 can't write into profile 2.
    let e = gcs
        .msp_apply_tuning(vec![("mc_p_roll".into(), "60".into())], n.clone(), p0)
        .unwrap_err()
        .to_string();
    assert!(e.contains("switched profile"), "{e}");
    assert!(gcs.msp_select_profile(false, 3, n.clone()).is_err());
    assert!(gcs.msp_select_profile(true, 0, n.clone()).is_err());
    let t = gcs.msp_select_profile(false, 0, n.clone()).expect("back");
    assert_eq!(tu_value(&t, "mc_p_roll").as_deref(), Some("52"));
    gcs.msp_apply_tuning(
        vec![
            ("mc_p_roll".into(), "40".into()),
            ("roll_rate".into(), "20".into()),
        ],
        n,
        t.profiles,
    )
    .expect("restore");
}

/// Setup › Tuning on Betaflight: PID and rate profiles apart, settings by
/// name in each, checked on the board (MSP_PID, MSP_STATUS_EX).
fn bf_tuning(gcs: &Gcs) {
    let n = names(&["p_roll", "roll_rc_rate", "rates_type", "d_max_roll"]);
    let t = gcs.msp_tuning(n.clone()).expect("tuning");
    assert_eq!((t.profiles.profile, t.profiles.profiles), (0, 4));
    assert_eq!(
        (t.profiles.rate_profile, t.profiles.rate_profiles),
        (Some(0), Some(4))
    );
    let p = tu_value(&t, "p_roll").expect("p_roll");
    let rc_rate = tu_value(&t, "roll_rc_rate").expect("roll_rc_rate");
    assert!(
        t.settings[2].values.iter().any(|v| v == "ACTUAL"),
        "{:?}",
        t.settings[2]
    );
    let t = gcs
        .msp_apply_tuning(
            vec![
                ("p_roll".into(), "61".into()),
                ("roll_rc_rate".into(), "17".into()),
            ],
            n.clone(),
            t.profiles,
        )
        .expect("apply");
    assert_eq!(tu_value(&t, "p_roll").as_deref(), Some("61"));
    assert_eq!(tu_value(&t, "roll_rc_rate").as_deref(), Some("17"));
    // Rate profile 3 and PID profile 2 hold their own values.
    let t = gcs
        .msp_select_profile(true, 2, n.clone())
        .expect("rate profile");
    assert_eq!((t.profiles.profile, t.profiles.rate_profile), (0, Some(2)));
    assert_eq!(tu_value(&t, "p_roll").as_deref(), Some("61"));
    assert_eq!(tu_value(&t, "roll_rc_rate"), Some(rc_rate.clone()));
    let t = gcs
        .msp_select_profile(false, 1, n.clone())
        .expect("pid profile");
    assert_eq!((t.profiles.profile, t.profiles.rate_profile), (1, Some(2)));
    assert_eq!(tu_value(&t, "p_roll"), Some(p.clone()));
    let stale = mavcraft_core::msp::tuning::Profiles {
        profile: 0,
        ..t.profiles
    };
    let e = gcs
        .msp_apply_tuning(vec![("p_roll".into(), "70".into())], n.clone(), stale)
        .unwrap_err()
        .to_string();
    assert!(e.contains("switched profile"), "{e}");
    gcs.msp_select_profile(false, 0, n.clone())
        .expect("pid back");
    let t = gcs
        .msp_select_profile(true, 0, n.clone())
        .expect("rate back");
    assert_eq!(tu_value(&t, "p_roll").as_deref(), Some("61"));
    assert_eq!(tu_value(&t, "roll_rc_rate").as_deref(), Some("17"));
    gcs.msp_apply_tuning(
        vec![("p_roll".into(), p), ("roll_rc_rate".into(), rc_rate)],
        n,
        t.profiles,
    )
    .expect("restore");
}

/// Setup › Motors: the motor test spins one motor over MSP_SET_MOTOR, the
/// board's outputs follow, and the bridge stops it when it isn't renewed.
fn motor_test(gcs: &Gcs, board: Option<&Sticks>) {
    let m = gcs.msp_motors().expect("motors");
    eprintln!("motors: {:?}", m.outputs);
    assert!(!m.outputs.is_empty(), "no motors");
    let stop = m.outputs.clone();
    let out = |gcs: &Gcs| gcs.msp_motors().expect("motors").outputs;
    gcs.msp_motor_test(stop.clone(), vec![0.0, 20.0])
        .expect("test");
    let want = stop[1] + ((2000 - stop[1]) as f32 * 0.2).round() as u16;
    wait_until("motor 2 at 20 %", Duration::from_secs(2), || {
        out(gcs)[1] == want
    });
    assert_eq!(out(gcs)[0], stop[0]);
    if let Some(b) = board {
        // The board's own answer on the pilot's port.
        let p = b.msp(104, &[]).unwrap();
        assert_eq!(u16::from_le_bytes([p[2], p[3]]), want);
    }
    // Not renewed: the bridge stops it after about a second.
    wait_until("watchdog stop", Duration::from_secs(4), || out(gcs) == stop);
    // Renewed: keeps running past the hold time.
    let t0 = std::time::Instant::now();
    while t0.elapsed() < Duration::from_millis(1800) {
        gcs.msp_motor_test(stop.clone(), vec![0.0, 0.0, 10.0])
            .expect("renew");
        std::thread::sleep(Duration::from_millis(250));
    }
    assert!(out(gcs)[2] > stop[2]);
    let m = gcs.msp_motor_stop(stop.clone()).expect("stop");
    assert_eq!(m.outputs, stop);
    assert!(gcs.msp_motor_test(vec![1600], vec![10.0]).is_err());
}

fn mx_value(m: &mavcraft_core::msp::mixer::MixerSetup, name: &str) -> Option<String> {
    m.settings
        .iter()
        .find(|s| s.name == name)
        .and_then(|s| s.value.clone())
}

/// Setup › Frame on INAV: reads the quad X rules the test set, writes a
/// hex X table from the layouts with the motor direction flipped, checks
/// every rule slot on the board over the pilot's port, refuses bad tables
/// before writing anything, and restores the quad.
fn inav_frame(gcs: &Gcs, board: &Sticks) {
    use mavcraft_core::msp::mixer::{MixerChange, MotorRule};
    let n = names(&["platform_type", "motor_direction_inverted", "has_flaps"]);
    let m = gcs.msp_mixer(n.clone()).expect("mixer");
    eprintln!("inav mixer: {:?} max {:?}", m.rules, m.max_motors);
    let quad = m.rules.clone();
    assert_eq!(quad.len(), 4);
    assert_eq!(
        quad[0],
        MotorRule {
            throttle: 1.0,
            roll: -1.0,
            pitch: 1.0,
            yaw: -1.0
        }
    );
    assert_eq!(mx_value(&m, "platform_type").as_deref(), Some("MULTIROTOR"));
    assert_eq!(
        mx_value(&m, "motor_direction_inverted").as_deref(),
        Some("OFF")
    );
    let max = m.max_motors.expect("max motors") as usize;
    let mp = m.mixer_profile;
    assert_eq!(mp, Some(0));
    let hex = m
        .layouts
        .iter()
        .find(|l| l.name == "HEX6X")
        .expect("hex X layout")
        .rules
        .clone();
    assert_eq!(hex.len(), 6);

    let back = gcs
        .msp_apply_mixer(
            MixerChange {
                settings: vec![("motor_direction_inverted".into(), "ON".into())],
                rules: Some(hex.clone()),
                bf_mode: None,
                mixer_profile: mp,
            },
            n.clone(),
        )
        .expect("apply hex");
    assert!(mavcraft_core::msp::mixer::same_rules(&back.rules, &hex));
    assert_eq!(
        mx_value(&back, "motor_direction_inverted").as_deref(),
        Some("ON")
    );
    // The board's own table on the pilot's port: six rules, the rest off.
    let p = board.msp(0x1005, &[]).expect("motor mixer");
    let raw = |i: usize, a: usize| u16::from_le_bytes([p[i * 8 + a * 2], p[i * 8 + a * 2 + 1]]);
    for (i, r) in hex.iter().enumerate() {
        let w = [r.throttle, r.roll, r.pitch, r.yaw];
        for (a, w) in w.iter().enumerate() {
            assert_eq!(
                raw(i, a),
                ((w + 2.0) * 1000.0).round() as u16,
                "motor {i} axis {a}"
            );
        }
    }
    for i in 6..max {
        assert_eq!(raw(i, 0), 2000, "slot {i} should be off");
    }

    // Refused before anything is written: too many motors, a weight out
    // of range, a motor without throttle, a Betaflight mixer type.
    let one = MotorRule {
        throttle: 1.0,
        roll: 0.0,
        pitch: 0.0,
        yaw: 0.0,
    };
    let bad = [
        MixerChange {
            rules: Some(vec![one; max + 1]),
            ..Default::default()
        },
        MixerChange {
            rules: Some(vec![MotorRule { yaw: 2.5, ..one }]),
            ..Default::default()
        },
        MixerChange {
            rules: Some(vec![
                one,
                MotorRule {
                    throttle: 0.0,
                    ..one
                },
                one,
            ]),
            ..Default::default()
        },
        MixerChange {
            bf_mode: Some(3),
            ..Default::default()
        },
    ];
    for c in bad {
        let mut c = c;
        c.mixer_profile = mp;
        c.settings = vec![("motor_direction_inverted".into(), "OFF".into())];
        let e = gcs.msp_apply_mixer(c, n.clone());
        assert!(e.is_err(), "bad mixer accepted");
        let m = gcs.msp_mixer(n.clone()).expect("mixer");
        assert!(mavcraft_core::msp::mixer::same_rules(&m.rules, &hex));
        assert_eq!(
            mx_value(&m, "motor_direction_inverted").as_deref(),
            Some("ON")
        );
    }

    // The board switched mixer profile since the page read it
    // (MSP2_INAV_SELECT_MIXER_PROFILE on the pilot's port): refused, and
    // the other profile is left alone.
    assert!(board.msp(0x2080, &[1]).is_some(), "select mixer profile");
    let other = gcs.msp_mixer(n.clone()).expect("mixer");
    assert_eq!(other.mixer_profile, Some(1));
    let e = gcs.msp_apply_mixer(
        MixerChange {
            rules: Some(quad.clone()),
            mixer_profile: mp,
            ..Default::default()
        },
        n.clone(),
    );
    assert!(e.is_err(), "write across a mixer profile switch accepted");
    let after = gcs.msp_mixer(n.clone()).expect("mixer");
    assert!(mavcraft_core::msp::mixer::same_rules(
        &after.rules,
        &other.rules
    ));
    assert!(board.msp(0x2080, &[0]).is_some(), "select mixer profile");
    let m = gcs.msp_mixer(n.clone()).expect("mixer");
    assert_eq!(m.mixer_profile, Some(0));
    assert!(mavcraft_core::msp::mixer::same_rules(&m.rules, &hex));

    let back = gcs
        .msp_apply_mixer(
            MixerChange {
                settings: vec![("motor_direction_inverted".into(), "OFF".into())],
                rules: Some(quad.clone()),
                bf_mode: None,
                mixer_profile: mp,
            },
            n,
        )
        .expect("restore");
    assert_eq!(back.rules, quad);
    assert_eq!(
        mx_value(&back, "motor_direction_inverted").as_deref(),
        Some("OFF")
    );
}

/// Setup › Servos on INAV: reads the boot rule, then reverses servo 1 and
/// halves its rule from the page and checks the servo output follows its
/// RC channel the new way (also on the pilot's port); refuses bad settings
/// and rules before writing, and restores.
fn inav_servos(gcs: &Gcs, sticks: &Sticks) {
    use mavcraft_core::msp::servos::{ServoChange, ServoConfig, ServoRule};
    let s = gcs.msp_servos().expect("servos");
    eprintln!("servos: {} configs, rules {:?}", s.configs.len(), s.rules);
    assert_eq!(s.configs.len(), 18);
    assert_eq!(s.max_rules, 36);
    let boot = ServoRule {
        target: 0,
        input: 11,
        rate: 100,
        speed: 0,
        condition: -1,
    };
    assert_eq!(s.rules, [boot]);
    let c0 = s.configs[0];
    assert_eq!(
        c0,
        ServoConfig {
            min: 1000,
            max: 2000,
            middle: 1500,
            rate: 100
        }
    );
    let mp = Some(s.mixer_profile);
    let out = |gcs: &Gcs| gcs.msp_servo_outputs().expect("outputs")[0];

    sticks.set(8, 1700);
    wait_until("servo 1 follows channel 8", Duration::from_secs(3), || {
        out(gcs) == 1700
    });

    // Reversed (rate -100) and the rule at 50 %: 1500 - 100.
    let rev = ServoConfig { rate: -100, ..c0 };
    let half = ServoRule { rate: 50, ..boot };
    let back = gcs
        .msp_apply_servos(ServoChange {
            configs: vec![(0, rev)],
            rules: Some(vec![half]),
            mixer_profile: mp,
        })
        .expect("apply servos");
    assert_eq!(back.configs[0], rev);
    assert_eq!(back.rules, [half]);
    wait_until("servo 1 reversed at half", Duration::from_secs(3), || {
        out(gcs) == 1400
    });
    let p = sticks.msp(103, &[]).expect("MSP_SERVO");
    assert_eq!(i16::from_le_bytes([p[0], p[1]]), 1400);

    // Refused before anything is written.
    let bad = [
        ServoChange {
            configs: vec![(0, ServoConfig { middle: 2100, ..c0 })],
            ..Default::default()
        },
        ServoChange {
            configs: vec![(0, ServoConfig { rate: 126, ..c0 })],
            ..Default::default()
        },
        ServoChange {
            configs: vec![(18, c0)],
            ..Default::default()
        },
        ServoChange {
            rules: Some(vec![half, ServoRule { rate: 0, ..boot }]),
            ..Default::default()
        },
        ServoChange {
            rules: Some(vec![ServoRule { target: 18, ..boot }]),
            ..Default::default()
        },
        ServoChange {
            rules: Some(vec![ServoRule { input: 61, ..boot }]),
            ..Default::default()
        },
        ServoChange {
            rules: Some(vec![boot; 37]),
            ..Default::default()
        },
        // The page read another mixer profile.
        ServoChange {
            rules: Some(vec![boot]),
            mixer_profile: Some(1),
            ..Default::default()
        },
    ];
    for c in bad {
        let mut c = c;
        if c.mixer_profile.is_none() {
            c.mixer_profile = mp;
        }
        // A good change alongside: nothing may be written either.
        c.configs.push((1, ServoConfig { rate: 50, ..c0 }));
        assert!(
            gcs.msp_apply_servos(c).is_err(),
            "bad servo change accepted"
        );
        let s = gcs.msp_servos().expect("servos");
        assert_eq!(
            (s.configs[0], s.configs[1], s.rules.as_slice()),
            (rev, c0, &[half][..])
        );
    }

    let back = gcs
        .msp_apply_servos(ServoChange {
            configs: vec![(0, c0)],
            rules: Some(vec![boot]),
            mixer_profile: mp,
        })
        .expect("restore");
    assert_eq!((back.configs[0], back.rules.as_slice()), (c0, &[boot][..]));
    wait_until("servo 1 restored", Duration::from_secs(3), || {
        out(gcs) == 1700
    });
    sticks.set(8, 1500);
}

/// Setup › OSD on INAV: moves and shows the altitude item in layout 2 and
/// sets the video system, checks the item on the board over the pilot's
/// port, refuses an unknown layout, item or position bits before writing,
/// and restores.
fn inav_osd(gcs: &Gcs, board: &Sticks) {
    use mavcraft_core::msp::osd::{self as od, OsdChange};
    let n = names(&["osd_video_system"]);
    let o = gcs.msp_osd(1, n.clone()).expect("osd");
    eprintln!("osd: {} layouts, {} items", o.layouts, o.positions.len());
    assert_eq!(o.layouts, 4);
    assert_eq!(o.names.len(), o.positions.len());
    assert_eq!(o.names[15], "ALTITUDE");
    let video = mx_value_s(&o.settings, "osd_video_system").expect("video system");
    let p0 = o.positions[15];
    let p1 = od::place(p0, 7, 9, true).unwrap();
    let back = gcs
        .msp_apply_osd(
            OsdChange {
                layout: 1,
                items: vec![(15, p1)],
                settings: vec![("osd_video_system".into(), "NTSC".into())],
            },
            n.clone(),
        )
        .expect("apply osd");
    assert_eq!(back.positions[15], p1);
    assert_eq!(
        mx_value_s(&back.settings, "osd_video_system").as_deref(),
        Some("NTSC")
    );
    // The board's own answer for that item (layout u8, item u16).
    let p = board.msp(0x2012, &[1, 15, 0]).expect("osd item");
    assert_eq!(u16::from_le_bytes([p[0], p[1]]), p1);
    // Layout 1 only: layout 0 keeps its own position.
    let l0 = gcs.msp_osd(0, n.clone()).expect("osd");
    assert_ne!(l0.positions[15] & 0x0fff, p1 & 0x0fff);

    for c in [
        OsdChange {
            layout: 4,
            items: vec![(15, p0)],
            ..Default::default()
        },
        OsdChange {
            layout: 1,
            items: vec![(15, p0), (o.positions.len() as u8, p0)],
            ..Default::default()
        },
        OsdChange {
            layout: 1,
            items: vec![(15, 0x4000)],
            ..Default::default()
        },
    ] {
        assert!(
            gcs.msp_apply_osd(c, n.clone()).is_err(),
            "bad OSD change accepted"
        );
        assert_eq!(gcs.msp_osd(1, n.clone()).expect("osd").positions[15], p1);
    }

    let back = gcs
        .msp_apply_osd(
            OsdChange {
                layout: 1,
                items: vec![(15, p0)],
                settings: vec![("osd_video_system".into(), video.clone())],
            },
            n,
        )
        .expect("restore");
    assert_eq!(back.positions[15], p0);
    assert_eq!(mx_value_s(&back.settings, "osd_video_system"), Some(video));
}

/// Setup › Accelerometer and Compass on INAV. The SITL never collects
/// accelerometer readings (acceleration.c skips performAcclerationCalibration
/// in SIMULATOR_MODE_SITL), so only how the board takes the command is
/// checked there; the compass calibration runs for real on the simulator's
/// magnetometer.
fn inav_calibration(gcs: &Gcs, xp: &FakeXPlane) {
    use mavcraft_core::msp::calibration::Sensor;
    let c = gcs.msp_calibration().expect("calibration");
    assert!(c.acc && c.mag, "{c:?}");
    // The SITL marks the accelerometer calibrated when the simulator connects.
    assert_eq!(c.positions, Some([true; 6]));
    assert_eq!(c.mag_seconds, 30);
    assert!(!c.acc_needed);

    // Calibrated, on its right side: INAV starts again only from level, so
    // the board takes nothing and the core says so.
    *xp.acc.lock().unwrap() = [0.0, 1.0, 0.0];
    sleep(Duration::from_millis(300));
    let e = gcs.msp_calibrate(Sensor::Acc).unwrap_err().to_string();
    assert!(e.contains("took no reading"), "{e}");
    assert_eq!(gcs.msp_calibration().unwrap().positions, Some([true; 6]));
    // Level: the board drops the old set and starts again (all positions
    // undone, not calibrated); the SITL then takes no reading.
    *xp.acc.lock().unwrap() = [0.0, 0.0, 1.0];
    sleep(Duration::from_millis(300));
    let e = gcs.msp_calibrate(Sensor::Acc).unwrap_err().to_string();
    assert!(e.contains("started again from level"), "{e}");
    let c = gcs.msp_calibration().unwrap();
    assert_eq!(c.positions, Some([false; 6]));

    // Compass: 20 s (the least INAV takes) of a field turning around an
    // offset of (0.15, -0.1, 0.2) × 1024 counts; the board finds the offset.
    gcs.msp_set_setting("mag_calibration_time", "20")
        .expect("mag_calibration_time");
    let before = gcs.msp_calibration().unwrap();
    assert_eq!(before.mag_seconds, 20);
    *xp.mag_spin.lock().unwrap() = Some([0.15, -0.1, 0.2]);
    sleep(Duration::from_millis(500));
    let c = gcs.msp_calibrate(Sensor::Mag).expect("compass calibration");
    // Started: INAV zeroes the offsets and sets unit gains first.
    assert_eq!(c.mag_zero, Some([0, 0, 0]), "{c:?}");
    assert_eq!(c.mag_gain, Some([1024, 1024, 1024]), "{c:?}");
    let want = [154i16, -102, 205];
    let mut got = None;
    wait_until("compass offsets", Duration::from_secs(30), || {
        sleep(Duration::from_millis(500));
        got = gcs.msp_calibration().ok().and_then(|c| c.mag_zero);
        got.is_some_and(|z| z.iter().zip(want).all(|(a, b)| (a - b).abs() <= 20))
    });
    *xp.mag_spin.lock().unwrap() = None;
    let c = gcs.msp_calibration().unwrap();
    // Gains: the largest deviation from the offset on each axis, about the
    // field's 0.5 × 1024.
    let gain = c.mag_gain.expect("gains");
    assert!(gain.iter().all(|g| (400..=620).contains(g)), "{c:?}");
    assert!(gcs.msp_calibration().is_ok());
}

/// Setup › Accelerometer and Compass on Betaflight: the level reading
/// averages what the simulator's accelerometer feels; the compass
/// calibration starts, then ends without saving when the aircraft doesn't
/// turn within 15 s.
fn bf_calibration(gcs: &Gcs, fdm: &FakeFdm) {
    use mavcraft_core::msp::calibration::Sensor;
    let c = gcs.msp_calibration().expect("calibration");
    assert!(c.acc && c.mag, "{c:?}");
    assert_eq!(c.positions, None);
    assert_eq!(c.mag_seconds, 30);
    let zero = c.acc_zero.expect("acc_calibration");

    // 0.5 m/s² along the nose on top of gravity: ACC_SCALE 256 / g counts,
    // so 13 on X and nothing left on Z once 1 g (256) is taken off.
    *fdm.acc_bias.lock().unwrap() = [0.5, 0.0, 0.0];
    sleep(Duration::from_millis(500));
    let c = gcs.msp_calibrate(Sensor::Acc).expect("level calibration");
    assert!(!c.busy);
    let z = c.acc_zero.expect("acc_calibration");
    assert_ne!(z, zero, "{c:?}");
    assert_eq!(z[0].abs(), 13, "{c:?}");
    assert!(z[1].abs() <= 1 && z[2].abs() <= 1, "{c:?}");
    *fdm.acc_bias.lock().unwrap() = [0.0; 3];

    let before = gcs.msp_calibration().unwrap().mag_zero;
    let c = gcs.msp_calibrate(Sensor::Mag).expect("compass calibration");
    assert!(c.busy, "calibration flagged while it runs: {c:?}");
    wait_until(
        "compass calibration given up",
        Duration::from_secs(25),
        || {
            sleep(Duration::from_millis(500));
            gcs.msp_calibration().is_ok_and(|c| !c.busy)
        },
    );
    assert_eq!(gcs.msp_calibration().unwrap().mag_zero, before);
}

fn mx_value_s(s: &[mavcraft_core::msp::settings::MspSetting], name: &str) -> Option<String> {
    s.iter()
        .find(|s| s.name == name)
        .and_then(|s| s.value.clone())
}

/// Setup › Frame on Betaflight: reads the quad X type, sets hex X with the
/// motors reversed, checks MSP_MIXER_CONFIG, refuses unknown types and
/// rule tables, and restores.
fn bf_frame(gcs: &Gcs) {
    use mavcraft_core::msp::mixer::{MixerChange, MotorRule};
    let n = names(&["yaw_motors_reversed"]);
    let m = gcs.msp_mixer(n.clone()).expect("mixer");
    eprintln!("bf mixer: {:?} {:?}", m.bf_mode, m.rules);
    assert_eq!(m.bf_mode, Some(3));
    assert_eq!(m.rules.len(), 4);
    assert_eq!(m.layouts.len(), 27);
    assert_eq!(mx_value(&m, "yaw_motors_reversed").as_deref(), Some("OFF"));
    let back = gcs
        .msp_apply_mixer(
            MixerChange {
                settings: vec![("yaw_motors_reversed".into(), "ON".into())],
                rules: None,
                bf_mode: Some(10),
                mixer_profile: None,
            },
            n.clone(),
        )
        .expect("apply hex");
    assert_eq!(back.bf_mode, Some(10));
    assert_eq!(back.rules.len(), 6);
    assert_eq!(
        mx_value(&back, "yaw_motors_reversed").as_deref(),
        Some("ON")
    );
    let one = MotorRule {
        throttle: 1.0,
        roll: 0.0,
        pitch: 0.0,
        yaw: 0.0,
    };
    for c in [
        MixerChange {
            bf_mode: Some(0),
            ..Default::default()
        },
        MixerChange {
            bf_mode: Some(28),
            ..Default::default()
        },
        MixerChange {
            rules: Some(vec![one]),
            ..Default::default()
        },
    ] {
        assert!(
            gcs.msp_apply_mixer(c, n.clone()).is_err(),
            "bad mixer accepted"
        );
        assert_eq!(gcs.msp_mixer(n.clone()).expect("mixer").bf_mode, Some(10));
    }
    let back = gcs
        .msp_apply_mixer(
            MixerChange {
                settings: vec![("yaw_motors_reversed".into(), "OFF".into())],
                rules: None,
                bf_mode: Some(3),
                mixer_profile: None,
            },
            n,
        )
        .expect("restore");
    assert_eq!(back.bf_mode, Some(3));
    assert_eq!(
        mx_value(&back, "yaw_motors_reversed").as_deref(),
        Some("OFF")
    );
}

fn item(seq: u16, command: u16, frame: u8, p: [f32; 4], pos: (f64, f64, f32)) -> MissionItem {
    MissionItem {
        seq,
        frame,
        command,
        current: false,
        autocontinue: true,
        param1: p[0],
        param2: p[1],
        param3: p[2],
        param4: p[3],
        x: pos.0,
        y: pos.1,
        z: pos.2,
    }
}

/// iNav waypoint missions through MavCraft's plan upload and download,
/// checked on the board itself over the pilot's MSP port.
fn inav_missions(gcs: &Gcs, board: &Sticks) {
    let (lat, lon) = (LAT as f64, LON as f64);
    // A fresh SITL holds no mission: home only.
    let empty = gcs.mission_download().expect("download");
    assert_eq!(empty.len(), 1);
    assert!((empty[0].x - lat).abs() < 1e-5 && (empty[0].y - lon).abs() < 1e-5);

    let none = (0.0, 0.0, 0.0);
    let plan = vec![
        item(0, 16, 0, [0.0; 4], (lat, lon, ELEV_M)),
        item(1, 16, 3, [0.0; 4], (lat + 0.001, lon, 40.0)),
        item(2, 178, 2, [1.0, 3.5, -1.0, 0.0], none),
        item(3, 16, 3, [0.0; 4], (lat + 0.001, lon + 0.001, 50.0)),
        item(4, 19, 3, [12.0, 0.0, 0.0, 0.0], (lat, lon + 0.001, 50.0)),
        item(5, 177, 2, [2.0, 2.0, 0.0, 0.0], none),
        item(6, 115, 2, [90.0, 0.0, 0.0, 0.0], none),
        item(7, 178, 2, [1.0, -2.0, -1.0, 0.0], none),
        item(
            8,
            21,
            0,
            [0.0, 0.0, 7.0, 0.0],
            (lat + 0.0005, lon, ELEV_M + 30.0),
        ),
        item(9, 20, 2, [1.0, 0.0, 0.0, 0.0], none),
    ];
    gcs.mission_upload(&plan).expect("upload");

    // What the board holds (MSP_WP_GETINFO 20, MSP_WP 118).
    let info = board.msp(20, &[]).expect("MSP_WP_GETINFO");
    assert_eq!((info[2], info[3]), (1, 7), "valid, 7 waypoints");
    let wp = |n: u8| {
        let p = board.msp(118, &[n]).expect("MSP_WP");
        let i16_at = |o: usize| i16::from_le_bytes([p[o], p[o + 1]]);
        let i32_at = |o: usize| i32::from_le_bytes(p[o..o + 4].try_into().unwrap());
        // number, action, lat, lon, alt cm, p1, p2, p3, flag
        (
            p[1],
            i32_at(2),
            i32_at(6),
            i32_at(10),
            i16_at(14),
            i16_at(16),
            i16_at(18),
            p[20],
        )
    };
    let lat7 = |v: f64| (v * 1e7).round() as i32;
    assert_eq!(wp(1), (1, lat7(lat + 0.001), lat7(lon), 4000, 0, 0, 0, 0));
    assert_eq!(wp(2).4, 350, "speed from DO_CHANGE_SPEED, cm/s");
    let hold = wp(3);
    assert_eq!(
        (hold.0, hold.4, hold.5),
        (3, 12, 350),
        "HOLD_TIME 12 s at 3.5 m/s"
    );
    let jump = wp(4);
    assert_eq!(
        (jump.0, jump.4, jump.5),
        (6, 2, 2),
        "JUMP to waypoint 2, twice"
    );
    assert_eq!((wp(5).0, wp(5).4), (7, 90), "SET_HEAD 90");
    let land = wp(6);
    assert_eq!(
        (land.0, land.4, land.5, land.6),
        (8, 0, 7, 1),
        "LAND, default speed, 7 m ground, AMSL"
    );
    assert_eq!(land.3, ((ELEV_M + 30.0) * 100.0).round() as i32);
    let rth = wp(7);
    assert_eq!((rth.0, rth.4, rth.7), (4, 1, 0xA5), "RTH and land, last");
    // Saved to the board's memory: loading it from there gives it back.
    assert!(board.msp(18, &[0]).is_some(), "MSP_WP_MISSION_LOAD");
    assert_eq!(board.msp(20, &[]).unwrap()[3], 7);

    // Read back through MavCraft: the same plan.
    let back = gcs.mission_download().expect("download");
    assert_eq!(back.len(), plan.len());
    for (a, b) in plan.iter().zip(&back).skip(1) {
        assert_eq!((a.command, a.seq), (b.command, b.seq), "{b:?}");
        let same = |x: f32, y: f32| (x.is_nan() && y == 0.0) || (x - y).abs() < 1e-3;
        assert!(
            same(a.param1, b.param1) && same(a.param2, b.param2) && same(a.param3, b.param3),
            "{a:?} vs {b:?}"
        );
        if a.x != 0.0 {
            assert_eq!(a.frame, b.frame);
            assert!(
                (a.x - b.x).abs() < 1e-7 && (a.y - b.y).abs() < 1e-7 && (a.z - b.z).abs() < 0.01
            );
        }
    }
    // Home is the board's.
    assert!((back[0].x - lat).abs() < 1e-5);
    // Not flying it: iNav's active waypoint is the first.
    wait_until("current waypoint", Duration::from_secs(5), || {
        gcs.telemetry().wp_current == 1
    });

    // What iNav can't fly is refused with the reason, and the board keeps
    // the mission it had.
    let mut bad = plan.clone();
    bad[1].command = 22; // NAV_TAKEOFF
    let why = |r: Result<(), mavcraft_core::Error>| match r {
        Err(mavcraft_core::Error::MissionRejected(_, _, Some(why))) => why,
        other => panic!("{other:?}"),
    };
    assert_eq!(
        why(gcs.mission_upload(&bad)),
        "INAV can't fly NAV_TAKEOFF (item 1)"
    );
    let mut bad = plan.clone();
    bad[5].param1 = 4.0; // jump to the waypoint right before it
    assert_eq!(
        why(gcs.mission_upload(&bad)),
        "INAV can't jump next to itself (item 5)"
    );
    // Faster than the board's nav_max_auto_speed (default 1000 cm/s), which
    // it would cap: refused, read from the board's setting.
    let mut bad = plan.clone();
    bad[2].param2 = 12.0;
    assert_eq!(
        why(gcs.mission_upload(&bad)),
        "Invalid speed, over nav_max_auto_speed 10 m/s (item 2)"
    );
    // More waypoints than the board holds (MSP_WP_GETINFO's maximum).
    let max = info[1] as usize;
    let mut big = vec![plan[0].clone()];
    for i in 1..=max + 1 {
        big.push(item(
            i as u16,
            16,
            3,
            [0.0; 4],
            (lat + i as f64 * 1e-4, lon, 30.0),
        ));
    }
    assert_eq!(
        why(gcs.mission_upload(&big)),
        format!("INAV can't hold {} waypoints (max {max})", max + 1)
    );
    assert_eq!(board.msp(20, &[]).unwrap()[3], 7);
}

/// Betaflight SITL's simulator input (UDP 9003, `fdm_packet` in the SITL
/// target.h: 18 doubles). The default SITL build takes the Gazebo
/// bridge's frames (sitl.c, sitl_attitude.h, sitl_gyro.h): an identity
/// quaternion is a level craft facing east, the accelerometer reads -g on
/// its down axis at rest, and `position_xyz` carries longitude, latitude
/// and altitude for the virtual GPS (barometer derived from altitude).
struct FakeFdm {
    stop: Arc<AtomicBool>,
    /// Degrees: right wing down, nose up.
    att: Arc<Mutex<(f64, f64)>>,
    /// Added to the specific force (FRD, m/s²).
    acc_bias: Arc<Mutex<[f64; 3]>>,
}

impl FakeFdm {
    fn start(port: u16) -> FakeFdm {
        let sock = UdpSocket::bind("127.0.0.1:0").unwrap();
        let stop = Arc::new(AtomicBool::new(false));
        let att = Arc::new(Mutex::new((0.0f64, 0.0f64)));
        let acc_bias = Arc::new(Mutex::new([0.0f64; 3]));
        let (s, a, ab) = (stop.clone(), att.clone(), acc_bias.clone());
        let t0 = Instant::now();
        std::thread::spawn(move || {
            while !s.load(Ordering::SeqCst) {
                // Betaflight SITL runs its own attitude estimator on these
                // (target.h: USE_IMU_CALC), so a tilt has to show in the
                // accelerometer: rolled right by r and nose up by p, the
                // body (FRD) feels (g sin p, -g sin r cos p, -g cos r cos p).
                let (r, p) = *a.lock().unwrap();
                let (r, p) = (r.to_radians(), p.to_radians());
                let bias = *ab.lock().unwrap();
                let g = 9.80665;
                let v: [f64; 18] = [
                    t0.elapsed().as_secs_f64(),
                    0.0,
                    0.0,
                    0.0, // gyro rad/s
                    g * p.sin() + bias[0],
                    -g * r.sin() * p.cos() + bias[1],
                    -g * r.cos() * p.cos() + bias[2], // specific force, FRD
                    1.0,
                    0.0,
                    0.0,
                    0.0, // attitude w, x, y, z
                    0.0,
                    0.0,
                    0.0, // velocity ENU
                    LON as f64,
                    LAT as f64,
                    ELEV_M as f64,
                    0.0, // pressure (unused by the Gazebo bridge)
                ];
                let p: Vec<u8> = v.iter().flat_map(|x| x.to_le_bytes()).collect();
                let _ = sock.send_to(&p, ("127.0.0.1", port));
                sleep(Duration::from_millis(4));
            }
        });
        FakeFdm {
            stop,
            att,
            acc_bias,
        }
    }

    fn set_attitude(&self, roll_deg: f64, pitch_deg: f64) {
        *self.att.lock().unwrap() = (roll_deg, pitch_deg);
    }
}

impl Drop for FakeFdm {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
    }
}

/// Starts Betaflight SITL and returns it with a pilot on its MSP port,
/// starting it again when that port is dead.
///
/// The SITL's TCP thread runs `dyad_update()` while the main thread opens
/// the port (serial_tcp.c `tcpReconfigure`: `dyad_newStream()`, then
/// `dyad_listenEx()`). dyad is not thread-safe: when an update lands between
/// the two, `destroyClosedStreams()` frees the new stream, which is still
/// CLOSED. The socket listens anyway, so connecting works, but nothing ever
/// accepts it: no "New connection on UART1" and no MSP answer. Real boards
/// have no dyad, so this is the simulator's bug, not MavCraft's.
fn start_betaflight(bin: &str) -> (Proc, PathBuf, Pilot) {
    const ATTEMPTS: u32 = 3;
    for attempt in 1..=ATTEMPTS {
        let (sitl, dir) = start(bin, &[], "betaflight");
        let mut pilot = Pilot::connect(5761);
        let t = Instant::now();
        // The SITL answers MSP only once its simulator link is up.
        while t.elapsed() < Duration::from_secs(30) {
            if pilot.req(1, &[]).is_some() {
                return (sitl, dir, pilot);
            }
            let err = std::fs::read_to_string(dir.join("sitl.err")).unwrap_or_default();
            if t.elapsed() > Duration::from_secs(5) && !err.contains("New connection on UART1") {
                break;
            }
            sleep(Duration::from_millis(100));
        }
        if attempt == ATTEMPTS {
            // Panic with the SITL still alive, so its drop prints the logs.
            panic!("Betaflight SITL never served MSP on TCP 5761 ({ATTEMPTS} starts)");
        }
        eprintln!("Betaflight SITL MSP port dead (attempt {attempt} of {ATTEMPTS}), restarting it");
        drop(pilot);
        drop(sitl);
    }
    unreachable!()
}

#[test]
fn betaflight_sitl_over_msp() {
    let Ok(bin) = std::env::var("BETAFLIGHT_SITL") else {
        eprintln!("BETAFLIGHT_SITL not set: skipping the Betaflight SITL test");
        return;
    };
    let _one = ONE_SITL.lock().unwrap_or_else(|e| e.into_inner());
    let fdm = FakeFdm::start(9003);
    let sticks = Sticks::udp(9004);

    // Betaflight SITL has one MSP port, UART1 on TCP 5761 (5760 + 1). Set
    // the switches up there first, then hand the port to MavCraft.
    let (mut sitl, _dir, mut pilot) = start_betaflight(&bin);
    pilot.mode_range(0, 0, 0); // ARM on channel 5
    pilot.mode_range(1, 1, 1); // ANGLE on channel 6
                               // BEEPER (13) linked to ANGLE (1), with no range of its own (the 7-byte
                               // form: OR logic, linked mode). MavCraft must leave this slot alone.
    assert!(
        pilot.req(35, &[2, 13, 0, 0, 0, 0, 1]).is_some(),
        "linked range refused"
    );
    assert!(pilot.req(250, &[]).is_some(), "EEPROM write refused");
    drop(pilot);

    let (gcs, loaded) = gcs_with_params_log();
    let link = LinkConfig::parse("msp:tcp:127.0.0.1:5761").unwrap();
    wait_until("MSP link", Duration::from_secs(20), || {
        gcs.connect(&link).is_ok()
    });
    wait_until("Betaflight vehicle", Duration::from_secs(10), || {
        gcs.telemetry().firmware == Some(Firmware::Betaflight)
    });
    assert_no_params(&gcs, &loaded);
    // The fleet list names it too, not "MAVLink" from the GENERIC heartbeat.
    wait_until("fleet entry", Duration::from_secs(5), || {
        gcs.fleet()
            .iter()
            .any(|v| v.firmware == Firmware::Betaflight)
    });
    // No MAVLink mission protocol: refused at once.
    let t = std::time::Instant::now();
    assert!(gcs
        .mission_download_of(mavcraft_core::mission::MissionType::Mission)
        .is_err());
    assert!(t.elapsed() < Duration::from_millis(200));
    let t = gcs.telemetry();
    assert_eq!(t.class, Some(VehicleClass::Copter));
    assert_eq!(t.mav_type, 2, "quad X mixer is a quadrotor");
    assert!(!t.armed);
    assert!(
        texts(&gcs)
            .iter()
            .any(|m| m.starts_with("Betaflight 2026.") && m.ends_with("over MSP")),
        "{:?}",
        texts(&gcs)
    );

    wait_until("GPS position", Duration::from_secs(30), || {
        let t = gcs.telemetry();
        t.has_position && t.gps_fix == 3
    });
    let t = gcs.telemetry();
    assert!((t.lat - LAT as f64).abs() < 1e-5, "lat {}", t.lat);
    assert!((t.lon - LON as f64).abs() < 1e-5, "lon {}", t.lon);
    assert!((t.gps_alt - ELEV_M).abs() < 1.5, "gps alt {}", t.gps_alt);
    // Heading stays 0 until the compass is calibrated: Betaflight fuses the
    // magnetometer only when compassEnabledAndCalibrated() (compass.c).
    wait_until("level", Duration::from_secs(10), || {
        let t = gcs.telemetry();
        t.roll.abs() < 0.02 && t.pitch.abs() < 0.02 && t.heading.abs() < 1.0
    });
    // Rolled right is positive roll, as on the HUD.
    fdm.set_attitude(20.0, 0.0);
    wait_until("rolled right 20°", Duration::from_secs(20), || {
        (gcs.telemetry().roll.to_degrees() - 20.0).abs() < 1.5
    });
    // Betaflight's own pitch is positive nose down; MavCraft's nose up.
    fdm.set_attitude(0.0, 15.0);
    wait_until("nose up 15°", Duration::from_secs(20), || {
        let t = gcs.telemetry();
        (t.pitch.to_degrees() - 15.0).abs() < 1.5 && t.roll.to_degrees().abs() < 1.5
    });
    fdm.set_attitude(0.0, 0.0);
    wait_until("level again", Duration::from_secs(20), || {
        let t = gcs.telemetry();
        t.roll.abs() < 0.03 && t.pitch.abs() < 0.03
    });

    assert_eq!(gcs.telemetry().mode, "ACRO");
    sticks.set(6, 2000);
    wait_until("ANGLE", Duration::from_secs(5), || {
        gcs.telemetry().mode == "ANGLE"
    });
    assert!(gcs.set_mode("RTL").is_err());
    assert!(
        gcs.arm(true, false).is_err(),
        "MavCraft must not arm an MSP board"
    );

    wait_until("ready to arm", Duration::from_secs(30), || {
        texts(&gcs).iter().any(|m| m == "Ready to arm")
    });
    sticks.set(5, 2000);
    wait_until("armed", Duration::from_secs(10), || gcs.telemetry().armed);
    sticks.set(5, 1000);
    wait_until("disarmed", Duration::from_secs(10), || {
        !gcs.telemetry().armed
    });
    mode_ranges(&gcs, &sticks, None);
    bf_ports(&gcs);
    bf_receiver(&gcs);
    bf_tuning(&gcs);
    motor_test(&gcs, None);
    bf_frame(&gcs);
    bf_calibration(&gcs, &fdm);
    reboot_dfu(&gcs, &mut sitl, "betaflight");
    gcs.disconnect();
}
