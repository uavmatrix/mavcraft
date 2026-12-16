//! Named values (NAMED_VALUE_FLOAT/INT) from the autopilot's Lua scripts and
//! from a companion computer on the same link are both kept by name, for the
//! active vehicle (gadgets) and in the fleet list (labels).

use std::net::UdpSocket;
use std::sync::Arc;
use std::thread::sleep;
use std::time::{Duration, Instant};

use mavcraft_core::logging::tlog::encode;
use mavcraft_core::{Gcs, LinkConfig};
use mavcraft_sim::{Sim, SimOptions};
use mavlink::dialects::ardupilotmega::*;
use mavlink::MavHeader;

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

fn named_float(name: &str, value: f32) -> MavMessage {
    let mut n = [0u8; 10];
    n[..name.len()].copy_from_slice(name.as_bytes());
    MavMessage::NAMED_VALUE_FLOAT(NAMED_VALUE_FLOAT_DATA {
        time_boot_ms: 0,
        value,
        name: n.into(),
    })
}

#[test]
fn companion_named_values_join_the_vehicle() {
    let port = 14_871;
    let gcs = Gcs::new(Arc::new(|_| {}));
    gcs.connect(&LinkConfig::Udp {
        bind: "127.0.0.1".into(),
        port,
    })
    .unwrap();
    let _sim = Sim::start_with(
        &format!("udpout:127.0.0.1:{port}"),
        SimOptions {
            sysid: 1,
            px4: false,
            ..Default::default()
        },
    )
    .unwrap();
    wait_until("vehicle", Duration::from_secs(10), || gcs.target().0 == 1);

    // A companion computer: same system id, component 191 (ONBOARD_COMPUTER).
    let sock = UdpSocket::bind("127.0.0.1:0").unwrap();
    let send = |seq: u8, msg: &MavMessage| {
        let hdr = MavHeader {
            system_id: 1,
            component_id: 191,
            sequence: seq,
        };
        sock.send_to(&encode(hdr, msg), ("127.0.0.1", port))
            .unwrap();
    };
    let keys: Vec<String> = vec![
        "NAMED_VALUE_FLOAT#cc_temp.value".into(),
        "NAMED_VALUE_FLOAT#cc_load.value".into(),
    ];
    let mut seq = 0u8;
    wait_until("the companion's values", Duration::from_secs(10), || {
        send(seq, &named_float("cc_temp", 41.5));
        send(seq.wrapping_add(1), &named_float("cc_load", 0.25));
        seq = seq.wrapping_add(2);
        sleep(Duration::from_millis(100));
        gcs.field_values(&keys).iter().all(|v| v.is_some())
    });
    assert_eq!(gcs.field_values(&keys), vec![Some(41.5), Some(0.25)]);

    let me = gcs.fleet().into_iter().find(|v| v.sysid == 1).unwrap();
    let names: Vec<&str> = me.named.iter().map(|n| n.name.as_str()).collect();
    assert_eq!(names, ["cc_load", "cc_temp"]);
    // The autopilot is still the one the vehicle state comes from.
    assert_eq!(me.compid, 1);
}
