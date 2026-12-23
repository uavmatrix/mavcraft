//! UAVcast direct link end to end: a simulated vehicle behind a stand-in for
//! the UAVcast drone service, reached by Connect ID over iroh on this machine
//! (no relay). The owner approves MavCraft after a moment; then telemetry,
//! commands and the camera stream flow.

#![cfg(feature = "uavmatrix")]

use std::sync::{Arc, Mutex};
use std::time::Duration;

use mavcraft_core::{uavlink, CoreEvent, Gcs, LinkConfig};
use mavcraft_sim::{Sim, SimOptions};

#[path = "support/uavlink_drone.rs"]
mod drone;
use drone::{start_drone, wait_until};

#[test]
fn vehicle_over_the_direct_link() {
    std::env::set_var("UAVCAST_LINK_RELAY", "off");
    let rt = tokio::runtime::Runtime::new().unwrap();
    let hello = Arc::new(Mutex::new(None));
    let (drone_id, drone_addr, fc_port) = start_drone(&rt, Duration::from_secs(2), hello.clone());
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
    let events = Arc::new(Mutex::new(Vec::new()));
    let ev = events.clone();
    let gcs = Gcs::new(Arc::new(move |e: CoreEvent| ev.lock().unwrap().push(e)));
    let url = format!("uavlink:{drone_id}");
    gcs.connect(&LinkConfig::parse(&url).unwrap()).unwrap();
    assert_eq!(gcs.link_url().as_deref(), Some(url.as_str()));

    // Reached the drone, but its owner hasn't approved this computer yet.
    wait_until("pending", Duration::from_secs(15), || {
        uavlink::links()
            .iter()
            .any(|l| l.state == "connected" && l.access == "pending")
    });
    wait_until("approval code", Duration::from_secs(5), || {
        uavlink::links()
            .first()
            .and_then(|l| l.approval_code.clone())
            .as_deref()
            == Some("654321")
    });
    assert_eq!(gcs.target().0, 0, "no telemetry before approval");
    wait_until("hello", Duration::from_secs(10), || {
        hello.lock().unwrap().is_some()
    });
    assert!(hello
        .lock()
        .unwrap()
        .as_deref()
        .unwrap()
        .starts_with("MavCraft"));

    // Approved: the vehicle shows up and answers commands.
    // The kind (autopilot, frame) comes from its heartbeat a moment after the
    // target is set; commands before that are refused as UnsupportedVehicle.
    wait_until("vehicle", Duration::from_secs(20), || {
        gcs.target().0 == 1 && gcs.vehicle_kind().supported()
    });
    gcs.set_mode("LOITER").unwrap();
    let link = uavlink::links()
        .into_iter()
        .find(|l| l.id == drone_id)
        .unwrap();
    assert_eq!(link.access, "granted");
    assert_eq!(link.path, Some("direct"));
    assert_eq!(link.video_urls.len(), uavlink::CAMERAS);

    // Camera 1 arrives on the first video source URL.
    let cam = link.video_urls[0].trim_start_matches("udp://").to_string();
    let sock = std::net::UdpSocket::bind(&cam).unwrap();
    sock.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
    let mut buf = [0u8; 64];
    let n = sock.recv(&mut buf).unwrap();
    assert_eq!(&buf[..n], b"rtp-cam-1");
    wait_until("camera 1 active", Duration::from_secs(5), || {
        uavlink::links()
            .first()
            .is_some_and(|l| l.cameras_active == vec![true, false, false])
    });

    drop(sock);

    // Back from a freeze (iPhone and iPad): the tunnel is made again, to the
    // same drone, and the vehicle and the camera arrive on it.
    gcs.resumed();
    wait_until("restored", Duration::from_secs(10), || {
        events
            .lock()
            .unwrap()
            .iter()
            .any(|e| matches!(e, CoreEvent::LinkRestored { url: u } if *u == url))
    });
    wait_until("access again", Duration::from_secs(20), || {
        uavlink::links()
            .iter()
            .any(|l| l.id == drone_id && l.access == "granted" && l.telemetry_active)
    });
    wait_until("the vehicle answers again", Duration::from_secs(10), || {
        gcs.set_mode("GUIDED").is_ok()
    });
    assert_eq!(gcs.target().0, 1);
    let links = uavlink::links();
    assert_eq!(links.len(), 1);
    let cam = links[0].video_urls[0].trim_start_matches("udp://");
    let sock = std::net::UdpSocket::bind(cam).unwrap();
    sock.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
    let n = sock.recv(&mut buf).unwrap();
    assert_eq!(&buf[..n], b"rtp-cam-1");

    // Disconnecting closes the tunnel too.
    gcs.disconnect();
    wait_until("link closed", Duration::from_secs(5), || {
        uavlink::links().is_empty()
    });
}
