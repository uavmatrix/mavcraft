//! Switching the active vehicle back to one whose parameters were loaded
//! before shows them at once, and shows what that vehicle has now.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::{self, sleep};
use std::time::{Duration, Instant};

use mavcraft_core::{CoreEvent, Gcs, LinkConfig};
use mavcraft_sim::{fleet_home, Sim, SimOptions};
use mavlink::dialects::ardupilotmega::{
    MavAutopilot, MavMessage, MavModeFlag, MavParamType, MavState, MavType, HEARTBEAT_DATA,
    PARAM_SET_DATA,
};
use mavlink::{MavConnection, MavHeader};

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
            px4: false,
            ..Default::default()
        },
    )
    .unwrap()
}

fn loaded_for(events: &Mutex<Vec<CoreEvent>>, sysid: u8) -> bool {
    events
        .lock()
        .unwrap()
        .iter()
        .any(|e| matches!(e, CoreEvent::ParamsLoaded { sysid: s, .. } if *s == sysid))
}

#[test]
fn switching_back_shows_kept_parameters_at_once_and_current() {
    let base = 15010;
    let events: Arc<Mutex<Vec<CoreEvent>>> = Arc::new(Mutex::new(Vec::new()));
    let ev = events.clone();
    let gcs = Gcs::new(Arc::new(move |e| ev.lock().unwrap().push(e)));
    gcs.pair_trusted(&[1, 2]);
    gcs.connect(&udp(base)).unwrap();
    gcs.add_link(&udp(base + 1)).unwrap();
    let _sims = [sim(base, 1, 0), sim(base + 1, 2, 1)];
    wait_until("two vehicles", Duration::from_secs(5), || {
        gcs.fleet().len() == 2
    });
    wait_until("an active vehicle", Duration::from_secs(5), || {
        gcs.target().0 != 0
    });
    if gcs.target().0 != 1 {
        gcs.set_active(1).unwrap();
    }
    wait_until("params of 1", Duration::from_secs(10), || {
        gcs.param("SYSID_THISMAV") == Some(1.0) && loaded_for(&events, 1)
    });
    let rtl1 = gcs.param("RTL_ALT").unwrap();

    // 2 has never been active: its parameters download, and the event names it.
    gcs.set_active(2).unwrap();
    wait_until("params of 2", Duration::from_secs(10), || {
        loaded_for(&events, 2)
    });
    assert_eq!(gcs.param("SYSID_THISMAV"), Some(2.0));

    // Something changes a parameter on 1 while 2 is active.
    let new_rtl = rtl1 + 700.0;
    gcs.send_to_vehicle(
        1,
        &MavMessage::PARAM_SET(PARAM_SET_DATA {
            param_value: new_rtl as f32,
            target_system: 1,
            target_component: 1,
            param_id: "RTL_ALT".into(),
            param_type: MavParamType::MAV_PARAM_TYPE_INT32,
        }),
    )
    .unwrap();
    sleep(Duration::from_millis(600));
    // Still 2's value here.
    assert_ne!(gcs.param("RTL_ALT"), Some(new_rtl));

    // Back to 1: its kept parameters are announced before set_active returns,
    // without waiting on any request to the vehicle, and carry the change.
    events.lock().unwrap().clear();
    let t = Instant::now();
    gcs.set_active(1).unwrap();
    assert!(loaded_for(&events, 1), "kept parameters announced at once");
    assert!(
        t.elapsed() < Duration::from_millis(500),
        "took {:?}",
        t.elapsed()
    );
    assert_eq!(gcs.param("SYSID_THISMAV"), Some(1.0));
    assert_eq!(gcs.param("RTL_ALT"), Some(new_rtl));
}

/// A vehicle that only says it is there: heartbeats, and no answer to anything.
fn quiet_vehicle(port: u16, sysid: u8) -> Arc<AtomicBool> {
    let stop = Arc::new(AtomicBool::new(false));
    let stopped = stop.clone();
    let conn = mavlink::connect::<MavMessage>(&format!("udpout:127.0.0.1:{port}")).unwrap();
    thread::spawn(move || {
        let hdr = |seq: u8| MavHeader {
            system_id: sysid as u32,
            component_id: 1,
            sequence: seq,
        };
        let mut seq = 0u8;
        while !stopped.load(Ordering::SeqCst) {
            let hb = MavMessage::HEARTBEAT(HEARTBEAT_DATA {
                custom_mode: 0,
                mavtype: MavType::MAV_TYPE_QUADROTOR,
                autopilot: MavAutopilot::MAV_AUTOPILOT_ARDUPILOTMEGA,
                base_mode: MavModeFlag::MAV_MODE_FLAG_CUSTOM_MODE_ENABLED,
                system_status: MavState::MAV_STATE_STANDBY,
                mavlink_version: 3,
            });
            let _ = conn.send(&hdr(seq), &hb);
            seq = seq.wrapping_add(1);
            sleep(Duration::from_millis(200));
        }
    });
    stop
}

/// The vehicle heard first is set up in the background: streams, its home
/// position, then its parameters. A switch to another vehicle before that
/// setup reached the parameters used to send it on to the new active
/// vehicle, whose list was then read a second time right after the first
/// (and lost again by a switch during that second read).
#[test]
fn a_switch_right_after_connecting_reads_the_list_once() {
    let base = 15030;
    let events: Arc<Mutex<Vec<CoreEvent>>> = Arc::new(Mutex::new(Vec::new()));
    let ev = events.clone();
    let gcs = Gcs::new(Arc::new(move |e| ev.lock().unwrap().push(e)));
    gcs.pair_trusted(&[1, 2]);
    gcs.connect(&udp(base)).unwrap();
    gcs.add_link(&udp(base + 1)).unwrap();
    // 2 is heard first and answers nothing, so its setup is still waiting
    // for an answer when the switch comes.
    let quiet = quiet_vehicle(base + 1, 2);
    wait_until("the quiet vehicle", Duration::from_secs(5), || {
        gcs.target().0 == 2
    });
    let _sim = sim(base, 1, 0);
    wait_until("two vehicles", Duration::from_secs(5), || {
        gcs.fleet().len() == 2
    });
    gcs.set_active(1).unwrap();
    wait_until("params of 1", Duration::from_secs(10), || {
        loaded_for(&events, 1)
    });
    let whole = events
        .lock()
        .unwrap()
        .iter()
        .find_map(|e| match e {
            CoreEvent::ParamsLoaded { sysid: 1, count } => Some(*count),
            _ => None,
        })
        .unwrap();
    assert!(whole > 100, "{whole} parameters");
    events.lock().unwrap().clear();

    // The list is loaded: it stays whole, and nothing reads it again.
    let t = Instant::now();
    while t.elapsed() < Duration::from_secs(3) {
        assert_eq!(
            gcs.params().len(),
            whole,
            "the list is read again {:?} after it was loaded",
            t.elapsed()
        );
        sleep(Duration::from_millis(20));
    }
    let again = events
        .lock()
        .unwrap()
        .iter()
        .filter(|e| {
            matches!(
                e,
                CoreEvent::ParamProgress { .. } | CoreEvent::ParamsLoaded { .. }
            )
        })
        .count();
    assert_eq!(again, 0, "a second parameter download");
    quiet.store(true, Ordering::SeqCst);
}

#[test]
fn reading_a_few_parameters_by_name() {
    let base = 15020;
    let gcs = Gcs::new(Arc::new(|_| {}));
    gcs.connect(&udp(base)).unwrap();
    let _sim = sim(base, 1, 0);
    wait_until("params", Duration::from_secs(10), || {
        gcs.param("SYSID_THISMAV") == Some(1.0)
    });
    let t = Instant::now();
    let got = gcs
        .read_params(&[
            "RTL_ALT".into(),
            "NO_SUCH_PARAM".into(),
            "SYSID_THISMAV".into(),
        ])
        .unwrap();
    let mut names: Vec<_> = got.iter().map(|p| p.name.as_str()).collect();
    names.sort();
    assert_eq!(names, ["RTL_ALT", "SYSID_THISMAV"]);
    // One unknown name costs two short waits, not a whole download.
    assert!(
        t.elapsed() < Duration::from_secs(4),
        "took {:?}",
        t.elapsed()
    );
}
