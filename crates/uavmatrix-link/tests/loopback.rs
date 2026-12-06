//! A ground link against a minimal stand-in for the UAVcast drone service, on
//! this machine with no relay: approval, MAVLink both ways and camera video.

use std::net::{Ipv4Addr, SocketAddr};
use std::time::{Duration, Instant};

use iroh::address_lookup::MemoryLookup;
use iroh::endpoint::presets;
use iroh::{Endpoint, EndpointAddr, RelayMode, SecretKey};
use tokio::net::UdpSocket;
use uavmatrix_link::{
    ConnectConfig, Link, LinkAccess, LinkState, ALPN, CH_CTRL, CH_HELLO, CH_MAVLINK, CH_VIDEO,
};

fn offline() -> iroh::endpoint::Builder {
    Endpoint::builder(presets::Minimal)
        .relay_mode(RelayMode::Disabled)
        .secret_key(SecretKey::generate())
        .crypto_provider(uavmatrix_link::crypto_provider())
}

async fn wait_for(link: &Link, what: &str, ok: impl Fn(&uavmatrix_link::LinkStatus) -> bool) {
    let deadline = Instant::now() + Duration::from_secs(20);
    while !ok(&link.status()) {
        assert!(
            Instant::now() < deadline,
            "timed out waiting for {what}: {:?}",
            link.status()
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn approval_mavlink_and_video() {
    let drone = offline().alpns(vec![ALPN.to_vec()]).bind().await.unwrap();
    let drone_id = drone.id();
    let lookup = MemoryLookup::new();
    let mut addr = EndpointAddr::new(drone_id);
    for sock in drone
        .bound_sockets()
        .into_iter()
        .filter(SocketAddr::is_ipv4)
    {
        addr = addr.with_ip_addr((Ipv4Addr::LOCALHOST, sock.port()).into());
    }
    lookup.add_endpoint_info(addr);

    // The drone: waits for the hello, holds the device pending, then approves
    // it, sends a MAVLink frame and a video packet, and echoes the reply back.
    let (hello_tx, mut hello_rx) = tokio::sync::mpsc::channel::<String>(4);
    let (approve_tx, approve_rx) = tokio::sync::oneshot::channel::<()>();
    let (echo_tx, mut echo_rx) = tokio::sync::mpsc::channel::<Vec<u8>>(4);
    tokio::spawn(async move {
        let conn = drone.accept().await.unwrap().await.unwrap();
        conn.send_datagram([CH_CTRL, LinkAccess::Pending as u8, 0, 0].to_vec().into())
            .unwrap();
        let reader = conn.clone();
        tokio::spawn(async move {
            while let Ok(d) = reader.read_datagram().await {
                match d.first() {
                    Some(&CH_HELLO) => {
                        let _ = hello_tx.try_send(String::from_utf8_lossy(&d[1..]).into());
                    }
                    Some(&CH_MAVLINK) => {
                        let _ = echo_tx.send(d[1..].to_vec()).await;
                    }
                    _ => {}
                }
            }
        });
        approve_rx.await.unwrap();
        conn.send_datagram([CH_CTRL, LinkAccess::Granted as u8, 0, 0].to_vec().into())
            .unwrap();
        loop {
            let _ = conn.send_datagram([&[CH_MAVLINK][..], b"from-drone"].concat().into());
            let _ = conn.send_datagram([&[CH_VIDEO + 1][..], b"rtp-cam-2"].concat().into());
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    });

    // The ground station: its "GCS" and second camera sockets on loopback.
    let gcs = UdpSocket::bind("127.0.0.1:0").await.unwrap();
    let cam1 = UdpSocket::bind("127.0.0.1:0").await.unwrap();
    let cam2 = UdpSocket::bind("127.0.0.1:0").await.unwrap();
    let ground = offline().address_lookup(lookup).bind().await.unwrap();
    let link = Link::start(
        ground,
        drone_id,
        ConnectConfig {
            mavlink_target: gcs.local_addr().unwrap(),
            video_targets: vec![cam1.local_addr().unwrap(), cam2.local_addr().unwrap()],
            device_name: "MavCraft test".into(),
            web_ports: vec![],
            direct_addrs: vec![],
        },
    );

    wait_for(&link, "connection", |s| s.state == LinkState::Connected).await;
    let name = tokio::time::timeout(Duration::from_secs(10), hello_rx.recv())
        .await
        .unwrap();
    assert_eq!(name.as_deref(), Some("MavCraft test"));
    wait_for(&link, "pending", |s| s.access == LinkAccess::Pending).await;
    approve_tx.send(()).unwrap();
    wait_for(&link, "approval", |s| s.access == LinkAccess::Granted).await;

    let mut buf = [0u8; 2048];
    let (n, from) = tokio::time::timeout(Duration::from_secs(10), gcs.recv_from(&mut buf))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(&buf[..n], b"from-drone");
    let n = tokio::time::timeout(Duration::from_secs(10), cam2.recv(&mut buf))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(&buf[..n], b"rtp-cam-2");

    // The GCS answers whoever sent it telemetry; that reaches the drone.
    gcs.send_to(b"from-gcs", from).await.unwrap();
    let echoed = tokio::time::timeout(Duration::from_secs(10), echo_rx.recv())
        .await
        .unwrap();
    assert_eq!(echoed.as_deref(), Some(&b"from-gcs"[..]));

    wait_for(&link, "activity flags", |s| {
        s.telemetry_active && s.video_active && s.path == Some("direct")
    })
    .await;
    assert_eq!(
        link.status().cameras_active,
        vec![false, true],
        "only camera 2 sends"
    );
}
