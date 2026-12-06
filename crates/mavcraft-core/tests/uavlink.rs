//! UAVcast direct link end to end: a simulated vehicle behind a stand-in for
//! the UAVcast drone service, reached by Connect ID over iroh on this machine
//! (no relay). The owner approves MavCraft after a moment; then telemetry,
//! commands and the camera stream flow.

#![cfg(feature = "uavmatrix")]

use std::net::{Ipv4Addr, SocketAddr};
use std::sync::{Arc, Mutex};
use std::thread::sleep;
use std::time::{Duration, Instant};

use iroh::endpoint::presets;
use iroh::{Endpoint, RelayMode, SecretKey};
use mavcraft_core::{uavlink, CoreEvent, Gcs, LinkConfig};
use mavcraft_sim::{Sim, SimOptions};
use tokio::net::UdpSocket;
use uavmatrix_link::{ALPN, CH_CTRL, CH_HELLO, CH_MAVLINK, CH_VIDEO};

fn wait_until(what: &str, timeout: Duration, mut f: impl FnMut() -> bool) {
    let t = Instant::now();
    while t.elapsed() < timeout {
        if f() {
            return;
        }
        sleep(Duration::from_millis(50));
    }
    panic!("timed out waiting for {what}: {:?}", uavlink::links());
}

/// The drone side: forwards the sim's MAVLink both ways, holds the ground
/// station pending until `approve_after`, and sends a fake RTP packet on
/// camera 1. Returns the drone's Connect ID and loopback address.
fn start_drone(
    rt: &tokio::runtime::Runtime,
    approve_after: Duration,
    hello: Arc<Mutex<Option<String>>>,
) -> (String, SocketAddr, u16) {
    rt.block_on(async move {
        let drone = Endpoint::builder(presets::Minimal)
            .relay_mode(RelayMode::Disabled)
            .secret_key(SecretKey::generate())
            .crypto_provider(uavmatrix_link::crypto_provider())
            .alpns(vec![ALPN.to_vec()])
            .bind()
            .await
            .unwrap();
        let id = drone.id().to_string();
        let port = drone
            .bound_sockets()
            .into_iter()
            .find(SocketAddr::is_ipv4)
            .unwrap()
            .port();
        let fc = Arc::new(UdpSocket::bind("127.0.0.1:0").await.unwrap());
        let fc_port = fc.local_addr().unwrap().port();
        tokio::spawn(async move {
            let conn = drone.accept().await.unwrap().await.unwrap();
            let granted = Arc::new(std::sync::atomic::AtomicBool::new(false));
            let sim_addr: Arc<Mutex<Option<SocketAddr>>> = Arc::default();
            // GCS -> vehicle.
            {
                let (conn, fc, sim_addr, granted) =
                    (conn.clone(), fc.clone(), sim_addr.clone(), granted.clone());
                tokio::spawn(async move {
                    while let Ok(d) = conn.read_datagram().await {
                        match d.first() {
                            Some(&CH_HELLO) => {
                                *hello.lock().unwrap() =
                                    Some(String::from_utf8_lossy(&d[1..]).into())
                            }
                            Some(&CH_MAVLINK)
                                if granted.load(std::sync::atomic::Ordering::SeqCst) =>
                            {
                                let to = *sim_addr.lock().unwrap();
                                if let Some(to) = to {
                                    let _ = fc.send_to(&d[1..], to).await;
                                }
                            }
                            _ => {}
                        }
                    }
                });
            }
            let start = Instant::now();
            let mut buf = vec![0u8; 4096];
            let mut tick = tokio::time::interval(Duration::from_millis(200));
            loop {
                tokio::select! {
                    r = fc.recv_from(&mut buf) => {
                        let Ok((n, from)) = r else { continue };
                        *sim_addr.lock().unwrap() = Some(from);
                        if granted.load(std::sync::atomic::Ordering::SeqCst) {
                            let _ = conn.send_datagram([&[CH_MAVLINK][..], &buf[..n]].concat().into());
                        }
                    }
                    _ = tick.tick() => {
                        let ok = start.elapsed() >= approve_after;
                        granted.store(ok, std::sync::atomic::Ordering::SeqCst);
                        let _ = conn.send_datagram([&[CH_CTRL, ok as u8, 0, 0][..], &654_321u32.to_le_bytes()].concat().into());
                        if ok {
                            let _ = conn.send_datagram([&[CH_VIDEO][..], b"rtp-cam-1"].concat().into());
                        }
                    }
                }
            }
        });
        (id, SocketAddr::from((Ipv4Addr::LOCALHOST, port)), fc_port)
    })
}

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
    wait_until("vehicle", Duration::from_secs(20), || gcs.target().0 == 1);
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

    // Disconnecting closes the tunnel too.
    gcs.disconnect();
    wait_until("link closed", Duration::from_secs(5), || {
        uavlink::links().is_empty()
    });
}
