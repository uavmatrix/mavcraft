//! MAVLink forwarding over UDP: who gets the vehicle's traffic.

use std::net::UdpSocket;
use std::sync::Arc;
use std::thread::sleep;
use std::time::Duration;

use mavcraft_core::{Gcs, LinkConfig};
use mavlink::dialects::ardupilotmega as apm;
use mavlink::{MAVLinkV2MessageRaw, MavHeader};

fn heartbeat(component_id: u8, sequence: u8) -> Vec<u8> {
    let mut raw = MAVLinkV2MessageRaw::new();
    raw.serialize_message(
        MavHeader {
            system_id: 1,
            component_id,
            sequence,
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
            vehicle
                .send_to(&heartbeat(1, 0), "127.0.0.1:14894")
                .unwrap();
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

/// UAVcast sending one drone over two links: the other ground station got
/// both, and showed a link that loses more than half of the messages.
#[test]
fn a_vehicle_on_two_links_is_forwarded_once() {
    let tablet = UdpSocket::bind("127.0.0.1:0").unwrap();
    tablet
        .set_read_timeout(Some(Duration::from_millis(300)))
        .unwrap();
    let gcs = Gcs::new(Arc::new(|_| {}));
    gcs.set_paired([1]);
    let link = |port| LinkConfig::Udp {
        bind: "127.0.0.1".into(),
        port,
    };
    gcs.connect(&link(14_800)).unwrap();
    gcs.add_link(&link(14_801)).unwrap();
    let to = tablet.local_addr().unwrap().to_string();
    gcs.set_forward(&to, gcs.stop_forward()).unwrap();

    let vehicle = [0; 2].map(|_| UdpSocket::bind("127.0.0.1:0").unwrap());
    let send_as = |component: u8, i: usize, n: u8| {
        let port = ["127.0.0.1:14800", "127.0.0.1:14801"][i];
        vehicle[i].send_to(&heartbeat(component, n), port).unwrap();
        sleep(Duration::from_millis(20));
    };
    let send = |i, n| send_as(1, i, n);
    let got = || {
        let mut all = Vec::new();
        let mut buf = [0; 300];
        while tablet.recv(&mut buf).is_ok() {
            all.push(buf[4]); // the sequence number
        }
        all
    };
    // The vehicle is found on the first link.
    send(0, 0);
    sleep(Duration::from_millis(300));
    assert_eq!(gcs.fleet().len(), 1);
    got();
    for n in 1..=5 {
        send(0, n);
        send(1, 100 + n);
    }
    assert_eq!(got(), [1, 2, 3, 4, 5]);

    // A camera that is only on the other link still gets through.
    send(0, 6);
    send_as(100, 1, 200);
    assert_eq!(got(), [6, 200]);

    // The link in use goes quiet: the other ground station goes on with the other.
    sleep(Duration::from_millis(2200));
    send(1, 106);
    send(1, 107);
    assert_eq!(got(), [106, 107]);
    gcs.disconnect();
}
