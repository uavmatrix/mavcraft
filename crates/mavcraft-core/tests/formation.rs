//! Formation flight against simulated copters: wingmen keep their slots
//! around a flying leader, re-form when the shape changes, and leave the
//! formation (never pulled back) when another command reaches them. The
//! real-autopilot check is `ardupilot_sitl_formation.rs`.

use std::sync::{Arc, Mutex};
use std::thread::sleep;
use std::time::{Duration, Instant};

use mavcraft_core::fleet::{FleetAction, FleetVehicle};
use mavcraft_core::formation::{Leave, Settings, Shape, State, StopReason, WingState};
use mavcraft_core::{geo, CoreEvent, Error, Gcs, LinkConfig};
use mavcraft_sim::{fleet_home, Sim, SimOptions};

fn wait_until(what: &str, timeout: Duration, mut f: impl FnMut() -> bool) {
    let t = Instant::now();
    while t.elapsed() < timeout {
        if f() {
            return;
        }
        sleep(Duration::from_millis(100));
    }
    panic!("timed out waiting for {what}");
}

fn udp(port: u16) -> LinkConfig {
    LinkConfig::Udp {
        bind: "127.0.0.1".into(),
        port,
    }
}

fn sim(port: u16, sysid: u8, home: (f64, f64, f32)) -> Sim {
    Sim::start_with(
        &format!("udpout:127.0.0.1:{port}"),
        SimOptions {
            sysid,
            home,
            px4: false,
            ..Default::default()
        },
    )
    .unwrap()
}

/// `n` simulated copters side by side, each on its own link, paired.
fn fleet(base: u16, n: u8) -> (Vec<Sim>, Gcs, Arc<Mutex<u32>>) {
    fleet_at(base, n, fleet_home)
}

/// `n` simulated copters, each on its own link, paired; `home` places each
/// by its index (0 = system 1).
fn fleet_at(
    base: u16,
    n: u8,
    home: impl Fn(usize) -> (f64, f64, f32),
) -> (Vec<Sim>, Gcs, Arc<Mutex<u32>>) {
    let changes = Arc::new(Mutex::new(0u32));
    let c = changes.clone();
    let gcs = Gcs::new(Arc::new(move |e| {
        if matches!(e, CoreEvent::FormationChanged) {
            *c.lock().unwrap() += 1;
        }
    }));
    let ids: Vec<u8> = (1..=n).collect();
    gcs.pair_trusted(&ids);
    gcs.connect(&udp(base)).unwrap();
    for i in 1..n as u16 {
        gcs.add_link(&udp(base + i)).unwrap();
    }
    let sims = ids
        .iter()
        .map(|&s| sim(base + s as u16 - 1, s, home(s as usize - 1)))
        .collect();
    wait_until("the fleet", Duration::from_secs(5), || {
        gcs.fleet().len() == n as usize
    });
    (sims, gcs, changes)
}

fn v(gcs: &Gcs, sys: u8) -> FleetVehicle {
    gcs.fleet().into_iter().find(|v| v.sysid == sys).unwrap()
}

fn take_off(gcs: &Gcs, ids: Vec<u8>, alt: f32) {
    gcs.fleet_run(
        FleetAction::Takeoff {
            alt,
            alts: Vec::new(),
        },
        ids.clone(),
    )
    .unwrap();
    wait_until("airborne", Duration::from_secs(30), || {
        ids.iter().all(|&s| v(gcs, s).alt_rel > alt - 1.0)
    });
}

fn in_slot(gcs: &Gcs, sys: u8) -> bool {
    gcs.formation_status(1).wingmen.iter().any(|w| {
        w.sysid == sys && w.state == WingState::InSlot && w.off_by.is_some_and(|d| d < 3.0)
    })
}

#[test]
fn wingmen_keep_their_slots_and_leave_on_other_commands() {
    let (_sims, gcs, changes) = fleet(14910, 3);
    let vee = Settings {
        shape: Shape::Vee,
        gap: 15.0,
        alt_step: 5.0,
    };

    // The leader must fly first.
    gcs.fleet_run(FleetAction::Arm, vec![1, 2, 3]).unwrap();
    wait_until("armed", Duration::from_secs(10), || {
        gcs.fleet().iter().all(|v| v.armed)
    });
    assert!(matches!(
        gcs.formation_start(1, vec![2, 3], vee),
        Err(Error::NotFlying)
    ));
    // A wingman on the ground is left out, with the reason.
    take_off(&gcs, vec![1, 2], 10.0);
    let st = gcs.formation_start(1, vec![2, 3], vee).unwrap();
    assert_eq!(st.wingmen[1].state, WingState::Dropped(Leave::NotFlying));
    gcs.formation_stop(1);

    take_off(&gcs, vec![3], 10.0);
    let st = gcs.formation_start(1, vec![2, 3, 1], vee).unwrap();
    assert_eq!(st.wingmen.len(), 2, "the leader is not its own wingman");
    wait_until("both in slot", Duration::from_secs(40), || {
        in_slot(&gcs, 2) && in_slot(&gcs, 3)
    });
    assert!(gcs.fleet().iter().all(|v| v.mode == "GUIDED"));

    // The leader flies 60 m north: the wingmen come along and settle in.
    let (lat, lon) = {
        let l = v(&gcs, 1);
        geo::offset(l.lat, l.lon, 0.0, 60.0)
    };
    gcs.fleet_run(
        FleetAction::FlyTo {
            lat,
            lon,
            alt: 10.0,
            points: Vec::new(),
        },
        vec![1],
    )
    .unwrap();
    wait_until("leader there", Duration::from_secs(40), || {
        let l = v(&gcs, 1);
        geo::distance(l.lat, l.lon, lat, lon) < 2.0
    });
    wait_until("wingmen in slot again", Duration::from_secs(40), || {
        in_slot(&gcs, 2) && in_slot(&gcs, 3)
    });
    let (l, w2, w3) = (v(&gcs, 1), v(&gcs, 2), v(&gcs, 3));
    // Vee: first wingman behind and to the right, 15 m back and 15 m out;
    // the second behind and to the left. Each a layer higher.
    for (w, side) in [(&w2, 135.0), (&w3, 225.0)] {
        let d = geo::distance(l.lat, l.lon, w.lat, w.lon);
        let b = geo::bearing(l.lat, l.lon, w.lat, w.lon);
        assert!(
            (d - 21.2).abs() < 3.0,
            "#{} {d:.1} m from the leader",
            w.sysid
        );
        assert!(
            geo::angle_diff(b, l.heading as f64 + side).abs() < 12.0,
            "#{} at bearing {b:.0}, leader heading {:.0}",
            w.sysid,
            l.heading
        );
    }
    assert!(
        (w2.alt_rel - (l.alt_rel + 5.0)).abs() < 1.5,
        "{} vs {}",
        w2.alt_rel,
        l.alt_rel
    );
    assert!(
        (w3.alt_rel - (l.alt_rel + 10.0)).abs() < 1.5,
        "{} vs {}",
        w3.alt_rel,
        l.alt_rel
    );

    // A new shape while flying: a column trailing the leader.
    gcs.formation_settings(
        1,
        Settings {
            shape: Shape::Column,
            ..vee
        },
    );
    wait_until("column", Duration::from_secs(40), || {
        in_slot(&gcs, 2) && in_slot(&gcs, 3) && {
            let (l, w3) = (v(&gcs, 1), v(&gcs, 3));
            (geo::distance(l.lat, l.lon, w3.lat, w3.lon) - 30.0).abs() < 3.0
        }
    });

    // A camera trigger to the whole group doesn't steer anyone: the
    // wingmen stay in the formation.
    let _ = gcs.fleet_run(FleetAction::TriggerCamera, vec![1, 2, 3]);
    sleep(Duration::from_secs(1));
    assert!(
        in_slot(&gcs, 2) && in_slot(&gcs, 3),
        "a camera trigger took a wingman out"
    );

    // Return sent to one wingman: it leaves and flies home, untouched.
    let before = *changes.lock().unwrap();
    gcs.fleet_run(FleetAction::Rtl { alts: Vec::new() }, vec![3])
        .unwrap();
    // A camera trigger right after doesn't hide the Return.
    let _ = gcs.fleet_run(FleetAction::TriggerCamera, vec![3]);
    wait_until("#3 left", Duration::from_secs(5), || {
        gcs.formation_status(1).wingmen.iter().any(|w| {
            w.sysid == 3
                && w.state
                    == WingState::Dropped(Leave::OtherCommand {
                        command: "rtl".into(),
                    })
        })
    });
    assert!(*changes.lock().unwrap() > before);
    sleep(Duration::from_secs(1));
    assert_eq!(v(&gcs, 3).mode, "RTL");

    // The user takes the last wingman out: the formation ends, and #2 keeps
    // holding where it was in Guided.
    gcs.formation_remove(1, 2);
    wait_until("ended", Duration::from_secs(5), || {
        gcs.formation_status(1).state == State::Stopped(StopReason::NoWingmen)
    });
    assert_eq!(v(&gcs, 2).mode, "GUIDED");
}

#[test]
fn wingmen_hold_when_the_leader_goes_quiet() {
    let (mut sims, gcs, _) = fleet(14920, 3);
    gcs.fleet_run(FleetAction::Arm, vec![1, 2, 3]).unwrap();
    wait_until("armed", Duration::from_secs(10), || {
        gcs.fleet().iter().all(|v| v.armed)
    });
    take_off(&gcs, vec![1, 2, 3], 10.0);
    gcs.formation_start(1, vec![2, 3], Settings::default())
        .unwrap();
    wait_until("in slot", Duration::from_secs(40), || {
        in_slot(&gcs, 2) && in_slot(&gcs, 3)
    });
    // The leader's simulator stops: nothing heard from it.
    drop(sims.remove(0));
    wait_until("leader lost", Duration::from_secs(10), || {
        gcs.formation_status(1).state == State::Stopped(StopReason::LeaderLost)
    });
    let hold = v(&gcs, 2)
        .commands
        .hold
        .expect("a copter can hold")
        .to_string();
    wait_until("wingmen hold", Duration::from_secs(5), || {
        v(&gcs, 2).mode == hold && v(&gcs, 3).mode == hold
    });
}

/// Wingmen that start at one height, as after a group takeoff, each on the
/// other one's side of the leader: the straight ways to their slots cross.
/// They go to their own height layers first, so they never pass each other
/// at one height.
#[test]
fn joining_wingmen_do_not_cross_at_one_height() {
    // The simulated copters face 0.6 rad; the first wingman's slot is behind
    // the leader on its right, the second one's on its left.
    let ahead = 0.6f64.to_degrees();
    let (lat, lon, alt) = fleet_home(0);
    let (_sims, gcs, _) = fleet_at(14960, 3, |i| match i {
        0 => (lat, lon, alt),
        1 => {
            let (a, b) = geo::offset(lat, lon, ahead - 90.0, 6.0);
            (a, b, alt)
        }
        _ => {
            let (a, b) = geo::offset(lat, lon, ahead + 90.0, 6.0);
            (a, b, alt)
        }
    });
    take_off(&gcs, vec![1, 2, 3], 20.0);
    gcs.formation_start(1, vec![2, 3], Settings::default())
        .unwrap();
    let t = Instant::now();
    let mut closest = f64::MAX;
    while !(in_slot(&gcs, 2) && in_slot(&gcs, 3)) {
        assert!(
            t.elapsed() < Duration::from_secs(60),
            "never in their slots"
        );
        let (a, b) = (v(&gcs, 2), v(&gcs, 3));
        let flat = geo::distance(a.lat, a.lon, b.lat, b.lon);
        let up = (a.alt_rel - b.alt_rel).abs();
        assert!(
            flat > 3.0 || up > 3.0,
            "the wingmen passed {flat:.1} m from each other, {up:.1} m apart in height"
        );
        closest = closest.min(flat);
        sleep(Duration::from_millis(20));
    }
    // They did cross, each on its own layer.
    assert!(closest < 3.0, "the ways never crossed: {closest:.1} m");
    assert!(v(&gcs, 3).alt_rel - v(&gcs, 2).alt_rel > 4.0);
}

fn in_slot_of(gcs: &Gcs, leader: u8, sys: u8) -> bool {
    gcs.formation_status(leader).wingmen.iter().any(|w| {
        w.sysid == sys && w.state == WingState::InSlot && w.off_by.is_some_and(|d| d < 3.0)
    })
}

#[test]
fn two_formations_fly_at_once_and_a_wingman_can_move() {
    let (_sims, gcs, _) = fleet(14940, 5);
    gcs.fleet_run(FleetAction::Arm, vec![1, 2, 3, 4, 5])
        .unwrap();
    wait_until("armed", Duration::from_secs(10), || {
        gcs.fleet().iter().all(|v| v.armed)
    });
    take_off(&gcs, vec![1, 2, 3, 4, 5], 10.0);

    // Two leaders, each with its own shape and spacing.
    gcs.formation_start(
        1,
        vec![2, 3],
        Settings {
            shape: Shape::Vee,
            gap: 15.0,
            alt_step: 5.0,
        },
    )
    .unwrap();
    let col = Settings {
        shape: Shape::Column,
        gap: 20.0,
        alt_step: 3.0,
    };
    // A leader can't be another formation's wingman.
    let st = gcs.formation_start(4, vec![5, 1], col).unwrap();
    assert!(st
        .wingmen
        .iter()
        .any(|w| w.sysid == 1 && w.state == WingState::Dropped(Leave::LeadsFormation)));
    assert_eq!(gcs.formations().len(), 2);
    wait_until("both formed", Duration::from_secs(40), || {
        in_slot_of(&gcs, 1, 2) && in_slot_of(&gcs, 1, 3) && in_slot_of(&gcs, 4, 5)
    });
    let (l, w5) = (v(&gcs, 4), v(&gcs, 5));
    assert!((geo::distance(l.lat, l.lon, w5.lat, w5.lon) - 20.0).abs() < 3.0);

    // #3 moves to #4's formation: it leaves #1's, which flies on with #2.
    gcs.formation_start(4, vec![5, 3], col).unwrap();
    wait_until("#3 moved", Duration::from_secs(5), || {
        gcs.formation_status(1).wingmen.iter().any(|w| {
            w.sysid == 3 && w.state == WingState::Dropped(Leave::JoinedOther { leader: 4 })
        })
    });
    wait_until("#3 in its new slot", Duration::from_secs(40), || {
        in_slot_of(&gcs, 4, 3) && in_slot_of(&gcs, 4, 5)
    });
    assert!(gcs.formation_status(1).running());
    assert!(in_slot_of(&gcs, 1, 2));

    // Stopping one leaves the other flying; a stopped one can be dismissed.
    gcs.formation_stop(1);
    assert_eq!(
        gcs.formation_status(1).state,
        State::Stopped(StopReason::User)
    );
    assert!(gcs.formation_status(4).running());
    gcs.formation_dismiss(1);
    gcs.formation_dismiss(4);
    let all = gcs.formations();
    assert_eq!(all.len(), 1, "{all:?}");
    assert_eq!(all[0].leader, Some(4));
    gcs.formation_stop_all();
    assert!(!gcs.formation_status(4).running());
}
