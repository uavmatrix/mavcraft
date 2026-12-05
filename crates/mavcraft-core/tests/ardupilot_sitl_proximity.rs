//! The proximity radar and the avoidance status against real ArduCopter
//! SITL, with a simulated obstacle sensor: this test plays a companion
//! computer and sends OBSTACLE_DISTANCE for a wall at a fixed spot on the
//! ground (PRX1_TYPE 2, MAVLink). The copter turns it into its own proximity
//! sectors and reports them back as DISTANCE_SENSOR, which is what the radar
//! shows. Then the copter is flown at the wall in LOITER and must stop short
//! of it (AVOID_ENABLE proximity, AVOID_BEHAVE stop), with the radar showing
//! the wall ahead inside the margin; once the wall goes away it flies on.
//!
//! Runs only when `ARDUPILOT_SITL` points at an `arducopter` SITL binary
//! (and `ARDUPILOT_PARAMS` at copter.parm); otherwise it skips.

use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::{self, sleep};
use std::time::{Duration, Instant};

use mavcraft_core::mavlink::dialects::ardupilotmega::{
    MavDistanceSensor, MavFrame, MavMessage, OBSTACLE_DISTANCE_DATA, RC_CHANNELS_OVERRIDE_DATA,
};
use mavcraft_core::proximity::{AvoidState, Behaviour, Source};
use mavcraft_core::{CoreEvent, Gcs, LinkConfig};

// Instance 8 (TCP 5840): its own port, next to the other SITL tests.
const INSTANCE: u16 = 8;
/// The sensor's range, cm.
const MIN_CM: u16 = 20;
const MAX_CM: u16 = 2000;
const MARGIN: f32 = 2.0;

const EXTRA_PARAMS: &str = "\
PRX1_TYPE 2
AVOID_ENABLE 3
AVOID_MARGIN 2
AVOID_BEHAVE 1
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
            std::env::temp_dir().join(format!("mavcraft-sitl-proximity-{}", std::process::id()));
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
            .args(["--home", "-35.363261,149.165230,584,0"])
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

fn connect() -> Gcs {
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
    gcs
}

/// Where the simulated wall is, and whether it is there at all.
#[derive(Clone, Copy)]
enum Wall {
    /// Straight ahead at this distance, whatever the copter does.
    Ahead(f32),
    /// A point on the ground (lat, lon).
    At(f64, f64),
    None,
}

/// Metres north and east from a to b (flat earth; fine over tens of metres).
fn ne(a: (f64, f64), b: (f64, f64)) -> (f64, f64) {
    let r = 6_371_000.0_f64;
    let n = (b.0 - a.0).to_radians() * r;
    let e = (b.1 - a.1).to_radians() * r * a.0.to_radians().cos();
    (n, e)
}

/// Plays a companion computer: OBSTACLE_DISTANCE at 10 Hz, 72 bins of 5°,
/// body frame. The wall fills the bins within 15° of its bearing.
fn feed(gcs: Gcs, wall: Arc<Mutex<Wall>>, stop: Arc<AtomicBool>) -> thread::JoinHandle<()> {
    thread::spawn(move || {
        let t0 = Instant::now();
        while !stop.load(Ordering::SeqCst) {
            let t = gcs.telemetry();
            let mut distances = [MAX_CM + 1; 72];
            let target = match *wall.lock().unwrap() {
                Wall::Ahead(d) => Some((0.0_f32, d)),
                Wall::At(lat, lon) => {
                    let (n, e) = ne((t.lat, t.lon), (lat, lon));
                    let bearing = e.atan2(n).to_degrees() as f32;
                    Some((bearing - t.heading, (n.hypot(e)) as f32))
                }
                Wall::None => None,
            };
            if let Some((rel, d)) = target {
                let cm = (d * 100.0).clamp(MIN_CM as f32, MAX_CM as f32 + 1.0) as u16;
                for (i, bin) in distances.iter_mut().enumerate() {
                    let off = ((i as f32 * 5.0 - rel).rem_euclid(360.0) + 180.0) % 360.0 - 180.0;
                    if off.abs() <= 15.0 {
                        *bin = cm;
                    }
                }
            }
            let _ = gcs.send(&MavMessage::OBSTACLE_DISTANCE(OBSTACLE_DISTANCE_DATA {
                time_usec: t0.elapsed().as_micros() as u64,
                distances,
                min_distance: MIN_CM,
                max_distance: MAX_CM,
                sensor_type: MavDistanceSensor::MAV_DISTANCE_SENSOR_LASER,
                increment: 5,
                increment_f: 0.0,
                angle_offset: 0.0,
                frame: MavFrame::MAV_FRAME_BODY_FRD,
            }));
            sleep(Duration::from_millis(100));
        }
    })
}

/// The spot `n` m north and `e` m east of the vehicle.
fn at(t: &mavcraft_core::state::Telemetry, n: f64, e: f64) -> Wall {
    let r = 6_371_000.0_f64;
    Wall::At(
        t.lat + (n / r).to_degrees(),
        t.lon + (e / (r * t.lat.to_radians().cos())).to_degrees(),
    )
}

fn rc(gcs: &Gcs, pitch: u16, throttle: u16) {
    let ignore = u16::MAX;
    let _ = gcs.send(&MavMessage::RC_CHANNELS_OVERRIDE(
        RC_CHANNELS_OVERRIDE_DATA {
            target_system: 1,
            target_component: 1,
            chan1_raw: 1500,
            chan2_raw: pitch,
            chan3_raw: throttle,
            chan4_raw: 1500,
            chan5_raw: ignore,
            chan6_raw: ignore,
            chan7_raw: ignore,
            chan8_raw: ignore,
            ..Default::default()
        },
    ));
}

/// Sends RC override at 10 Hz with the sticks in `sticks` (pitch, throttle).
fn sticks(gcs: Gcs, s: Arc<Mutex<(u16, u16)>>, stop: Arc<AtomicBool>) -> thread::JoinHandle<()> {
    thread::spawn(move || {
        while !stop.load(Ordering::SeqCst) {
            let (p, t) = *s.lock().unwrap();
            rc(&gcs, p, t);
            sleep(Duration::from_millis(100));
        }
    })
}

#[test]
fn ardupilot_proximity_sitl() {
    let Ok(bin) = std::env::var("ARDUPILOT_SITL") else {
        eprintln!("ARDUPILOT_SITL not set: skipping");
        return;
    };
    let _sitl = Sitl::start(&bin);
    let gcs = connect();
    wait_until("home and position", Duration::from_secs(90), || {
        let t = gcs.telemetry();
        t.has_home && t.has_position
    });

    // The avoidance settings, as the radar shows them.
    let a = gcs.proximity().avoidance;
    assert!(a.supported && a.enabled, "{a:?}");
    assert_eq!(a.margin, Some(MARGIN));
    assert_eq!(a.behaviour, Behaviour::Stop);
    assert_eq!(a.sensor_configured, Some(true));

    let stop = Arc::new(AtomicBool::new(false));
    let wall = Arc::new(Mutex::new(Wall::Ahead(6.0)));
    let feeder = feed(gcs.clone(), wall.clone(), stop.clone());

    // A wall 6 m ahead comes back from the copter as its front sector.
    wait_until("wall ahead on the radar", Duration::from_secs(20), || {
        let v = gcs.proximity();
        v.source == Some(Source::DistanceSensor)
            && v.closest
                .as_ref()
                .is_some_and(|c| c.angle == 0.0 && (c.distance - 6.0).abs() < 0.3)
    });
    let v = gcs.proximity();
    assert_eq!(v.sectors.len(), 8);
    assert!(
        v.sectors[4].distance.is_none(),
        "nothing behind: {:?}",
        v.sectors[4]
    );
    assert_eq!(v.avoidance.state, AvoidState::Clear);
    assert!((v.max_distance - MAX_CM as f32 / 100.0).abs() < 0.01);

    // Closer: caution, then inside the margin.
    *wall.lock().unwrap() = Wall::Ahead(3.5);
    wait_until("caution", Duration::from_secs(10), || {
        gcs.proximity().avoidance.state == AvoidState::Caution
    });
    *wall.lock().unwrap() = Wall::Ahead(1.5);
    wait_until("holding", Duration::from_secs(10), || {
        gcs.proximity().avoidance.state == AvoidState::Holding
    });
    // The bearing follows the wall: 90° right.
    {
        let t = gcs.telemetry();
        let h = (t.heading as f64 + 90.0).to_radians();
        *wall.lock().unwrap() = at(&t, 5.0 * h.cos(), 5.0 * h.sin());
    }
    wait_until("wall on the right", Duration::from_secs(10), || {
        gcs.proximity()
            .closest
            .is_some_and(|c| c.angle == 90.0 && (c.distance - 5.0).abs() < 0.5)
    });
    *wall.lock().unwrap() = Wall::None;
    wait_until("all clear", Duration::from_secs(10), || {
        let v = gcs.proximity();
        v.closest.is_none()
            && v.sensor_healthy == Some(true)
            && v.avoidance.state == AvoidState::Clear
    });

    // Fly at a wall 12 m ahead in LOITER: avoidance must stop the copter
    // short of it, and the radar shows it ahead, inside twice the margin.
    let s = Arc::new(Mutex::new((1500u16, 1000u16)));
    let pilot = sticks(gcs.clone(), s.clone(), stop.clone());
    gcs.set_mode("LOITER").unwrap();
    let t0 = Instant::now();
    while gcs.arm(true, false).is_err() {
        assert!(
            t0.elapsed() < Duration::from_secs(120),
            "never armed: {:?}",
            gcs.status_messages()
                .iter()
                .rev()
                .take(5)
                .collect::<Vec<_>>()
        );
        sleep(Duration::from_secs(2));
    }
    *s.lock().unwrap() = (1500, 1800);
    wait_until("climb to 6 m", Duration::from_secs(40), || {
        gcs.telemetry().alt_rel > 6.0
    });
    *s.lock().unwrap() = (1500, 1500);
    sleep(Duration::from_secs(3));

    let t = gcs.telemetry();
    let start = (t.lat, t.lon);
    let h = (t.heading as f64).to_radians();
    let Wall::At(wlat, wlon) = at(&t, 12.0 * h.cos(), 12.0 * h.sin()) else {
        unreachable!()
    };
    let wall_at = (wlat, wlon);
    *wall.lock().unwrap() = Wall::At(wall_at.0, wall_at.1);
    sleep(Duration::from_secs(1));

    // Full forward pitch.
    *s.lock().unwrap() = (1100, 1500);
    wait_until("moving forward", Duration::from_secs(15), || {
        let t = gcs.telemetry();
        let (n, e) = ne(start, (t.lat, t.lon));
        n.hypot(e) > 3.0
    });
    sleep(Duration::from_secs(15));
    let t = gcs.telemetry();
    let (n, e) = ne((t.lat, t.lon), wall_at);
    let left = n.hypot(e);
    assert!(
        left > 1.0,
        "the copter must stop short of the wall, {left:.1} m left"
    );
    assert!(
        t.groundspeed < 1.0,
        "and stay stopped, speed {:.1} m/s, {left:.1} m left",
        t.groundspeed
    );
    let v = gcs.proximity();
    let c = v.closest.expect("wall on the radar");
    assert!(
        c.angle == 0.0 || c.angle == 315.0 || c.angle == 45.0,
        "wall ahead, got {c:?}"
    );
    assert!(
        matches!(v.avoidance.state, AvoidState::Holding | AvoidState::Caution),
        "{:?} at {c:?}",
        v.avoidance.state
    );
    eprintln!(
        "stopped {left:.1} m from the wall, radar {:.1} m, {:?}",
        c.distance, v.avoidance.state
    );

    // The wall goes away: the copter flies on, past where it was.
    *wall.lock().unwrap() = Wall::None;
    wait_until("past the wall", Duration::from_secs(30), || {
        let t = gcs.telemetry();
        let (n, e) = ne(start, (t.lat, t.lon));
        n.hypot(e) > 14.0
    });

    *s.lock().unwrap() = (1500, 1500);
    stop.store(true, Ordering::SeqCst);
    feeder.join().unwrap();
    pilot.join().unwrap();
    gcs.land().unwrap();
    wait_until("landed and disarmed", Duration::from_secs(120), || {
        !gcs.telemetry().armed
    });
    gcs.disconnect();
}
