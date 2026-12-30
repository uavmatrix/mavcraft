//! MAVLink forwarding over UDP: who gets the vehicle's traffic.

use std::net::UdpSocket;
use std::sync::Arc;
use std::thread::sleep;
use std::time::Duration;

use mavcraft_core::{Gcs, LinkConfig};
use mavlink::dialects::ardupilotmega as apm;
use mavlink::{MAVLinkV2MessageRaw, MavHeader};

fn heartbeat() -> Vec<u8> {
    let mut raw = MAVLinkV2MessageRaw::new();
    raw.serialize_message(
        MavHeader {
            system_id: 1,
            component_id: 1,
            sequence: 0,
        },
        &apm::MavMessage::HEARTBEAT(apm::HEARTBEAT_DATA {
            custom_mode: 0,
            mavtype: apm::MavType::MAV_TYPE_QUADROTOR,
            autopilot: apm::MavAutopilot::MAV_AUTOPILOT_ARDUPILOTMEGA,
            base_mode: apm::MavModeFlag::MAV_MODE_FLAG_CUSTOM_MODE_ENABLED,
            system_status: apm::MavState::MAV_STATE_STANDBY,
            mavlink_version: 3,
        }),
    );
    raw.raw_bytes().to_vec()
}

/// The page shows forwarding off when the new target can't be used. The old
/// one went on getting everything.
#[test]
fn a_target_that_fails_stops_the_forwarding() {
    let tablet = UdpSocket::bind("127.0.0.1:0").unwrap();
    tablet
        .set_read_timeout(Some(Duration::from_millis(300)))
        .unwrap();
    let to = tablet.local_addr().unwrap().to_string();
    let gcs = Gcs::new(Arc::new(|_| {}));
    gcs.connect(&LinkConfig::Udp {
        bind: "127.0.0.1".into(),
        port: 14_894,
    })
    .unwrap();
    let vehicle = UdpSocket::bind("127.0.0.1:0").unwrap();
    let got = || {
        for _ in 0..5 {
            vehicle.send_to(&heartbeat(), "127.0.0.1:14894").unwrap();
            sleep(Duration::from_millis(20));
        }
        let mut n = 0;
        while tablet.recv(&mut [0; 300]).is_ok() {
            n += 1;
        }
        n
    };

    gcs.set_forward(&to, gcs.stop_forward()).unwrap();
    assert!(got() > 0);
    assert!(gcs.set_forward("no port", gcs.stop_forward()).is_err());
    assert_eq!(got(), 0);
    gcs.disconnect();
}
