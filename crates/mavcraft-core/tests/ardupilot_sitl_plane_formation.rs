//! Formation flight with four fixed-wing ArduPlanes on real ArduPilot SITL.
//!
//! Planes can't stop on a slot: in Guided they circle any point they reach.
//! So a plane wingman is sent a point ahead of its slot and its airspeed is
//! set to keep the slot. This flies a column with 50 m spacing:
//!   - all four take off (fleet Takeoff, TAKEOFF mode) and circle;
//!   - plane 1 leads, 2-4 join, and plane 1 alone gets Fly to (what the app
//!     sends when the whole group gets Fly to: the wingmen follow it);
//!   - a camera trigger to the whole group leaves every wingman in;
//!   - after the planes have formed up, every wingman stays within reach of
//!     its slot while the leader flies straight on, without circling;
//!   - Fly to sent to one wingman takes it out, and the reason names it.
//!
//! Runs with `ARDUPILOT_SITL_PLANE` (an `arduplane` binary). Without it, skips.

use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::Arc;
use std::thread::sleep;
use std::time::{Duration, Instant};

use mavcraft_core::fleet::FleetAction;
use mavcraft_core::formation::{Leave, Settings, Shape, State, WingState};
use mavcraft_core::{geo, Gcs, LinkConfig};

// Instances 60-63: clear of the other SITL tests.
const FIRST_INSTANCE: u16 = 60;
const PLANES: u8 = 4;
const GAP: f32 = 50.0;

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

struct Sitl {
    child: Child,
    dir: PathBuf,
}

impl Sitl {
    fn start(bin: &str, sysid: u8) -> Sitl {
        let dir = std::env::temp_dir().join(format!(
            "mavcraft-sitl-plane-formation-{sysid}-{}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let defaults = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../mavcraft-firmware/sitl-defaults/plane.parm"
        );
        let mut text = std::fs::read_to_string(defaults).unwrap_or_default();
        text.push_str(&format!("\nSYSID_THISMAV {sysid}\n"));
        let file = dir.join("defaults.parm");
        std::fs::write(&file, text).unwrap();
        // Four runways side by side, all pointing north.
        let lon = 149.165230 + 0.0004 * (sysid as f64 - 1.0);
        let child = Command::new(bin)
            .current_dir(&dir)
            .args(["--model", "plane", "--speedup", "1", "-w"])
            .args(["--home", &format!("-35.363261,{lon},584,0")])
            .arg(format!("-I{}", FIRST_INSTANCE + sysid as u16 - 1))
            .args(["--defaults", &file.display().to_string()])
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

fn wing(gcs: &Gcs, sys: u8) -> WingState {
    gcs.formation_status(1)
        .wingmen
        .iter()
        .find(|w| w.sysid == sys)
        .map(|w| w.state.clone())
        .expect("wingman listed")
}

fn off_by(gcs: &Gcs, sys: u8) -> f32 {
    gcs.formation_status(1)
        .wingmen
        .iter()
        .find(|w| w.sysid == sys)
        .and_then(|w| w.off_by)
        .unwrap_or(f32::MAX)
}

#[test]
fn ardupilot_plane_formation_sitl() {
    let Ok(bin) = std::env::var("ARDUPILOT_SITL_PLANE") else {
        eprintln!("ARDUPILOT_SITL_PLANE not set: skipping");
        return;
    };
    let _sitls: Vec<Sitl> = (1..=PLANES).map(|s| Sitl::start(&bin, s)).collect();

    let gcs = Gcs::new(Arc::new(|e| {
        if let mavcraft_core::CoreEvent::FleetJob(j) = e {
            if matches!(
                j.step,
                mavcraft_core::fleet::FleetStep::Failed { .. }
                    | mavcraft_core::fleet::FleetStep::Skipped { .. }
            ) {
                eprintln!("job {} #{}: {:?}", j.job, j.sysid, j.step);
            }
        }
    }));
    let all: Vec<u8> = (1..=PLANES).collect();
    gcs.pair_trusted(&all);
    let link = |s: u8| LinkConfig::Tcp {
        host: "127.0.0.1".into(),
        port: 5760 + 10 * (FIRST_INSTANCE + s as u16 - 1),
    };
    wait_until("TCP #1", Duration::from_secs(30), || {
        gcs.connect(&link(1)).is_ok()
    });
    for s in 2..=PLANES {
        wait_until("TCP link", Duration::from_secs(30), || {
            gcs.add_link(&link(s)).is_ok()
        });
    }
    wait_until("four planes", Duration::from_secs(60), || {
        gcs.fleet().len() == PLANES as usize
    });
    wait_until("positions and homes", Duration::from_secs(120), || {
        gcs.fleet().iter().all(|v| v.has_position && v.has_home)
    });

    // Take off, each to its own height, retrying while SITL still refuses
    // to arm (no position estimate yet).
    let t0 = Instant::now();
    loop {
        let up: Vec<u8> = gcs
            .fleet()
            .iter()
            .filter(|v| !(v.armed && v.mode == "TAKEOFF"))
            .map(|v| v.sysid)
            .collect();
        if up.is_empty() {
            break;
        }
        assert!(
            t0.elapsed() < Duration::from_secs(180),
            "{up:?} never took off"
        );
        let alts = up.iter().map(|s| (*s, 50.0 + 10.0 * *s as f32)).collect();
        let _ = gcs.fleet_run(FleetAction::Takeoff { alt: 60.0, alts }, up);
        sleep(Duration::from_secs(8));
    }
    wait_until("all four above 45 m", Duration::from_secs(150), || {
        gcs.fleet().iter().all(|v| v.armed && v.alt_rel > 45.0)
    });

    // Plane 1 leads a column; the others join.
    let st = gcs
        .formation_start(
            1,
            vec![2, 3, 4],
            Settings {
                shape: Shape::Column,
                gap: GAP,
                alt_step: 10.0,
            },
        )
        .expect("formation start");
    assert!(st.running(), "{st:?}");
    wait_until("wingmen in Guided", Duration::from_secs(15), || {
        (2..=PLANES).all(|s| wing(&gcs, s) == WingState::InSlot)
    });

    // The leader flies 4 km north (Fly to for the whole group goes to it).
    let l = gcs.fleet().into_iter().find(|v| v.sysid == 1).unwrap();
    let (lat, lon) = geo::offset(l.lat, l.lon, 0.0, 4000.0);
    gcs.fleet_run(
        FleetAction::FlyTo {
            lat,
            lon,
            alt: 80.0,
            points: Vec::new(),
        },
        vec![1],
    )
    .unwrap();

    wait_until("the leader in Guided", Duration::from_secs(15), || {
        gcs.fleet()
            .iter()
            .any(|v| v.sysid == 1 && v.mode == "GUIDED")
    });
    sleep(Duration::from_secs(2));

    // A camera trigger to everyone doesn't steer anyone.
    let _ = gcs.fleet_run(FleetAction::TriggerCamera, all.clone());
    sleep(Duration::from_secs(2));
    for s in 2..=PLANES {
        assert_eq!(
            wing(&gcs, s),
            WingState::InSlot,
            "#{s} after a camera trigger"
        );
    }

    // The leader turns onto its course first.
    wait_until("the leader heading north", Duration::from_secs(90), || {
        gcs.fleet()
            .iter()
            .any(|v| v.sysid == 1 && (v.heading < 10.0 || v.heading > 350.0))
    });
    // They form up: every wingman close to its slot at once.
    let close = 90.0;
    wait_until("the column formed", Duration::from_secs(150), || {
        let offs: Vec<f32> = (2..=PLANES).map(|s| off_by(&gcs, s)).collect();
        eprintln!("off by {offs:?}");
        offs.iter().all(|d| *d < close)
    });
    // And stay formed for 20 s of straight flight: no wingman circles off.
    let t = Instant::now();
    while t.elapsed() < Duration::from_secs(20) {
        let f = gcs.fleet();
        eprintln!(
            "{}",
            f.iter()
                .map(|v| format!(
                    "#{} {} hdg {:.0} as {:.1} off {:.0}",
                    v.sysid,
                    v.mode,
                    v.heading,
                    v.airspeed,
                    if v.sysid == 1 {
                        0.0
                    } else {
                        off_by(&gcs, v.sysid)
                    }
                ))
                .collect::<Vec<_>>()
                .join(" | ")
        );
        for s in 2..=PLANES {
            assert_eq!(wing(&gcs, s), WingState::InSlot, "#{s} left");
            let d = off_by(&gcs, s);
            assert!(d < 2.0 * close, "#{s} {d:.0} m from its slot");
        }
        sleep(Duration::from_millis(500));
    }
    // By now each sits within a few dozen metres of its slot.
    for s in 2..=PLANES {
        let d = off_by(&gcs, s);
        assert!(d < 40.0, "#{s} still {d:.0} m from its slot");
    }
    let st = gcs.formation_status(1);
    assert!(matches!(st.state, State::Running { waiting: false }));
    // Planes fly a point ahead of their slot, not the slot itself, and
    // speed up when behind: nobody hangs back circling.
    let fleet = gcs.fleet();
    let leader = fleet.iter().find(|v| v.sysid == 1).unwrap();
    for w in fleet.iter().filter(|v| v.sysid != 1) {
        let dh = ((w.heading - leader.heading + 540.0) % 360.0 - 180.0).abs();
        assert!(
            dh < 45.0,
            "#{} heads {:.0}°, leader {:.0}°",
            w.sysid,
            w.heading,
            leader.heading
        );
        assert_eq!(w.mode, "GUIDED");
    }

    // Fly to sent to wingman 4 alone takes it out, and says which command.
    let (lat, lon) = geo::offset(leader.lat, leader.lon, 90.0, 1500.0);
    gcs.fleet_run(
        FleetAction::FlyTo {
            lat,
            lon,
            alt: 120.0,
            points: Vec::new(),
        },
        vec![4],
    )
    .unwrap();
    wait_until("#4 left", Duration::from_secs(5), || {
        wing(&gcs, 4)
            == WingState::Dropped(Leave::OtherCommand {
                command: "flyTo".into(),
            })
    });
    assert_eq!(wing(&gcs, 2), WingState::InSlot);
    assert_eq!(wing(&gcs, 3), WingState::InSlot);

    gcs.formation_stop(1);
    for s in 1..=PLANES {
        let _ = gcs.fleet_run(FleetAction::Rtl { alts: Vec::new() }, vec![s]);
    }
}
