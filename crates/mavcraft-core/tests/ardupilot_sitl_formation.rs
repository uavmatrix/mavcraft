//! Formation flight against three real ArduCopter SITL instances, each on its
//! own link with its own system id. Checked on what the copters report: the
//! wingmen fly their places in a Vee around the leader at their own height
//! layers, follow it when it flies elsewhere, re-form as a column, and a
//! wingman sent Return leaves the formation and flies home in RTL.
//!
//! Runs when `ARDUPILOT_SITL` points at `arducopter`; otherwise it skips.

use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::Arc;
use std::thread::sleep;
use std::time::{Duration, Instant};

use mavcraft_core::fleet::{FleetAction, FleetVehicle};
use mavcraft_core::formation::{Leave, Settings, Shape, State, StopReason, WingState};
use mavcraft_core::{geo, Gcs, LinkConfig};

const FIRST_INSTANCE: u16 = 11;
const HOME: (f64, f64) = (-35.363261, 149.165230);

fn wait_until(what: &str, timeout: Duration, mut f: impl FnMut() -> bool) {
    let t = Instant::now();
    while t.elapsed() < timeout {
        if f() {
            return;
        }
        sleep(Duration::from_millis(200));
    }
    panic!("timed out after {timeout:?} waiting for {what}");
}

struct Sitl {
    child: Child,
    dir: PathBuf,
}

impl Sitl {
    fn start(bin: &str, sysid: u8, home: (f64, f64), params: &str) -> Sitl {
        let dir = std::env::temp_dir().join(format!(
            "mavcraft-sitl-formation-{sysid}-{}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("extra.parm");
        std::fs::write(&file, format!("{params}\nSYSID_THISMAV {sysid}\n")).unwrap();
        let child = Command::new(bin)
            .current_dir(&dir)
            .args(["--model", "+", "--speedup", "1", "-w"])
            .args(["--home", &format!("{},{},584,0", home.0, home.1)])
            .arg(format!("-I{}", FIRST_INSTANCE + sysid as u16 - 1))
            .args(["--defaults", &file.display().to_string()])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap_or_else(|e| panic!("start SITL #{sysid}: {e}"));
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

fn v(gcs: &Gcs, sys: u8) -> FleetVehicle {
    gcs.fleet().into_iter().find(|v| v.sysid == sys).unwrap()
}

fn in_place(gcs: &Gcs, sys: u8, within: f32) -> bool {
    gcs.formation_status().wingmen.iter().any(|w| {
        w.sysid == sys && w.state == WingState::InSlot && w.off_by.is_some_and(|d| d < within)
    })
}

#[test]
fn ardupilot_formation_sitl() {
    let Ok(bin) = std::env::var("ARDUPILOT_SITL") else {
        eprintln!("ARDUPILOT_SITL not set: skipping");
        return;
    };
    let params = std::env::var("ARDUPILOT_PARAMS")
        .ok()
        .and_then(|p| std::fs::read_to_string(p).ok())
        .unwrap_or_default();
    // Three copters on the ground 10 m apart, west to east.
    let _sitls: Vec<Sitl> = (1..=3u8)
        .map(|s| {
            let home = geo::offset(HOME.0, HOME.1, 90.0, 10.0 * (s as f64 - 1.0));
            Sitl::start(&bin, s, home, &params)
        })
        .collect();

    let gcs = Gcs::new(Arc::new(|_| {}));
    gcs.pair_trusted(&[1, 2, 3]);
    let link = |s: u8| LinkConfig::Tcp {
        host: "127.0.0.1".into(),
        port: 5760 + 10 * (FIRST_INSTANCE + s as u16 - 1),
    };
    wait_until("TCP #1", Duration::from_secs(30), || {
        gcs.connect(&link(1)).is_ok()
    });
    for s in 2..=3 {
        wait_until("TCP", Duration::from_secs(30), || {
            gcs.add_link(&link(s)).is_ok()
        });
    }
    wait_until("three copters", Duration::from_secs(60), || {
        gcs.fleet().len() == 3
    });
    wait_until("positions and homes", Duration::from_secs(120), || {
        gcs.fleet().iter().all(|v| v.has_position && v.has_home)
    });

    // Not flying: refused.
    assert!(gcs
        .formation_start(1, vec![2, 3], Settings::default())
        .is_err());

    // Take off all three (Guided, arm, climb), retrying until the EKFs settle.
    let t0 = Instant::now();
    while !gcs.fleet().iter().all(|v| v.alt_rel > 12.0) {
        assert!(t0.elapsed() < Duration::from_secs(180), "never took off");
        let ground: Vec<u8> = gcs
            .fleet()
            .iter()
            .filter(|v| !v.airborne)
            .map(|v| v.sysid)
            .collect();
        if !ground.is_empty() {
            let _ = gcs.fleet_run(
                FleetAction::Takeoff {
                    alt: 15.0,
                    alts: Vec::new(),
                },
                ground,
            );
        }
        sleep(Duration::from_secs(8));
    }

    let vee = Settings {
        shape: Shape::Vee,
        gap: 15.0,
        alt_step: 5.0,
    };
    let st = gcs.formation_start(1, vec![2, 3], vee).unwrap();
    assert!(matches!(st.state, State::Running { .. }), "{st:?}");
    wait_until("Vee", Duration::from_secs(60), || {
        in_place(&gcs, 2, 3.0) && in_place(&gcs, 3, 3.0)
    });
    assert!(gcs
        .fleet()
        .iter()
        .filter(|v| v.sysid != 1)
        .all(|v| v.mode == "GUIDED"));

    // The leader flies 80 m north; the wingmen come along.
    let (lat, lon) = {
        let l = v(&gcs, 1);
        geo::offset(l.lat, l.lon, 0.0, 80.0)
    };
    gcs.fleet_run(
        FleetAction::FlyTo {
            lat,
            lon,
            alt: 15.0,
            points: Vec::new(),
        },
        vec![1],
    )
    .unwrap();
    wait_until("leader there", Duration::from_secs(60), || {
        let l = v(&gcs, 1);
        geo::distance(l.lat, l.lon, lat, lon) < 3.0
    });
    wait_until("wingmen in place", Duration::from_secs(60), || {
        in_place(&gcs, 2, 3.0) && in_place(&gcs, 3, 3.0)
    });
    let (l, w2, w3) = (v(&gcs, 1), v(&gcs, 2), v(&gcs, 3));
    for (w, side) in [(&w2, 135.0), (&w3, 225.0)] {
        let d = geo::distance(l.lat, l.lon, w.lat, w.lon);
        let b = geo::bearing(l.lat, l.lon, w.lat, w.lon);
        eprintln!(
            "#{}: {d:.1} m from the leader at bearing {b:.0} (leader heading {:.0}), alt {:.1} vs leader {:.1}",
            w.sysid, l.heading, w.alt_rel, l.alt_rel
        );
        assert!(
            (d - 21.2).abs() < 4.0,
            "#{} {d:.1} m from the leader",
            w.sysid
        );
        assert!(
            geo::angle_diff(b, l.heading as f64 + side).abs() < 15.0,
            "#{} at bearing {b:.0}, leader heading {:.0}",
            w.sysid,
            l.heading
        );
    }
    // Their own layers: homes are at the same height here.
    assert!((w2.alt_rel - (l.alt_rel + 5.0)).abs() < 2.0);
    assert!((w3.alt_rel - (l.alt_rel + 10.0)).abs() < 2.0);

    // Re-form as a column while flying.
    gcs.formation_settings(Settings {
        shape: Shape::Column,
        ..vee
    });
    wait_until("column", Duration::from_secs(60), || {
        in_place(&gcs, 2, 3.0) && in_place(&gcs, 3, 3.0) && {
            let (l, w3) = (v(&gcs, 1), v(&gcs, 3));
            (geo::distance(l.lat, l.lon, w3.lat, w3.lon) - 30.0).abs() < 4.0
        }
    });

    // Return to wingman 3: it leaves and flies home in RTL.
    gcs.fleet_run(FleetAction::Rtl { alts: Vec::new() }, vec![3])
        .unwrap();
    wait_until("#3 left", Duration::from_secs(10), || {
        gcs.formation_status().wingmen.iter().any(|w| {
            w.sysid == 3
                && matches!(
                    w.state,
                    WingState::Dropped(Leave::OtherCommand | Leave::ModeChanged { .. })
                )
        })
    });
    wait_until("#3 in RTL", Duration::from_secs(10), || {
        v(&gcs, 3).mode == "RTL"
    });
    let sent = gcs.formation_status().sent;
    sleep(Duration::from_secs(2));
    assert_eq!(v(&gcs, 3).mode, "RTL", "never pulled back");

    // Stop: wingman 2 holds in Guided, nothing more is sent.
    gcs.formation_stop();
    assert_eq!(
        gcs.formation_status().state,
        State::Stopped(StopReason::User)
    );
    let sent2 = gcs.formation_status().sent;
    assert!(sent2 >= sent);
    sleep(Duration::from_secs(2));
    assert_eq!(gcs.formation_status().sent, sent2);
    assert_eq!(v(&gcs, 2).mode, "GUIDED");
    let _ = gcs.fleet_run(FleetAction::Land, vec![1, 2]);
}
