//! A log started after the first one gets the vehicle's parameters from the
//! logger's memory. Replaying it from the start (no seek) must load them.

use std::sync::Arc;
use std::thread::sleep;
use std::time::{Duration, Instant};

use mavcraft_core::logging::tlog::encode;
use mavcraft_core::logging::{LiveLog, LogOptions};
use mavcraft_core::Gcs;
use mavlink::dialects::ardupilotmega::*;
use mavlink::MavHeader;

#[test]
fn second_log_replays_its_parameters_without_seeking() {
    let dir = std::env::temp_dir().join(format!("mavcraft-header-replay-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let mut live = LiveLog::default();
    live.configure(
        true,
        Some(dir.clone()),
        LogOptions {
            after_flight: true,
            keep_unarmed: true,
            ..LogOptions::default()
        },
    );
    let h = MavHeader {
        system_id: 1,
        component_id: 1,
        sequence: 0,
    };
    let hb = MavMessage::HEARTBEAT(HEARTBEAT_DATA {
        mavtype: MavType::MAV_TYPE_QUADROTOR,
        autopilot: MavAutopilot::MAV_AUTOPILOT_ARDUPILOTMEGA,
        system_status: MavState::MAV_STATE_STANDBY,
        ..Default::default()
    });
    let mut id = [0u8; 16];
    id[..9].copy_from_slice(b"WPNAV_SPD");
    let param = MavMessage::PARAM_VALUE(PARAM_VALUE_DATA {
        param_id: id.into(),
        param_value: 750.0,
        param_type: MavParamType::MAV_PARAM_TYPE_REAL32,
        param_count: 1,
        param_index: 0,
    });
    let rx = |live: &mut LiveLog, m: &MavMessage| {
        let raw = encode(h, m);
        let started = live.on_rx(&raw);
        live.remember(1, 1, 1, m, &raw);
        started
    };
    // First log: the parameters arrive when the link opens.
    rx(&mut live, &hb).expect("first log");
    rx(&mut live, &param);
    live.close();
    // Second log: only heartbeats arrive.
    let second = rx(&mut live, &hb).expect("second log");
    for _ in 0..3 {
        sleep(Duration::from_millis(200));
        rx(&mut live, &hb);
    }
    live.close();

    let gcs = Gcs::new(Arc::new(|_| {}));
    gcs.open_replay(&second).unwrap();
    gcs.replay_speed(10.0).unwrap();
    gcs.replay_play(true).unwrap();
    let t0 = Instant::now();
    while gcs.param("WPNAV_SPD").is_none() && t0.elapsed() < Duration::from_secs(5) {
        sleep(Duration::from_millis(50));
    }
    assert_eq!(gcs.param("WPNAV_SPD"), Some(750.0));
    gcs.disconnect();
    let _ = std::fs::remove_dir_all(&dir);
}
