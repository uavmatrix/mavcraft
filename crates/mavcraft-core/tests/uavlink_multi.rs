//! Several UAVcast drones at once: each over its own direct link, next to each
//! other in one MavCraft. Each link reaches only its own drone, with its own
//! approval and its own camera ports; a second drone joins the fleet through
//! the Pair window like any other new vehicle.

#![cfg(feature = "uavmatrix")]

use std::collections::HashSet;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use mavcraft_core::{uavlink, CoreEvent, Gcs, LinkConfig};
use mavcraft_sim::{Sim, SimOptions};

#[path = "support/uavlink_drone.rs"]
mod drone;
use drone::{start_drone, wait_until};

fn granted(id: &str) -> bool {
    uavlink::links()
        .iter()
        .any(|l| l.id == id && l.state == "connected" && l.access == "granted")
}

#[test]
fn two_drones_over_two_direct_links() {
    std::env::set_var("UAVCAST_LINK_RELAY", "off");
    let rt = tokio::runtime::Runtime::new().unwrap();
    let (id_a, addr_a, fc_a) = start_drone(&rt, Duration::ZERO, Arc::new(Mutex::new(None)));
    // The second drone's owner approves a little later.
    let (id_b, addr_b, fc_b) = start_drone(&rt, Duration::from_secs(2), Arc::new(Mutex::new(None)));
    assert_ne!(id_a, id_b);
    let sim = |port: u16, sysid: u8| {
        Sim::start_with(
            &format!("udpout:127.0.0.1:{port}"),
            SimOptions {
                sysid,
                px4: false,
                ..Default::default()
            },
        )
        .unwrap()
    };
    let _sim_a = sim(fc_a, 1);
    let _sim_b = sim(fc_b, 2);
    uavlink::add_address_hint(&id_a, vec![addr_a]);
    uavlink::add_address_hint(&id_b, vec![addr_b]);

    let gcs = Gcs::new(Arc::new(|_: CoreEvent| {}));
    let url_a = format!("uavlink:{id_a}");
    let url_b = format!("uavlink:{id_b}");
    gcs.connect(&LinkConfig::parse(&url_a).unwrap()).unwrap();
    wait_until("drone A", Duration::from_secs(20), || gcs.target().0 == 1);

    // Adding drone B keeps drone A connected.
    gcs.add_link(&LinkConfig::parse(&url_b).unwrap()).unwrap();
    assert_eq!(gcs.link_urls(), vec![url_a.clone(), url_b.clone()]);
    wait_until("both granted", Duration::from_secs(20), || {
        granted(&id_a) && granted(&id_b)
    });
    assert_eq!(gcs.target().0, 1, "drone A stays the active vehicle");

    // Each link has its own camera ports.
    let links = uavlink::links();
    assert_eq!(links.len(), 2);
    let ports: HashSet<_> = links.iter().flat_map(|l| l.video_urls.clone()).collect();
    assert_eq!(ports.len(), 2 * uavlink::CAMERAS);

    // Drone B shows up as a new vehicle on its own link, and joins on Pair.
    wait_until("drone B heard", Duration::from_secs(20), || {
        gcs.pairing()
            .candidates
            .iter()
            .any(|c| c.sysid == 2 && c.link == url_b && !c.clash)
    });
    gcs.pair_start(60, false).unwrap();
    wait_until("drone B pairable", Duration::from_secs(10), || {
        gcs.pairing()
            .candidates
            .iter()
            .any(|c| c.sysid == 2 && c.can_add)
    });
    gcs.pair_add(2, &url_b).unwrap();
    wait_until("both in the fleet", Duration::from_secs(10), || {
        let f = gcs.fleet();
        f.iter().any(|v| v.sysid == 1 && v.link == url_a)
            && f.iter().any(|v| v.sysid == 2 && v.link == url_b)
    });

    // Closing one drone's link leaves the other flying.
    gcs.remove_link(&url_b).unwrap();
    wait_until("B closed", Duration::from_secs(5), || {
        uavlink::links().iter().all(|l| l.id != id_b)
    });
    assert!(granted(&id_a));
    assert_eq!(gcs.link_urls(), vec![url_a]);

    gcs.disconnect();
    wait_until("all closed", Duration::from_secs(5), || {
        uavlink::links().is_empty()
    });
}
