//! Package delivery against real ArduCopter SITL (`ARDUPILOT_SITL`), checked on
//! what the vehicle reports back (SERVO_OUTPUT_RAW, WINCH_STATUS, its gripper
//! and payload place texts, HEARTBEAT), not on what was sent.
//!
//! The copter gets a servo gripper on output 8 (with SITL's simulated gripper,
//! as ArduPilot's own PayloadPlace autotest: a 1 kg load on a 2 m string), a PWM winch on output 9, and a
//! free output 10 for a servo drop. Then:
//!
//! - the gripper and winch commands on the ground: release/grab move output 8
//!   to GRIP_RELEASE/GRIP_GRAB; winch rate, stop, relax, a length and Wind in
//!   show up on output 9 and in WINCH_STATUS;
//! - one mission written by the Plan view's delivery tool
//!   (`app/src/lib/delivery.fixture.json`, from `delivery.ts`) with all four
//!   methods: payload place (released on the ground at the point), gripper
//!   (released at the drop height only after the settle hold), winch with the
//!   gripper (line out to its length at the point, gripper opens only then,
//!   line back in before the climb), servo (release PWM at the point, closed
//!   after), then Return and land;
//! - the mission read back from the vehicle (and through .plan and .waypoints
//!   files) dumped for the Plan view's check that each drop is still found as
//!   one delivery (`MAVCRAFT_DELIVERY_DUMP`, `app/src/lib/delivery.sitl.test.ts`);
//! - Abort during a winch drop: the copter leaves AUTO for Brake and the line
//!   comes back in.
//!
//! Skips when `ARDUPILOT_SITL` isn't set.

use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::sleep;
use std::time::{Duration, Instant};

use mavcraft_core::delivery::{GripperAction, GripperNews, PlaceNews, WinchCmd};
use mavcraft_core::mission::MissionItem;
use mavcraft_core::{CoreEvent, Gcs, LinkConfig};

const INSTANCE: u16 = 36;
const HOME: (f64, f64) = (-35.363261, 149.165230);
const GRAB: u16 = 1900;
const RELEASE: u16 = 1100;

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
    fn start(bin: &str, defaults: &[String]) -> Sitl {
        let dir =
            std::env::temp_dir().join(format!("mavcraft-sitl-delivery-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        // The gripper and winch libraries start at boot: their enable
        // parameters go in as defaults.
        let extra = dir.join("delivery.parm");
        std::fs::write(
            &extra,
            "GRIP_ENABLE 1\nGRIP_TYPE 1\nGRIP_GRAB 1900\nGRIP_RELEASE 1100\nGRIP_AUTOCLOSE 5\nSERVO8_FUNCTION 28\nSIM_GRPS_ENABLE 1\nSIM_GRPS_PIN 8\n\
             WINCH_TYPE 1\nWINCH_RATE_MAX 1\nWINCH_POS_P 1\nSERVO9_FUNCTION 88\nSERVO10_FUNCTION 0\n",
        )
        .unwrap();
        let mut all = defaults.to_vec();
        all.push(extra.to_string_lossy().into_owned());
        let child = Command::new(bin)
            .current_dir(&dir)
            .args(["--model", "+", "--speedup", "1", "-w"])
            .arg(format!("-I{INSTANCE}"))
            .args(["--home", &format!("{},{},584,353", HOME.0, HOME.1)])
            .args(["--defaults", &all.join(",")])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("start SITL");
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

#[derive(serde::Deserialize, Clone, Copy)]
struct LatLon {
    lat: f64,
    lon: f64,
}

#[derive(serde::Deserialize)]
struct Points {
    place: LatLon,
    gripper: LatLon,
    winch: LatLon,
    servo: LatLon,
    abort: LatLon,
}

#[derive(serde::Deserialize)]
struct Fixture {
    points: Points,
    all: Vec<MissionItem>,
    abort: Vec<MissionItem>,
}

fn fixture() -> Fixture {
    let path = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../app/src/lib/delivery.fixture.json"
    );
    serde_json::from_str(&std::fs::read_to_string(path).expect("read delivery fixture")).unwrap()
}

fn dist(a: (f64, f64), b: LatLon) -> f64 {
    let r = 6_371_000.0f64;
    let dlat = (b.lat - a.0).to_radians();
    let dlon = (b.lon - a.1).to_radians() * a.0.to_radians().cos();
    r * (dlat * dlat + dlon * dlon).sqrt()
}

#[derive(Clone, Debug)]
struct Sample {
    t: f64,
    pos: (f64, f64),
    alt: f64,
    mode: String,
    armed: bool,
    out8: u16,
    out10: u16,
    wp: u16,
    line: Option<f32>,
    gripper: Option<(GripperNews, u64)>,
    place: Option<(PlaceNews, u64)>,
}

/// Record the vehicle at 20 Hz on another thread while `f` runs.
fn record<T>(gcs: &Gcs, f: impl FnOnce() -> T) -> (T, Vec<Sample>) {
    let stop = Arc::new(AtomicBool::new(false));
    let (s, g) = (stop.clone(), gcs.clone());
    let h = std::thread::spawn(move || {
        let t0 = Instant::now();
        let mut out = Vec::new();
        while !s.load(Ordering::SeqCst) {
            let t = g.telemetry();
            out.push(Sample {
                t: t0.elapsed().as_secs_f64(),
                pos: (t.lat, t.lon),
                alt: t.alt_rel as f64,
                mode: t.mode.clone(),
                armed: t.armed,
                out8: t.servo[7],
                out10: t.servo[9],
                wp: t.wp_current,
                line: t.delivery.winch.as_ref().map(|w| w.line_m),
                gripper: t.delivery.gripper.map(|n| (n, t.delivery.gripper_ms)),
                place: t.delivery.place.map(|n| (n, t.delivery.place_ms)),
            });
            sleep(Duration::from_millis(50));
        }
        out
    });
    let r = f();
    stop.store(true, Ordering::SeqCst);
    (r, h.join().unwrap())
}

/// First sample where `f` holds after index `from`.
fn first(s: &[Sample], from: usize, what: &str, f: impl Fn(&Sample) -> bool) -> usize {
    s.iter()
        .enumerate()
        .skip(from)
        .find(|(_, x)| f(x))
        .map(|(i, _)| i)
        .unwrap_or_else(|| panic!("never saw {what}"))
}

fn arm(gcs: &Gcs) {
    let t0 = Instant::now();
    while gcs.arm(true, false).is_err() {
        assert!(
            t0.elapsed() < Duration::from_secs(150),
            "never armed: {:?}",
            gcs.status_messages()
                .iter()
                .rev()
                .take(5)
                .collect::<Vec<_>>()
        );
        sleep(Duration::from_secs(2));
    }
    // The command ack comes before the HEARTBEAT that reports it.
    wait_until("armed", Duration::from_secs(5), || gcs.telemetry().armed);
}

fn line(gcs: &Gcs) -> f32 {
    gcs.telemetry()
        .delivery
        .winch
        .map(|w| w.line_m)
        .unwrap_or(f32::NAN)
}

#[test]
fn ardupilot_copter_delivery_sitl() {
    let Ok(bin) = std::env::var("ARDUPILOT_SITL") else {
        eprintln!("ARDUPILOT_SITL not set: skipping");
        return;
    };
    let defaults: Vec<String> = std::env::var("ARDUPILOT_PARAMS").into_iter().collect();
    let _sitl = Sitl::start(&bin, &defaults);
    let gcs = connect();
    let fx = fixture();
    assert_eq!(gcs.param("GRIP_ENABLE"), Some(1.0));
    assert_eq!(gcs.param("WINCH_TYPE"), Some(1.0));

    // ------------------------------------------------ commands on the ground
    gcs.gripper(GripperAction::Release).unwrap();
    wait_until("output 8 at GRIP_RELEASE", Duration::from_secs(5), || {
        gcs.telemetry().servo[7] == RELEASE
    });
    wait_until("released text", Duration::from_secs(5), || {
        gcs.telemetry().delivery.gripper == Some(GripperNews::Released)
    });
    gcs.gripper(GripperAction::Grab).unwrap();
    wait_until("output 8 at GRIP_GRAB", Duration::from_secs(5), || {
        gcs.telemetry().servo[7] == GRAB
    });
    wait_until("grabbed text", Duration::from_secs(5), || {
        gcs.telemetry().delivery.gripper == Some(GripperNews::Grabbed)
    });

    // Winch: starts relaxed (no output), reports its line.
    wait_until("WINCH_STATUS", Duration::from_secs(10), || {
        gcs.telemetry().delivery.winch.is_some()
    });
    assert_eq!(gcs.telemetry().servo[8], 0, "winch output at rest");
    gcs.winch(WinchCmd::Rate { mps: 1.0 }).unwrap();
    wait_until(
        "winch paying out at full rate",
        Duration::from_secs(5),
        || gcs.telemetry().servo[8] == 1900,
    );
    gcs.winch(WinchCmd::Stop).unwrap();
    wait_until("winch holding", Duration::from_secs(5), || {
        gcs.telemetry().servo[8] == 1500
    });
    // MavCraft only takes outputs 9-16 from SERVO_OUTPUT_RAW when one of them
    // is non-zero (a MAVLink 1 message carries none), so hold output 10 up
    // while output 9 goes to 0.
    gcs.set_servo(10, 1500).unwrap();
    gcs.winch(WinchCmd::Relax).unwrap();
    wait_until("winch relaxed", Duration::from_secs(5), || {
        gcs.telemetry().servo[8] == 0
    });
    let before = line(&gcs);
    assert!(before > 0.1, "line out after paying out: {before}");
    gcs.winch(WinchCmd::Length { m: 2.0 }).unwrap();
    wait_until("2 m more line", Duration::from_secs(20), || {
        (line(&gcs) - (before + 2.0)).abs() < 0.1
    });
    gcs.winch(WinchCmd::WindIn).unwrap();
    wait_until("line wound in", Duration::from_secs(30), || {
        line(&gcs).abs() < 0.1
    });
    gcs.winch(WinchCmd::Relax).unwrap();
    // A rate above WINCH_RATE_MAX is held to it.
    gcs.winch(WinchCmd::Rate { mps: 5.0 }).unwrap();
    wait_until("capped at full rate", Duration::from_secs(5), || {
        gcs.telemetry().servo[8] == 1900
    });
    gcs.winch(WinchCmd::WindIn).unwrap();
    wait_until("line wound in again", Duration::from_secs(30), || {
        line(&gcs).abs() < 0.1
    });
    gcs.winch(WinchCmd::Relax).unwrap();

    // ------------------------------------------------ the delivery mission
    gcs.mission_upload(&fx.all).unwrap();
    let back = gcs.mission_download().unwrap();
    assert_eq!(back.len(), fx.all.len(), "mission read back");
    // What the vehicle hands back, and the same through a .plan and a .waypoints
    // file: the Plan view must still see each drop as one delivery
    // (app/src/lib/delivery.sitl.test.ts reads these).
    if let Ok(dir) = std::env::var("MAVCRAFT_DELIVERY_DUMP") {
        std::fs::create_dir_all(&dir).unwrap();
        let plan = mavcraft_core::plan_file::to_plan_file(
            &back,
            &Default::default(),
            &[],
            Default::default(),
        );
        let from_plan = mavcraft_core::plan_file::from_plan_file(&plan)
            .unwrap()
            .mission;
        let from_wp = mavcraft_core::mission::from_waypoints_file(
            &mavcraft_core::mission::to_waypoints_file(&back),
        )
        .unwrap();
        let dump = serde_json::json!({ "written": fx.all, "readBack": back, "planFile": from_plan, "waypointsFile": from_wp });
        std::fs::write(
            format!("{dir}/delivery-mission.json"),
            serde_json::to_string_pretty(&dump).unwrap(),
        )
        .unwrap();
    }
    wait_until("position", Duration::from_secs(120), || {
        gcs.telemetry().has_position
    });
    gcs.set_mode("GUIDED").unwrap();
    arm(&gcs);
    let (_, s) = record(&gcs, || {
        gcs.start_mission().unwrap();
        let t = Instant::now();
        let mut said = 0;
        wait_until("mission flown and landed", Duration::from_secs(600), || {
            let tel = gcs.telemetry();
            // Progress in the log, for when it gets stuck.
            let n = t.elapsed().as_secs() / 10;
            if n != said {
                said = n;
                eprintln!(
                    "{:>4} s: item {} {} alt {:.1} line {:?} out8 {} out10 {} | {:?}",
                    t.elapsed().as_secs(),
                    tel.wp_current,
                    tel.mode,
                    tel.alt_rel,
                    tel.delivery.winch.as_ref().map(|w| w.line_m),
                    tel.servo[7],
                    tel.servo[9],
                    gcs.status_messages()
                        .iter()
                        .rev()
                        .take(2)
                        .map(|m| m.text.clone())
                        .collect::<Vec<_>>()
                );
            }
            // The mission ends with Return, which lands and disarms (the current item then reads 0).
            t.elapsed() > Duration::from_secs(60) && !tel.armed
        });
    });
    let p = &fx.points;

    // Payload place: touched down at the point and released there, on the ground.
    let i = first(&s, 0, "payload place release", |x| {
        matches!(x.place, Some((PlaceNews::Releasing, _)))
            || matches!(x.gripper, Some((GripperNews::Releasing, _)))
    });
    let x = &s[i];
    let low = s[i.saturating_sub(100)..(i + 60).min(s.len())]
        .iter()
        .map(|x| x.alt)
        .fold(f64::MAX, f64::min);
    eprintln!(
        "place: released at {:.2} m (lowest {:.2} m), {:.2} m from the point",
        x.alt,
        low,
        dist(x.pos, p.place)
    );
    assert!(
        dist(x.pos, p.place) < 2.0,
        "place released {:.1} m from the point",
        dist(x.pos, p.place)
    );
    // SITL's gripper (SIM_Gripper_Servo) carries a 1 kg load on a 2 m string:
    // it touches down when the copter is 2 m up, the copter feels the thrust
    // drop and releases there, without descending further.
    assert!(
        (1.0..2.2).contains(&x.alt),
        "place released at {:.1} m, not with the load on the ground (2 m string)",
        x.alt
    );
    assert!(low > 1.0, "descended to {low:.1} m: past the touchdown");
    let place_done = first(&s, i, "climb after place", |x| x.alt > 18.0);

    // Gripper: open only at the point, at the drop height, after the settle hold.
    let arrive = first(&s, place_done, "at gripper drop height", |x| {
        dist(x.pos, p.gripper) < 1.5 && (x.alt - 5.0).abs() < 0.6
    });
    let rel = first(&s, arrive, "gripper release", |x| x.out8 == RELEASE);
    let x = &s[rel];
    assert!(
        dist(x.pos, p.gripper) < 1.5,
        "gripper released {:.1} m off",
        dist(x.pos, p.gripper)
    );
    assert!(
        (x.alt - 5.0).abs() < 0.8,
        "gripper released at {:.1} m",
        x.alt
    );
    let held = x.t - s[arrive].t;
    assert!(
        held > 2.0,
        "released {held:.1} s after reaching the drop height (settle 3 s)"
    );
    assert!(
        s[..rel].iter().skip(place_done).all(|x| x.out8 != RELEASE),
        "released early"
    );

    // Winch: line out to 6 m at the point (GRIP_AUTOCLOSE 5 has closed the
    // gripper again by then), the gripper opens only once it is out, and the
    // line is back in before the climb.
    let lowering = first(&s, rel, "winch starts", |x| x.line.is_some_and(|l| l > 0.2));
    assert!(
        dist(s[lowering].pos, p.winch) < 1.5 && (s[lowering].alt - 10.0).abs() < 0.8,
        "winch started away from the hover"
    );
    assert_eq!(
        s[lowering].out8, GRAB,
        "gripper not closed again before the winch drop"
    );
    let out = first(&s, lowering, "winch line out", |x| {
        x.line.is_some_and(|l| l > 5.9)
    });
    let x = &s[out];
    assert!(
        dist(x.pos, p.winch) < 1.5,
        "line out {:.1} m off the point",
        dist(x.pos, p.winch)
    );
    assert!((x.alt - 10.0).abs() < 0.8, "line out at {:.1} m", x.alt);
    let hook = first(&s, lowering, "gripper opens on the line", |x| {
        x.out8 == RELEASE
    });
    assert!(
        hook >= out && s[hook].line.is_some_and(|l| l > 5.5),
        "gripper opened before the line was out ({:?} m, mission item {})",
        s[hook].line,
        s[hook].wp
    );
    let wound = first(&s, out, "line back in", |x| x.line.is_some_and(|l| l < 0.1));
    assert!(
        s[out..=wound].iter().all(|x| x.alt < 11.0),
        "climbed with the line out"
    );
    assert!(
        s[out..=wound].iter().all(|x| dist(x.pos, p.winch) < 2.0),
        "moved with the line out"
    );

    // Servo: release PWM at the point and drop height, closed again after the climb.
    let open = first(&s, wound, "servo release", |x| x.out10 == 1900);
    assert!(
        dist(s[open].pos, p.servo) < 1.5 && (s[open].alt - 5.0).abs() < 0.8,
        "servo released away from the hover"
    );
    first(&s, open, "servo closed", |x| x.out10 == 1100);

    // ------------------------------------------------ abort during a winch drop
    gcs.gripper(GripperAction::Grab).unwrap();
    gcs.mission_upload(&fx.abort).unwrap();
    gcs.set_mode("GUIDED").unwrap();
    arm(&gcs);
    let (r, s) = record(&gcs, || {
        gcs.start_mission().unwrap();
        wait_until("line half out", Duration::from_secs(180), || {
            line(&gcs) > 5.0
        });
        let r = gcs.abort_delivery().unwrap();
        wait_until("Brake", Duration::from_secs(5), || {
            gcs.telemetry().mode == "BRAKE"
        });
        wait_until("line wound in after abort", Duration::from_secs(40), || {
            line(&gcs).abs() < 0.1
        });
        sleep(Duration::from_secs(2));
        r
    });
    assert_eq!(r.mode.as_deref(), Some("BRAKE"));
    assert!(r.winding_in);
    let a = first(&s, 0, "line half out", |x| x.line.is_some_and(|l| l > 5.0));
    assert!(dist(s[a].pos, p.abort) < 1.5);
    assert!(
        s[a..]
            .iter()
            .all(|x| x.mode != "AUTO" || x.line.is_some_and(|l| l > 4.0)),
        "mission went on after the abort"
    );
    let peak = s.iter().filter_map(|x| x.line).fold(0.0f32, f32::max);
    assert!(
        peak < 12.0,
        "line went all the way out ({peak}) despite the abort"
    );
    let off = s.iter().position(|x| !x.armed);
    assert!(
        off.is_none(),
        "disarmed during the abort at {:?} s",
        off.map(|i| s[i].t)
    );
    gcs.set_mode("LAND").unwrap();
    wait_until("landed", Duration::from_secs(90), || !gcs.telemetry().armed);
}
