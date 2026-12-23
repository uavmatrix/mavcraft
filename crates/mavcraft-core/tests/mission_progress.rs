//! What the UI is told about a mission transfer that stops half-way: it is
//! over, so "Uploading 3/12" doesn't stay in the top bar for good.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use mavcraft_core::mission::{cmd, MissionItem, FRAME_GLOBAL_RELATIVE_ALT};
use mavcraft_core::{CoreEvent, Gcs, LinkConfig};
use mavlink::dialects::ardupilotmega::*;
use mavlink::{MavConnection, MavHeader};

/// A vehicle that takes one item and refuses the second, and that sends one
/// item of its own three and then nothing.
fn vehicle(port: u16, stop: Arc<AtomicBool>) {
    let conn = mavlink::connect::<MavMessage>(&format!("udpout:127.0.0.1:{port}")).unwrap();
    let conn = Arc::new(conn);
    let h = MavHeader {
        system_id: 1,
        component_id: 1,
        sequence: 0,
    };
    let (beat, off) = (conn.clone(), stop.clone());
    std::thread::spawn(move || {
        while !off.load(Ordering::SeqCst) {
            let _ = beat.send(
                &h,
                &MavMessage::HEARTBEAT(HEARTBEAT_DATA {
                    autopilot: MavAutopilot::MAV_AUTOPILOT_ARDUPILOTMEGA,
                    mavtype: MavType::MAV_TYPE_QUADROTOR,
                    ..Default::default()
                }),
            );
            std::thread::sleep(Duration::from_millis(200));
        }
    });
    while !stop.load(Ordering::SeqCst) {
        let Ok((_, m)) = conn.recv() else { continue };
        let ask = |seq| {
            MavMessage::MISSION_REQUEST_INT(MISSION_REQUEST_INT_DATA {
                seq,
                ..Default::default()
            })
        };
        let answer = match m {
            MavMessage::MISSION_COUNT(_) => ask(0),
            MavMessage::MISSION_ITEM_INT(it) if it.seq == 0 => ask(1),
            MavMessage::MISSION_ITEM_INT(_) => MavMessage::MISSION_ACK(MISSION_ACK_DATA {
                mavtype: MavMissionResult::MAV_MISSION_UNSUPPORTED,
                ..Default::default()
            }),
            MavMessage::MISSION_REQUEST_LIST(_) => MavMessage::MISSION_COUNT(MISSION_COUNT_DATA {
                count: 3,
                ..Default::default()
            }),
            MavMessage::MISSION_REQUEST_INT(r) if r.seq == 0 => {
                MavMessage::MISSION_ITEM_INT(MISSION_ITEM_INT_DATA::default())
            }
            _ => continue,
        };
        let _ = conn.send(&h, &answer);
    }
}

#[test]
fn a_transfer_that_fails_says_it_is_over() {
    let port = 14689;
    let steps = Arc::new(Mutex::new(Vec::new()));
    let s = steps.clone();
    let gcs = Gcs::new(Arc::new(move |e| {
        if let CoreEvent::MissionProgress {
            op, done, total, ..
        } = e
        {
            s.lock().unwrap().push((op, done, total));
        }
    }));
    gcs.connect(&LinkConfig::Udp {
        bind: "127.0.0.1".into(),
        port,
    })
    .unwrap();
    let stop = Arc::new(AtomicBool::new(false));
    let off = stop.clone();
    std::thread::spawn(move || vehicle(port, off));
    let t = Instant::now();
    while gcs.target().0 != 1 {
        assert!(t.elapsed() < Duration::from_secs(5), "no vehicle");
        std::thread::sleep(Duration::from_millis(50));
    }

    let wp = MissionItem {
        seq: 0,
        frame: FRAME_GLOBAL_RELATIVE_ALT,
        command: cmd::NAV_WAYPOINT,
        current: false,
        autocontinue: true,
        param1: 0.0,
        param2: 0.0,
        param3: 0.0,
        param4: 0.0,
        x: 59.9118,
        y: 10.7509,
        z: 30.0,
    };
    gcs.mission_upload(&vec![wp; 3]).unwrap_err();
    let seen = std::mem::take(&mut *steps.lock().unwrap());
    assert!(seen.contains(&("upload", 1, 3)), "{seen:?}");
    assert_eq!(seen.last(), Some(&("upload", 0, 0)), "{seen:?}");

    gcs.mission_download().unwrap_err();
    let seen = std::mem::take(&mut *steps.lock().unwrap());
    assert_eq!(seen, [("download", 1, 3), ("download", 0, 0)]);
    stop.store(true, Ordering::SeqCst);
}
