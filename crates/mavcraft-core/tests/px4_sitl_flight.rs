//! Flying PX4 with MavCraft, against real PX4 SITL with the SIH simulator
//! (no Gazebo), checked on what the vehicle reports:
//! - quadcopter: parameters (full set, a confirmed write), the mode table,
//!   mission, geofence and rally round trips, arm in Hold, Takeoff, Change
//!   altitude, Start mission, Pause (Hold) and Continue (back to Mission),
//!   Orbit, Return to a landing at home, and the flight's .ulg log listed
//!   and downloaded over MAVLink;
//! - fixed-wing plane: a mission with a takeoff flown from the ground, Pause
//!   (Hold loiter) and Continue, then Return towards home;
//! - standard VTOL: Takeoff (hovering), Orbit while hovering, to forward
//!   flight, Orbit as a plane, back to hover, Land where it is, disarmed.
//!
//! Each test starts its own PX4, all on UDP 14550, so they run one at a
//! time (`--test-threads 1`). Runs only when `PX4_SITL` points at a PX4 SITL
//! build directory (with `bin/px4` and `etc/`); otherwise each test skips.

use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::sleep;
use std::time::{Duration, Instant};

use mavcraft_core::autopilot::{self, Firmware, VehicleClass};
use mavcraft_core::fleet::{FleetAction, FleetStep, FleetVehicle};
use mavcraft_core::mission::{cmd, MissionItem, MissionType, FRAME_GLOBAL, FRAME_MISSION};
use mavcraft_core::{geo, CoreEvent, Error, Gcs, LinkConfig};

#[path = "support/sane.rs"]
mod sane;

fn wait_until(what: &str, timeout: Duration, mut f: impl FnMut() -> bool) {
    let t = Instant::now();
    while t.elapsed() < timeout {
        if f() {
            return;
        }
        sleep(Duration::from_millis(250));
    }
    panic!("timed out after {timeout:?} waiting for {what}");
}

struct Px4 {
    child: Child,
    dir: PathBuf,
}

impl Px4 {
    /// Start PX4 SITL with one of the SIH airframes, or `None` when
    /// `PX4_SITL` isn't set.
    fn start(airframe: &str, model: &str) -> Option<Px4> {
        let Ok(build) = std::env::var("PX4_SITL") else {
            eprintln!("PX4_SITL not set: skipping");
            return None;
        };
        let build = PathBuf::from(build);
        let dir = std::env::temp_dir().join(format!(
            "mavcraft-px4-flight-{model}-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let child = Command::new(build.join("bin/px4"))
            .current_dir(&dir)
            .arg(build.join("etc"))
            .args(["-s", "etc/init.d-posix/rcS", "-w", dir.to_str().unwrap()])
            .env("PX4_SYS_AUTOSTART", airframe)
            .env("PX4_SIM_MODEL", model)
            .env("HEADLESS", "1")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("start PX4 SITL");
        Some(Px4 { child, dir })
    }
}

impl Drop for Px4 {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

struct Link {
    gcs: Gcs,
    events: Arc<Mutex<Vec<CoreEvent>>>,
    failed: Arc<Mutex<Vec<String>>>,
}

impl Link {
    /// Listen on UDP 14550 until the vehicle, its parameters and a position
    /// with home are there.
    fn open() -> Link {
        let events: Arc<Mutex<Vec<CoreEvent>>> = Default::default();
        let failed: Arc<Mutex<Vec<String>>> = Default::default();
        let (ev, fl) = (events.clone(), failed.clone());
        let gcs = Gcs::new(Arc::new(move |e| {
            if let CoreEvent::FleetJob(j) = &e {
                if matches!(j.step, FleetStep::Failed { .. }) {
                    eprintln!("job {} #{}: {:?}", j.job, j.sysid, j.step);
                    fl.lock().unwrap().push(format!("{:?}", j.step));
                }
            }
            ev.lock().unwrap().push(e);
        }));
        gcs.pair_trusted(&[1]);
        // The previous test's link may still be letting go of the port.
        let udp = LinkConfig::Udp {
            bind: "0.0.0.0".into(),
            port: 14550,
        };
        wait_until("listen on udp 14550", Duration::from_secs(20), || {
            gcs.connect(&udp).is_ok()
        });
        // Built first, so a failed wait below still frees the port for
        // the next test.
        let l = Link {
            gcs,
            events,
            failed,
        };
        let gcs = &l.gcs;
        wait_until("vehicle", Duration::from_secs(60), || {
            gcs.target().0 == 1 && gcs.telemetry().firmware.is_some()
        });
        assert_eq!(gcs.telemetry().firmware, Some(Firmware::Px4));
        wait_until("parameters", Duration::from_secs(90), || {
            l.events
                .lock()
                .unwrap()
                .iter()
                .any(|e| matches!(e, CoreEvent::ParamsLoaded { .. }))
        });
        wait_until("position and home", Duration::from_secs(90), || {
            let t = l.gcs.telemetry();
            t.has_position && t.has_home
        });
        l
    }

    fn v(&self) -> FleetVehicle {
        self.gcs.fleet().into_iter().find(|v| v.sysid == 1).unwrap()
    }

    /// Run a fleet action (what the Fly view's buttons do) and wait for its
    /// job to finish; it must not fail.
    fn run(&self, a: FleetAction) {
        self.failed.lock().unwrap().clear();
        let what = format!("{a:?}");
        let job = self.gcs.fleet_run(a, vec![1]).unwrap();
        wait_until(&format!("{what} done"), Duration::from_secs(60), || {
            self.events.lock().unwrap().iter().any(|e| {
                matches!(e, CoreEvent::FleetJob(j) if j.job == job
                    && matches!(j.step, FleetStep::Done | FleetStep::Failed { .. }))
            })
        });
        let f = self.failed.lock().unwrap().clone();
        assert!(f.is_empty(), "{what} failed: {f:?}");
    }

    /// Arm (PX4 SIH has no RC, so in Hold), retrying while the estimator
    /// settles.
    fn arm(&self) {
        let t0 = Instant::now();
        loop {
            match self.gcs.arm(true, false) {
                Ok(()) => break,
                Err(e) => assert!(
                    t0.elapsed() < Duration::from_secs(120),
                    "never armed: {e} {:?}",
                    self.gcs
                        .status_messages()
                        .iter()
                        .rev()
                        .take(5)
                        .collect::<Vec<_>>()
                ),
            }
            sleep(Duration::from_secs(2));
        }
        wait_until("armed", Duration::from_secs(5), || {
            self.gcs.telemetry().armed
        });
    }

    fn mode_is(&self, mode: &str, secs: u64) {
        wait_until(&format!("mode {mode}"), Duration::from_secs(secs), || {
            self.gcs.telemetry().mode == mode
        });
    }
}

impl Drop for Link {
    fn drop(&mut self) {
        self.gcs.disconnect();
    }
}

fn from_home(v: &FleetVehicle) -> f64 {
    geo::distance(v.lat, v.lon, v.home_lat, v.home_lon)
}

#[test]
fn px4_quad_flies_a_mission() {
    let Some(_px4) = Px4::start("10040", "sihsim_quadx") else {
        return;
    };
    let l = Link::open();
    let gcs = &l.gcs;

    // What MavCraft makes of it: a PX4 multicopter with PX4's own modes.
    let k = gcs.vehicle_kind();
    assert_eq!(k.firmware, Firmware::Px4);
    assert_eq!(k.class, VehicleClass::Copter);
    let modes: Vec<_> = gcs.available_modes().iter().map(|m| m.name).collect();
    for m in ["HOLD", "MISSION", "RTL", "LAND", "TAKEOFF", "POSCTL"] {
        assert!(modes.contains(&m), "{m} missing from {modes:?}");
    }
    // Only DO_ORBIT starts it: asked for by mode, PX4 goes to Position.
    assert!(!modes.contains(&"ORBIT"), "{modes:?}");
    let c = k.commands();
    assert_eq!(c.rtl, Some("RTL"));
    // ArduPilot's names are refused, never sent as a number.
    assert!(matches!(gcs.set_mode("GUIDED"), Err(Error::UnknownMode(_))));

    // Parameters: the full set, and writes the autopilot confirms (floats
    // and an integer).
    let n = gcs.params().len();
    assert!(n > 500, "only {n} parameters");
    assert_eq!(gcs.set_param("MPC_XY_CRUISE", 6.0).unwrap(), 6.0);
    assert_eq!(gcs.param("MPC_XY_CRUISE"), Some(6.0));
    assert_eq!(gcs.set_param("RTL_RETURN_ALT", 25.0).unwrap(), 25.0);
    // COM_FLTMODE1 is an INT32 (an RC flight mode slot; SIH has no RC).
    assert_eq!(gcs.set_param("COM_FLTMODE1", 3.0).unwrap(), 3.0);
    assert_eq!(gcs.param("COM_FLTMODE1"), Some(3.0));
    assert_eq!(gcs.set_param("COM_FLTMODE1", -1.0).unwrap(), -1.0);
    assert!(matches!(
        gcs.set_param("NO_SUCH_PARAM", 1.0),
        Err(Error::UnknownParam(_))
    ));

    // Mission, geofence and rally round trips; each list keeps to itself.
    let t = gcs.telemetry();
    let (hl, ho) = (t.home_lat, t.home_lon);
    let (n_lat, n_lon) = geo::offset(hl, ho, 0.0, 80.0);
    let (ne_lat, ne_lon) = geo::offset(hl, ho, 60.0, 80.0);
    let mut items = vec![
        MissionItem {
            frame: FRAME_GLOBAL,
            ..MissionItem::waypoint(0, hl, ho, 0.0)
        },
        MissionItem {
            command: cmd::NAV_TAKEOFF,
            ..MissionItem::waypoint(1, hl, ho, 15.0)
        },
        MissionItem::waypoint(2, n_lat, n_lon, 15.0),
        MissionItem::waypoint(3, ne_lat, ne_lon, 20.0),
        // As the Plan view makes it: no position, frame MISSION.
        MissionItem {
            command: cmd::NAV_RETURN_TO_LAUNCH,
            frame: FRAME_MISSION,
            param4: 0.0,
            ..MissionItem::waypoint(4, 0.0, 0.0, 0.0)
        },
    ];
    mavcraft_core::mission::renumber(&mut items);
    gcs.mission_upload(&items).unwrap();
    let back = gcs.mission_download().unwrap();
    assert_eq!(back.len(), items.len(), "{back:?}");
    assert_eq!(back[1].command, cmd::NAV_TAKEOFF);
    assert!((back[3].x - items[3].x).abs() < 1e-6);
    assert!((back[3].y - items[3].y).abs() < 1e-6);
    assert!((back[3].z - 20.0).abs() < 0.1);

    let fence = vec![MissionItem {
        command: cmd::NAV_FENCE_CIRCLE_INCLUSION,
        frame: FRAME_GLOBAL,
        param1: 500.0,
        ..MissionItem::waypoint(0, hl, ho, 0.0)
    }];
    let rally = vec![MissionItem {
        command: cmd::NAV_RALLY_POINT,
        frame: FRAME_GLOBAL,
        ..MissionItem::waypoint(0, n_lat, n_lon, 25.0)
    }];
    gcs.mission_upload_of(&fence, MissionType::Fence).unwrap();
    gcs.mission_upload_of(&rally, MissionType::Rally).unwrap();
    let f = gcs.mission_download_of(MissionType::Fence).unwrap();
    assert_eq!(f.len(), 1, "{f:?}");
    assert_eq!(f[0].command, cmd::NAV_FENCE_CIRCLE_INCLUSION);
    assert!((f[0].param1 - 500.0).abs() < 0.5);
    let r = gcs.mission_download_of(MissionType::Rally).unwrap();
    assert_eq!(r.len(), 1, "{r:?}");
    assert_eq!(r[0].command, cmd::NAV_RALLY_POINT);
    assert_eq!(gcs.mission_download().unwrap().len(), items.len());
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

    // Takeoff while disarmed is refused instead of sitting in TAKEOFF.
    assert!(matches!(gcs.takeoff(10.0), Err(Error::NotArmed)));

    // Arm in Hold, take off.
    gcs.set_mode("HOLD").unwrap();
    l.arm();
    gcs.takeoff(10.0).unwrap();
    wait_until("climb to 8 m", Duration::from_secs(60), || {
        gcs.telemetry().alt_rel > 8.0
    });
    l.mode_is("HOLD", 30);

    // Change altitude: holds at the new height.
    l.run(FleetAction::ChangeAlt { alt: 20.0 });
    wait_until("climb to 19 m", Duration::from_secs(60), || {
        let t = gcs.telemetry();
        sane::check(&t);
        t.alt_rel > 19.0
    });

    // Start mission: MISSION, and it works through our items.
    gcs.start_mission().unwrap();
    assert_eq!(gcs.telemetry().mode, "MISSION");
    wait_until(
        "mission reaches waypoint 2",
        Duration::from_secs(90),
        || gcs.telemetry().wp_current >= 2,
    );

    // Pause stops it in Hold; Continue goes back to the mission.
    l.run(FleetAction::Pause);
    l.mode_is("HOLD", 10);
    // Paused at speed, PX4 stops up to 7 m further on and flies back for
    // several seconds to where it was paused.
    sleep(Duration::from_secs(8));
    let held = l.v();
    sleep(Duration::from_secs(3));
    let still = l.v();
    assert!(
        geo::distance(held.lat, held.lon, still.lat, still.lon) < 3.0,
        "paused in place"
    );
    l.run(FleetAction::Continue);
    l.mode_is("MISSION", 10);
    wait_until(
        "mission reaches waypoint 3",
        Duration::from_secs(90),
        || gcs.telemetry().wp_current >= 3,
    );

    // Orbit a point 40 m east of home at 20 m radius.
    let (c_lat, c_lon) = geo::offset(hl, ho, 90.0, 40.0);
    l.run(FleetAction::Orbit {
        lat: c_lat,
        lon: c_lon,
        radius: 20.0,
        clockwise: true,
        speed: 3.0,
        alt: None,
        adjust: false,
    });
    l.mode_is("ORBIT", 10);
    wait_until("on the circle", Duration::from_secs(90), || {
        let v = l.v();
        (geo::distance(v.lat, v.lon, c_lat, c_lon) - 20.0).abs() < 4.0
    });
    let start = l.v();
    sleep(Duration::from_secs(8));
    let later = l.v();
    assert!(
        geo::distance(start.lat, start.lon, later.lat, later.lon) > 5.0,
        "moving round the circle"
    );
    let r = geo::distance(later.lat, later.lon, c_lat, c_lon);
    assert!((r - 20.0).abs() < 5.0, "radius {r}");

    // Return: lands at home and disarms.
    gcs.return_to_launch().unwrap();
    assert_eq!(gcs.telemetry().mode, "RTL");
    wait_until("landed and disarmed", Duration::from_secs(180), || {
        let t = gcs.telemetry();
        sane::check(&t);
        !t.armed
    });
    let v = l.v();
    assert!(from_home(&v) < 5.0, "{} m from home", from_home(&v));

    // The flight's log, listed and read over MAVLink. SIH logs tens of MB a
    // minute, so the download stops after the first 256 kB (Cancel): enough
    // to see it is the vehicle's ULog file.
    let logs = gcs.log_list().expect("log list");
    let last = logs
        .iter()
        .max_by_key(|e| e.id)
        .expect("a log of the flight");
    assert!(last.size > 100_000, "{last:?}");
    let mut out = std::io::Cursor::new(Vec::new());
    let cancel = AtomicBool::new(false);
    let t0 = Instant::now();
    let r = gcs.log_download(
        last,
        &mut out,
        &|got, total| {
            assert_eq!(total, last.size as u64);
            if got >= 256 * 1024 {
                cancel.store(true, Ordering::Relaxed);
            }
        },
        &cancel,
    );
    assert!(
        matches!(&r, Err(Error::Rejected(why)) if why == "cancelled"),
        "{r:?}"
    );
    let data = out.into_inner();
    eprintln!(
        "read {} of {} bytes of log {} in {:?}",
        data.len(),
        last.size,
        last.id,
        t0.elapsed()
    );
    assert!(data.len() >= 256 * 1024);
    assert_eq!(&data[..7], b"ULog\x01\x12\x35", "a ULog file");
}

#[test]
fn px4_plane_flies_a_mission() {
    let Some(_px4) = Px4::start("10041", "sihsim_airplane") else {
        return;
    };
    let l = Link::open();
    let gcs = &l.gcs;
    let k = gcs.vehicle_kind();
    assert_eq!(k.firmware, Firmware::Px4);
    assert_eq!(k.class, VehicleClass::Plane);

    // PX4 fixed-wing wants a landing in every mission by default
    // (MIS_TKO_LAND_REQ); this one ends in Return instead.
    gcs.set_param("MIS_TKO_LAND_REQ", 0.0).unwrap();

    let t = gcs.telemetry();
    let (hl, ho) = (t.home_lat, t.home_lon);
    let (b_lat, b_lon) = geo::offset(hl, ho, 35.0, 700.0);
    let mut items = vec![
        MissionItem {
            frame: FRAME_GLOBAL,
            ..MissionItem::waypoint(0, hl, ho, 0.0)
        },
        MissionItem {
            command: cmd::NAV_TAKEOFF,
            param1: 15.0,
            // As the Plan view makes it: no place, so straight to the next.
            ..MissionItem::waypoint(1, 0.0, 0.0, 40.0)
        },
        MissionItem::waypoint(2, b_lat, b_lon, 50.0),
        MissionItem::waypoint(3, hl, ho, 50.0),
        // As the Plan view makes it: no position, frame MISSION.
        MissionItem {
            command: cmd::NAV_RETURN_TO_LAUNCH,
            frame: FRAME_MISSION,
            param4: 0.0,
            ..MissionItem::waypoint(4, 0.0, 0.0, 0.0)
        },
    ];
    mavcraft_core::mission::renumber(&mut items);
    gcs.mission_upload(&items).unwrap();
    assert_eq!(gcs.mission_download().unwrap().len(), items.len());

    // Arm in Hold and start the mission: it takes off from the ground.
    gcs.set_mode("HOLD").unwrap();
    l.arm();
    gcs.start_mission().unwrap();
    assert_eq!(gcs.telemetry().mode, "MISSION");
    wait_until("airborne above 25 m", Duration::from_secs(120), || {
        let t = gcs.telemetry();
        sane::check(&t);
        t.alt_rel > 25.0
    });
    let t = gcs.telemetry();
    let off = (geo::bearing(hl, ho, t.lat, t.lon) - 35.0 + 540.0).rem_euclid(360.0) - 180.0;
    assert!(off.abs() < 30.0, "took off {off:.0} deg beside the route");
    wait_until(
        "mission reaches waypoint 2",
        Duration::from_secs(180),
        || gcs.telemetry().wp_current >= 2,
    );

    // Pause: a plane can't stop, it loiters in Hold; Continue flies on.
    l.run(FleetAction::Pause);
    l.mode_is("HOLD", 10);
    sleep(Duration::from_secs(10));
    assert!(gcs.telemetry().alt_rel > 20.0, "still flying");
    l.run(FleetAction::Continue);
    l.mode_is("MISSION", 10);
    wait_until(
        "mission reaches waypoint 3",
        Duration::from_secs(180),
        || gcs.telemetry().wp_current >= 3,
    );

    // Return heads home.
    gcs.return_to_launch().unwrap();
    assert_eq!(gcs.telemetry().mode, "RTL");
    wait_until("back near home", Duration::from_secs(180), || {
        from_home(&l.v()) < 250.0
    });
}

/// A plan as the Plan view makes it, with a jump back to row 2: PX4 numbers
/// its items without home, so the jump must come out one lower there. No row
/// has a yaw, so the nose points along each leg.
#[test]
fn px4_quad_jumps_back_to_the_planned_row() {
    let Some(_px4) = Px4::start("10040", "sihsim_quadx") else {
        return;
    };
    let l = Link::open();
    let gcs = &l.gcs;
    let t = gcs.telemetry();
    let (hl, ho) = (t.home_lat, t.home_lon);
    let wp = |bearing: f64, m: f64| {
        let (lat, lon) = geo::offset(hl, ho, bearing, m);
        MissionItem {
            param4: 0.0,
            ..MissionItem::waypoint(0, lat, lon, 15.0)
        }
    };
    let mut items = vec![
        MissionItem {
            frame: FRAME_GLOBAL,
            ..wp(0.0, 0.0)
        },
        MissionItem {
            command: cmd::NAV_TAKEOFF,
            // As the Plan view makes it. PX4 would fly there after the climb.
            x: 0.0,
            y: 0.0,
            ..wp(0.0, 0.0)
        },
        wp(90.0, 50.0),
        wp(135.0, 71.0),
        MissionItem {
            command: cmd::DO_JUMP,
            frame: FRAME_MISSION,
            param1: 2.0,
            param2: 1.0,
            param4: 0.0,
            ..MissionItem::waypoint(0, 0.0, 0.0, 0.0)
        },
        MissionItem {
            command: cmd::NAV_RETURN_TO_LAUNCH,
            frame: FRAME_MISSION,
            param4: 0.0,
            ..MissionItem::waypoint(0, 0.0, 0.0, 0.0)
        },
    ];
    mavcraft_core::mission::renumber(&mut items);
    gcs.mission_upload(&items).unwrap();
    let back = gcs.mission_download().unwrap();
    assert_eq!(back[4].param1, 2.0);
    let off = geo::distance(back[1].x, back[1].y, hl, ho);
    assert!(off < 5.0, "takeoff {off} m from home");

    gcs.set_mode("HOLD").unwrap();
    l.arm();
    gcs.start_mission().unwrap();
    let mut rows: Vec<u16> = Vec::new();
    // Each row with the heading it was flown to with, taken before the last
    // metres: the nose points at the waypoint, not along the leg, so a small
    // step to the side turns it a lot close by.
    const CLOSE_M: f64 = 15.0;
    let mut reached: Vec<(u16, f64)> = Vec::new();
    let mut heading = 0.0;
    let t0 = Instant::now();
    while gcs.telemetry().mode != "RTL" && rows.last() != Some(&5) {
        let t = gcs.telemetry();
        let r = t.wp_current;
        let away = from_home(&l.v());
        assert!(away < 90.0, "flew {away:.0} m away on row {r}");
        if rows.last() != Some(&r) {
            reached.extend(rows.last().map(|&r| (r, heading)));
            rows.push(r);
        }
        let to = &items[usize::from(r).min(3)];
        if geo::distance(t.lat, t.lon, to.x, to.y) > CLOSE_M {
            heading = t.heading as f64;
        }
        assert!(t0.elapsed() < Duration::from_secs(240), "stuck at {rows:?}");
        sleep(Duration::from_millis(250));
    }
    let flown: Vec<u16> = rows.into_iter().filter(|r| matches!(r, 2 | 3)).collect();
    assert_eq!(flown, [2, 3, 2, 3]);
    reached.retain(|(r, _)| matches!(r, 2 | 3));
    // East, south, back north, south again.
    for ((r, h), leg) in reached.iter().zip([90.0, 180.0, 0.0, 180.0]) {
        let off = (h - leg + 540.0).rem_euclid(360.0) - 180.0;
        assert!(
            off.abs() < 15.0,
            "row {r} facing {h:.0}, leg {leg}: {reached:?}"
        );
    }
}

#[test]
fn px4_vtol_takes_off_and_lands() {
    let Some(_px4) = Px4::start("10043", "sihsim_standard_vtol") else {
        return;
    };
    let l = Link::open();
    let gcs = &l.gcs;
    let k = gcs.vehicle_kind();
    assert_eq!(k.firmware, Firmware::Px4);

    gcs.set_mode("HOLD").unwrap();
    l.arm();
    gcs.takeoff(15.0).unwrap();
    let t0 = Instant::now();
    loop {
        let t = gcs.telemetry();
        sane::check(&t);
        if t.alt_rel > 12.0 {
            break;
        }
        assert!(
            t0.elapsed() < Duration::from_secs(90),
            "never climbed to 12 m: {} armed={} alt {:.1}; {:?}",
            t.mode,
            t.armed,
            t.alt_rel,
            gcs.status_messages()
                .iter()
                .rev()
                .take(8)
                .collect::<Vec<_>>()
        );
        sleep(Duration::from_millis(250));
    }
    // Hovering where it took off.
    let v = l.v();
    assert!(from_home(&v) < 15.0, "{} m from home", from_home(&v));

    // Orbits like a multicopter while it hovers, like a plane in forward
    // flight, and changes between the two on command.
    l.run(FleetAction::ChangeAlt { alt: 45.0 });
    wait_until("at 45 m", Duration::from_secs(60), || l.v().alt_rel > 43.0);
    let (hl, ho) = (v.home_lat, v.home_lon);
    let orbit = |radius: f32| FleetAction::Orbit {
        lat: hl,
        lon: ho,
        radius,
        clockwise: true,
        speed: 0.0,
        alt: None,
        adjust: false,
    };
    let circles = |radius: f64, within: f64| {
        wait_until("on the circle", Duration::from_secs(90), || {
            (from_home(&l.v()) - radius).abs() < within
        });
        sleep(Duration::from_secs(8));
        let r = from_home(&l.v());
        assert!((r - radius).abs() < within, "radius {r}");
    };
    assert_eq!(l.v().vtol_state, autopilot::VTOL_HOVER);
    l.run(orbit(30.0));
    l.mode_is("ORBIT", 10);
    circles(30.0, 5.0);
    gcs.set_mode("HOLD").unwrap();
    l.run(FleetAction::VtolTransition { forward: true });
    assert_eq!(l.v().vtol_state, autopilot::VTOL_FORWARD);
    l.run(orbit(90.0));
    l.mode_is("HOLD", 10);
    circles(90.0, 15.0);
    l.run(FleetAction::VtolTransition { forward: false });
    assert_eq!(l.v().vtol_state, autopilot::VTOL_HOVER);
    wait_until("hovers at the centre", Duration::from_secs(90), || {
        from_home(&l.v()) < 5.0
    });

    gcs.land().unwrap();
    assert_eq!(gcs.telemetry().mode, "LAND");
    wait_until("landed and disarmed", Duration::from_secs(120), || {
        !gcs.telemetry().armed
    });
    let v = l.v();
    assert!(from_home(&v) < 15.0, "landed {} m from home", from_home(&v));
}

/// A plan with a VTOL takeoff as the Plan view makes it, without a place: PX4
/// turns towards the takeoff's place to go over to forward flight.
#[test]
fn px4_vtol_flies_a_planned_takeoff() {
    let Some(_px4) = Px4::start("10043", "sihsim_standard_vtol") else {
        return;
    };
    let l = Link::open();
    let gcs = &l.gcs;
    gcs.set_param("MIS_TKO_LAND_REQ", 0.0).unwrap();
    let t = gcs.telemetry();
    let (hl, ho) = (t.home_lat, t.home_lon);
    let (lat, lon) = geo::offset(hl, ho, 60.0, 500.0);
    let mut items = vec![
        MissionItem {
            frame: FRAME_GLOBAL,
            ..MissionItem::waypoint(0, hl, ho, 0.0)
        },
        MissionItem {
            command: cmd::NAV_VTOL_TAKEOFF,
            ..MissionItem::waypoint(0, 0.0, 0.0, 30.0)
        },
        MissionItem::waypoint(0, lat, lon, 40.0),
        MissionItem {
            command: cmd::NAV_RETURN_TO_LAUNCH,
            frame: FRAME_MISSION,
            ..MissionItem::waypoint(0, 0.0, 0.0, 0.0)
        },
    ];
    mavcraft_core::mission::renumber(&mut items);
    gcs.mission_upload(&items).unwrap();
    gcs.set_mode("HOLD").unwrap();
    l.arm();
    gcs.start_mission().unwrap();
    wait_until("250 m out", Duration::from_secs(120), || {
        sane::check(&gcs.telemetry());
        from_home(&l.v()) > 250.0
    });
    let t = gcs.telemetry();
    let off = (geo::bearing(hl, ho, t.lat, t.lon) - 60.0 + 540.0).rem_euclid(360.0) - 180.0;
    assert!(off.abs() < 20.0, "flew {off:.0} deg beside the route");
    wait_until("on the way back", Duration::from_secs(120), || {
        gcs.telemetry().mode == "RTL" || gcs.telemetry().wp_current >= 3
    });
    wait_until("back near home", Duration::from_secs(180), || {
        from_home(&l.v()) < 100.0
    });
}

/// A plan written after another was flown part of the way starts at its first
/// item. PX4 would go on at the number the old plan was at.
#[test]
fn px4_starts_a_new_plan_from_the_top() {
    let Some(_px4) = Px4::start("10040", "sihsim_quadx") else {
        return;
    };
    let l = Link::open();
    let gcs = &l.gcs;
    let t = gcs.telemetry();
    let plan = |n: u16, m: f64| -> Vec<MissionItem> {
        let mut items = vec![
            MissionItem {
                frame: FRAME_GLOBAL,
                ..MissionItem::waypoint(0, t.home_lat, t.home_lon, 0.0)
            },
            MissionItem {
                command: cmd::NAV_TAKEOFF,
                ..MissionItem::waypoint(0, 0.0, 0.0, 15.0)
            },
        ];
        items.extend((1..=n).map(|i| {
            let (lat, lon) = geo::offset(t.home_lat, t.home_lon, 90.0, m * f64::from(i));
            MissionItem::waypoint(0, lat, lon, 15.0)
        }));
        mavcraft_core::mission::renumber(&mut items);
        items
    };
    gcs.mission_upload(&plan(5, 30.0)).unwrap();
    gcs.mission_continue_at(4).unwrap();
    wait_until("at item 4", Duration::from_secs(10), || {
        gcs.telemetry().wp_current == 4
    });
    gcs.set_mode("HOLD").unwrap();
    gcs.mission_upload(&plan(6, 20.0)).unwrap();
    wait_until("back at item 1", Duration::from_secs(10), || {
        gcs.telemetry().wp_current == 1
    });
}

/// Follow me on PX4 with "Face me" on: beside the ground station, with the
/// nose at it. PX4 takes the heading of DO_REPOSITION in radians.
#[test]
fn px4_quad_follows_and_faces_the_ground_station() {
    use mavcraft_core::follow::{Placement, Settings, State};
    use mavcraft_core::ground::{DevicePosition, Source};
    let Some(_px4) = Px4::start("10040", "sihsim_quadx") else {
        return;
    };
    let l = Link::open();
    let gcs = &l.gcs;
    gcs.set_mode("HOLD").unwrap();
    l.arm();
    gcs.takeoff(15.0).unwrap();
    wait_until("climb to 13 m", Duration::from_secs(60), || {
        gcs.telemetry().alt_rel > 13.0
    });
    l.mode_is("HOLD", 30);

    let t = gcs.telemetry();
    let me = (t.home_lat, t.home_lon);
    gcs.ground_source(Some(Source::Device));
    let push = || {
        gcs.ground_push(DevicePosition {
            lat: me.0,
            lon: me.1,
            alt_msl: None,
            accuracy: Some(3.0),
            speed: Some(0.0),
            course: None,
        })
    };
    push();
    let settings = Settings {
        placement: Placement::Right,
        distance: 25.0,
        height: 15.0,
        ..Default::default()
    };
    gcs.follow_start(1, settings).unwrap();
    // How far the nose is off the ground station, once beside it.
    let off = |t: &mavcraft_core::state::Telemetry| {
        let to_me = geo::bearing(t.lat, t.lon, me.0, me.1);
        ((to_me - f64::from(t.heading) + 540.0).rem_euclid(360.0) - 180.0).abs()
    };
    let t0 = Instant::now();
    loop {
        push();
        sleep(Duration::from_millis(500));
        let t = gcs.telemetry();
        let away = geo::distance(t.lat, t.lon, me.0, me.1);
        if (away - 25.0).abs() < 3.0 && off(&t) < 10.0 {
            break;
        }
        let (state, h) = (gcs.follow_status().state, t.heading);
        assert!(
            t0.elapsed() < Duration::from_secs(45),
            "{away:.0} m away, heading {h:.0}, {:.0} deg off: {state:?}",
            off(&t)
        );
    }
    assert_eq!(gcs.follow_status().state, State::Following);
    gcs.follow_stop();
}
