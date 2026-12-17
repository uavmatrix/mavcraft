//! A drone whose owner gives this computer view-only access over the UAVcast
//! direct link drops every command. MavCraft says so at once (`DroneViewOnly`)
//! instead of waiting for an answer that never comes; telemetry still flows.

#![cfg(feature = "uavmatrix")]

use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use mavcraft_core::{uavlink, Error, Gcs, LinkConfig};
use mavcraft_sim::{Sim, SimOptions};

#[path = "support/uavlink_drone.rs"]
mod drone;
use drone::{start_drone_with, wait_until};

#[test]
fn commands_to_a_view_only_drone_are_refused_at_once() {
    std::env::set_var("UAVCAST_LINK_RELAY", "off");
    let rt = tokio::runtime::Runtime::new().unwrap();
    let hello = Arc::new(Mutex::new(None));
    let (drone_id, drone_addr, fc_port) =
        start_drone_with(&rt, Duration::from_millis(500), hello, true);
    let _sim = Sim::start_with(
        &format!("udpout:127.0.0.1:{fc_port}"),
        SimOptions {
            sysid: 1,
            px4: false,
            ..Default::default()
        },
    )
    .unwrap();

    uavlink::add_address_hint(&drone_id, vec![drone_addr]);
    let gcs = Gcs::new(Arc::new(|_| {}));
    gcs.connect(&LinkConfig::parse(&format!("uavlink:{drone_id}")).unwrap())
        .unwrap();

    // Telemetry still comes: the vehicle shows up.
    wait_until("vehicle", Duration::from_secs(20), || {
        gcs.target().0 == 1 && gcs.vehicle_kind().supported()
    });
    wait_until("view only", Duration::from_secs(5), || {
        uavlink::is_view_only(&drone_id)
    });
    let started = Instant::now();
    let r = gcs.set_mode("LOITER");
    assert!(matches!(r, Err(Error::DroneViewOnly)), "{r:?}");
    assert!(
        started.elapsed() < Duration::from_secs(1),
        "refused at once, not after a timeout"
    );
    let r = gcs.arm(true, false);
    assert!(matches!(r, Err(Error::DroneViewOnly)), "{r:?}");
    // This computer itself is not set to view only.
    assert!(!gcs.view_only());
}
