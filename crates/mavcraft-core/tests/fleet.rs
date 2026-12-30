//! Multi-vehicle tests: several simulators, each on its own UDP port, like a
//! fleet of drones that each send to their own port on the ground station.

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};
use std::thread::sleep;
use std::time::{Duration, Instant};

use mavcraft_core::fleet::{FleetAction, FleetStep, ForgetOutcome};
use mavcraft_core::logging::{now_us, tlog::encode, LogOptions, Tlog};
use mavcraft_core::mission::{MissionItem, FRAME_GLOBAL};
use mavcraft_core::{CoreEvent, Error, Gcs, LinkConfig};
use mavcraft_sim::{fleet_home, Sim, SimOptions};
use mavlink::{dialects::ardupilotmega::MavMessage, MavHeader};

type Events = Arc<Mutex<Vec<CoreEvent>>>;
type TimedSteps = Arc<Mutex<Vec<(Instant, u64, u8, FleetStep)>>>;

fn wait_until(what: &str, timeout: Duration, mut f: impl FnMut() -> bool) {
    let t = Instant::now();
    while t.elapsed() < timeout {
        if f() {
            return;
        }
        sleep(Duration::from_millis(50));
    }
    panic!("timed out waiting for {what}");
}

fn udp(port: u16) -> LinkConfig {
    LinkConfig::Udp {
        bind: "127.0.0.1".into(),
        port,
    }
}

fn sim(port: u16, sysid: u8, index: usize) -> Sim {
    Sim::start_with(
        &format!("udpout:127.0.0.1:{port}"),
        SimOptions {
            sysid,
            home: fleet_home(index),
            // Each its own flight controller.
            board: index as u8,
            px4: false,
            ..Default::default()
        },
    )
    .unwrap()
}

fn gcs() -> (Gcs, Events) {
    let events: Events = Arc::new(Mutex::new(Vec::new()));
    let ev = events.clone();
    (
        Gcs::new(Arc::new(move |e| ev.lock().unwrap().push(e))),
        events,
    )
}

/// Per-vehicle final step of a job: "done", "skipped:<why>" or "failed:<why>".
fn job_results(events: &Events, job: u64) -> BTreeMap<u8, String> {
    let mut out = BTreeMap::new();
    for e in events.lock().unwrap().iter() {
        if let CoreEvent::FleetJob(j) = e {
            if j.job != job {
                continue;
            }
            match &j.step {
                FleetStep::Done => {
                    out.insert(j.sysid, "done".to_string());
                }
                FleetStep::Skipped { reason } => {
                    out.insert(j.sysid, format!("skipped:{reason}"));
                }
                FleetStep::Failed { reason, .. } => {
                    out.insert(j.sysid, format!("failed:{reason}"));
                }
                _ => {}
            }
        }
    }
    out
}

fn wait_job(events: &Events, job: u64, n: usize, timeout: Duration) -> BTreeMap<u8, String> {
    wait_until("job results", timeout, || {
        job_results(events, job).len() >= n
    });
    job_results(events, job)
}

/// Three simulators on three links, all paired.
fn fleet3(base: u16) -> (Vec<Sim>, Gcs, Events) {
    let (gcs, events) = gcs();
    gcs.pair_trusted(&[1, 2, 3]);
    gcs.connect(&udp(base)).unwrap();
    gcs.add_link(&udp(base + 1)).unwrap();
    gcs.add_link(&udp(base + 2)).unwrap();
    let sims = vec![sim(base, 1, 0), sim(base + 1, 2, 1), sim(base + 2, 3, 2)];
    wait_until("three vehicles", Duration::from_secs(5), || {
        gcs.fleet().len() == 3
    });
    wait_until("an active vehicle", Duration::from_secs(5), || {
        gcs.target().0 != 0
    });
    (sims, gcs, events)
}

#[test]
fn fleet_flight_with_staggered_rtl() {
    let (_sims, gcs, events) = fleet3(14810);
    assert_eq!(gcs.link_urls().len(), 3);
    let fleet = gcs.fleet();
    assert_eq!(fleet.iter().filter(|v| v.active).count(), 1);
    assert!(fleet.iter().all(|v| v.link.starts_with("udpin:127.0.0.1:")));

    // Each vehicle is commanded on its own and confirms on its own.
    let job = gcs.fleet_run(FleetAction::Arm, vec![1, 2, 3]).unwrap();
    let r = wait_job(&events, job, 3, Duration::from_secs(10));
    assert!(r.values().all(|s| s == "done"), "{r:?}");
    assert!(gcs.fleet().iter().all(|v| v.armed));

    // Arming again is skipped, not re-sent.
    let job = gcs.fleet_run(FleetAction::Arm, vec![1, 2]).unwrap();
    let r = wait_job(&events, job, 2, Duration::from_secs(5));
    assert!(r.values().all(|s| s == "skipped:alreadyArmed"), "{r:?}");

    let alts = vec![(1, 10.0), (2, 12.0), (3, 14.0)];
    let job = gcs
        .fleet_run(FleetAction::Takeoff { alt: 10.0, alts }, vec![1, 2, 3])
        .unwrap();
    let r = wait_job(&events, job, 3, Duration::from_secs(20));
    assert!(r.values().all(|s| s == "done"), "{r:?}");
    wait_until("airborne", Duration::from_secs(10), || {
        gcs.fleet().iter().all(|v| v.airborne)
    });

    // A disarm in the air is refused per vehicle.
    let job = gcs.fleet_run(FleetAction::Disarm, vec![1]).unwrap();
    let r = wait_job(&events, job, 1, Duration::from_secs(5));
    assert_eq!(r[&1], "skipped:airborne");

    // RTL with return altitudes 20/25/30 m: each vehicle reports the change.
    let alts = vec![(1, 20.0), (2, 25.0), (3, 30.0)];
    let job = gcs
        .fleet_run(FleetAction::Rtl { alts }, vec![1, 2, 3])
        .unwrap();
    let r = wait_job(&events, job, 3, Duration::from_secs(15));
    assert!(r.values().all(|s| s == "done"), "{r:?}");
    let params: BTreeMap<u8, f64> = events
        .lock()
        .unwrap()
        .iter()
        .filter_map(|e| match e {
            CoreEvent::FleetJob(j) if j.job == job => match &j.step {
                FleetStep::Param { name, to, .. } if name == "RTL_ALT" => Some((j.sysid, *to)),
                _ => None,
            },
            _ => None,
        })
        .collect();
    assert_eq!(params.get(&1), Some(&20.0));
    assert_eq!(params.get(&3), Some(&30.0));
    assert!(gcs.fleet().iter().all(|v| v.mode == "RTL"));

    // Stop all: every armed vehicle holds (Brake for copters).
    let job = gcs.fleet_run(FleetAction::Hold, vec![1, 2, 3]).unwrap();
    let r = wait_job(&events, job, 3, Duration::from_secs(10));
    assert!(r.values().all(|s| s == "done"), "{r:?}");
    assert!(gcs.fleet().iter().all(|v| v.mode == "BRAKE"));
}

/// TAKEOFF or AUTO on a disarmed vehicle is accepted but does nothing: the
/// job says so. A refused arm carries the vehicle's own reason.
#[test]
fn disarmed_mode_change_and_arm_refusal_are_explained() {
    let (_sims, gcs, events) = fleet3(14980);
    let failure = |job: u64| {
        events.lock().unwrap().iter().find_map(|e| match e {
            CoreEvent::FleetJob(j) if j.job == job => match &j.step {
                FleetStep::Failed { reason, detail } => Some((reason.clone(), detail.clone())),
                _ => None,
            },
            _ => None,
        })
    };
    // AUTO without a mission is refused, with the vehicle's reason.
    let job = gcs
        .fleet_run(
            FleetAction::Mode {
                mode: "AUTO".into(),
            },
            vec![2],
        )
        .unwrap();
    wait_job(&events, job, 1, Duration::from_secs(10));
    let (reason, detail) = failure(job).expect("AUTO without a mission fails");
    assert_eq!(reason, "rejected");
    assert!(
        detail.as_deref().is_some_and(|d| d.contains("no mission")),
        "{detail:?}"
    );

    // With a mission it is accepted, but a disarmed copter just sits in AUTO.
    gcs.set_active(1).unwrap();
    wait_until("home", Duration::from_secs(5), || gcs.telemetry().has_home);
    let t = gcs.telemetry();
    let mut items = vec![
        MissionItem {
            frame: FRAME_GLOBAL,
            ..MissionItem::waypoint(0, t.home_lat, t.home_lon, 0.0)
        },
        MissionItem::waypoint(1, t.home_lat + 0.0003, t.home_lon, 15.0),
    ];
    mavcraft_core::mission::renumber(&mut items);
    gcs.mission_upload(&items).unwrap();
    let job = gcs
        .fleet_run(
            FleetAction::Mode {
                mode: "AUTO".into(),
            },
            vec![1],
        )
        .unwrap();
    let r = wait_job(&events, job, 1, Duration::from_secs(10));
    assert_eq!(r[&1], "done");
    let notes: Vec<String> = events
        .lock()
        .unwrap()
        .iter()
        .filter_map(|e| match e {
            CoreEvent::FleetJob(j) if j.job == job => match &j.step {
                FleetStep::Note { code } => Some(code.clone()),
                _ => None,
            },
            _ => None,
        })
        .collect();
    assert_eq!(notes, vec!["waitsForArming.mission".to_string()]);

    // A mode that works disarmed gets no such note.
    let job = gcs
        .fleet_run(
            FleetAction::Mode {
                mode: "LOITER".into(),
            },
            vec![3],
        )
        .unwrap();
    wait_job(&events, job, 1, Duration::from_secs(10));
    assert!(!events.lock().unwrap().iter().any(|e| matches!(e,
        CoreEvent::FleetJob(j) if j.job == job && matches!(j.step, FleetStep::Note { .. }))));

    // The simulator refuses to arm in AUTO, saying why: that reason is the failure.
    let job = gcs.fleet_run(FleetAction::Arm, vec![1]).unwrap();
    wait_job(&events, job, 1, Duration::from_secs(10));
    let (reason, detail) = failure(job).expect("arm in AUTO fails");
    assert_eq!(reason, "rejected");
    assert!(
        detail
            .as_deref()
            .is_some_and(|d| d.contains("Mode not armable")),
        "{detail:?}"
    );
}

/// Every vehicle's flight is in the telemetry log to its end: switching to
/// another vehicle or the active one landing must not end the log, and a
/// flight of a vehicle that isn't the active one is a flight too.
#[test]
fn the_log_runs_until_the_last_vehicle_disarms() {
    let dir = std::env::temp_dir().join(format!("mavcraft-fleetlog-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let (_sims, gcs, events) = fleet3(14990);
    // "Only when armed": logs without a flight are deleted.
    let opts = LogOptions {
        after_flight: true,
        keep_unarmed: false,
        ..LogOptions::default()
    };
    gcs.configure_logging(true, Some(dir.clone()), opts);
    let run = |action, id| {
        let job = gcs.fleet_run(action, vec![id]).unwrap();
        let r = wait_job(&events, job, 1, Duration::from_secs(10));
        assert_eq!(r[&id], "done");
        // Its next heartbeats have been heard.
        sleep(Duration::from_millis(2500));
    };
    let log = || gcs.log_status().path;
    let first = gcs.target().0;
    let other = if first == 2 { 3 } else { 2 };

    run(FleetAction::Arm, first);
    let path = log().expect("a log");
    gcs.set_active(other).unwrap();
    sleep(Duration::from_millis(2500));
    assert_eq!(log().as_ref(), Some(&path), "switching to another vehicle");
    run(FleetAction::Arm, other);
    run(FleetAction::Disarm, other);
    assert_eq!(log().as_ref(), Some(&path), "the active one landed");
    run(FleetAction::Disarm, first);
    assert_ne!(log().as_ref(), Some(&path), "nobody flies any more");
    assert!(std::path::Path::new(&path).exists());

    // Only the vehicle that isn't active flies.
    run(FleetAction::Arm, first);
    let path = log().expect("a log");
    run(FleetAction::Disarm, first);
    assert_ne!(log().as_ref(), Some(&path));
    assert!(std::path::Path::new(&path).exists(), "its log was deleted");
    gcs.disconnect();
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn switch_active_vehicle_and_forget() {
    let (_sims, gcs, events) = fleet3(14820);
    let first = gcs.target().0;
    // Wait for the first vehicle's parameters before switching away.
    wait_until("params", Duration::from_secs(10), || {
        !gcs.params().is_empty()
    });
    let other = if first == 2 { 3 } else { 2 };
    gcs.set_active(other).unwrap();
    assert_eq!(gcs.target().0, other);
    // Named at once, not id 0 until the new vehicle's next message.
    assert_eq!(gcs.telemetry().sysid, other);
    assert!(events
        .lock()
        .unwrap()
        .iter()
        .any(|e| matches!(e, CoreEvent::ActiveVehicle { sysid, .. } if *sysid == other)));
    wait_until(
        "telemetry of the new vehicle",
        Duration::from_secs(5),
        || gcs.telemetry().sysid == other,
    );
    wait_until("its params", Duration::from_secs(10), || {
        gcs.param("SYSID_THISMAV") == Some(other as f64)
    });
    // Back again: the first vehicle's parameters come from the cache.
    gcs.set_active(first).unwrap();
    assert_eq!(gcs.telemetry().sysid, first);
    wait_until("cached params", Duration::from_secs(3), || {
        gcs.param("SYSID_THISMAV") == Some(first as f64)
    });

    // Unknown ids are refused, never commanded.
    assert!(matches!(gcs.set_active(77), Err(Error::UnknownVehicle(77))));
    assert!(gcs.fleet_run(FleetAction::Arm, vec![77]).is_ok());

    // Forgetting a vehicle with its own link closes that link.
    let out = gcs.fleet_forget(other).unwrap();
    assert!(matches!(out, ForgetOutcome::ClosedLink { .. }));
    assert_eq!(gcs.link_urls().len(), 2);
    wait_until("left", Duration::from_secs(2), || gcs.fleet().len() == 2);

    // Forgetting the active vehicle makes another one active.
    gcs.fleet_forget(first).unwrap();
    wait_until("new active", Duration::from_secs(3), || {
        let t = gcs.target().0;
        t != 0 && t != first
    });
}

/// Sends telemetry like an autopilot whose component id isn't 1 (PX4's
/// MAV_COMP_ID), until dropped.
struct OtherComponent(Arc<std::sync::atomic::AtomicBool>);

impl OtherComponent {
    fn start(port: u16, sysid: u32, compid: u8) -> Self {
        use mavlink::dialects::ardupilotmega::*;
        let stop = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let done = stop.clone();
        std::thread::spawn(move || {
            let sock = std::net::UdpSocket::bind("127.0.0.1:0").unwrap();
            let mut sequence = 0u8;
            while !done.load(std::sync::atomic::Ordering::SeqCst) {
                for msg in [
                    MavMessage::HEARTBEAT(HEARTBEAT_DATA {
                        autopilot: MavAutopilot::MAV_AUTOPILOT_PX4,
                        mavtype: MavType::MAV_TYPE_QUADROTOR,
                        ..Default::default()
                    }),
                    MavMessage::VFR_HUD(VFR_HUD_DATA {
                        groundspeed: 7.0,
                        ..Default::default()
                    }),
                ] {
                    let mut frame = Vec::new();
                    let header = mavlink::MavHeader {
                        system_id: sysid,
                        component_id: compid,
                        sequence,
                    };
                    sequence = sequence.wrapping_add(1);
                    mavlink::write_v2_msg(&mut frame, header, &msg).unwrap();
                    let _ = sock.send_to(&frame, ("127.0.0.1", port));
                }
                sleep(Duration::from_millis(200));
            }
        });
        Self(stop)
    }
}

impl Drop for OtherComponent {
    fn drop(&mut self) {
        self.0.store(true, std::sync::atomic::Ordering::SeqCst);
    }
}

#[test]
fn an_added_vehicle_keeps_its_own_component_id() {
    let (gcs, _events) = gcs();
    gcs.set_paired([1]);
    gcs.connect(&udp(14817)).unwrap();
    let _a = sim(14817, 1, 0);
    wait_until("vehicle 1", Duration::from_secs(5), || gcs.target().0 == 1);
    let url = udp(14818).to_url();
    gcs.add_link(&udp(14818)).unwrap();
    let b = OtherComponent::start(14818, 9, 51);
    wait_until("a new vehicle to add", Duration::from_secs(5), || {
        gcs.pairing().candidates.iter().any(|c| c.sysid == 9)
    });
    // Restarted with another component id before the user adds it.
    drop(b);
    sleep(Duration::from_millis(500));
    let _b = OtherComponent::start(14818, 9, 50);
    sleep(Duration::from_millis(500));
    gcs.pair_add(9, &url).unwrap();
    wait_until("its telemetry", Duration::from_secs(5), || {
        gcs.fleet()
            .iter()
            .any(|v| v.sysid == 9 && v.compid == 50 && v.groundspeed == 7.0)
    });
}

#[test]
fn a_vehicle_disconnected_on_a_shared_link_joins_on_another() {
    let (gcs, _events) = gcs();
    gcs.set_paired([1, 2]);
    gcs.connect(&udp(14815)).unwrap();
    let _a = sim(14815, 1, 0);
    let b = sim(14815, 2, 1);
    wait_until("both vehicles", Duration::from_secs(5), || {
        gcs.fleet().len() == 2
    });
    let out = gcs.fleet_forget(2).unwrap();
    assert!(matches!(out, ForgetOutcome::Muted));
    // Still sending on the shared link: not listened to there.
    sleep(Duration::from_millis(1500));
    assert_eq!(gcs.fleet().len(), 1);
    // The user connects to it on a link of its own.
    drop(b);
    let url = udp(14816).to_url();
    gcs.expect_vehicle_on(&url);
    gcs.add_link(&udp(14816)).unwrap();
    let _b = sim(14816, 2, 1);
    wait_until("vehicle 2 on its own link", Duration::from_secs(5), || {
        gcs.fleet().iter().any(|v| v.sysid == 2 && v.link == url)
    });
}

/// A connection that drops and comes back is still the link the vehicle was
/// disconnected from, also for a message that arrives the moment it is back.
#[test]
fn a_vehicle_disconnected_on_a_shared_link_stays_away_after_a_reconnect() {
    use mavlink::dialects::ardupilotmega::{
        MavAutopilot, MavMessage, MavState, MavType, HEARTBEAT_DATA,
    };
    use std::io::Write;
    use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
    // Two vehicles behind one TCP server, talking from the first moment.
    let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = l.local_addr().unwrap().port();
    let (drop_it, opened) = (
        Arc::new(AtomicBool::new(false)),
        Arc::new(AtomicU32::new(0)),
    );
    let (cut, count) = (drop_it.clone(), opened.clone());
    std::thread::spawn(move || {
        for s in l.incoming() {
            let Ok(mut s) = s else { return };
            count.fetch_add(1, Ordering::SeqCst);
            'open: while !cut.swap(false, Ordering::SeqCst) {
                for sysid in [1u32, 2] {
                    let h = mavlink::MavHeader {
                        system_id: sysid,
                        component_id: 1,
                        sequence: 0,
                    };
                    let m = MavMessage::HEARTBEAT(HEARTBEAT_DATA {
                        mavtype: MavType::MAV_TYPE_QUADROTOR,
                        autopilot: MavAutopilot::MAV_AUTOPILOT_ARDUPILOTMEGA,
                        system_status: MavState::MAV_STATE_STANDBY,
                        mavlink_version: 3,
                        ..Default::default()
                    });
                    let mut b = Vec::new();
                    mavlink::write_v2_msg(&mut b, h, &m).unwrap();
                    if s.write_all(&b).is_err() {
                        break 'open;
                    }
                }
                sleep(Duration::from_millis(20));
            }
        }
    });
    let (gcs, _events) = gcs();
    gcs.set_paired([1, 2]);
    let link = LinkConfig::Tcp {
        host: "127.0.0.1".into(),
        port,
    };
    gcs.connect(&link).unwrap();
    let ids = || gcs.fleet().iter().map(|v| v.sysid).collect::<Vec<_>>();
    wait_until("both vehicles", Duration::from_secs(5), || ids() == [1, 2]);
    assert!(matches!(gcs.fleet_forget(2).unwrap(), ForgetOutcome::Muted));
    drop_it.store(true, Ordering::SeqCst);
    wait_until("the reconnect", Duration::from_secs(10), || {
        opened.load(Ordering::SeqCst) == 2
    });
    let t = Instant::now();
    while t.elapsed() < Duration::from_secs(2) {
        assert_eq!(ids(), [1]);
        sleep(Duration::from_millis(10));
    }
    // Opened again by the user: everything on it is heard.
    gcs.disconnect();
    gcs.connect(&link).unwrap();
    wait_until("both again", Duration::from_secs(5), || ids() == [1, 2]);
}

#[test]
fn new_vehicles_wait_to_be_added_and_id_clash() {
    let (gcs, _events) = gcs();
    // Vehicles 1 and 2 were paired in an earlier session; 2 isn't heard now.
    gcs.set_paired([1, 2]);
    gcs.connect(&udp(14830)).unwrap();
    gcs.add_link(&udp(14831)).unwrap();
    gcs.add_link(&udp(14832)).unwrap();
    let _a = sim(14830, 1, 0);
    // The paired vehicle is placed on its own link before the clash starts.
    wait_until("vehicle 1", Duration::from_secs(5), || gcs.target().0 == 1);
    let _b = sim(14831, 4, 1);
    // A second vehicle with id 1 on another link: a clash.
    let _c = sim(14832, 1, 2);
    wait_until("new vehicles seen", Duration::from_secs(10), || {
        gcs.pairing().candidates.len() == 2
    });
    // Links not added for a vehicle: new ids never join by themselves.
    sleep(Duration::from_millis(500));
    assert_eq!(gcs.fleet().len(), 1);
    let p = gcs.pairing();
    assert!(p
        .candidates
        .iter()
        .any(|c| c.sysid == 4 && c.can_add && !c.clash));
    assert!(p
        .candidates
        .iter()
        .any(|c| c.sysid == 1 && c.clash && !c.can_add));
    // The free id for a clash skips the remembered vehicle 2 (not heard now)
    // and the new vehicle 4: giving the clashing vehicle 2 is refused.
    assert_eq!(p.free_sysid, 3);
    assert!(matches!(
        gcs.pair_reassign(1, "udpin:127.0.0.1:14832", 2),
        Err(Error::SysidClash(2))
    ));
    // Commands never reach unpaired ids: vehicle 4 is not in the fleet.
    assert!(matches!(gcs.set_active(4), Err(Error::UnknownVehicle(4))));

    // The user says yes to vehicle 4.
    gcs.pair_add(4, "udpin:127.0.0.1:14831").unwrap();
    assert_eq!(gcs.fleet().len(), 2);
    assert!(gcs.paired().contains(&4));
    // The clashing id can't be added as is...
    assert!(matches!(
        gcs.pair_add(1, "udpin:127.0.0.1:14832"),
        Err(Error::SysidClash(1))
    ));
    // ...but can be given a new id and added after its reboot.
    let (_, events) = (0, _events);
    let job = gcs.pair_reassign(1, "udpin:127.0.0.1:14832", 7).unwrap();
    let r = wait_job(&events, job, 1, Duration::from_secs(30));
    assert_eq!(r[&1], "done", "{r:?}");
    // The user asked for it: it joins the fleet under its new id.
    wait_until("three in the fleet", Duration::from_secs(3), || {
        gcs.fleet().len() == 3
    });
    // The new id is on that drone's list of changes, not on the list of the
    // one it clashed with.
    assert!(gcs.param_edits().edits.is_empty());
    gcs.set_active(7).unwrap();
    let edits = gcs.param_edits().edits;
    assert_eq!(edits.len(), 1);
    assert_eq!(edits["SYSID_THISMAV"].old, 1.0);
    assert_eq!(edits["SYSID_THISMAV"].value, 7.0);
    gcs.set_active(1).unwrap();

    gcs.unpair(4).unwrap();
    assert!(!gcs.paired().contains(&4));
    assert_eq!(gcs.fleet().len(), 2);
}

#[test]
fn add_vehicle_link_adopts_its_first_vehicle_only() {
    let (gcs, _events) = gcs();
    gcs.set_paired([1]);
    gcs.connect(&udp(14860)).unwrap();
    let _a = sim(14860, 1, 0);
    wait_until("vehicle 1", Duration::from_secs(5), || gcs.target().0 == 1);

    // Add vehicle on a new port: the vehicle heard there joins by itself.
    gcs.expect_vehicle_on(&udp(14861).to_url());
    gcs.add_link(&udp(14861)).unwrap();
    let _b = sim(14861, 5, 1);
    wait_until("vehicle 5 joins", Duration::from_secs(5), || {
        gcs.fleet().iter().any(|v| v.sysid == 5)
    });
    assert!(gcs.paired().contains(&5));
    assert!(gcs.pairing().candidates.is_empty());

    // A second, unknown vehicle on that same link is not trusted: it waits.
    let _c = sim(14861, 6, 2);
    wait_until("vehicle 6 seen", Duration::from_secs(5), || {
        gcs.pairing()
            .candidates
            .iter()
            .any(|c| c.sysid == 6 && c.can_add)
    });
    sleep(Duration::from_millis(500));
    assert!(gcs.fleet().iter().all(|v| v.sysid != 6));
    assert!(matches!(gcs.set_active(6), Err(Error::UnknownVehicle(6))));

    // A link added for a vehicle whose id is taken: no join, a clash to fix.
    gcs.expect_vehicle_on(&udp(14862).to_url());
    gcs.add_link(&udp(14862)).unwrap();
    let _d = sim(14862, 1, 3);
    wait_until("clash seen", Duration::from_secs(10), || {
        gcs.pairing()
            .candidates
            .iter()
            .any(|c| c.sysid == 1 && c.clash)
    });
    assert_eq!(gcs.fleet().iter().filter(|v| v.sysid == 1).count(), 1);
    assert_eq!(
        gcs.fleet().iter().find(|v| v.sysid == 1).unwrap().link,
        udp(14860).to_url()
    );
    // Given a free id, it joins by itself: the link still waits for its vehicle.
    let (_, events) = (0, _events);
    let job = gcs.pair_reassign(1, &udp(14862).to_url(), 8).unwrap();
    let r = wait_job(&events, job, 1, Duration::from_secs(30));
    assert_eq!(r[&1], "done", "{r:?}");
    wait_until("vehicle 8 joins", Duration::from_secs(5), || {
        gcs.fleet().iter().any(|v| v.sysid == 8)
    });
}

/// Over USB or TCP the link closes when the drone restarts with its new id,
/// and is opened again. The change is done then, not failed after a minute,
/// and nothing is left of the old id on that link.
#[test]
fn id_clash_fix_when_the_restart_closes_the_link() {
    let (gcs, events) = gcs();
    gcs.set_paired([1]);
    gcs.connect(&udp(14867)).unwrap();
    let _a = sim(14867, 1, 0);
    wait_until("vehicle 1", Duration::from_secs(5), || gcs.target().0 == 1);

    let port = 15799;
    let url = tcp(port).to_url();
    gcs.expect_vehicle_on(&url);
    let h = tcp_sim(port, 1);
    let t = Instant::now();
    while gcs.add_link(&tcp(port)).is_err() {
        assert!(t.elapsed() < Duration::from_secs(5), "tcp connect");
        sleep(Duration::from_millis(50));
    }
    let b = h.join().unwrap();
    let on_b = |gcs: &Gcs| {
        let c = gcs.pairing().candidates;
        c.iter().any(|c| c.sysid == 1 && c.link == url && c.clash)
    };
    wait_until("clash", Duration::from_secs(10), || on_b(&gcs));

    let job = gcs.pair_reassign(1, &url, 7).unwrap();
    wait_until("restart", Duration::from_secs(10), || {
        events.lock().unwrap().iter().any(|e| {
            matches!(e, CoreEvent::FleetJob(j) if j.job == job
                && matches!(&j.step, FleetStep::Waiting { what } if what == "newId"))
        })
    });
    drop(b);
    wait_reopening(&events, port);
    let _b = comes_back(&gcs, port, 7);
    let r = wait_job(&events, job, 1, Duration::from_secs(5));
    assert_eq!(r[&1], "done", "{r:?}");
    assert!(!on_b(&gcs));
    let fleet = gcs.fleet();
    assert!(fleet.iter().any(|v| v.sysid == 1 && v.link != url));
    assert!(fleet.iter().any(|v| v.sysid == 7 && v.link == url));
}

/// ArduPilot 4.7 uses a new MAV_SYSID as soon as it is set, without a reboot,
/// and its reply already comes from the new id. The clash fix must see that
/// reply (from either id, on the vehicle's own link) instead of retrying the
/// old id, which no longer answers.
#[test]
fn id_clash_fix_on_ardupilot_47() {
    let (gcs, events) = gcs();
    gcs.set_paired([1]);
    gcs.connect(&udp(14865)).unwrap();
    gcs.add_link(&udp(14866)).unwrap();
    let opts = |sysid, index| SimOptions {
        sysid,
        home: fleet_home(index),
        board: index as u8,
        ardupilot_47: true,
        ..Default::default()
    };
    let _a = Sim::start_with("udpout:127.0.0.1:14865", opts(1, 0)).unwrap();
    wait_until("vehicle 1", Duration::from_secs(5), || gcs.target().0 == 1);
    let _b = Sim::start_with("udpout:127.0.0.1:14866", opts(1, 1)).unwrap();
    wait_until("clash", Duration::from_secs(10), || {
        gcs.pairing()
            .candidates
            .iter()
            .any(|c| c.sysid == 1 && c.clash)
    });
    let job = gcs.pair_reassign(1, "udpin:127.0.0.1:14866", 3).unwrap();
    let r = wait_job(&events, job, 1, Duration::from_secs(30));
    assert_eq!(r[&1], "done", "{r:?}");
    // Vehicle 1 on the first link was never touched.
    assert!(gcs
        .fleet()
        .iter()
        .any(|v| v.sysid == 1 && v.link == "udpin:127.0.0.1:14865"));
    wait_until(
        "in the fleet with the new id",
        Duration::from_secs(3),
        || {
            gcs.fleet()
                .iter()
                .any(|v| v.sysid == 3 && v.link == "udpin:127.0.0.1:14866")
        },
    );
    assert!(gcs.param_edits().edits.is_empty());
    gcs.set_active(3).unwrap();
    assert_eq!(gcs.param_edits().edits["MAV_SYSID"].value, 3.0);
}

/// Distance in metres between two points (small distances).
fn dist_m(a: (f64, f64), b: (f64, f64)) -> f64 {
    let dn = (b.0 - a.0).to_radians() * 6_371_000.0;
    let de = (b.1 - a.1).to_radians() * 6_371_000.0 * a.0.to_radians().cos();
    (dn * dn + de * de).sqrt()
}

#[test]
fn map_commands_fly_to_point_camera_and_home() {
    let (_sims, gcs, events) = fleet3(14840);

    // Fly To on the ground is skipped: it needs a flying vehicle.
    let here = gcs.fleet()[0].clone();
    let job = gcs
        .fleet_run(
            FleetAction::FlyTo {
                lat: here.lat,
                lon: here.lon,
                alt: 20.0,
                points: Vec::new(),
            },
            vec![1],
        )
        .unwrap();
    let r = wait_job(&events, job, 1, Duration::from_secs(5));
    assert_eq!(r[&1], "skipped:disarmed");

    let job = gcs
        .fleet_run(
            FleetAction::Takeoff {
                alt: 10.0,
                alts: Vec::new(),
            },
            vec![1, 2],
        )
        .unwrap();
    let r = wait_job(&events, job, 2, Duration::from_secs(20));
    assert!(r.values().all(|s| s == "done"), "{r:?}");

    // Each vehicle gets its own point (formation kept), 40 m north of where it is.
    let pos: BTreeMap<u8, (f64, f64)> = gcs
        .fleet()
        .iter()
        .map(|v| (v.sysid, (v.lat, v.lon)))
        .collect();
    let north = (40.0f64 / 6_371_000.0).to_degrees();
    let points: Vec<(u8, f64, f64, f32)> = [1u8, 2]
        .iter()
        .map(|s| (*s, pos[s].0 + north, pos[s].1, 15.0))
        .collect();
    let job = gcs
        .fleet_run(
            FleetAction::FlyTo {
                lat: 0.0,
                lon: 0.0,
                alt: 15.0,
                points: points.clone(),
            },
            vec![1, 2],
        )
        .unwrap();
    let r = wait_job(&events, job, 2, Duration::from_secs(10));
    assert!(r.values().all(|s| s == "done"), "{r:?}");
    assert!(gcs
        .fleet()
        .iter()
        .filter(|v| v.sysid <= 2)
        .all(|v| v.mode == "GUIDED"));
    wait_until("both at their points", Duration::from_secs(30), || {
        gcs.fleet().iter().filter(|v| v.sysid <= 2).all(|v| {
            let p = points.iter().find(|p| p.0 == v.sysid).unwrap();
            dist_m((v.lat, v.lon), (p.1, p.2)) < 3.0
        })
    });

    // Point camera, take a picture, aim the gimbal, stop pointing.
    for action in [
        FleetAction::Roi {
            lat: here.lat,
            lon: here.lon,
            alt: 0.0,
            alts: vec![(2, 25.0)],
            aims: vec![],
        },
        FleetAction::TriggerCamera,
        FleetAction::Gimbal {
            pitch: -90.0,
            yaw: 0.0,
        },
        FleetAction::RoiNone,
    ] {
        let job = gcs.fleet_run(action.clone(), vec![1, 2]).unwrap();
        let r = wait_job(&events, job, 2, Duration::from_secs(5));
        assert!(r.values().all(|s| s == "done"), "{action:?}: {r:?}");
    }

    // Move home of the third vehicle (on the ground).
    let v3 = gcs.fleet().into_iter().find(|v| v.sysid == 3).unwrap();
    let new_home = (v3.lat + north, v3.lon);
    let job = gcs
        .fleet_run(
            FleetAction::SetHome {
                lat: new_home.0,
                lon: new_home.1,
                alt: None,
            },
            vec![3],
        )
        .unwrap();
    let r = wait_job(&events, job, 1, Duration::from_secs(5));
    assert_eq!(r[&3], "done");
    wait_until("the new home", Duration::from_secs(5), || {
        let v = gcs.fleet().into_iter().find(|v| v.sysid == 3).unwrap();
        dist_m((v.home_lat, v.home_lon), new_home) < 0.5
    });
}

/// Four copters at different heights, each with its own mission. "Mission"
/// and "Hold to stop all" reach every vehicle at the same moment, and every
/// vehicle starts moving at once: none waits for another's acknowledgement,
/// and a vehicle already flying doesn't stop to climb or sink to the mission's
/// takeoff height first.
#[test]
fn mission_and_stop_start_all_vehicles_at_once() {
    use mavcraft_core::mission::{cmd, renumber, MissionItem, FRAME_GLOBAL};

    let ids = [1u8, 2, 3, 4];
    let base = 14870;
    let timed: TimedSteps = Arc::new(Mutex::new(Vec::new()));
    let t = timed.clone();
    let events: Events = Arc::new(Mutex::new(Vec::new()));
    let ev = events.clone();
    let gcs = Gcs::new(Arc::new(move |e| {
        if let CoreEvent::FleetJob(j) = &e {
            t.lock()
                .unwrap()
                .push((Instant::now(), j.job, j.sysid, j.step.clone()));
        }
        ev.lock().unwrap().push(e);
    }));
    gcs.pair_trusted(&ids);
    let mut sims = Vec::new();
    for (i, id) in ids.iter().enumerate() {
        let port = base + i as u16;
        if i == 0 {
            gcs.connect(&udp(port)).unwrap();
        } else {
            gcs.add_link(&udp(port)).unwrap();
        }
        sims.push(sim(port, *id, i));
    }
    wait_until("four vehicles", Duration::from_secs(5), || {
        gcs.fleet().iter().filter(|v| v.has_home).count() == 4
    });

    // A mission for each: take off to 15 m, then two legs 150 m out.
    for v in gcs.fleet() {
        gcs.set_active(v.sysid).unwrap();
        let (lat, lon) = (v.home_lat, v.home_lon);
        let mut items = vec![
            MissionItem {
                frame: FRAME_GLOBAL,
                ..MissionItem::waypoint(0, lat, lon, 0.0)
            },
            MissionItem {
                command: cmd::NAV_TAKEOFF,
                ..MissionItem::waypoint(0, 0.0, 0.0, 15.0)
            },
            MissionItem::waypoint(0, lat + 0.0014, lon, 30.0),
            MissionItem::waypoint(0, lat + 0.0014, lon + 0.002, 30.0),
            MissionItem {
                command: cmd::NAV_RETURN_TO_LAUNCH,
                ..MissionItem::waypoint(0, 0.0, 0.0, 0.0)
            },
        ];
        renumber(&mut items);
        gcs.mission_upload(&items).unwrap();
    }

    // Up to four different heights, like a swarm mid-flight.
    let alts: Vec<(u8, f32)> = ids.iter().map(|s| (*s, 18.0 + 8.0 * *s as f32)).collect();
    let job = gcs
        .fleet_run(
            FleetAction::Takeoff {
                alt: 20.0,
                alts: alts.clone(),
            },
            ids.to_vec(),
        )
        .unwrap();
    let r = wait_job(&events, job, 4, Duration::from_secs(20));
    assert!(r.values().all(|s| s == "done"), "{r:?}");
    wait_until("all at their heights", Duration::from_secs(30), || {
        gcs.fleet().iter().all(|v| {
            let want = alts.iter().find(|a| a.0 == v.sysid).unwrap().1;
            (v.alt_rel - want).abs() < 1.0 && v.groundspeed < 0.3
        })
    });

    // Send one command to all four; check it went out to every vehicle at
    // once and that every vehicle starts moving within moments.
    let all_move_together = |action: FleetAction, label: &str| {
        let still: BTreeMap<u8, (f64, f64)> = gcs
            .fleet()
            .iter()
            .map(|v| (v.sysid, (v.lat, v.lon)))
            .collect();
        let sent = Instant::now();
        let job = gcs.fleet_run(action, ids.to_vec()).unwrap();
        let r = wait_job(&events, job, 4, Duration::from_secs(10));
        assert!(r.values().all(|s| s == "done"), "{label}: {r:?}");
        let first_send: BTreeMap<u8, Instant> = timed
            .lock()
            .unwrap()
            .iter()
            .filter(|e| e.1 == job && matches!(e.3, FleetStep::Sending { .. }))
            .fold(BTreeMap::new(), |mut m, e| {
                m.entry(e.2).or_insert(e.0);
                m
            });
        assert_eq!(
            first_send.len(),
            4,
            "{label}: every vehicle got the command"
        );
        let spread = first_send
            .values()
            .max()
            .unwrap()
            .duration_since(*first_send.values().min().unwrap());
        assert!(
            spread < Duration::from_millis(250),
            "{label}: sends spread over {spread:?}"
        );

        let mut moved: BTreeMap<u8, Duration> = BTreeMap::new();
        wait_until("every vehicle moving", Duration::from_secs(10), || {
            for v in gcs.fleet() {
                if dist_m(still[&v.sysid], (v.lat, v.lon)) > 3.0 {
                    moved.entry(v.sysid).or_insert(sent.elapsed());
                }
            }
            moved.len() == 4
        });
        let first = *moved.values().min().unwrap();
        let last = *moved.values().max().unwrap();
        assert!(
            last - first < Duration::from_millis(1500),
            "{label}: vehicles started {moved:?} after the command"
        );
    };

    // From four heights, all four leave for their first waypoint together.
    all_move_together(FleetAction::StartMission, "mission");

    // Hold to stop all reaches every vehicle at once.
    sleep(Duration::from_secs(4));
    let job = gcs.fleet_run(FleetAction::Hold, ids.to_vec()).unwrap();
    let r = wait_job(&events, job, 4, Duration::from_secs(5));
    assert!(r.values().all(|s| s == "done"), "hold: {r:?}");
    let ends: Vec<Instant> = timed
        .lock()
        .unwrap()
        .iter()
        .filter(|e| e.1 == job && matches!(e.3, FleetStep::Done))
        .map(|e| e.0)
        .collect();
    let spread = ends
        .iter()
        .max()
        .unwrap()
        .duration_since(*ends.iter().min().unwrap());
    assert!(
        spread < Duration::from_millis(500),
        "hold confirmed over {spread:?}"
    );
    wait_until("all stopped", Duration::from_secs(10), || {
        gcs.fleet()
            .iter()
            .all(|v| v.mode == "BRAKE" && v.groundspeed < 0.3)
    });

    // Mission again resumes every vehicle where it stopped, all at once.
    let before: BTreeMap<u8, u16> = gcs
        .fleet()
        .iter()
        .map(|v| (v.sysid, v.wp_current))
        .collect();
    all_move_together(FleetAction::StartMission, "resume");
    for v in gcs.fleet() {
        assert!(
            v.wp_current >= before[&v.sysid],
            "#{} went back to {}",
            v.sysid,
            v.wp_current
        );
        assert!(v.wp_current >= 2, "#{} restarted its mission", v.sysid);
    }
    drop(sims);
}

/// A simulator that says it holds no mission, and one leg to write to it.
fn without_a_mission(port: u16) -> (Sim, Gcs, Events, Vec<MissionItem>) {
    let (gcs, events) = gcs();
    gcs.connect(&udp(port)).unwrap();
    let sim = Sim::start_with(
        &format!("udpout:127.0.0.1:{port}"),
        SimOptions {
            tells_mission: true,
            ..Default::default()
        },
    )
    .unwrap();
    wait_until("no mission on board", Duration::from_secs(10), || {
        let v = gcs.fleet();
        v.first()
            .is_some_and(|v| v.mission_state == 1 && v.has_home)
            && gcs.telemetry().mission_state == 1
    });
    let v = gcs.fleet().remove(0);
    let mut items = vec![
        MissionItem {
            frame: FRAME_GLOBAL,
            ..MissionItem::waypoint(0, v.home_lat, v.home_lon, 0.0)
        },
        MissionItem::waypoint(0, v.home_lat + 0.0014, v.home_lon, 30.0),
    ];
    mavcraft_core::mission::renumber(&mut items);
    (sim, gcs, events, items)
}

/// Fly mission on a vehicle that says it holds none: it stays on the ground,
/// disarmed, instead of taking off and refusing the mission in the air.
#[test]
fn fly_mission_does_not_take_off_without_a_mission() {
    let (_sim, gcs, events, items) = without_a_mission(14988);
    let fly = || FleetAction::FlyMission {
        alt: 10.0,
        alts: vec![],
    };
    let job = gcs.fleet_run(fly(), vec![1]).unwrap();
    let r = wait_job(&events, job, 1, Duration::from_secs(10));
    assert_eq!(r[&1], "skipped:noMission");
    assert!(gcs.fleet().iter().all(|v| !v.armed && !v.airborne));

    // Written now, and flown at once: the vehicle's word from before the
    // write doesn't stop it.
    gcs.mission_upload(&items).unwrap();
    let job = gcs.fleet_run(fly(), vec![1]).unwrap();
    let r = wait_job(&events, job, 1, Duration::from_secs(30));
    assert_eq!(r[&1], "done");
    assert!(gcs.fleet()[0].armed);
}

/// The same for the active vehicle's arm and start mission.
#[test]
fn arm_and_start_mission_does_not_arm_without_a_mission() {
    let (_sim, gcs, _events, items) = without_a_mission(14989);
    assert!(matches!(gcs.arm_and_start_mission(), Err(Error::NoMission)));
    assert!(!gcs.telemetry().armed);
    gcs.mission_upload(&items).unwrap();
    gcs.arm_and_start_mission().unwrap();
    assert!(gcs.telemetry().armed);
}

/// When each vehicle was first sent something in `job`, measured from `t0`
/// (polled, so accurate to ~50 ms).
fn first_send(
    events: &Events,
    job: u64,
    t0: Instant,
    n: usize,
    timeout: Duration,
) -> BTreeMap<u8, Duration> {
    let mut at = BTreeMap::new();
    wait_until("first sends", timeout, || {
        for e in events.lock().unwrap().iter() {
            if let CoreEvent::FleetJob(j) = e {
                if j.job == job && matches!(j.step, FleetStep::Sending { .. }) {
                    at.entry(j.sysid).or_insert(t0.elapsed());
                }
            }
        }
        at.len() == n
    });
    at
}

#[test]
fn spaced_takeoff_starts_vehicles_one_after_another() {
    let (_sims, gcs, events) = fleet3(14890);

    // 2 s apart: #1 now, #2 after 2 s, #3 after 4 s.
    let t0 = Instant::now();
    let job = gcs
        .fleet_run_spaced(
            FleetAction::Takeoff {
                alt: 10.0,
                alts: vec![],
            },
            vec![1, 2, 3],
            2.0,
        )
        .unwrap();
    let at = first_send(&events, job, t0, 3, Duration::from_secs(20));
    assert!(at[&1] < Duration::from_millis(500), "{at:?}");
    assert!(
        at[&2] >= Duration::from_millis(1950) && at[&2] < Duration::from_millis(2600),
        "{at:?}"
    );
    assert!(
        at[&3] >= Duration::from_millis(3950) && at[&3] < Duration::from_millis(4600),
        "{at:?}"
    );
    let r = wait_job(&events, job, 3, Duration::from_secs(30));
    assert!(r.values().all(|s| s == "done"), "{r:?}");
    // Waiting vehicles said so. Each vehicle reports from its own thread,
    // started together, so the two reports can arrive in either order.
    let mut turns: Vec<u8> = events
        .lock()
        .unwrap()
        .iter()
        .filter_map(|e| match e {
            CoreEvent::FleetJob(j) if j.job == job => match &j.step {
                FleetStep::Waiting { what } if what == "turn" => Some(j.sysid),
                _ => None,
            },
            _ => None,
        })
        .collect();
    turns.sort();
    assert_eq!(turns, vec![2, 3]);
    wait_until("airborne", Duration::from_secs(15), || {
        gcs.fleet().iter().all(|v| v.airborne)
    });

    // Land, then a spaced mission start that is overtaken: #3 is still
    // waiting its turn when Hold reaches it, and never starts the mission.
    let job = gcs.fleet_run(FleetAction::Hold, vec![1, 2, 3]).unwrap();
    let r = wait_job(&events, job, 3, Duration::from_secs(10));
    assert!(r.values().all(|s| s == "done"), "{r:?}");
    let job = gcs
        .fleet_run_spaced(FleetAction::StartMission, vec![1, 2, 3], 30.0)
        .unwrap();
    sleep(Duration::from_millis(500));
    let hold = gcs.fleet_run(FleetAction::Hold, vec![3]).unwrap();
    wait_until("#3 dropped out", Duration::from_secs(5), || {
        job_results(&events, job).contains_key(&3)
    });
    let r = job_results(&events, job);
    assert_eq!(r[&3], "failed:superseded");
    let h = wait_job(&events, hold, 1, Duration::from_secs(5));
    assert_eq!(h[&3], "skipped:alreadyInMode");
    assert_ne!(
        gcs.fleet().iter().find(|v| v.sysid == 3).unwrap().mode,
        "AUTO"
    );
}

/// Orbit here: the simulated PX4 takes DO_ORBIT, flies the circle and follows
/// a changed radius. An ArduCopter is refused and stays as it was: its Circle
/// mode would take climb and descent from the throttle stick.
#[test]
fn orbit_here_px4_but_not_ardupilot_copter() {
    let (gcs, events) = gcs();
    gcs.pair_trusted(&[1, 2]);
    gcs.connect(&udp(14895)).unwrap();
    gcs.add_link(&udp(14896)).unwrap();
    let _ap = sim(14895, 1, 0);
    let _px4 = Sim::start_with(
        "udpout:127.0.0.1:14896",
        SimOptions {
            sysid: 2,
            home: fleet_home(1),
            px4: true,
            ..Default::default()
        },
    )
    .unwrap();
    wait_until("two vehicles", Duration::from_secs(5), || {
        gcs.fleet().len() == 2
    });
    let v = |s: u8| gcs.fleet().into_iter().find(|v| v.sysid == s).unwrap();
    // The centre 25 m north of where the vehicle is.
    let north = |s: u8| (v(s).lat + 25.0 / 111_320.0, v(s).lon);
    let orbit = |sysid: u8, at: (f64, f64), radius: f32, clockwise: bool, adjust: bool| {
        gcs.fleet_run(
            FleetAction::Orbit {
                lat: at.0,
                lon: at.1,
                radius,
                clockwise,
                speed: 5.0,
                alt: Some(15.0),
                adjust,
            },
            vec![sysid],
        )
        .unwrap()
    };
    // On the ground it is skipped.
    let job = orbit(2, north(2), 20.0, true, false);
    let r = wait_job(&events, job, 1, Duration::from_secs(5));
    assert_eq!(r[&2], "skipped:disarmed");

    let job = gcs
        .fleet_run(
            FleetAction::Takeoff {
                alt: 15.0,
                alts: Vec::new(),
            },
            vec![1, 2],
        )
        .unwrap();
    let r = wait_job(&events, job, 2, Duration::from_secs(25));
    assert!(r.values().all(|s| s == "done"), "{r:?}");
    wait_until("airborne", Duration::from_secs(15), || {
        gcs.fleet().iter().all(|v| v.airborne && v.alt_rel > 12.0)
    });

    // ArduCopter: not offered, and refused whoever asks, also as a radius
    // change while the pilot circles.
    assert!(v(1).commands.orbit.is_none());
    let mode = v(1).mode;
    let job = orbit(1, north(1), 20.0, true, false);
    let r = wait_job(&events, job, 1, Duration::from_secs(5));
    assert!(r[&1].starts_with("failed:"), "{r:?}");
    assert_eq!(v(1).mode, mode);
    let job = gcs
        .fleet_run(
            FleetAction::Mode {
                mode: "CIRCLE".into(),
            },
            vec![1],
        )
        .unwrap();
    let r = wait_job(&events, job, 1, Duration::from_secs(5));
    assert_eq!(r[&1], "done", "Circle stays a mode the pilot can pick");
    let job = orbit(1, north(1), 40.0, true, true);
    let r = wait_job(&events, job, 1, Duration::from_secs(5));
    assert!(r[&1].starts_with("failed:"), "{r:?}");

    // PX4: a radius outside the limits is refused.
    let centre = north(2);
    let job = orbit(2, centre, 1.0, false, false);
    let r = wait_job(&events, job, 1, Duration::from_secs(5));
    assert!(r[&2].starts_with("failed:"), "{r:?}");

    // DO_ORBIT, Orbit mode, out to 30 m counter-clockwise, then dragged to 45 m.
    for (radius, adjust) in [(30.0, false), (45.0, true)] {
        let job = orbit(2, centre, radius, false, adjust);
        let r = wait_job(&events, job, 1, Duration::from_secs(10));
        assert_eq!(r[&2], "done");
        assert_eq!(v(2).mode, "ORBIT");
        wait_until("PX4 on the circle", Duration::from_secs(30), || {
            (dist_m((v(2).lat, v(2).lon), centre) - radius as f64).abs() < 3.0
        });
    }

    // The pilot ends the orbit: a late radius change is refused, not turned
    // into a new orbit.
    let job = gcs
        .fleet_run(
            FleetAction::Mode {
                mode: "HOLD".into(),
            },
            vec![2],
        )
        .unwrap();
    assert_eq!(
        wait_job(&events, job, 1, Duration::from_secs(5))[&2],
        "done"
    );
    let job = orbit(2, centre, 40.0, true, true);
    let r = wait_job(&events, job, 1, Duration::from_secs(5));
    assert!(r[&2].starts_with("failed:rejected"), "{r:?}");
    assert_eq!(v(2).mode, "HOLD");
}

/// Forwards one simulator to two ground station ports, like UAVcast sending
/// a drone both over its direct link and to a UDP destination: the same
/// vehicle on two links. Replies from either port go back to the simulator.
struct Fanout {
    stop: Arc<std::sync::atomic::AtomicBool>,
    /// The port nothing reaches any more (that link is down), 0 for none.
    down: Arc<std::sync::atomic::AtomicU16>,
}

impl Fanout {
    fn start(listen: u16, to: [u16; 2]) -> Fanout {
        Self::start_with(listen, to, false)
    }

    /// As a vehicle on two of its own ports: the attitudes go to one port or
    /// the other, never the same one to both.
    fn own_ports(listen: u16, to: [u16; 2]) -> Fanout {
        Self::start_with(listen, to, true)
    }

    fn start_with(listen: u16, to: [u16; 2], own_ports: bool) -> Fanout {
        use std::net::{SocketAddr, UdpSocket};
        use std::sync::atomic::{AtomicBool, AtomicU16, Ordering};
        let stop = Arc::new(AtomicBool::new(false));
        let down = Arc::new(AtomicU16::new(0));
        let input = Arc::new(UdpSocket::bind(("127.0.0.1", listen)).unwrap());
        input
            .set_read_timeout(Some(Duration::from_millis(100)))
            .unwrap();
        let sim_addr: Arc<Mutex<Option<SocketAddr>>> = Arc::new(Mutex::new(None));
        let outs: Vec<Arc<UdpSocket>> = to
            .iter()
            .map(|p| {
                let s = UdpSocket::bind("127.0.0.1:0").unwrap();
                s.connect(("127.0.0.1", *p)).unwrap();
                s.set_read_timeout(Some(Duration::from_millis(100)))
                    .unwrap();
                Arc::new(s)
            })
            .collect();
        {
            let (stop, input, outs, sim_addr) =
                (stop.clone(), input.clone(), outs.clone(), sim_addr.clone());
            let down = down.clone();
            std::thread::spawn(move || {
                let mut buf = [0u8; 2048];
                let mut attitudes = 0;
                while !stop.load(Ordering::SeqCst) {
                    if let Ok((n, from)) = input.recv_from(&mut buf) {
                        *sim_addr.lock().unwrap() = Some(from);
                        let down = down.load(Ordering::SeqCst);
                        // MAVLink 2, ATTITUDE.
                        let mut only = None;
                        if own_ports && n > 10 && buf[0] == 0xfd && buf[7..10] == [30, 0, 0] {
                            attitudes += 1;
                            only = Some(to[attitudes % 2]);
                        }
                        for (o, port) in outs.iter().zip(to) {
                            if port != down && only.is_none_or(|p| p == port) {
                                let _ = o.send(&buf[..n]);
                            }
                        }
                    }
                }
            });
        }
        for o in outs {
            let (stop, input, sim_addr) = (stop.clone(), input.clone(), sim_addr.clone());
            std::thread::spawn(move || {
                let mut buf = [0u8; 2048];
                while !stop.load(Ordering::SeqCst) {
                    if let Ok(n) = o.recv(&mut buf) {
                        if let Some(a) = *sim_addr.lock().unwrap() {
                            let _ = input.send_to(&buf[..n], a);
                        }
                    }
                }
            });
        }
        Fanout { stop, down }
    }
}

impl Drop for Fanout {
    fn drop(&mut self) {
        self.stop.store(true, std::sync::atomic::Ordering::SeqCst);
    }
}

/// The links on which fleet vehicle `sysid` is heard beside its own.
fn second_link(gcs: &Gcs, sysid: u8) -> Vec<String> {
    let all = gcs.pairing().second_links;
    all.into_iter()
        .filter(|l| l.sysid == sysid)
        .map(|l| l.link)
        .collect()
}

#[test]
fn same_vehicle_on_two_links_is_not_an_id_clash() {
    let (gcs, events) = gcs();
    gcs.set_paired([3]);
    gcs.connect(&udp(14970)).unwrap();
    gcs.add_link(&udp(14971)).unwrap();
    let noisy = |sysid, index| SimOptions {
        sysid,
        home: fleet_home(index),
        imu_noise: true,
        ..Default::default()
    };
    let relay = Fanout::start(14972, [14970, 14971]);
    let _a = Sim::start_with("udpout:127.0.0.1:14972", noisy(3, 0)).unwrap();
    wait_until("vehicle 3", Duration::from_secs(5), || gcs.target().0 == 3);
    // Heard on both links for a while: never offered as a clash.
    let t = Instant::now();
    while t.elapsed() < Duration::from_secs(8) {
        let p = gcs.pairing();
        assert!(
            p.candidates.iter().all(|c| !c.clash),
            "the same vehicle shown as a clash: {:?}",
            p.candidates
        );
        sleep(Duration::from_millis(50));
    }
    assert_eq!(gcs.fleet().len(), 1);
    // The user is told once that it comes in on two links.
    let told = events.lock().unwrap().iter().any(|e| {
        matches!(e, CoreEvent::SameVehicleTwoLinks { sysid: 3, used, ignored }
            if used != ignored && [used, ignored].iter().all(|u| u.contains("1497")))
    });
    assert!(told, "no SameVehicleTwoLinks event");
    let other = second_link(&gcs, 3);
    assert_eq!(other.len(), 1, "heard on its second link: {other:?}");
    let own = gcs.fleet()[0].link.clone();
    assert_ne!(other[0], own);

    // A different vehicle with the same id on a third link is still a clash.
    gcs.add_link(&udp(14973)).unwrap();
    let _b = Sim::start_with("udpout:127.0.0.1:14973", noisy(3, 1)).unwrap();
    wait_until("clash", Duration::from_secs(10), || {
        gcs.pairing()
            .candidates
            .iter()
            .any(|c| c.sysid == 3 && c.clash && c.link == "udpin:127.0.0.1:14973")
    });
    assert_eq!(gcs.fleet().len(), 1);

    // Its second link goes quiet: no longer one.
    assert_eq!(second_link(&gcs, 3), other);
    let port = if own.ends_with("14970") { 14971 } else { 14970 };
    relay.down.store(port, std::sync::atomic::Ordering::SeqCst);
    wait_until("second link gone", Duration::from_secs(20), || {
        second_link(&gcs, 3).is_empty()
    });
}

/// UAVcast sending one drone over two links: the log has each message once,
/// and goes on from the other link when the one in use goes quiet.
#[test]
fn a_vehicle_on_two_links_is_logged_once() {
    let dir = std::env::temp_dir().join(format!("mavcraft-twolinks-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let (gcs, _events) = gcs();
    let opts = LogOptions {
        keep_unarmed: true,
        ..LogOptions::default()
    };
    gcs.configure_logging(true, Some(dir.clone()), opts);
    gcs.set_paired([3]);
    gcs.connect(&udp(14786)).unwrap();
    gcs.add_link(&udp(14787)).unwrap();
    let relay = Fanout::start(14788, [14786, 14787]);
    let _a = Sim::start_with(
        "udpout:127.0.0.1:14788",
        SimOptions {
            sysid: 3,
            imu_noise: true,
            ..Default::default()
        },
    )
    .unwrap();
    wait_until("vehicle 3", Duration::from_secs(5), || gcs.target().0 == 3);
    sleep(Duration::from_secs(1));
    let from = now_us();
    let own = gcs.fleet()[0].link.clone();
    let (port, other) = match own.ends_with("14786") {
        true => (14786, 14787),
        false => (14787, 14786),
    };
    // Its camera is only on the other link.
    let camera = std::net::UdpSocket::bind("127.0.0.1:0").unwrap();
    for _ in 0..8 {
        let id = MavHeader {
            system_id: 3,
            component_id: 100,
            sequence: 0,
        };
        let raw = encode(id, &MavMessage::HEARTBEAT(Default::default()));
        camera.send_to(&raw, ("127.0.0.1", other)).unwrap();
        sleep(Duration::from_millis(500));
    }
    let cut = now_us();
    relay.down.store(port, std::sync::atomic::Ordering::SeqCst);
    sleep(Duration::from_secs(5));
    let path = gcs.log_status().path.expect("a log");
    gcs.disconnect();

    let log = Tlog::open(std::path::Path::new(&path)).unwrap();
    // The simulator's noise makes every attitude another one.
    let attitudes = |a: u64, b: u64| {
        let all: Vec<String> = log
            .frames
            .iter()
            .filter(|f| f.sysid == 3 && f.msgid == 30 && (a..b).contains(&f.t_us))
            .map(|f| format!("{:?}", log.decode(f).unwrap().1))
            .collect();
        let each: std::collections::BTreeSet<&String> = all.iter().collect();
        (all.len(), each.len())
    };
    let (all, each) = attitudes(from, cut);
    assert!(all > 10, "{all} attitudes");
    assert_eq!(all, each, "attitudes logged more than once");
    let of_camera = log.frames.iter().filter(|f| f.compid == 100).count();
    assert_eq!(of_camera, 8, "the camera on the other link");
    let (after, _) = attitudes(cut + 3_000_000, u64::MAX);
    assert!(after > 5, "the other link isn't logged: {after}");
    let _ = std::fs::remove_dir_all(&dir);
}

/// USB and a telemetry radio to one vehicle: each port gets messages of its
/// own, so no attitude comes on both links. The flight controller's serial
/// and the moment it started tell. It was called another drone with the same id, and
/// "Give ID" beside it restarted and renumbered the drone in use.
#[test]
fn one_vehicle_on_two_of_its_ports_is_not_an_id_clash() {
    let (gcs, events) = gcs();
    gcs.set_paired([3]);
    gcs.connect(&udp(14780)).unwrap();
    gcs.add_link(&udp(14781)).unwrap();
    let board = |board| SimOptions {
        sysid: 3,
        board,
        ..Default::default()
    };
    let _ports = Fanout::own_ports(14782, [14780, 14781]);
    let _a = Sim::start_with("udpout:127.0.0.1:14782", board(0)).unwrap();
    wait_until("vehicle 3", Duration::from_secs(5), || gcs.target().0 == 3);
    let clash = |port: u16| {
        let url = format!("udpin:127.0.0.1:{port}");
        gcs.pairing()
            .candidates
            .iter()
            .any(|c| c.sysid == 3 && c.clash && c.link == url)
    };
    let t = Instant::now();
    while t.elapsed() < Duration::from_secs(8) {
        assert!(
            !clash(14780) && !clash(14781),
            "its other port shown as a clash"
        );
        sleep(Duration::from_millis(50));
    }
    let told = events
        .lock()
        .unwrap()
        .iter()
        .filter(|e| matches!(e, CoreEvent::SameVehicleTwoLinks { sysid: 3, .. }))
        .count();
    assert_eq!(told, 1, "the user is told once");
    let other = second_link(&gcs, 3);
    assert_eq!(other.len(), 1, "heard on its second link: {other:?}");
    assert_ne!(other[0], gcs.fleet()[0].link);

    // Still clashes: another flight controller with the same id, and one that
    // reports the same serial (simulators can) but started later.
    gcs.add_link(&udp(14783)).unwrap();
    gcs.add_link(&udp(14784)).unwrap();
    let _b = Sim::start_with("udpout:127.0.0.1:14783", board(1)).unwrap();
    let _c = Sim::start_with("udpout:127.0.0.1:14784", board(0)).unwrap();
    wait_until("two clashes", Duration::from_secs(20), || {
        clash(14783) && clash(14784)
    });
    sleep(Duration::from_secs(3));
    assert!(clash(14783) && clash(14784));
    assert_eq!(gcs.fleet().len(), 1);
    assert_eq!(second_link(&gcs, 3), other, "a clash is no second link");
}

/// One of the two links to a vehicle goes down: the vehicle still heard on
/// the other is not "another vehicle with the same id".
#[test]
fn losing_one_of_two_links_is_not_an_id_clash() {
    let (gcs, _events) = gcs();
    gcs.set_paired([3]);
    gcs.connect(&udp(14975)).unwrap();
    gcs.add_link(&udp(14976)).unwrap();
    let relay = Fanout::start(14977, [14975, 14976]);
    let _a = Sim::start_with(
        "udpout:127.0.0.1:14977",
        SimOptions {
            sysid: 3,
            imu_noise: true,
            ..Default::default()
        },
    )
    .unwrap();
    wait_until("vehicle 3", Duration::from_secs(5), || gcs.target().0 == 3);
    sleep(Duration::from_secs(4));
    // Cut the link it was placed on, whichever of the two heard it first.
    let used = gcs.fleet()[0].link.clone();
    let port = if used.ends_with("14975") {
        14975
    } else {
        14976
    };
    assert_eq!(used, udp(port).to_url());
    relay.down.store(port, std::sync::atomic::Ordering::SeqCst);
    let t = Instant::now();
    while t.elapsed() < Duration::from_secs(15) {
        let p = gcs.pairing();
        assert!(
            p.candidates.iter().all(|c| !c.clash),
            "its own second link shown as a clash after {:?}",
            t.elapsed()
        );
        sleep(Duration::from_millis(100));
    }
}

/// A built-in simulator's link is pinned to the simulator's own id: a real
/// vehicle heard there (even one with a remembered id, even before the
/// simulator itself) never joins the fleet and isn't offered to add.
fn pinned_link_takes_only_its_vehicle(paired: &[u8], port: u16) {
    let (gcs, _events) = gcs();
    gcs.set_paired(paired.iter().copied());
    let url = udp(port).to_url();
    gcs.connect_pinned(&udp(port), Some(5)).unwrap();
    assert!(gcs.fleet().is_empty());
    // Other senders arrive first: a remembered id and an unknown one.
    let _real = sim(port, 3, 0);
    let _other = sim(port, 7, 1);
    sleep(Duration::from_millis(1500));
    assert!(gcs.fleet().is_empty(), "{:?}", gcs.fleet());
    let _sim = sim(port, 5, 2);
    wait_until("the simulator joins", Duration::from_secs(5), || {
        gcs.fleet().iter().any(|v| v.sysid == 5)
    });
    sleep(Duration::from_millis(1500));
    let ids: Vec<u8> = gcs.fleet().iter().map(|v| v.sysid).collect();
    assert_eq!(ids, vec![5]);
    assert!(gcs.fleet()[0].sim);
    assert!(gcs.fleet()[0].on_sim_link);
    let _ = url;
    assert!(
        gcs.pairing().candidates.is_empty(),
        "{:?}",
        gcs.pairing().candidates.len()
    );
    assert!(!gcs.paired().contains(&7));
    // The simulator's id is never remembered as a paired vehicle.
    assert!(!gcs.paired().contains(&5));
    assert!(matches!(gcs.set_active(3), Err(Error::UnknownVehicle(3))));
}

#[test]
fn sim_link_never_adopts_a_remembered_real_vehicle() {
    pinned_link_takes_only_its_vehicle(&[3], 14940);
}

#[test]
fn sim_link_never_adopts_the_first_vehicle_heard() {
    // Nothing paired yet: normally the first vehicle heard joins by itself.
    pinned_link_takes_only_its_vehicle(&[], 14941);
}

#[test]
fn removing_a_link_takes_its_pin_away() {
    let (gcs, _events) = gcs();
    gcs.set_paired([1]);
    gcs.connect(&udp(14942)).unwrap();
    let _a = sim(14942, 1, 0);
    wait_until("vehicle 1", Duration::from_secs(5), || gcs.target().0 == 1);
    let url = udp(14943).to_url();
    gcs.pin_link(&url, Some(5));
    gcs.add_link(&udp(14943)).unwrap();
    gcs.remove_link(&url).unwrap();
    // Opened again for a vehicle the user adds: its first vehicle joins.
    gcs.expect_vehicle_on(&url);
    gcs.add_link(&udp(14943)).unwrap();
    let _b = sim(14943, 6, 1);
    wait_until("vehicle 6 joins", Duration::from_secs(5), || {
        gcs.fleet().iter().any(|v| v.sysid == 6)
    });
}

#[test]
fn a_real_vehicle_with_a_stopped_simulators_id_waits_to_be_added() {
    let (gcs, _events) = gcs();
    gcs.set_paired([1]);
    gcs.connect(&udp(14944)).unwrap();
    let _a = sim(14944, 1, 0);
    wait_until("vehicle 1", Duration::from_secs(5), || gcs.target().0 == 1);
    // The simulator (id 5) on its own pinned link joins.
    let sim_url = udp(14945).to_url();
    gcs.pin_link(&sim_url, Some(5));
    gcs.add_link(&udp(14945)).unwrap();
    let s = sim(14945, 5, 1);
    wait_until("simulator joins", Duration::from_secs(5), || {
        gcs.fleet().iter().any(|v| v.sysid == 5)
    });
    // Stopped: its link goes, and so does its trust.
    gcs.remove_link(&sim_url).unwrap();
    drop(s);
    wait_until("simulator gone", Duration::from_secs(10), || {
        gcs.fleet().iter().all(|v| v.sysid != 5)
    });
    // A real vehicle with id 5 on the main link: offered, not joined.
    let _real = sim(14944, 5, 2);
    wait_until("vehicle 5 offered", Duration::from_secs(5), || {
        gcs.pairing().candidates.iter().any(|c| c.sysid == 5)
    });
    sleep(Duration::from_millis(1000));
    assert!(gcs.fleet().iter().all(|v| v.sysid != 5));
    assert!(!gcs.paired().contains(&5));
}

#[test]
fn a_reserved_simulator_id_never_joins_on_another_link() {
    // Nothing paired: the first vehicle heard would normally join. The
    // simulator's link is pinned to id 5 but its simulator isn't up yet.
    let (gcs, _events) = gcs();
    gcs.connect(&udp(14946)).unwrap();
    gcs.pin_link(&udp(14947).to_url(), Some(5));
    gcs.add_link(&udp(14947)).unwrap();
    let _real = sim(14946, 5, 0);
    wait_until("vehicle 5 offered", Duration::from_secs(5), || {
        gcs.pairing().candidates.iter().any(|c| c.sysid == 5)
    });
    sleep(Duration::from_millis(800));
    assert!(gcs.fleet().is_empty());
    assert!(gcs.paired().is_empty());
}

#[test]
fn stopping_the_only_simulator_does_not_reopen_first_vehicle_joins() {
    // Nothing paired; a simulator joins on its pinned link, then stops.
    let (gcs, _events) = gcs();
    gcs.connect_pinned(&udp(14948), Some(5)).unwrap();
    let s = sim(14948, 5, 0);
    wait_until("simulator joins", Duration::from_secs(5), || {
        gcs.fleet().iter().any(|v| v.sysid == 5)
    });
    gcs.add_link(&udp(14949)).unwrap();
    gcs.remove_link(&udp(14948).to_url()).unwrap();
    drop(s);
    wait_until("simulator gone", Duration::from_secs(10), || {
        gcs.fleet().is_empty()
    });
    // A real vehicle on the other open link waits for the user.
    let _real = sim(14949, 5, 1);
    wait_until("vehicle 5 offered", Duration::from_secs(5), || {
        gcs.pairing().candidates.iter().any(|c| c.sysid == 5)
    });
    sleep(Duration::from_millis(800));
    assert!(gcs.fleet().is_empty());
    assert!(gcs.paired().is_empty());
}

/// Closing the link of the only vehicle on purpose is no lost vehicle: the
/// app goes back to waiting for one instead of raising a lost-link alarm.
#[test]
fn closing_the_last_vehicles_link_says_it_is_gone_not_lost() {
    let (gcs, events) = gcs();
    gcs.connect(&udp(14952)).unwrap();
    let _s = sim(14952, 7, 0);
    wait_until("vehicle 7 joins", Duration::from_secs(5), || {
        gcs.fleet().iter().any(|v| v.sysid == 7)
    });
    gcs.add_link(&udp(14953)).unwrap();
    gcs.remove_link(&udp(14952).to_url()).unwrap();
    wait_until("vehicle 7 leaves", Duration::from_secs(5), || {
        gcs.fleet().is_empty()
    });
    let lost: Vec<(u8, bool)> = events
        .lock()
        .unwrap()
        .iter()
        .filter_map(|e| match e {
            CoreEvent::VehicleLost { sysid, gone } => Some((*sysid, *gone)),
            _ => None,
        })
        .collect();
    assert_eq!(lost, vec![(7, true)]);
}

#[test]
fn disconnect_takes_simulator_pins_away() {
    let (gcs, _events) = gcs();
    gcs.connect_pinned(&udp(14950), Some(5)).unwrap();
    gcs.disconnect();
    // The same address opened again as a plain link: its first vehicle joins.
    gcs.connect(&udp(14950)).unwrap();
    let _a = sim(14950, 6, 0);
    wait_until("vehicle 6 joins", Duration::from_secs(5), || {
        gcs.fleet().iter().any(|v| v.sysid == 6 && !v.sim)
    });
}

/// PX4 flies to a point in its Hold mode, so Hold and Pause must stop it there
/// too, not answer that it holds already.
#[test]
fn hold_and_pause_stop_px4_on_its_way_to_a_point() {
    let (gcs, events) = gcs();
    gcs.connect(&udp(15170)).unwrap();
    let _px4 = Sim::start_with(
        "udpout:127.0.0.1:15170",
        SimOptions {
            sysid: 1,
            home: fleet_home(0),
            px4: true,
            ..Default::default()
        },
    )
    .unwrap();
    wait_until("the vehicle", Duration::from_secs(5), || {
        gcs.fleet().len() == 1
    });
    let v = || gcs.fleet().into_iter().next().unwrap();
    let run = |a: FleetAction| {
        let job = gcs.fleet_run(a, vec![1]).unwrap();
        wait_job(&events, job, 1, Duration::from_secs(25))[&1].clone()
    };
    assert_eq!(
        run(FleetAction::Takeoff {
            alt: 10.0,
            alts: Vec::new()
        }),
        "done"
    );
    wait_until("airborne", Duration::from_secs(15), || v().alt_rel > 8.0);

    for stop in [FleetAction::Pause, FleetAction::Hold] {
        let from = v();
        assert_eq!(
            run(FleetAction::FlyTo {
                lat: from.lat + 500.0 / 111_320.0,
                lon: from.lon,
                alt: 10.0,
                points: Vec::new(),
            }),
            "done"
        );
        wait_until("under way in Hold", Duration::from_secs(10), || {
            v().mode == "HOLD" && v().groundspeed > 2.0
        });
        assert_eq!(run(stop), "done");
        wait_until("stopped", Duration::from_secs(5), || v().groundspeed < 0.5);
    }
}

/// Home at the vehicle, and the EKF origin: ArduPilot keeps the origin it has
/// (the job says so instead of claiming success), PX4 moves it, and the fleet
/// list shows where it is.
#[test]
fn home_at_vehicle_and_ekf_origin() {
    let (gcs, events) = gcs();
    gcs.pair_trusted(&[1, 2]);
    gcs.connect(&udp(15160)).unwrap();
    gcs.add_link(&udp(15161)).unwrap();
    let _ap = sim(15160, 1, 0);
    let _px4 = Sim::start_with(
        "udpout:127.0.0.1:15161",
        SimOptions {
            sysid: 2,
            home: fleet_home(1),
            px4: true,
            ..Default::default()
        },
    )
    .unwrap();
    wait_until("two vehicles", Duration::from_secs(5), || {
        gcs.fleet().len() == 2
    });
    let get = |sysid: u8| gcs.fleet().into_iter().find(|v| v.sysid == sysid).unwrap();
    // Both report the origin they set from their GPS (asked for on connect).
    wait_until("the EKF origins", Duration::from_secs(5), || {
        gcs.fleet().iter().all(|v| v.has_origin)
    });
    let ap_origin = (get(1).origin_lat, get(1).origin_lon);

    // Home somewhere else first, then back at the vehicle.
    let v1 = get(1);
    let away = (v1.lat + 40.0 / 111_320.0, v1.lon);
    let job = gcs
        .fleet_run(
            FleetAction::SetHome {
                lat: away.0,
                lon: away.1,
                alt: None,
            },
            vec![1],
        )
        .unwrap();
    assert_eq!(
        wait_job(&events, job, 1, Duration::from_secs(5))[&1],
        "done"
    );
    // The job ends only once the vehicle reported the new home.
    assert!(dist_m((get(1).home_lat, get(1).home_lon), away) < 0.5);
    let job = gcs.fleet_run(FleetAction::SetHomeCurrent, vec![1]).unwrap();
    assert_eq!(
        wait_job(&events, job, 1, Duration::from_secs(5))[&1],
        "done"
    );
    let v1 = get(1);
    assert!(dist_m((v1.home_lat, v1.home_lon), (v1.lat, v1.lon)) < 1.0);

    // A new origin 100 m away: ArduPilot keeps its own, PX4 moves.
    let to =
        |v: &mavcraft_core::fleet::FleetVehicle| (v.origin_lat + 100.0 / 111_320.0, v.origin_lon);
    let (t1, t2) = (to(&get(1)), to(&get(2)));
    for (sysid, t) in [(1u8, t1), (2u8, t2)] {
        let job = gcs
            .fleet_run(
                FleetAction::SetOrigin {
                    lat: t.0,
                    lon: t.1,
                    alt: Some(95.0),
                },
                vec![sysid],
            )
            .unwrap();
        let r = wait_job(&events, job, 1, Duration::from_secs(10));
        if sysid == 1 {
            assert_eq!(r[&1], "failed:originSet");
        } else {
            assert_eq!(r[&2], "done");
        }
    }
    assert!(dist_m((get(1).origin_lat, get(1).origin_lon), ap_origin) < 0.5);
    let v2 = get(2);
    assert!(dist_m((v2.origin_lat, v2.origin_lon), t2) < 0.5);
    assert!((v2.origin_alt - 95.0).abs() < 0.01);
}

fn tcp_sim(port: u16, sysid: u8) -> std::thread::JoinHandle<Sim> {
    // tcpin waits for the ground station to connect: start it on its own thread.
    std::thread::spawn(move || {
        Sim::start_with(
            &format!("tcpin:127.0.0.1:{port}"),
            SimOptions {
                sysid,
                home: fleet_home(1),
                board: 1,
                px4: false,
                ..Default::default()
            },
        )
        .unwrap()
    })
}

/// A drone on a second TCP (or serial) link reboots: its link closes from
/// the drone's end. It must be reopened like the first link is, with the
/// drone kept (shown as lost meanwhile), not removed for good.
#[test]
fn second_tcp_link_comes_back_after_the_vehicle_restarts() {
    let (gcs, events) = gcs();
    gcs.set_paired([1, 2]);
    gcs.connect(&udp(14897)).unwrap();
    let _a = sim(14897, 1, 0);
    wait_until("vehicle 1", Duration::from_secs(5), || gcs.target().0 == 1);

    let port = 15790;
    let tcp = LinkConfig::Tcp {
        host: "127.0.0.1".into(),
        port,
    };
    let url = tcp.to_url();
    let add = |gcs: &Gcs| {
        let t = Instant::now();
        while gcs.add_link(&tcp).is_err() {
            assert!(t.elapsed() < Duration::from_secs(5), "tcp connect");
            sleep(Duration::from_millis(50));
        }
    };
    let h = tcp_sim(port, 2);
    add(&gcs);
    let b = h.join().unwrap();
    wait_until("vehicle 2", Duration::from_secs(5), || {
        gcs.fleet().iter().any(|v| v.sysid == 2)
    });
    gcs.set_active(2).unwrap();

    // The drone restarts: its end of the TCP link goes away.
    drop(b);
    wait_until("reconnecting", Duration::from_secs(10), || {
        events
            .lock()
            .unwrap()
            .iter()
            .any(|e| matches!(e, CoreEvent::LinkReconnecting { url: u, .. } if *u == url))
    });
    // Still the user's link and drone, still the drone flown.
    assert!(gcs.link_urls().contains(&url));
    assert!(gcs.fleet().iter().any(|v| v.sysid == 2));
    assert_eq!(gcs.target().0, 2);
    assert!(!events
        .lock()
        .unwrap()
        .iter()
        .any(|e| matches!(e, CoreEvent::LinkRemoved { .. })));

    // It comes back on its own once the drone listens again.
    let _b = tcp_sim(port, 2).join().unwrap();
    wait_until("restored", Duration::from_secs(10), || {
        events
            .lock()
            .unwrap()
            .iter()
            .any(|e| matches!(e, CoreEvent::LinkRestored { url: u } if *u == url))
    });
    assert_eq!(gcs.link_urls().iter().filter(|u| **u == url).count(), 1);
    let before = gcs.telemetry().seq;
    wait_until("telemetry again", Duration::from_secs(5), || {
        gcs.telemetry().seq > before && gcs.telemetry().sysid == 2
    });
    assert_eq!(gcs.target().0, 2);

    // Removing it while it is being reopened stops that for good.
    drop(_b);
    let n = events.lock().unwrap().len();
    wait_until("reconnecting again", Duration::from_secs(10), || {
        events.lock().unwrap()[n..]
            .iter()
            .any(|e| matches!(e, CoreEvent::LinkReconnecting { .. }))
    });
    gcs.remove_link(&url).unwrap();
    assert!(!gcs.link_urls().contains(&url));
    wait_until("vehicle 2 left", Duration::from_secs(3), || {
        gcs.fleet().iter().all(|v| v.sysid != 2)
    });
    let _late = tcp_sim(port, 2);
    sleep(Duration::from_secs(4));
    assert!(!gcs.link_urls().contains(&url));
    assert!(gcs.fleet().iter().all(|v| v.sysid != 2));
    gcs.disconnect();
}

/// Both drones restart, each on its own TCP link: whichever comes back first
/// becomes the first link, the other joins it, and both drones stay.
#[test]
fn two_tcp_links_both_come_back_in_any_order() {
    let (gcs, events) = gcs();
    gcs.set_paired([1, 2]);
    let tcp = |port| LinkConfig::Tcp {
        host: "127.0.0.1".into(),
        port,
    };
    let (pa, pb) = (15791, 15792);
    let open = |cfg: &LinkConfig, first: bool| {
        let t = Instant::now();
        while if first {
            gcs.connect(cfg)
        } else {
            gcs.add_link(cfg)
        }
        .is_err()
        {
            assert!(t.elapsed() < Duration::from_secs(5), "tcp connect");
            sleep(Duration::from_millis(50));
        }
    };
    let h = tcp_sim(pa, 1);
    open(&tcp(pa), true);
    let a = h.join().unwrap();
    wait_until("vehicle 1", Duration::from_secs(5), || gcs.target().0 == 1);
    gcs.expect_vehicle_on(&tcp(pb).to_url());
    let h = tcp_sim(pb, 2);
    open(&tcp(pb), false);
    let b = h.join().unwrap();
    wait_until("vehicle 2", Duration::from_secs(5), || {
        gcs.fleet().iter().any(|v| v.sysid == 2)
    });

    // Both drones restart: the first link goes, then the other one.
    drop(a);
    wait_until("first link reopening", Duration::from_secs(10), || {
        events.lock().unwrap().iter().any(
            |e| matches!(e, CoreEvent::LinkReconnecting { url, .. } if *url == tcp(pa).to_url()),
        )
    });
    drop(b);
    wait_until("both reopening", Duration::from_secs(10), || {
        events.lock().unwrap().iter().any(
            |e| matches!(e, CoreEvent::LinkReconnecting { url, .. } if *url == tcp(pb).to_url()),
        )
    });
    assert!(!gcs.is_connected());
    assert_eq!(gcs.link_urls().len(), 2);
    assert_eq!(gcs.fleet().len(), 2);

    // The one that was first comes back first: it is the first link again.
    let _a = tcp_sim(pa, 1).join().unwrap();
    wait_until("first restored", Duration::from_secs(10), || {
        gcs.is_connected()
    });
    assert_eq!(gcs.link_url(), Some(tcp(pa).to_url()));
    let _b = tcp_sim(pb, 2).join().unwrap();
    wait_until("both restored", Duration::from_secs(10), || {
        events
            .lock()
            .unwrap()
            .iter()
            .filter(|e| matches!(e, CoreEvent::LinkRestored { .. }))
            .count()
            == 2
    });
    assert!(!gcs.is_reconnecting());
    let mut urls = gcs.link_urls();
    urls.sort();
    assert_eq!(urls, vec![tcp(pa).to_url(), tcp(pb).to_url()]);
    assert_eq!(gcs.fleet().len(), 2);
    // Both are heard on their new links.
    gcs.set_active(2).unwrap();
    let before = gcs.telemetry().seq;
    wait_until("vehicle 2 telemetry", Duration::from_secs(5), || {
        gcs.telemetry().seq > before && gcs.telemetry().sysid == 2
    });
    gcs.disconnect();
    assert!(gcs.link_urls().is_empty());
}

/// Two drones on their own TCP links, 1 connected first; then drone 2's end
/// goes away, so its link is being reopened. Returns drone 1's simulator.
fn second_link_reopening(gcs: &Gcs, events: &Events, pa: u16, pb: u16) -> Sim {
    let open = |port: u16, sysid: u8| {
        let cfg = tcp(port);
        gcs.expect_vehicle_on(&cfg.to_url());
        let h = tcp_sim(port, sysid);
        let t = Instant::now();
        while gcs.add_link(&cfg).is_err() {
            assert!(t.elapsed() < Duration::from_secs(5), "tcp connect");
            sleep(Duration::from_millis(50));
        }
        let sim = h.join().unwrap();
        wait_until("vehicle", Duration::from_secs(5), || {
            gcs.fleet().iter().any(|v| v.sysid == sysid)
        });
        sim
    };
    let a = open(pa, 1);
    let b = open(pb, 2);
    drop(b);
    wait_reopening(events, pb);
    a
}

fn wait_reopening(events: &Events, port: u16) {
    wait_until("reopening", Duration::from_secs(10), || {
        events.lock().unwrap().iter().any(
            |e| matches!(e, CoreEvent::LinkReconnecting { url, .. } if *url == tcp(port).to_url()),
        )
    });
}

fn tcp(port: u16) -> LinkConfig {
    LinkConfig::Tcp {
        host: "127.0.0.1".into(),
        port,
    }
}

/// Drone 2 is heard again on its link after it was away.
fn comes_back(gcs: &Gcs, port: u16, sysid: u8) -> Sim {
    let sim = tcp_sim(port, sysid);
    wait_until("link back", Duration::from_secs(10), || {
        gcs.link_is_open(&tcp(port).to_url())
    });
    let sim = sim.join().unwrap();
    wait_until("drone back", Duration::from_secs(10), || {
        gcs.fleet()
            .iter()
            .any(|v| v.sysid == sysid && v.age_ms < 1000)
    });
    sim
}

/// Closing one drone's link leaves the other drone alone, also while that
/// one's link is being reopened (it restarts, its cable is out).
#[test]
fn removing_a_link_keeps_the_one_being_reopened() {
    let (gcs, events) = gcs();
    let (pa, pb) = (15793, 15794);
    let _a = second_link_reopening(&gcs, &events, pa, pb);

    gcs.remove_link(&tcp(pa).to_url()).unwrap();
    assert_eq!(gcs.link_urls(), vec![tcp(pb).to_url()]);
    let left: Vec<u8> = gcs.fleet().iter().map(|v| v.sysid).collect();
    assert_eq!(left, vec![2]);

    let _b = comes_back(&gcs, pb, 2);
    assert_eq!(gcs.link_url(), Some(tcp(pb).to_url()));
    assert_eq!(gcs.target().0, 2);
    gcs.disconnect();
}

/// The same with the links' roles swapped: both are being reopened, and the
/// user gives up on the first one.
#[test]
fn removing_one_of_two_links_being_reopened_keeps_the_other() {
    let (gcs, events) = gcs();
    let (pa, pb) = (15795, 15796);
    let a = second_link_reopening(&gcs, &events, pa, pb);
    drop(a);
    wait_reopening(&events, pa);

    gcs.remove_link(&tcp(pa).to_url()).unwrap();
    assert_eq!(gcs.link_urls(), vec![tcp(pb).to_url()]);

    let _b = comes_back(&gcs, pb, 2);
    gcs.remove_link(&tcp(pb).to_url()).unwrap();
    assert!(gcs.link_urls().is_empty());
}

/// Both are away, the second one comes back and goes again: the first one's
/// link is still being reopened, and so is the second one's.
#[test]
fn a_link_that_goes_again_keeps_the_other_one_being_reopened() {
    let (gcs, events) = gcs();
    let (pa, pb) = (15799, 15800);
    let a = second_link_reopening(&gcs, &events, pa, pb);
    drop(a);
    wait_reopening(&events, pa);
    let b = comes_back(&gcs, pb, 2);
    events.lock().unwrap().clear();
    drop(b);
    wait_reopening(&events, pb);

    let mut urls = gcs.link_urls();
    urls.sort();
    assert_eq!(urls, vec![tcp(pa).to_url(), tcp(pb).to_url()]);
    let _a = comes_back(&gcs, pa, 1);
    let _b = comes_back(&gcs, pb, 2);
    gcs.disconnect();
    assert!(gcs.link_urls().is_empty());
}

/// The first link was closed and only the other one is left, being reopened:
/// Disconnect ends that too, and says so.
#[test]
fn disconnect_ends_a_link_being_reopened_without_a_first_one() {
    let (gcs, events) = gcs();
    let (pa, pb) = (15801, 15802);
    let _a = second_link_reopening(&gcs, &events, pa, pb);
    gcs.remove_link(&tcp(pa).to_url()).unwrap();
    gcs.disconnect();
    assert!(gcs.link_urls().is_empty());
    assert!(gcs.fleet().is_empty());
    let closed =
        |e: &CoreEvent| matches!(e, CoreEvent::LinkClosed { url, .. } if *url == tcp(pb).to_url());
    assert!(events.lock().unwrap().iter().any(closed));
}

/// A drone that answers late: the queue of its listener is full, so connecting
/// waits until it is emptied.
fn slow_listener() -> (std::net::TcpListener, Vec<std::net::TcpStream>, LinkConfig) {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    let mut queue = Vec::new();
    while let Ok(s) = std::net::TcpStream::connect_timeout(&addr, Duration::from_millis(200)) {
        queue.push(s);
        assert!(queue.len() < 10_000, "the queue never fills");
    }
    (listener, queue, tcp(addr.port()))
}

/// The user gives up waiting for a drone and connects to another one. The
/// first one answers after all: it must not take over from the one in use.
#[test]
fn a_link_that_opens_late_does_not_take_over() {
    let (gcs, events) = gcs();
    let (listener, _queue, slow) = slow_listener();
    let late = {
        let (gcs, slow) = (gcs.clone(), slow.clone());
        std::thread::spawn(move || gcs.connect(&slow))
    };
    sleep(Duration::from_millis(500));
    assert!(!late.is_finished());

    let port = 14899;
    gcs.connect(&udp(port)).unwrap();
    let _sim = sim(port, 1, 2);
    wait_until("vehicle 1", Duration::from_secs(5), || gcs.target().0 == 1);
    let also_late = {
        let (gcs, slow) = (gcs.clone(), slow.clone());
        std::thread::spawn(move || gcs.add_link(&slow))
    };
    sleep(Duration::from_millis(500));
    // Another one is being added; then the user starts over with drone 1.
    gcs.connect(&udp(port)).unwrap();
    wait_until("vehicle 1", Duration::from_secs(5), || gcs.target().0 == 1);

    std::thread::spawn(move || listener.incoming().map(|s| s.unwrap()).collect::<Vec<_>>());
    assert!(matches!(late.join().unwrap(), Err(Error::Cancelled)));
    assert!(matches!(also_late.join().unwrap(), Err(Error::Cancelled)));
    assert_eq!(gcs.link_urls(), vec![udp(port).to_url()]);
    assert_eq!(gcs.target().0, 1);
    let opened = |e: &CoreEvent| matches!(e, CoreEvent::LinkOpened { url } | CoreEvent::LinkAdded { url } if *url == slow.to_url());
    assert!(!events.lock().unwrap().iter().any(opened));
    gcs.disconnect();
}

/// The user picks another drone while MavCraft is still closing the old link
/// for the one picked before: the last one picked is the one that is open.
#[test]
fn the_last_of_two_quick_connects_is_the_one_open() {
    let (old, first, second) = (udp(14880), udp(14881), udp(14882));
    let (closing, is_closing) = std::sync::mpsc::channel::<()>();
    let (go_on, wait) = std::sync::mpsc::channel::<()>();
    let hold = Mutex::new(Some((closing, wait)));
    let old_url = old.to_url();
    let gcs = Gcs::new(Arc::new(move |e| {
        if matches!(&e, CoreEvent::LinkClosed { url, .. } if *url == old_url) {
            if let Some((closing, wait)) = hold.lock().unwrap().take() {
                closing.send(()).unwrap();
                let _ = wait.recv_timeout(Duration::from_secs(10));
            }
        }
    }));
    gcs.connect(&old).unwrap();
    let connect = |cfg: &LinkConfig| {
        let (gcs, cfg) = (gcs.clone(), cfg.clone());
        std::thread::spawn(move || gcs.connect(&cfg))
    };
    let a = connect(&first);
    is_closing.recv_timeout(Duration::from_secs(5)).unwrap();
    let b = connect(&second);
    // It may finish first, or wait until the old link is closed.
    sleep(Duration::from_millis(700));
    go_on.send(()).unwrap();
    let a = a.join().unwrap();
    assert!(matches!(a, Ok(()) | Err(Error::Cancelled)), "{a:?}");
    b.join().unwrap().unwrap();
    assert_eq!(gcs.link_urls(), vec![second.to_url()]);
    gcs.disconnect();
    for port in [14880, 14881, 14882] {
        wait_until("the port is free again", Duration::from_secs(3), || {
            std::net::UdpSocket::bind(("127.0.0.1", port)).is_ok()
        });
    }
}

/// A serial port can need a moment before it is free. A link picked meanwhile
/// stays, and after a disconnect nothing opens.
#[test]
fn a_link_that_waits_for_its_port_gives_way() {
    let (gcs, _events) = gcs();
    let (old, waits, picked) = (udp(14886), udp(14887), udp(14888));
    let wait = Duration::from_millis(800);
    let start = || {
        let (waiting, cfg) = (gcs.clone(), waits.clone());
        let t = std::thread::spawn(move || waiting.connect_after(&cfg, None, wait));
        // In the middle of the wait.
        sleep(Duration::from_millis(200));
        t
    };
    gcs.connect(&old).unwrap();
    let t = start();
    gcs.connect(&picked).unwrap();
    assert!(matches!(t.join().unwrap(), Err(Error::Cancelled)));
    assert_eq!(gcs.link_urls(), vec![picked.to_url()]);

    let t = start();
    gcs.disconnect();
    assert!(matches!(t.join().unwrap(), Err(Error::Cancelled)));
    assert!(gcs.link_urls().is_empty());

    // Left alone it opens.
    gcs.connect_after(&waits, None, Duration::from_millis(50))
        .unwrap();
    assert_eq!(gcs.link_urls(), vec![waits.to_url()]);
}

/// Adding a drone while the only other one's link is being reopened adds it:
/// the one that is away stays and comes back.
#[test]
fn adding_a_link_keeps_the_one_being_reopened() {
    let (gcs, events) = gcs();
    let (pa, pb) = (15797, 15798);
    let a = second_link_reopening(&gcs, &events, pa, pb);
    gcs.remove_link(&tcp(pb).to_url()).unwrap();
    drop(a);
    wait_reopening(&events, pa);

    let port = 14898;
    gcs.expect_vehicle_on(&udp(port).to_url());
    gcs.add_link(&udp(port)).unwrap();
    let mut urls = gcs.link_urls();
    urls.sort();
    assert_eq!(urls, vec![tcp(pa).to_url(), udp(port).to_url()]);
    let _c = sim(port, 3, 2);
    wait_until("vehicle 3", Duration::from_secs(5), || {
        gcs.fleet().iter().any(|v| v.sysid == 3)
    });

    let _a = comes_back(&gcs, pa, 1);
    let ids: Vec<u8> = gcs.fleet().iter().map(|v| v.sysid).collect();
    assert_eq!(ids, vec![1, 3]);
    gcs.disconnect();
}

#[test]
fn a_link_closed_for_a_moment_comes_back_pinned_and_marked() {
    let (gcs, _events) = gcs();
    gcs.set_paired([1]);
    gcs.connect(&udp(15190)).unwrap();
    let _a = sim(15190, 1, 0);
    wait_until("vehicle 1", Duration::from_secs(5), || gcs.target().0 == 1);
    let url = udp(15191).to_url();
    gcs.pin_link(&url, Some(5));
    gcs.mark_sim_link(&url);
    gcs.add_link(&udp(15191)).unwrap();
    assert!(gcs.link_is_open(&url));
    assert!(!gcs.link_is_open(&udp(15192).to_url()));
    let hold = gcs.link_hold(&url);
    assert_eq!(hold.pin, Some(5));
    assert!(hold.sim);
    gcs.remove_link(&url).unwrap();
    assert_eq!(gcs.link_pin(&url), None);
    assert!(!gcs.is_sim_link(&url));
    gcs.reopen_held(&udp(15191), &hold).unwrap();
    assert!(gcs.link_is_open(&url));
    assert_eq!(gcs.link_pin(&url), Some(5));
    assert!(gcs.is_sim_link(&url));
    // Its simulator joins by itself again, as a pinned link's vehicle does.
    let _s = sim(15191, 5, 1);
    wait_until("simulator joins again", Duration::from_secs(5), || {
        gcs.fleet().iter().any(|v| v.sysid == 5)
    });
}

/// While a demo or simulator link closes, its vehicles are never listed as
/// real ones: the app gives real drones their names and trust by that.
#[test]
fn a_closing_simulator_link_never_looks_real() {
    let (gcs, _events) = gcs();
    let (pinned, marked) = (udp(15196).to_url(), udp(15197).to_url());
    gcs.mark_sim_link(&marked);
    gcs.connect(&udp(15197)).unwrap();
    let _a = sim(15197, 1, 0);
    let add_pinned = || {
        gcs.pin_link(&pinned, Some(2));
        gcs.add_link(&udp(15196)).unwrap();
        wait_until("both", Duration::from_secs(5), || gcs.fleet().len() == 2);
    };
    let _b = sim(15196, 2, 1);
    add_pinned();
    let closing = std::sync::atomic::AtomicBool::new(true);
    std::thread::scope(|s| {
        s.spawn(|| {
            while closing.load(std::sync::atomic::Ordering::SeqCst) {
                for v in gcs.fleet() {
                    assert!(v.on_sim_link, "vehicle {} looks real", v.sysid);
                }
                sleep(Duration::from_millis(1));
            }
        });
        gcs.remove_link(&pinned).unwrap();
        add_pinned();
        gcs.disconnect();
        closing.store(false, std::sync::atomic::Ordering::SeqCst);
    });
    assert_eq!(gcs.link_pin(&pinned), None);
    assert!(!gcs.is_sim_link(&marked));
}

#[test]
fn the_only_link_closed_for_a_moment_comes_back_pinned() {
    let (gcs, _events) = gcs();
    let url = udp(15193).to_url();
    gcs.connect_pinned(&udp(15193), Some(3)).unwrap();
    gcs.mark_sim_link(&url);
    let hold = gcs.link_hold(&url);
    gcs.remove_link(&url).unwrap();
    assert!(!gcs.is_connected());
    gcs.reopen_held(&udp(15193), &hold).unwrap();
    assert!(gcs.is_connected());
    assert_eq!(gcs.link_pin(&url), Some(3));
    assert!(gcs.is_sim_link(&url));
}
