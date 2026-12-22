//! A fence with a command the MAVLink library doesn't know (ArduPilot 4.8's
//! circle around home): read from and written to a vehicle that speaks raw
//! frames, since the simulator uses the same library.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use mavcraft_core::mission::{cmd, MissionItem, MissionType, FRAME_GLOBAL};
use mavcraft_core::{Gcs, LinkConfig};
use mavlink::dialects::ardupilotmega::*;
use mavlink::{MAVLinkMessageRaw, MAVLinkV2MessageRaw, MavConnection, MavHeader, Message};

const FENCE: MavMissionType = MavMissionType::MAV_MISSION_TYPE_FENCE;
/// Payload offsets of MISSION_ITEM_INT.
const SEQ: usize = 28;
const COMMAND: usize = 30;

fn command_in(payload: &[u8]) -> u16 {
    u16::from_le_bytes([payload[COMMAND], payload[COMMAND + 1]])
}

/// The bytes of an item as the vehicle keeps them, sent back unchanged.
fn frame_of(payload: &[u8]) -> MAVLinkMessageRaw {
    let mut raw = MAVLinkV2MessageRaw::new();
    let bytes = raw.as_mut_slice();
    bytes[..10].copy_from_slice(&[0xfd, payload.len() as u8, 0, 0, 0, 1, 1, 73, 0, 0]);
    bytes[10..10 + payload.len()].copy_from_slice(payload);
    let end = 10 + payload.len();
    let crc = mavlink::calculate_crc(&bytes[1..end], MavMessage::extra_crc(73));
    bytes[end..end + 2].copy_from_slice(&crc.to_le_bytes());
    MAVLinkMessageRaw::V2(raw)
}

fn vehicle(
    port: u16,
    stop: Arc<AtomicBool>,
    fence: Arc<Mutex<Vec<Vec<u8>>>>,
    out_of_step: Arc<AtomicBool>,
) {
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
    let mut expect = 0usize;
    let mut last: Option<u8> = None;
    while !stop.load(Ordering::SeqCst) {
        let Ok(raw) = conn.recv_raw() else { continue };
        // One count for every message, those with a new command too.
        if let Some(l) = last {
            if raw.sequence() != l.wrapping_add(1) {
                out_of_step.store(true, Ordering::SeqCst);
            }
        }
        last = Some(raw.sequence());
        if raw.message_id() == 73 {
            let mut p = raw.payload().to_vec();
            p.resize(38, 0);
            let mut f = fence.lock().unwrap();
            if usize::from(u16::from_le_bytes([p[SEQ], p[SEQ + 1]])) == f.len() {
                f.push(p);
            }
            let answer = if f.len() < expect {
                MavMessage::MISSION_REQUEST_INT(MISSION_REQUEST_INT_DATA {
                    seq: f.len() as u16,
                    mission_type: FENCE,
                    ..Default::default()
                })
            } else {
                MavMessage::MISSION_ACK(MISSION_ACK_DATA {
                    mission_type: FENCE,
                    ..Default::default()
                })
            };
            let _ = conn.send(&h, &answer);
            continue;
        }
        match MavMessage::parse(raw.version(), raw.message_id(), raw.payload()) {
            Ok(MavMessage::MISSION_REQUEST_LIST(r)) if r.mission_type == FENCE => {
                let _ = conn.send(
                    &h,
                    &MavMessage::MISSION_COUNT(MISSION_COUNT_DATA {
                        count: fence.lock().unwrap().len() as u16,
                        mission_type: FENCE,
                        ..Default::default()
                    }),
                );
            }
            Ok(MavMessage::MISSION_REQUEST_INT(r)) if r.mission_type == FENCE => {
                let _ = conn.send_raw(&frame_of(&fence.lock().unwrap()[r.seq as usize]));
            }
            Ok(MavMessage::MISSION_COUNT(c)) if c.mission_type == FENCE => {
                fence.lock().unwrap().clear();
                expect = c.count as usize;
                let _ = conn.send(
                    &h,
                    &MavMessage::MISSION_REQUEST_INT(MISSION_REQUEST_INT_DATA {
                        mission_type: FENCE,
                        ..Default::default()
                    }),
                );
            }
            _ => {}
        }
    }
}

#[test]
fn a_circle_around_home_is_written_and_read_back() {
    let port = 14688;
    let gcs = Gcs::new(Arc::new(|_| {}));
    gcs.connect(&LinkConfig::Udp {
        bind: "127.0.0.1".into(),
        port,
    })
    .unwrap();
    let stop = Arc::new(AtomicBool::new(false));
    let on_vehicle = Arc::new(Mutex::new(Vec::new()));
    let (s, f) = (stop.clone(), on_vehicle.clone());
    let out_of_step = Arc::new(AtomicBool::new(false));
    let o = out_of_step.clone();
    std::thread::spawn(move || vehicle(port, s, f, o));
    let t = Instant::now();
    while !(gcs.target().0 == 1 && gcs.vehicle_kind().supported()) {
        assert!(t.elapsed() < Duration::from_secs(5), "no vehicle");
        std::thread::sleep(Duration::from_millis(50));
    }

    let item = |seq: u16, command: u16, radius: f32, x: f64, y: f64| MissionItem {
        command,
        frame: FRAME_GLOBAL,
        param1: radius,
        param4: 0.0,
        ..MissionItem::waypoint(seq, x, y, 0.0)
    };
    let fence = vec![
        item(0, cmd::NAV_FENCE_HOME_CIRCLE_INCLUSION, 300.0, 0.0, 0.0),
        item(1, cmd::NAV_FENCE_CIRCLE_EXCLUSION, 25.0, 59.9, 10.7),
    ];
    gcs.mission_upload_of(&fence, MissionType::Fence).unwrap();
    {
        let v = on_vehicle.lock().unwrap();
        assert_eq!(command_in(&v[0]), 5005, "the real command is on the link");
        assert_eq!((v[0][35], v[0][36]), (0, 1), "current, autocontinue");
        assert_eq!(command_in(&v[1]), 5004);
    }
    let back = gcs.mission_download_of(MissionType::Fence).unwrap();
    stop.store(true, Ordering::SeqCst);
    assert!(!out_of_step.load(Ordering::SeqCst), "sequence numbers");
    assert_eq!(back.len(), 2);
    assert_eq!(back[0], fence[0]);
    assert_eq!((back[1].command, back[1].param1), (5004, 25.0));
}
