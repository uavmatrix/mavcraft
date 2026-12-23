//! A SiK radio on a serial port that reports its signal in MAVLink 1.
//! Firmware from before June 2017 always does; later firmware answers in the
//! version of the ground station's own heartbeats.
#![cfg(target_os = "linux")]

use std::io::Write;
use std::sync::Arc;
use std::thread::sleep;
use std::time::{Duration, Instant};

use mavcraft_core::{Gcs, LinkConfig};
use mavlink::dialects::ardupilotmega::{
    MavAutopilot, MavMessage, MavModeFlag, MavState, MavType, HEARTBEAT_DATA, RADIO_STATUS_DATA,
};
use mavlink::MavHeader;
use serialport::{SerialPort, TTYPort};

fn from(system_id: u8, component_id: u8, sequence: u8) -> MavHeader {
    MavHeader {
        system_id: system_id as _,
        component_id,
        sequence,
    }
}

#[test]
fn the_radios_signal_shows_and_mavlink1_vehicles_stay_out() {
    let (mut radio, port) = TTYPort::pair().unwrap();
    let name = port.name().unwrap();
    drop(port);
    let gcs = Gcs::new(Arc::new(|_| {}));
    gcs.connect(&LinkConfig::Serial {
        port: name,
        baud: 57600,
    })
    .unwrap();

    let heartbeat = MavMessage::HEARTBEAT(HEARTBEAT_DATA {
        custom_mode: 0,
        mavtype: MavType::MAV_TYPE_QUADROTOR,
        autopilot: MavAutopilot::MAV_AUTOPILOT_ARDUPILOTMEGA,
        base_mode: MavModeFlag::MAV_MODE_FLAG_CUSTOM_MODE_ENABLED,
        system_status: MavState::MAV_STATE_STANDBY,
        mavlink_version: 3,
    });
    let signal = MavMessage::RADIO_STATUS(RADIO_STATUS_DATA {
        rssi: 190,
        remrssi: 180,
        txbuf: 96,
        noise: 41,
        remnoise: 43,
        rxerrors: 2,
        fixed: 5,
    });
    let start = Instant::now();
    let mut seq = 0u8;
    while start.elapsed() < Duration::from_secs(5)
        && !(gcs.telemetry().rssi == 190 && gcs.radio_status().len() == 1)
    {
        let mut b = Vec::new();
        mavlink::write_v2_msg(&mut b, from(1, 1, seq), &heartbeat).unwrap();
        // The radio puts its report between the vehicle's messages.
        mavlink::write_v1_msg(&mut b, from(51, 68, seq), &signal).unwrap();
        // Another vehicle, which only speaks MAVLink 1.
        mavlink::write_v1_msg(&mut b, from(9, 1, seq), &heartbeat).unwrap();
        radio.write_all(&b).unwrap();
        seq = seq.wrapping_add(1);
        sleep(Duration::from_millis(100));
    }

    let heard = gcs.radio_status();
    assert_eq!(heard.len(), 1, "no signal report from the radio");
    assert_eq!(heard[0].report.rssi, 190);
    assert_eq!(heard[0].report.remrssi, 180);
    assert_eq!(heard[0].report.noise, 41);
    assert_eq!(gcs.telemetry().rssi, 190);
    let ids: Vec<u8> = gcs.fleet().iter().map(|v| v.sysid).collect();
    assert_eq!(ids, [1]);
}
