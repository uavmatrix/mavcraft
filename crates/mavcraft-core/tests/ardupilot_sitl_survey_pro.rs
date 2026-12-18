//! The Plan view's pro survey options flown in ArduCopter SITL.
//!
//! The missions come from `app/src/lib/surveyPro.fixture.json`, which the UI's
//! survey generator writes and its Vitest test keeps up to date:
//!   - `holes`: a grid with a no-fly zone in the middle. The copter flies the
//!     whole mission from its own takeoff to the return, and never comes
//!     within half the margin of the zone (the margin is the plan's buffer;
//!     half of it allows for the copter's overshoot in turns).
//!   - `follow`: terrain following from elevation data over a made-up ridge.
//!     The heights are plain relative altitudes, so any autopilot flies them;
//!     the copter's height along each leg must stay near the planned line.
//!   - `split`: one survey cut into flights per battery. Both flights are
//!     accepted as sent, and the second one is flown: it takes off from home,
//!     flies to where the first one stopped, surveys and comes back.
//!
//! Runs with `ARDUPILOT_SITL` (+ `ARDUPILOT_PARAMS`). Without them, it skips.

use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread::sleep;
use std::time::{Duration, Instant};

use mavcraft_core::mission::MissionItem;
use mavcraft_core::{CoreEvent, Gcs, LinkConfig};

// Instance 12 (TCP 5880): clear of the other SITL tests.
const INSTANCE: u16 = 12;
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

fn fixture() -> serde_json::Value {
    let path = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../app/src/lib/surveyPro.fixture.json"
    );
    serde_json::from_str(&std::fs::read_to_string(path).expect("read fixture")).unwrap()
}

fn items(v: &serde_json::Value) -> Vec<MissionItem> {
    serde_json::from_value(v.clone()).unwrap()
}

/// Metres east and north of home.
fn xy(lat: f64, lon: f64) -> (f64, f64) {
    const R: f64 = 6_371_000.0;
    let k = HOME.0.to_radians().cos();
    (
        (lon - HOME.1).to_radians() * R * k,
        (lat - HOME.0).to_radians() * R,
    )
}

fn inside(p: (f64, f64), poly: &[(f64, f64)]) -> bool {
    let mut c = false;
    let mut j = poly.len() - 1;
    for i in 0..poly.len() {
        let (a, b) = (poly[i], poly[j]);
        if (a.1 > p.1) != (b.1 > p.1) && p.0 < (b.0 - a.0) * (p.1 - a.1) / (b.1 - a.1) + a.0 {
            c = !c;
        }
        j = i;
    }
    c
}

fn seg_dist(p: (f64, f64), a: (f64, f64), b: (f64, f64)) -> f64 {
    let (dx, dy) = (b.0 - a.0, b.1 - a.1);
    let l2 = dx * dx + dy * dy;
    let t = if l2 == 0.0 {
        0.0
    } else {
        (((p.0 - a.0) * dx + (p.1 - a.1) * dy) / l2).clamp(0.0, 1.0)
    };
    ((p.0 - a.0 - t * dx).powi(2) + (p.1 - a.1 - t * dy).powi(2)).sqrt()
}

/// Distance from `p` to the zone (0 inside it).
fn zone_dist(p: (f64, f64), poly: &[(f64, f64)]) -> f64 {
    if inside(p, poly) {
        return 0.0;
    }
    (0..poly.len())
        .map(|i| seg_dist(p, poly[i], poly[(i + 1) % poly.len()]))
        .fold(f64::INFINITY, f64::min)
}

struct Sitl {
    child: Child,
    dir: PathBuf,
}

impl Sitl {
    fn start(bin: &Path) -> Sitl {
        let dir =
            std::env::temp_dir().join(format!("mavcraft-sitl-survey-pro-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let mut c = Command::new(bin);
        c.current_dir(&dir)
            .args(["--model", "+", "--speedup", "1", "-w"])
            .arg(format!("-I{INSTANCE}"))
            .args(["--home", "-35.363261,149.165230,584,353"])
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        if let Ok(p) = std::env::var("ARDUPILOT_PARAMS") {
            if Path::new(&p).exists() {
                c.args(["--defaults", &p]);
            }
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

fn connect() -> Gcs {
    let loaded = Arc::new(Mutex::new(false));
    let l = loaded.clone();
    let gcs = Gcs::new(Arc::new(move |e| {
        if matches!(e, CoreEvent::ParamsLoaded { .. }) {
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
        assert!(
            (a.x - b.x).abs() < 1e-6 && (a.y - b.y).abs() < 1e-6,
            "position of item {}",
            a.seq
        );
        assert!((a.z - b.z).abs() < 0.01, "altitude of item {}", a.seq);
    }
}

/// One sample of the flight: where, how high above home, and the mission row.
struct Sample {
    x: f64,
    y: f64,
    alt: f64,
    wp: u16,
}

/// Arm, start the mission from the ground (its own takeoff), and record the
/// flight until the copter has landed and disarmed after the closing RTL.
fn fly(gcs: &Gcs, mission: &[MissionItem], limit: Duration) -> Vec<Sample> {
    round_trip(gcs, mission);
    gcs.set_mode("GUIDED").unwrap();
    let t0 = Instant::now();
    while gcs.arm_and_start_mission().is_err() {
        assert!(
            t0.elapsed() < Duration::from_secs(120),
            "mission never started: {:?}",
            gcs.status_messages()
                .iter()
                .rev()
                .take(5)
                .collect::<Vec<_>>()
        );
        sleep(Duration::from_secs(2));
    }
    wait_until("airborne", Duration::from_secs(30), || {
        gcs.telemetry().alt_rel > 2.0
    });
    let mut out = Vec::new();
    let t = Instant::now();
    loop {
        let tel = gcs.telemetry();
        let (x, y) = xy(tel.lat, tel.lon);
        out.push(Sample {
            x,
            y,
            alt: f64::from(tel.alt_rel),
            wp: tel.wp_current,
        });
        if !tel.armed {
            break;
        }
        assert!(
            t.elapsed() < limit,
            "flight not over after {limit:?} (at item {})",
            tel.wp_current
        );
        sleep(Duration::from_millis(200));
    }
    out
}

#[test]
fn copter_flies_pro_surveys() {
    let Ok(bin) = std::env::var("ARDUPILOT_SITL") else {
        eprintln!("ARDUPILOT_SITL not set: skipping the pro survey test");
        return;
    };
    let fx = fixture();
    let _sitl = Sitl::start(Path::new(&bin));
    let gcs = connect();

    // ---- A grid around a no-fly zone.
    let m = items(&fx["holes"]["mission"]);
    let zone: Vec<(f64, f64)> = fx["holes"]["hole"]
        .as_array()
        .unwrap()
        .iter()
        .map(|p| xy(p[0].as_f64().unwrap(), p[1].as_f64().unwrap()))
        .collect();
    let margin = fx["holes"]["margin"].as_f64().unwrap();
    let flight = fly(&gcs, &m, Duration::from_secs(420));
    let last = (m.len() - 1) as u16;
    assert!(
        flight.iter().any(|s| s.wp >= last),
        "mission ran to its RTL"
    );
    let closest = flight
        .iter()
        .filter(|s| s.alt > 5.0)
        .map(|s| zone_dist((s.x, s.y), &zone))
        .fold(f64::INFINITY, f64::min);
    println!("no-fly zone: closest approach {closest:.1} m (margin {margin} m)");
    assert!(
        closest > margin / 2.0,
        "flew {closest:.1} m from the no-fly zone"
    );
    // It did survey beside the zone: some samples within twice the margin.
    assert!(
        closest < margin * 2.5,
        "never came near the zone ({closest:.1} m): lanes stop short too early"
    );

    // ---- Terrain following: heights along each leg follow the planned line.
    let m = items(&fx["follow"]["mission"]);
    let flight = fly(&gcs, &m, Duration::from_secs(420));
    let wps: Vec<&MissionItem> = m.iter().filter(|i| i.seq > 0 && i.command == 16).collect();
    let max_z = wps.iter().map(|i| i.z).fold(f32::MIN, f32::max);
    let min_z = wps.iter().map(|i| i.z).fold(f32::MAX, f32::min);
    assert!(
        max_z - min_z > 15.0,
        "planned heights follow the ridge ({min_z}..{max_z})"
    );
    let mut worst = 0.0f64;
    let mut checked = 0;
    for s in flight.iter() {
        // Mid-leg only: between two survey waypoints, away from the corners.
        let Some(i) = wps.iter().position(|w| w.seq == s.wp) else {
            continue;
        };
        if i == 0 {
            continue;
        }
        let (a, b) = (wps[i - 1], wps[i]);
        let (pa, pb) = (xy(a.x, a.y), xy(b.x, b.y));
        let len = ((pb.0 - pa.0).powi(2) + (pb.1 - pa.1).powi(2)).sqrt();
        if len < 15.0 {
            continue;
        }
        let t = ((s.x - pa.0) * (pb.0 - pa.0) + (s.y - pa.1) * (pb.1 - pa.1)) / (len * len);
        if !(0.3..=0.7).contains(&t) {
            continue;
        }
        let want = f64::from(a.z) + t * f64::from(b.z - a.z);
        worst = worst.max((s.alt - want).abs());
        checked += 1;
    }
    println!("terrain following: {checked} mid-leg samples, worst height error {worst:.1} m (planned {min_z:.1}..{max_z:.1} m)");
    assert!(checked > 20, "too few mid-leg samples ({checked})");
    assert!(worst < 4.0, "height off the planned line by {worst:.1} m");

    // ---- Split by battery: both flights accepted, the second one flown from home.
    let flights: Vec<Vec<MissionItem>> = fx["split"]["flights"]
        .as_array()
        .unwrap()
        .iter()
        .map(items)
        .collect();
    round_trip(&gcs, &flights[0]);
    let start = &fx["split"]["starts"][1];
    let start = xy(start[0].as_f64().unwrap(), start[1].as_f64().unwrap());
    let flight = fly(&gcs, &flights[1], Duration::from_secs(420));
    let near = flight
        .iter()
        .map(|s| ((s.x - start.0).powi(2) + (s.y - start.1).powi(2)).sqrt())
        .fold(f64::INFINITY, f64::min);
    let end = flight.last().unwrap();
    let home_d = (end.x.powi(2) + end.y.powi(2)).sqrt();
    println!("flight 2: came within {near:.1} m of where flight 1 stopped, landed {home_d:.1} m from home");
    assert!(near < 5.0, "flight 2 never reached its start ({near:.1} m)");
    assert!(home_d < 10.0, "flight 2 landed {home_d:.1} m from home");
    gcs.disconnect();
}
