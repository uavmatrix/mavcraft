//! Follow-me and the antenna tracker against real ArduPilot SITL.
//!
//! An ArduCopter follows a "walker": NMEA sentences sent to the ground
//! position's UDP source, as a GPS on a phone would. Checked on what the
//! vehicle reports: it flies to the place behind the walker in GUIDED, turns
//! to face it, holds (BRAKE) when the walker's position stops, and follow-me
//! stops when the pilot changes mode.
//!
//! An ArduPilot AntennaTracker on a second link is fed the copter's position
//! by the GCS and must point at it (its own NAV_CONTROLLER_OUTPUT and
//! ATTITUDE).
//!
//! Runs when `ARDUPILOT_SITL` points at `arducopter` and
//! `ARDUPILOT_SITL_TRACKER` at `antennatracker`; otherwise it skips.

use std::net::UdpSocket;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::{self, sleep};
use std::time::{Duration, Instant};

use mavcraft_core::follow::{Placement, Settings, State, StopReason};
use mavcraft_core::ground::Source;
use mavcraft_core::{geo, nmea, CoreEvent, Gcs, LinkConfig};

const COPTER_INSTANCE: u16 = 8;
const TRACKER_INSTANCE: u16 = 9;
const HOME: (f64, f64) = (-35.363261, 149.165230);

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
    fn start(bin: &str, name: &str, args: &[&str], instance: u16, extra: &str) -> Sitl {
        let dir = std::env::temp_dir().join(format!("mavcraft-sitl-{name}-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("extra.parm");
        std::fs::write(&file, extra).unwrap();
        let child = Command::new(bin)
            .current_dir(&dir)
            .args(args)
            .args(["--speedup", "1", "-w"])
            .arg(format!("-I{instance}"))
            .args(["--defaults", &file.display().to_string()])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap_or_else(|e| panic!("start {name} SITL: {e}"));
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

/// `ddmm.mmmmm,H` for NMEA.
fn nmea_coord(v: f64, lat: bool) -> String {
    let h = match (lat, v >= 0.0) {
        (true, true) => "N",
        (true, false) => "S",
        (false, true) => "E",
        (false, false) => "W",
    };
    let a = v.abs();
    let d = a.trunc();
    let m = (a - d) * 60.0;
    if lat {
        format!("{:02}{:08.5},{h}", d as u32, m)
    } else {
        format!("{:03}{:08.5},{h}", d as u32, m)
    }
}

/// A person walking north from `start` at `speed` m/s, reporting over UDP
/// (GGA and RMC once a second) until `stop` is set.
struct Walker {
    pos: Arc<Mutex<(f64, f64)>>,
    run: Arc<AtomicBool>,
    thread: Option<thread::JoinHandle<()>>,
}

impl Walker {
    fn start(port: u16, start: (f64, f64), speed: f64, course: f64) -> Walker {
        let pos = Arc::new(Mutex::new(start));
        let run = Arc::new(AtomicBool::new(true));
        let (p, r) = (pos.clone(), run.clone());
        let thread = thread::spawn(move || {
            let sock = UdpSocket::bind("127.0.0.1:0").unwrap();
            let mut t = Instant::now();
            while r.load(Ordering::SeqCst) {
                let dt = t.elapsed().as_secs_f64();
                t = Instant::now();
                let (lat, lon) = {
                    let mut g = p.lock().unwrap();
                    *g = geo::offset(g.0, g.1, course, speed * dt);
                    *g
                };
                let (la, lo) = (nmea_coord(lat, true), nmea_coord(lon, false));
                for s in [
                    nmea::with_checksum(&format!(
                        "GPGGA,120000.00,{la},{lo},1,10,0.8,584.0,M,0.0,M,,"
                    )),
                    nmea::with_checksum(&format!(
                        "GPRMC,120000.00,A,{la},{lo},{:.2},{course:.1},010125,,",
                        speed / 0.514444
                    )),
                ] {
                    let _ = sock.send_to(s.as_bytes(), ("127.0.0.1", port));
                }
                sleep(Duration::from_millis(500));
            }
        });
        Walker {
            pos,
            run,
            thread: Some(thread),
        }
    }

    fn at(&self) -> (f64, f64) {
        *self.pos.lock().unwrap()
    }

    fn stop(&mut self) {
        self.run.store(false, Ordering::SeqCst);
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
    }
}

impl Drop for Walker {
    fn drop(&mut self) {
        self.stop();
    }
}

fn free_udp_port() -> u16 {
    UdpSocket::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port()
}

fn vehicle(gcs: &Gcs, sys: u8) -> mavcraft_core::fleet::FleetVehicle {
    gcs.fleet()
        .into_iter()
        .find(|v| v.sysid == sys)
        .expect("vehicle in the fleet")
}

#[test]
fn ardupilot_follow_me_and_tracker_sitl() {
    let (Ok(copter_bin), Ok(tracker_bin)) = (
        std::env::var("ARDUPILOT_SITL"),
        std::env::var("ARDUPILOT_SITL_TRACKER"),
    ) else {
        eprintln!("ARDUPILOT_SITL or ARDUPILOT_SITL_TRACKER not set: skipping");
        return;
    };
    let mut copter_params = String::new();
    if let Ok(p) = std::env::var("ARDUPILOT_PARAMS") {
        copter_params = std::fs::read_to_string(p).unwrap_or_default();
    }
    let home = format!("{},{},584,0", HOME.0, HOME.1);
    let _copter = Sitl::start(
        &copter_bin,
        "follow-copter",
        &["--model", "+", "--home", &home],
        COPTER_INSTANCE,
        &copter_params,
    );
    // The tracker stands 60 m west of the copter's home, with id 2.
    let (tlat, tlon) = geo::offset(HOME.0, HOME.1, 270.0, 60.0);
    let thome = format!("{tlat},{tlon},584,0");
    let _tracker = Sitl::start(
        &tracker_bin,
        "follow-tracker",
        &["--model", "tracker", "--home", &thome],
        TRACKER_INSTANCE,
        "SYSID_THISMAV 2\n",
    );

    let loaded = Arc::new(Mutex::new(false));
    let stopped = Arc::new(Mutex::new(0u32));
    let trackers_found = Arc::new(Mutex::new(Vec::new()));
    let (l, s, tf) = (loaded.clone(), stopped.clone(), trackers_found.clone());
    let gcs = Gcs::new(Arc::new(move |e| match e {
        CoreEvent::ParamsLoaded { .. } => *l.lock().unwrap() = true,
        CoreEvent::FollowStopped { .. } => *s.lock().unwrap() += 1,
        CoreEvent::TrackerFound { sysid } => tf.lock().unwrap().push(sysid),
        _ => {}
    }));
    let copter_link = LinkConfig::Tcp {
        host: "127.0.0.1".into(),
        port: 5760 + 10 * COPTER_INSTANCE,
    };
    wait_until("copter TCP", Duration::from_secs(30), || {
        gcs.connect(&copter_link).is_ok()
    });
    wait_until("copter", Duration::from_secs(30), || gcs.target().0 == 1);
    // The tracker on its own link: the GCS must pass the copter's position on.
    let tracker_link = LinkConfig::Tcp {
        host: "127.0.0.1".into(),
        port: 5760 + 10 * TRACKER_INSTANCE,
    };
    wait_until("tracker TCP", Duration::from_secs(30), || {
        gcs.add_link(&tracker_link).is_ok()
    });
    wait_until("tracker found", Duration::from_secs(30), || {
        trackers_found.lock().unwrap().contains(&2)
    });
    // It never joins the fleet or becomes the active vehicle.
    assert!(gcs.fleet().iter().all(|v| v.sysid != 2));
    assert_eq!(gcs.target().0, 1);

    // Setup › Antenna tracker: read its servo setup, write a limit, test-move.
    // It gives its outputs their functions while it starts: not before that.
    wait_until("tracker started", Duration::from_secs(30), || {
        gcs.trackers()
            .iter()
            .any(|t| t.sysid == 2 && t.mode == "AUTO")
    });
    let names: Vec<String> = [
        "YAW_RANGE",
        "PITCH_MAX",
        "YAW2SRV_P",
        "SERVO1_FUNCTION",
        "SERVO2_FUNCTION",
        "NO_SUCH_PARAM",
    ]
    .iter()
    .map(|s| s.to_string())
    .collect();
    let p = gcs.tracker_read_params(2, &names).unwrap();
    eprintln!("tracker params: {p:?}");
    // Pan and tilt on outputs 1 and 2 (the page's "Servo output" writes).
    for (out, function) in [(1, 71.0f32), (2, 72.0)] {
        let name = format!("SERVO{out}_FUNCTION");
        assert!(p.contains_key(&name), "{name} read");
        assert_eq!(gcs.tracker_set_param(2, &name, function).unwrap(), function);
    }
    assert!(p.contains_key("YAW_RANGE") && p.contains_key("YAW2SRV_P"));
    assert!(!p.contains_key("NO_SUCH_PARAM"));
    let range = p["YAW_RANGE"];
    assert_eq!(gcs.tracker_set_param(2, "YAW_RANGE", 350.0).unwrap(), 350.0);
    let again = gcs
        .tracker_read_params(2, &["YAW_RANGE".to_string()])
        .unwrap();
    assert_eq!(again.get("YAW_RANGE"), Some(&350.0));
    // It turns the range into servo travel only when it starts: the setting
    // waits, until it has the old value again or the tracker restarted.
    let waiting = || {
        let t = gcs.trackers().into_iter().find(|t| t.sysid == 2);
        t.map(|t| t.waiting).unwrap_or_default()
    };
    assert_eq!(waiting(), ["YAW_RANGE"]);
    gcs.tracker_set_param(2, "YAW_RANGE", range).unwrap();
    assert!(waiting().is_empty());
    gcs.tracker_set_param(2, "PITCH_MAX", 80.0).unwrap();
    assert_eq!(waiting(), ["PITCH_MAX"]);
    gcs.tracker_restart(2).unwrap();
    assert!(waiting().is_empty());
    wait_until("tracker back", Duration::from_secs(30), || {
        gcs.trackers()
            .iter()
            .any(|t| t.sysid == 2 && !t.lost && t.mode == "AUTO")
    });
    // Out of the safe range: refused before anything is sent.
    assert!(gcs.tracker_test_servo(2, "yaw", 3000).is_err());
    assert!(gcs.tracker_test_servo(2, "roll", 1500).is_err());
    for (axis, out, pwm) in [("yaw", 0usize, 1700u16), ("pitch", 1, 1300)] {
        gcs.tracker_test_servo(2, axis, pwm).unwrap();
        wait_until(
            &format!("tracker {axis} at {pwm}"),
            Duration::from_secs(5),
            || {
                gcs.trackers().iter().any(|t| {
                    t.sysid == 2
                        && t.mode == "SERVOTEST"
                        && t.servo_out.get(out).is_some_and(|v| v.abs_diff(pwm) <= 2)
                })
            },
        );
    }
    wait_until("params", Duration::from_secs(180), || {
        *loaded.lock().unwrap()
    });
    wait_until("home and position", Duration::from_secs(90), || {
        let t = gcs.telemetry();
        t.has_home && t.has_position
    });

    // Ground position from NMEA over UDP; the walker starts 20 m south of home.
    let port = free_udp_port();
    gcs.ground_source(Some(Source::Udp { port }));
    let start = geo::offset(HOME.0, HOME.1, 180.0, 20.0);
    let mut walker = Walker::start(port, start, 0.0, 0.0);
    wait_until("ground position", Duration::from_secs(10), || {
        gcs.ground_status().fix.is_some()
    });

    // Not flying: refused.
    assert!(gcs.follow_start(1, Settings::default()).is_err());

    gcs.set_mode("GUIDED").unwrap();
    let t0 = Instant::now();
    while gcs.arm(true, false).is_err() {
        assert!(t0.elapsed() < Duration::from_secs(120), "never armed");
        sleep(Duration::from_secs(2));
    }
    gcs.takeoff(15.0).unwrap();
    wait_until("airborne", Duration::from_secs(30), || {
        gcs.telemetry().alt_rel > 12.0
    });

    // The tracker tracks the copter (AUTO arms its servos).
    gcs.tracker_mode(2, "AUTO").unwrap();
    wait_until("tracker in AUTO", Duration::from_secs(5), || {
        gcs.trackers()
            .iter()
            .any(|t| t.sysid == 2 && t.mode == "AUTO")
    });

    // Follow 10 m behind a walker going north at 3 m/s, 18 m up.
    walker.stop();
    let mut walker = Walker::start(port, walker.at(), 3.0, 0.0);
    sleep(Duration::from_secs(2));
    let settings = Settings {
        placement: Placement::Behind,
        distance: 10.0,
        height: 18.0,
        face_me: true,
        lost_after: 3.0,
    };
    gcs.follow_start(1, settings).unwrap();
    assert_eq!(gcs.telemetry().mode, "GUIDED");
    wait_until("following", Duration::from_secs(5), || {
        gcs.follow_status().state == State::Following
    });
    // After 25 s it keeps up: about 10 m south of the walker, at 18 m.
    sleep(Duration::from_secs(25));
    let w = walker.at();
    let v = vehicle(&gcs, 1);
    let behind = geo::offset(w.0, w.1, 180.0, 10.0);
    let off = geo::distance(v.lat, v.lon, behind.0, behind.1);
    eprintln!(
        "follow: {off:.1} m from the spot behind the walker, alt {:.1}, heading {:.0}",
        v.alt_rel, v.heading
    );
    assert!(off < 8.0, "copter {off:.1} m from where it should be");
    assert!((v.alt_rel - 18.0).abs() < 3.0, "alt {}", v.alt_rel);
    // Facing the walker: north.
    assert!(
        geo::angle_diff(v.heading as f64, 0.0).abs() < 25.0,
        "heading {}",
        v.heading
    );
    assert_eq!(v.mode, "GUIDED");

    // The tracker points at the copter: the bearing it wants matches the
    // geometry, and its yaw got there.
    let tv = gcs.trackers().into_iter().find(|t| t.sysid == 2).unwrap();
    let v = vehicle(&gcs, 1);
    let want = geo::bearing(tlat, tlon, v.lat, v.lon);
    eprintln!("tracker: {tv:?}, bearing to copter {want:.1}");
    assert!(
        tv.forwarded > 10,
        "the GCS passed positions on: {}",
        tv.forwarded
    );
    assert!(
        geo::angle_diff(tv.want_bearing.unwrap() as f64, want).abs() < 10.0,
        "tracker wants {:?}, copter is at {want:.1}",
        tv.want_bearing
    );
    wait_until("tracker yaw on target", Duration::from_secs(20), || {
        gcs.trackers()
            .iter()
            .any(|t| t.sysid == 2 && t.yaw_error.is_some_and(|e| e < 8.0))
    });
    assert!(
        tv.want_pitch.unwrap() > 3.0,
        "tracker looks up at the copter"
    );

    // The walker's GPS stops: after 3 s the copter is told to hold (BRAKE).
    walker.stop();
    wait_until(
        "hold after losing the ground position",
        Duration::from_secs(10),
        || {
            matches!(
                gcs.follow_status().state,
                State::Stopped(StopReason::PositionLost { .. })
            )
        },
    );
    wait_until("BRAKE", Duration::from_secs(5), || {
        gcs.telemetry().mode == "BRAKE"
    });
    assert!(*stopped.lock().unwrap() >= 1);

    // Follow again; the pilot takes over with LOITER: follow-me stops.
    let walker = Walker::start(port, walker.at(), 0.0, 0.0);
    wait_until("fresh ground position", Duration::from_secs(5), || {
        gcs.ground_status().fix.is_some_and(|f| f.age_ms < 1500)
    });
    gcs.follow_start(1, settings).unwrap();
    wait_until("following again", Duration::from_secs(5), || {
        gcs.follow_status().state == State::Following
    });
    gcs.set_mode("LOITER").unwrap();
    wait_until("stopped on mode change", Duration::from_secs(5), || {
        matches!(
            gcs.follow_status().state,
            State::Stopped(StopReason::ModeChanged { .. })
        )
    });
    let sent = gcs.follow_status().sent;
    sleep(Duration::from_secs(2));
    assert_eq!(
        gcs.follow_status().sent,
        sent,
        "nothing sent after stopping"
    );
    assert_eq!(gcs.telemetry().mode, "LOITER");

    // Tracker STOP holds it still.
    gcs.tracker_mode(2, "STOP").unwrap();
    drop(walker);
    gcs.land().unwrap();
}
