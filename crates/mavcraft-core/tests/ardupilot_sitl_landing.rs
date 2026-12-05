//! Landing patterns from the Plan view, flown on real ArduPilot SITL.
//!
//! The missions come from `app/src/lib/landing.fixture.json`, which the UI's
//! landing generator writes and its Vitest test keeps up to date, so this
//! checks the items the app really produces:
//!   - ArduPlane takes every item back as sent. Mid-mission the Land button
//!     (DO_LAND_START) jumps to the pattern; the plane circles down, leaves the
//!     loiter lined up with the final, glides down the planned slope and
//!     touches down on the touchdown point, southbound, and disarms.
//!     (ArduPlane refuses to arm with a DO_LAND_START while RTL_AUTOLAND is 0.)
//!   - A QuadPlane with RTL_AUTOLAND = 2 (the card's "Use it") goes from
//!     Return straight to the pattern, flies the approach westbound and lands
//!     vertically on the point.
//!
//! Runs with `ARDUPILOT_SITL_PLANE` (an `arduplane` binary) and
//! `ARDUPILOT_DEFAULTS` (the folder with `plane.parm` and `quadplane.parm`).
//! Without them it skips.

use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread::sleep;
use std::time::{Duration, Instant};

use mavcraft_core::mission::MissionItem;
use mavcraft_core::{CoreEvent, Gcs, LinkConfig};

// Instances 7 and 8 (TCP 5830, 5840): clear of the other SITL tests.
const PLANE_INSTANCE: u16 = 7;
const QUADPLANE_INSTANCE: u16 = 8;

const DO_LAND_START: u16 = 189;
const LOITER_TO_ALT: u16 = 31;
const NAV_LAND: u16 = 21;
const VTOL_LAND: u16 = 85;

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

fn fixture(name: &str) -> Vec<MissionItem> {
    let path = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../app/src/lib/landing.fixture.json"
    );
    let text = std::fs::read_to_string(path).expect("read landing fixture");
    let mut all: serde_json::Map<String, serde_json::Value> = serde_json::from_str(&text).unwrap();
    serde_json::from_value(all.remove(name).unwrap_or_else(|| panic!("fixture {name}"))).unwrap()
}

struct Sitl {
    child: Child,
    dir: PathBuf,
}

impl Sitl {
    fn start(bin: &Path, model: &str, defaults: &[String], i: u16) -> Sitl {
        let dir = std::env::temp_dir().join(format!(
            "mavcraft-sitl-landing-{model}-{}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let mut c = Command::new(bin);
        c.current_dir(&dir)
            .args(["--model", model, "--speedup", "1", "-w"])
            .arg(format!("-I{i}"))
            .args(["--home", "-35.363261,149.165230,584,353"])
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        let files: Vec<&str> = defaults
            .iter()
            .filter(|p| Path::new(p).exists())
            .map(|s| s.as_str())
            .collect();
        if !files.is_empty() {
            c.args(["--defaults", &files.join(",")]);
        }
        Sitl {
            child: c.spawn().expect("start SITL"),
            dir,
        }
    }
}

impl Drop for Sitl {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

fn connect(i: u16) -> Gcs {
    let loaded = Arc::new(Mutex::new(false));
    let l = loaded.clone();
    let gcs = Gcs::new(Arc::new(move |e| {
        if matches!(e, CoreEvent::ParamsLoaded { .. }) {
            *l.lock().unwrap() = true;
        }
    }));
    let tcp = LinkConfig::Tcp {
        host: "127.0.0.1".into(),
        port: 5760 + 10 * i,
    };
    wait_until("TCP connect", Duration::from_secs(30), || {
        gcs.connect(&tcp).is_ok()
    });
    wait_until("vehicle", Duration::from_secs(30), || gcs.target().0 == 1);
    wait_until("params", Duration::from_secs(180), || {
        *loaded.lock().unwrap()
    });
    wait_until("home and position", Duration::from_secs(90), || {
        let t = gcs.telemetry();
        t.has_home && t.has_position
    });
    gcs
}

/// Upload, read back, and check the vehicle kept every item as sent.
fn round_trip(gcs: &Gcs, items: &[MissionItem]) {
    gcs.mission_upload(items).unwrap();
    let back = gcs.mission_download().unwrap();
    assert_eq!(back.len(), items.len(), "item count");
    for (a, b) in items.iter().zip(&back).skip(1) {
        assert_eq!(a.command, b.command, "command of item {}", a.seq);
        if a.frame != mavcraft_core::mission::FRAME_MISSION {
            assert_eq!(a.frame, b.frame, "frame of item {}", a.seq);
        }
        // NAV_LAND's param4 comes back as ArduPlane's deepstall turn direction (±1).
        let p4 = if a.command == NAV_LAND {
            (0.0, 0.0)
        } else {
            (a.param4, b.param4)
        };
        for (p, q) in [
            (a.param1, b.param1),
            (a.param2, b.param2),
            (a.param3, b.param3),
            p4,
        ] {
            assert!(
                (p - q).abs() < 1e-3,
                "item {} param {p} came back as {q}",
                a.seq
            );
        }
        assert!(
            (a.x - b.x).abs() < 1e-6 && (a.y - b.y).abs() < 1e-6,
            "position of item {}",
            a.seq
        );
        // DO_LAND_START's altitude isn't used, and ArduPilot may not keep it.
        if a.command != DO_LAND_START {
            assert!((a.z - b.z).abs() < 0.01, "altitude of item {}", a.seq);
        }
    }
}

/// `p` relative to `o` in metres: (east, north).
fn local(o: (f64, f64), p: (f64, f64)) -> (f64, f64) {
    let r = 6_371_000.0_f64;
    let k = o.0.to_radians().cos();
    (
        (p.1 - o.1).to_radians() * r * k,
        (p.0 - o.0).to_radians() * r,
    )
}

fn seq_of(items: &[MissionItem], command: u16) -> u16 {
    items
        .iter()
        .position(|i| i.command == command)
        .unwrap_or_else(|| panic!("no command {command} in the fixture")) as u16
}

fn arm(gcs: &Gcs) {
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
}

fn recent(gcs: &Gcs) -> Vec<String> {
    gcs.status_messages()
        .iter()
        .rev()
        .take(8)
        .map(|m| format!("{m:?}"))
        .collect()
}

/// Difference between two headings, degrees 0..180.
fn hdg_diff(a: f64, b: f64) -> f64 {
    let d = (a - b).rem_euclid(360.0);
    d.min(360.0 - d)
}

#[test]
fn plane_flies_a_landing_pattern() {
    let Ok(bin) = std::env::var("ARDUPILOT_SITL_PLANE") else {
        eprintln!("ARDUPILOT_SITL_PLANE not set: skipping the plane landing test");
        return;
    };
    let defaults: Vec<String> = std::env::var("ARDUPILOT_DEFAULTS")
        .map(|d| vec![format!("{d}/plane.parm")])
        .unwrap_or_default();
    let _sitl = Sitl::start(Path::new(&bin), "plane", &defaults, PLANE_INSTANCE);
    let gcs = connect(PLANE_INSTANCE);
    assert_eq!(
        gcs.vehicle_kind().class,
        mavcraft_core::autopilot::VehicleClass::Plane
    );

    let m = fixture("plane");
    let start = seq_of(&m, DO_LAND_START);
    let loiter = seq_of(&m, LOITER_TO_ALT);
    let land = seq_of(&m, NAV_LAND);
    let (lp, ll) = (&m[loiter as usize], &m[land as usize]);
    let touchdown = (ll.x, ll.y);
    let approach_alt = lp.z as f64;
    round_trip(&gcs, &m);
    // ArduPlane won't arm with a DO_LAND_START while RTL_AUTOLAND is 0; the
    // card offers to set it.
    assert_eq!(gcs.set_param("RTL_AUTOLAND", 2.0).unwrap(), 2.0);

    // Where the final starts: the tangent point, from the loiter centre and radius.
    let c = local(touchdown, (lp.x, lp.y));
    let r = lp.param2.abs() as f64;
    let final_len = (c.0 * c.0 + c.1 * c.1 - r * r).sqrt();
    let slope = (approach_alt / final_len).atan().to_degrees();
    println!("pattern: final {final_len:.0} m, glide {slope:.1}°");

    gcs.start_mission().unwrap();
    arm(&gcs);
    // Out to the last waypoint before the landing, then the Land button.
    wait_until("the last waypoint", Duration::from_secs(240), || {
        gcs.telemetry().wp_current >= start - 1
    });
    gcs.land().unwrap();
    wait_until("the landing sequence", Duration::from_secs(10), || {
        let w = gcs.telemetry().wp_current;
        w > start && w <= land
    });
    assert_eq!(gcs.telemetry().mode, "AUTO", "Land keeps the plane in AUTO");

    // On the loiter, then the final: track how close the glide is to the plan.
    let mut worst_alt = 0.0_f64;
    let mut worst_track = 0.0_f64;
    let mut samples = 0;
    let mut touch: Option<(f64, f64, f64)> = None;
    let t = Instant::now();
    loop {
        assert!(
            t.elapsed() < Duration::from_secs(300),
            "never touched down; at item {}, {:?}",
            gcs.telemetry().wp_current,
            recent(&gcs)
        );
        let tel = gcs.telemetry();
        let p = local(touchdown, (tel.lat, tel.lon));
        // Southbound final: north of the touchdown point, distance out = p.1.
        if tel.wp_current == land && p.1 > 60.0 && p.1 < final_len - 60.0 {
            let planned = approach_alt * p.1 / final_len;
            worst_alt = worst_alt.max((tel.alt_rel as f64 - planned).abs());
            worst_track = worst_track.max(p.0.abs());
            samples += 1;
        }
        if tel.wp_current == land && tel.alt_rel < 1.0 && touch.is_none() {
            touch = Some((p.0, p.1, tel.heading as f64));
        }
        if touch.is_some() && !tel.armed {
            break;
        }
        sleep(Duration::from_millis(100));
    }
    let (east, north, hdg) = touch.unwrap();
    println!(
        "final: {samples} samples, worst {worst_alt:.1} m off the glide, {worst_track:.1} m off the track; \
         touchdown {east:.1} m E {north:.1} m N of the point, heading {hdg:.0}°"
    );
    assert!(samples > 20, "the final was too short to check ({samples})");
    assert!(worst_alt < 10.0, "{worst_alt:.1} m off the planned glide");
    assert!(
        worst_track < 25.0,
        "{worst_track:.1} m off the final's track"
    );
    assert!(
        east.abs() < 25.0,
        "touched down {east:.1} m off the centreline"
    );
    assert!(
        (-60.0..90.0).contains(&north),
        "touched down {north:.1} m along"
    );
    assert!(
        hdg_diff(hdg, 180.0) < 20.0,
        "touched down heading {hdg:.0}°"
    );
    gcs.disconnect();
}

#[test]
fn quadplane_returns_to_a_vtol_landing() {
    let Ok(bin) = std::env::var("ARDUPILOT_SITL_PLANE") else {
        eprintln!("ARDUPILOT_SITL_PLANE not set: skipping the QuadPlane landing test");
        return;
    };
    let defaults: Vec<String> = std::env::var("ARDUPILOT_DEFAULTS")
        .map(|d| vec![format!("{d}/quadplane.parm")])
        .unwrap_or_default();
    let _sitl = Sitl::start(Path::new(&bin), "quadplane", &defaults, QUADPLANE_INSTANCE);
    let gcs = connect(QUADPLANE_INSTANCE);
    assert_eq!(gcs.vehicle_kind().vtol, mavcraft_core::autopilot::Vtol::Yes);

    let m = fixture("quadplane");
    let start = seq_of(&m, DO_LAND_START);
    let land = seq_of(&m, VTOL_LAND);
    let touchdown = (m[land as usize].x, m[land as usize].y);
    round_trip(&gcs, &m);
    // The card's "Use it": Return flies the mission's landing.
    assert_eq!(gcs.set_param("RTL_AUTOLAND", 2.0).unwrap(), 2.0);

    gcs.start_mission().unwrap();
    arm(&gcs);
    wait_until("the last waypoint", Duration::from_secs(240), || {
        gcs.telemetry().wp_current >= start - 1
    });
    gcs.return_to_launch().unwrap();
    wait_until(
        "Return to jump to the landing",
        Duration::from_secs(10),
        || {
            let t = gcs.telemetry();
            t.mode == "AUTO" && t.wp_current > start && t.wp_current <= land
        },
    );

    let mut touch: Option<(f64, f64)> = None;
    let mut final_hdg: Vec<f64> = Vec::new();
    let t = Instant::now();
    loop {
        assert!(
            t.elapsed() < Duration::from_secs(300),
            "never landed; at item {} in {}, {:?}",
            gcs.telemetry().wp_current,
            gcs.telemetry().mode,
            recent(&gcs)
        );
        let tel = gcs.telemetry();
        let p = local(touchdown, (tel.lat, tel.lon));
        // Fixed-wing on the approach, still well east of the point: westbound.
        if tel.wp_current == land && p.0 > 120.0 && tel.groundspeed > 12.0 {
            final_hdg.push(tel.heading as f64);
        }
        if tel.wp_current == land && tel.alt_rel < 1.0 && touch.is_none() {
            touch = Some(p);
        }
        if touch.is_some() && !tel.armed {
            break;
        }
        sleep(Duration::from_millis(100));
    }
    let (east, north) = touch.unwrap();
    let off = (east * east + north * north).sqrt();
    println!(
        "VTOL landing {off:.1} m from the point; {} approach samples",
        final_hdg.len()
    );
    assert!(off < 8.0, "landed {off:.1} m from the point");
    assert!(
        !final_hdg.is_empty() && final_hdg.iter().all(|h| hdg_diff(*h, 270.0) < 30.0),
        "approach headings {final_hdg:?}"
    );
    gcs.disconnect();
}
