//! End-to-end test against real ArduCopter SITL (not the built-in simulator).
//!
//! Runs only when `ARDUPILOT_SITL` points at an `arducopter` SITL binary;
//! otherwise it skips, so a plain `cargo test` stays fast and offline.
//! `ARDUPILOT_PARAMS` can point at the default parameter file (copter.parm).
//! CI sets both in `.github/workflows/sitl.yml`.

use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread::sleep;
use std::time::{Duration, Instant};

use mavcraft_core::autopilot::VehicleClass;
use mavcraft_core::mission::{cmd, MissionItem, MissionType, FRAME_GLOBAL};
use mavcraft_core::{CoreEvent, Error, Gcs, LinkConfig};

#[path = "support/sane.rs"]
mod sane;

const PORT: u16 = 5760;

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
}

impl Sitl {
    /// Start ArduCopter SITL. `wipe` starts from the default parameters.
    fn start(bin: &PathBuf, dir: &PathBuf, wipe: bool) -> Sitl {
        let mut c = Command::new(bin);
        c.current_dir(dir)
            .args(["--model", "+", "--speedup", "1", "-I0"])
            .args(["--home", "-35.363261,149.165230,584,353"])
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        if let Ok(p) = std::env::var("ARDUPILOT_PARAMS") {
            c.args(["--defaults", &p]);
        }
        if wipe {
            c.arg("-w");
        }
        Sitl {
            child: c.spawn().expect("start arducopter SITL"),
        }
    }
}

impl Drop for Sitl {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

/// Set a mode by name and return the custom_mode number the vehicle then reports.
fn mode_number(gcs: &Gcs, name: &str) -> u32 {
    gcs.set_mode(name)
        .unwrap_or_else(|e| panic!("set {name}: {e}"));
    let t = gcs.telemetry();
    assert_eq!(t.mode, name);
    t.custom_mode
}

fn has_event(events: &Mutex<Vec<CoreEvent>>, f: impl Fn(&CoreEvent) -> bool) -> bool {
    events.lock().unwrap().iter().any(f)
}

#[test]
fn ardupilot_copter_sitl() {
    let Ok(bin) = std::env::var("ARDUPILOT_SITL") else {
        eprintln!("ARDUPILOT_SITL not set: skipping the ArduPilot SITL test");
        return;
    };
    let bin = PathBuf::from(bin);
    let dir = std::env::temp_dir().join(format!("mavcraft-sitl-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let mut sitl = Some(Sitl::start(&bin, &dir, true));

    let events = Arc::new(Mutex::new(Vec::new()));
    let ev = events.clone();
    let gcs = Gcs::new(Arc::new(move |e| ev.lock().unwrap().push(e)));
    let tcp = LinkConfig::Tcp {
        host: "127.0.0.1".into(),
        port: PORT,
    };
    // SITL listens on 5760 once it has started.
    wait_until("TCP connect", Duration::from_secs(30), || {
        gcs.connect(&tcp).is_ok()
    });
    wait_until("vehicle", Duration::from_secs(20), || gcs.target().0 == 1);
    assert_eq!(
        gcs.telemetry().firmware,
        Some(mavcraft_core::autopilot::Firmware::ArduPilot)
    );

    // Parameters: the full set, and a write that the autopilot confirms.
    wait_until("params", Duration::from_secs(60), || {
        has_event(&events, |e| matches!(e, CoreEvent::ParamsLoaded { .. }))
    });
    let n = gcs.params().len();
    assert!(n > 800, "only {n} parameters");
    assert_eq!(gcs.set_param("RTL_ALT", 2500.0).unwrap(), 2500.0);
    assert_eq!(gcs.param("RTL_ALT"), Some(2500.0));
    // Copter 4.7 renamed many parameters (RTL_ALT in cm is RTL_ALT_M in m):
    // either name works on either release, in that name's unit.
    let renamed = gcs.params().iter().any(|p| p.name == "RTL_ALT_M");
    println!(
        "parameter names: ArduPilot {}",
        if renamed { "4.7" } else { "4.6" }
    );
    assert_eq!(gcs.param("RTL_ALT_M"), Some(25.0));
    assert_eq!(gcs.param("SYSID_THISMAV"), gcs.param("MAV_SYSID"));
    assert!(gcs.param("SYSID_THISMAV").is_some());
    assert_eq!(
        gcs.param("ARMING_CHECK").is_some(),
        gcs.param("ARMING_SKIPCHK").is_some()
    );
    assert_eq!(gcs.set_param("WPNAV_SPEED", 750.0).unwrap(), 750.0);
    assert_eq!(gcs.param("WP_SPD"), Some(7.5));

    // Mission round trip.
    wait_until("home and position", Duration::from_secs(60), || {
        let t = gcs.telemetry();
        t.has_home && t.has_position
    });
    let t = gcs.telemetry();
    let mut items = vec![
        MissionItem {
            frame: FRAME_GLOBAL,
            ..MissionItem::waypoint(0, t.home_lat, t.home_lon, 0.0)
        },
        MissionItem {
            command: cmd::NAV_TAKEOFF,
            ..MissionItem::waypoint(1, 0.0, 0.0, 15.0)
        },
        MissionItem::waypoint(2, t.home_lat + 0.0003, t.home_lon, 15.0),
        MissionItem::waypoint(3, t.home_lat + 0.0003, t.home_lon + 0.0005, 20.0),
        MissionItem {
            command: cmd::NAV_RETURN_TO_LAUNCH,
            ..MissionItem::waypoint(4, 0.0, 0.0, 0.0)
        },
    ];
    mavcraft_core::mission::renumber(&mut items);
    gcs.mission_upload(&items).unwrap();
    let back = gcs.mission_download().unwrap();
    assert_eq!(back.len(), items.len());
    assert_eq!(back[1].command, cmd::NAV_TAKEOFF);
    assert!((back[3].y - items[3].y).abs() < 1e-6);

    // Geofence and rally points travel on their own lists and leave the
    // flight plan alone.
    let (fence, rally) = geo_lists(t.home_lat, t.home_lon);
    gcs.mission_upload_of(&fence, MissionType::Fence).unwrap();
    gcs.mission_upload_of(&rally, MissionType::Rally).unwrap();
    let f = gcs.mission_download_of(MissionType::Fence).unwrap();
    assert_eq!(f.len(), fence.len(), "{f:?}");
    assert_eq!(f[0].command, cmd::NAV_FENCE_CIRCLE_INCLUSION);
    assert!((f[0].param1 - 300.0).abs() < 0.5);
    assert_eq!(f[1].command, cmd::NAV_FENCE_POLYGON_VERTEX_EXCLUSION);
    assert_eq!(f[1].param1, 4.0);
    assert!((f[3].x - fence[3].x).abs() < 1e-6);
    let r = gcs.mission_download_of(MissionType::Rally).unwrap();
    assert_eq!(r.len(), rally.len(), "{r:?}");
    for (back, sent) in r.iter().zip(&rally) {
        assert_eq!(back.command, cmd::NAV_RALLY_POINT);
        assert_eq!(back.frame, sent.frame, "what the altitude is measured from");
        assert!((back.z - sent.z).abs() < 0.5);
    }
    assert_eq!(gcs.mission_download().unwrap().len(), items.len());
    // Cleared again before flying, so RTL goes home as the test expects.
    gcs.mission_clear_of(MissionType::Fence).unwrap();
    gcs.mission_clear_of(MissionType::Rally).unwrap();
    assert!(gcs
        .mission_download_of(MissionType::Fence)
        .unwrap()
        .is_empty());
    assert!(gcs
        .mission_download_of(MissionType::Rally)
        .unwrap()
        .is_empty());

    // What each generic button does on a copter, from the core's own table.
    let k = gcs.vehicle_kind();
    assert_eq!(k.class, VehicleClass::Copter);
    let c = k.commands();
    assert_eq!(c.rtl, Some("RTL"));
    assert!(c.takeoff.is_some());

    // Mode changes: the vehicle itself reports the number we meant.
    assert_eq!(mode_number(&gcs, "STABILIZE"), 0);
    assert_eq!(mode_number(&gcs, "ALT_HOLD"), 2);
    assert_eq!(mode_number(&gcs, "LOITER"), 5);
    assert_eq!(mode_number(&gcs, "BRAKE"), 17);
    // Other vehicles' modes are refused by name, never sent as a number,
    // and the mode doesn't change.
    assert!(matches!(gcs.set_mode("FBWA"), Err(Error::UnknownMode(_))));
    assert!(matches!(gcs.set_mode("HOLD"), Err(Error::UnknownMode(_))));
    assert_eq!(gcs.telemetry().mode, "BRAKE");

    // Arm in GUIDED once the EKF and GPS are ready (pre-arm checks pass).
    assert_eq!(mode_number(&gcs, "GUIDED"), 4);
    let t0 = Instant::now();
    loop {
        if gcs.arm(true, false).is_ok() {
            break;
        }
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
    wait_until("armed", Duration::from_secs(5), || gcs.telemetry().armed);
    // Never reboot an armed vehicle.
    assert!(matches!(gcs.reboot(), Err(Error::Armed)));
    // ArduPilot ignores log requests while armed: refused up front.
    assert!(matches!(gcs.log_list(), Err(Error::Armed)));

    gcs.takeoff(10.0).unwrap();
    wait_until("climb to 8 m", Duration::from_secs(40), || {
        gcs.telemetry().alt_rel > 8.0
    });
    // Fly the uploaded mission: Start mission is AUTO (3), and the vehicle
    // works through the items we sent (takeoff, then waypoint 2).
    gcs.start_mission().unwrap();
    assert_eq!(gcs.telemetry().mode, "AUTO");
    assert_eq!(gcs.telemetry().custom_mode, 3);
    wait_until(
        "mission reaches waypoint 3",
        Duration::from_secs(90),
        || {
            let t = gcs.telemetry();
            sane::check(&t);
            t.wp_current >= 3
        },
    );
    // Never reboot a vehicle flying a mission.
    assert!(matches!(gcs.reboot(), Err(Error::Armed)));

    // Return (RTL is 6 on a copter), then Land (9) on the way home.
    gcs.return_to_launch().unwrap();
    assert_eq!(gcs.telemetry().mode, "RTL");
    assert_eq!(gcs.telemetry().custom_mode, 6);
    gcs.land().unwrap();
    assert_eq!(gcs.telemetry().mode, "LAND");
    assert_eq!(gcs.telemetry().custom_mode, 9);
    wait_until("landed and disarmed", Duration::from_secs(120), || {
        let t = gcs.telemetry();
        sane::check(&t);
        !t.armed
    });

    download_flight_log(&gcs, &dir);

    // Clearing the mission leaves the vehicle with none.
    gcs.mission_clear().unwrap();
    assert!(gcs.mission_download().unwrap().is_empty());

    // Link recovery: SITL goes away and comes back; the link reopens on its
    // own and the vehicle and parameters are kept.
    let params = gcs.params().len();
    sitl.take();
    wait_until("reconnecting", Duration::from_secs(15), || {
        gcs.is_reconnecting()
    });
    sitl = Some(Sitl::start(&bin, &dir, false));
    wait_until("link restored", Duration::from_secs(60), || {
        has_event(&events, |e| matches!(e, CoreEvent::LinkRestored { .. }))
    });
    assert_eq!(gcs.params().len(), params);
    let seq = gcs.telemetry().seq;
    wait_until("telemetry again", Duration::from_secs(20), || {
        gcs.telemetry().seq > seq + 20
    });

    gcs.disconnect();
    drop(sitl);
    review_flight_log(&dir);
    let _ = std::fs::remove_dir_all(&dir);
}

/// The vehicle's log list and download (Logs › On the vehicle): the flight's
/// log comes over LOG_REQUEST_DATA byte for byte the same as the file SITL
/// wrote, with the progress reaching 100%.
fn download_flight_log(gcs: &Gcs, dir: &std::path::Path) {
    use mavcraft_core::logs::Method;
    use std::sync::atomic::AtomicBool;

    let logs = gcs.log_list().expect("log list");
    eprintln!("vehicle logs: {logs:?}");
    let last = logs.iter().max_by_key(|e| e.id).expect("the flight's log");
    assert!(last.size > 50_000, "{last:?}");
    let disk = std::fs::read(dir.join(format!("logs/{:08}.BIN", last.id)))
        .expect("SITL's own copy of the log");
    assert!(disk.len() >= last.size as usize);

    let get = |mavlink: bool| {
        let mut out = std::io::Cursor::new(Vec::new());
        let seen = Mutex::new(0u64);
        let progress = |got: u64, total: u64| {
            assert_eq!(total, last.size as u64);
            *seen.lock().unwrap() = got;
        };
        let t0 = Instant::now();
        let how = if mavlink {
            gcs.log_download_mavlink(last, &mut out, &progress, &AtomicBool::new(false))
                .map(|_| Method::Mavlink)
        } else {
            gcs.log_download(last, &mut out, &progress, &AtomicBool::new(false))
        }
        .expect("log download");
        eprintln!(
            "log {} ({} bytes) by {how:?} in {:?}",
            last.id,
            last.size,
            t0.elapsed()
        );
        assert_eq!(
            *seen.lock().unwrap(),
            last.size as u64,
            "progress ends at 100%"
        );
        (how, out.into_inner())
    };
    // The app's download: MAVFTP from /APM/LOGS on a board; SITL keeps its
    // logs elsewhere, so there it falls back to LOG_REQUEST_DATA.
    let (how, first) = get(false);
    eprintln!("Download used {how:?}");
    assert_eq!(first.len(), last.size as usize);
    assert!(first == disk[..first.len()], "the copy matches SITL's file");
    let (_, ml) = get(true);
    assert!(ml == first, "LOG_REQUEST_DATA copy matches");
}

/// The DataFlash log SITL wrote for this flight opens in Log review and reads
/// like the flight we flew. With `MAVCRAFT_PYMAVLINK` set, every message count and
/// a set of fields must also match pymavlink's reading of the same log
/// (scripts/review-crosscheck.py), so the parser is checked against an
/// independent reader on a real ArduPilot log on every PR.
fn review_flight_log(dir: &std::path::Path) {
    use mavcraft_core::review::analysis::{analyze, Status};
    use mavcraft_core::review::ReviewLog;

    let mut logs: Vec<PathBuf> = std::fs::read_dir(dir.join("logs"))
        .expect("SITL wrote a logs folder")
        .filter_map(|e| e.ok().map(|e| e.path()))
        .filter(|p| p.extension().is_some_and(|x| x.eq_ignore_ascii_case("bin")))
        .collect();
    // The flight is the biggest log (the restart for link recovery writes a short one).
    logs.sort_by_key(|p| std::fs::metadata(p).map(|m| m.len()).unwrap_or(0));
    let path = logs.pop().expect("SITL wrote a .BIN log");
    let log = ReviewLog::open(&path).expect("Log review opens the SITL log");
    let info = log.info();
    eprintln!(
        "review: {} {:?} {:.0}s, {} messages, modes {:?}",
        info.firmware,
        info.vehicle,
        info.duration_s,
        info.messages.len(),
        info.modes
            .iter()
            .map(|m| m.name.as_str())
            .collect::<Vec<_>>()
    );
    assert!(info.firmware.starts_with("ArduCopter"), "{}", info.firmware);
    assert_eq!(info.vehicle, VehicleClass::Copter);
    assert!(!info.armed.is_empty(), "armed in the log");
    for m in ["GUIDED", "AUTO", "RTL", "LAND"] {
        assert!(
            info.modes.iter().any(|x| x.name == m),
            "mode {m} in the log"
        );
    }
    assert!(info.start_utc_us.is_some(), "GPS time");
    let tr = log.track();
    assert!(tr.len() > 50);
    // Home is -35.363261, 149.165230; the flight stays within a few hundred metres.
    for i in 0..tr.len() {
        assert!((tr.lat[i] + 35.363261).abs() < 0.01 && (tr.lon[i] - 149.16523).abs() < 0.01);
    }
    assert!(info.stats.max_alt_m > 5.0, "{:?}", info.stats);
    let att = log.col("ATT", "Roll").expect("ATT.Roll");
    assert!(att.t.len() > 100);
    let s = log
        .series("ATT", "Roll", 0.0, info.duration_s, 500)
        .unwrap();
    assert!(s.t.len() <= 502 && s.raw == att.t.len());
    let report = analyze(&log);
    for c in &report.checks {
        eprintln!("  {:>10} {:?} {} {:?}", c.id, c.status, c.reason, c.values);
    }
    // A simulated copter has no vibration, compass or GPS trouble.
    for id in [
        "vibration",
        "gps",
        "ekf",
        "compass",
        "battery",
        "motors",
        "errors",
    ] {
        let c = report.checks.iter().find(|c| c.id == id).unwrap();
        assert!(matches!(c.status, Status::Pass), "{id}: {c:?}");
    }

    // The middle third cut out is a log of its own: same firmware and
    // parameters, armed from its first moment, and the same samples.
    let (a, b) = (info.duration_s / 3.0, info.duration_s * 2.0 / 3.0);
    let whole = std::fs::read(&path).unwrap();
    let cut = mavcraft_core::logging::cut::cut_log(whole, a, b).expect("cut the SITL log");
    let part_path = dir.join("part.bin");
    std::fs::write(&part_path, &cut.bytes).unwrap();
    let part = ReviewLog::open(&part_path).expect("Log review opens the part");
    let pinfo = part.info();
    eprintln!(
        "cut: {:.0}s of {:.0}s, {} bytes, {} kept, {} carried",
        pinfo.duration_s,
        info.duration_s,
        cut.bytes.len(),
        cut.kept,
        cut.carried
    );
    assert_eq!(pinfo.firmware, info.firmware);
    assert_eq!(pinfo.params, info.params);
    assert!(
        (pinfo.duration_s - (b - a)).abs() < 2.0,
        "{}",
        pinfo.duration_s
    );
    if info.armed.iter().any(|r| r[0] < a && r[1] > a + 1.0) {
        assert!(
            pinfo.armed.first().is_some_and(|r| r[0] < 1.0),
            "armed from the start: {:?}",
            pinfo.armed
        );
    }
    let n = att.t.iter().filter(|t| (a..=b).contains(*t)).count();
    let got = part
        .col("ATT", "Roll")
        .expect("ATT.Roll in the part")
        .t
        .len();
    assert!(got.abs_diff(n) <= 2, "ATT samples: {got} of {n}");
    // Every change is of a parameter the log has, inside the flight.
    for c in log.param_changes() {
        eprintln!("  changed {} {} -> {} at {:.1}s", c.name, c.from, c.to, c.t);
        assert!(log.params().iter().any(|(n, _)| n == &c.name), "{}", c.name);
        assert!(
            (0.0..=info.duration_s).contains(&c.t),
            "{} at {}",
            c.name,
            c.t
        );
    }
    let err = log
        .formula("ATT.DesRoll - ATT.Roll")
        .expect("a formula on the SITL log");
    assert_eq!(err.t.len(), att.t.len());

    if std::env::var("MAVCRAFT_PYMAVLINK").is_err() {
        eprintln!("MAVCRAFT_PYMAVLINK not set: skipping the pymavlink cross-check");
        return;
    }
    let script =
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../scripts/review-crosscheck.py");
    let out = Command::new("python3")
        .arg(script)
        .arg(&path)
        .output()
        .expect("run python3");
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    let py: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap();
    let mut compared = 0;
    for (name, n) in py["counts"].as_object().unwrap() {
        let ours: usize = info
            .messages
            .iter()
            .filter(|m| &m.name == name)
            .map(|m| m.count)
            .sum();
        // Only messages Log review lists (with a time and a number to graph).
        if ours == 0 {
            continue;
        }
        assert_eq!(ours as u64, n.as_u64().unwrap(), "{name} count");
        compared += 1;
    }
    assert!(compared > 20, "compared {compared} message types");
    for (k, v) in py["fields"].as_object().unwrap() {
        let (name, field) = k.split_once('.').unwrap();
        let c = log.col(name, field).unwrap_or_else(|| panic!("{k}"));
        let n = v["n"].as_u64().unwrap() as usize;
        assert_eq!(c.v.len(), n, "{k} samples");
        let sum: f64 = c.v.iter().sum();
        let want = v["sum"].as_f64().unwrap();
        assert!(
            (sum - want).abs() <= 1e-6 * want.abs().max(1.0),
            "{k} sum {sum} vs {want}"
        );
        let close = |a: f64, b: f64| (a - b).abs() <= 1e-6 * b.abs().max(1.0);
        assert!(close(c.v[0], v["first"].as_f64().unwrap()), "{k} first");
        assert!(
            close(*c.v.last().unwrap(), v["last"].as_f64().unwrap()),
            "{k} last"
        );
    }
    eprintln!(
        "review: matches pymavlink on {compared} message types and {} fields",
        py["fields"].as_object().unwrap().len()
    );
}

/// A keep-in circle round home, a keep-out square 150 m north, and rally
/// points measured from home, sea level and the ground.
fn geo_lists(lat: f64, lon: f64) -> (Vec<MissionItem>, Vec<MissionItem>) {
    let item = |command: u16, frame: u8, p1: f32, x: f64, y: f64, z: f32| MissionItem {
        command,
        frame,
        param1: p1,
        param4: 0.0,
        ..MissionItem::waypoint(0, x, y, z)
    };
    let d = 0.0005;
    let n = lat + 0.00135;
    let mut fence = vec![item(
        cmd::NAV_FENCE_CIRCLE_INCLUSION,
        FRAME_GLOBAL,
        300.0,
        lat,
        lon,
        0.0,
    )];
    for (a, b) in [
        (n, lon - d),
        (n, lon + d),
        (n + d, lon + d),
        (n + d, lon - d),
    ] {
        fence.push(item(
            cmd::NAV_FENCE_POLYGON_VERTEX_EXCLUSION,
            FRAME_GLOBAL,
            4.0,
            a,
            b,
            0.0,
        ));
    }
    mavcraft_core::mission::renumber(&mut fence);
    let mut rally: Vec<_> = [(3, 25.0), (FRAME_GLOBAL, 620.0), (10, 35.0)]
        .into_iter()
        .zip(1..)
        .map(|((frame, alt), i)| {
            let lat = lat - 0.0005 * f64::from(i);
            item(cmd::NAV_RALLY_POINT, frame, 0.0, lat, lon, alt)
        })
        .collect();
    mavcraft_core::mission::renumber(&mut rally);
    (fence, rally)
}
