//! A ground link against a minimal stand-in for the UAVcast drone service, on
//! this machine with no relay: approval, MAVLink both ways and camera video.

use std::net::{Ipv4Addr, SocketAddr};
use std::time::{Duration, Instant};

use iroh::address_lookup::MemoryLookup;
use iroh::endpoint::presets;
use iroh::{Endpoint, EndpointAddr, RelayMode, SecretKey};
use tokio::net::UdpSocket;
use uavmatrix_link::{
    ConnectConfig, Freshness, Link, LinkAccess, LinkState, ALPN, CAP_STAMPED, CH_AUDIO, CH_BRAND,
    CH_CTRL, CH_HELLO, CH_MAVLINK, CH_STAMPED, CH_VIDEO,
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
        // Pending, with approval code 4_123_456 % 1_000_000 = 123456.
        let code = 4_123_456u32.to_le_bytes();
        conn.send_datagram(
            [&[CH_CTRL, LinkAccess::Pending as u8, 0, 0][..], &code]
                .concat()
                .into(),
        )
        .unwrap();
        // A board name while pending (a real drone never sends one then): ignored.
        conn.send_datagram([&[CH_HELLO][..], b"too early"].concat().into())
            .unwrap();
        conn.send_datagram([&[CH_BRAND][..], b"Early"].concat().into())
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
            let _ = conn.send_datagram([&[CH_HELLO][..], b" DF2\n"].concat().into());
            let _ = conn.send_datagram([&[CH_BRAND][..], b"Acme\n"].concat().into());
            let _ = conn.send_datagram([&[CH_MAVLINK][..], b"from-drone"].concat().into());
            let _ = conn.send_datagram([&[CH_VIDEO + 1][..], b"rtp-cam-2"].concat().into());
            let _ = conn.send_datagram([&[CH_AUDIO + 1][..], b"opus-cam-2"].concat().into());
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    });

    // The ground station: its "GCS" and second camera sockets on loopback.
    let gcs = UdpSocket::bind("127.0.0.1:0").await.unwrap();
    let cam1 = UdpSocket::bind("127.0.0.1:0").await.unwrap();
    let cam2 = UdpSocket::bind("127.0.0.1:0").await.unwrap();
    let sound1 = UdpSocket::bind("127.0.0.1:0").await.unwrap();
    let sound2 = UdpSocket::bind("127.0.0.1:0").await.unwrap();
    let ground = offline().address_lookup(lookup).bind().await.unwrap();
    let link = Link::start(
        ground,
        drone_id,
        ConnectConfig {
            mavlink_target: gcs.local_addr().unwrap(),
            video_targets: vec![cam1.local_addr().unwrap(), cam2.local_addr().unwrap()],
            audio_targets: vec![sound1.local_addr().unwrap(), sound2.local_addr().unwrap()],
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
    wait_for(&link, "approval code", |s| {
        s.approval_code.as_deref() == Some("123456")
    })
    .await;
    assert_eq!(
        link.status().drone_name,
        None,
        "no board name before approval"
    );
    assert_eq!(link.status().brand_name, None, "no brand before approval");
    approve_tx.send(()).unwrap();
    wait_for(&link, "approval", |s| s.access == LinkAccess::Granted).await;
    wait_for(&link, "board name", |s| {
        s.drone_name.as_deref() == Some("DF2")
    })
    .await;
    wait_for(&link, "brand", |s| s.brand_name.as_deref() == Some("Acme")).await;
    assert_eq!(
        link.status().approval_code,
        None,
        "the code only shows while pending"
    );

    let mut buf = [0u8; 2048];
    let (n, from) = tokio::time::timeout(Duration::from_secs(10), gcs.recv_from(&mut buf))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(&buf[..n], b"from-drone");
    let (n, video_from) = tokio::time::timeout(Duration::from_secs(10), cam2.recv_from(&mut buf))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(&buf[..n], b"rtp-cam-2");
    // Camera 2's sound on its own port, from the same sender as its video.
    let (n, sound_from) = tokio::time::timeout(Duration::from_secs(10), sound2.recv_from(&mut buf))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(&buf[..n], b"opus-cam-2");
    assert_eq!(sound_from, video_from);
    assert!(
        tokio::time::timeout(Duration::from_millis(300), sound1.recv(&mut buf))
            .await
            .is_err(),
        "camera 1 sends no sound"
    );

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

/// While nothing comes from the drone (a stalled path), what the GCS sends is
/// dropped, not delivered late when the drone is heard again.
#[tokio::test(flavor = "multi_thread")]
async fn commands_are_dropped_while_the_drone_is_silent() {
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

    // The drone sends telemetry, goes quiet while `silent` is set, and reports
    // every MAVLink frame it receives.
    let silent = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let (got_tx, mut got_rx) = tokio::sync::mpsc::unbounded_channel::<Vec<u8>>();
    let quiet = silent.clone();
    tokio::spawn(async move {
        let conn = drone.accept().await.unwrap().await.unwrap();
        let reader = conn.clone();
        tokio::spawn(async move {
            while let Ok(d) = reader.read_datagram().await {
                if d.first() == Some(&CH_MAVLINK) {
                    let _ = got_tx.send(d[1..].to_vec());
                }
            }
        });
        loop {
            if !quiet.load(std::sync::atomic::Ordering::SeqCst) {
                let _ = conn.send_datagram(vec![CH_CTRL, LinkAccess::Granted as u8, 0, 0].into());
                let _ = conn.send_datagram([&[CH_MAVLINK][..], b"telemetry"].concat().into());
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    });

    let gcs = UdpSocket::bind("127.0.0.1:0").await.unwrap();
    let ground = offline().address_lookup(lookup).bind().await.unwrap();
    let link = Link::start(
        ground,
        drone_id,
        ConnectConfig {
            mavlink_target: gcs.local_addr().unwrap(),
            video_targets: vec![],
            audio_targets: vec![],
            device_name: "MavCraft test".into(),
            web_ports: vec![],
            direct_addrs: vec![],
        },
    );
    wait_for(&link, "approval", |s| s.access == LinkAccess::Granted).await;
    let mut buf = [0u8; 2048];
    let (_, from) = tokio::time::timeout(Duration::from_secs(10), gcs.recv_from(&mut buf))
        .await
        .unwrap()
        .unwrap();

    gcs.send_to(b"before", from).await.unwrap();
    let got = tokio::time::timeout(Duration::from_secs(10), got_rx.recv())
        .await
        .unwrap();
    assert_eq!(got.as_deref(), Some(&b"before"[..]));

    // The drone goes quiet; once the stall time has passed, a command is dropped.
    silent.store(true, std::sync::atomic::Ordering::SeqCst);
    tokio::time::sleep(uavmatrix_link::STALL + Duration::from_millis(500)).await;
    gcs.send_to(b"stale-arm", from).await.unwrap();
    tokio::time::sleep(Duration::from_millis(300)).await;
    silent.store(false, std::sync::atomic::Ordering::SeqCst);

    // Heard again: new commands pass, the stale one never arrives.
    tokio::time::sleep(Duration::from_millis(400)).await;
    gcs.send_to(b"after", from).await.unwrap();
    let mut seen = Vec::new();
    loop {
        let got = tokio::time::timeout(Duration::from_secs(10), got_rx.recv())
            .await
            .unwrap()
            .unwrap();
        let done = got == b"after";
        seen.push(got);
        if done {
            break;
        }
    }
    assert!(!seen.iter().any(|m| m == b"stale-arm"), "{seen:?}");
}

/// A command that waits in the path (here: the drone not reading for 3 s,
/// while its telemetry keeps flowing so the ground sees no stall) is dropped
/// by the drone when it finally arrives, because its stamp is too old.
#[tokio::test(flavor = "multi_thread")]
async fn late_stamped_commands_are_dropped_by_the_drone() {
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

    let paused = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let (got_tx, mut got_rx) = tokio::sync::mpsc::unbounded_channel::<Vec<u8>>();
    let hold = paused.clone();
    tokio::spawn(async move {
        let conn = drone.accept().await.unwrap().await.unwrap();
        let accepted = Instant::now();
        let reader = conn.clone();
        tokio::spawn(async move {
            let mut fresh = Freshness::default();
            loop {
                while hold.load(std::sync::atomic::Ordering::SeqCst) {
                    tokio::time::sleep(Duration::from_millis(20)).await;
                }
                let Ok(d) = reader.read_datagram().await else {
                    break;
                };
                match d.first() {
                    Some(&CH_STAMPED) if d.len() >= 5 => {
                        let stamp = u32::from_le_bytes([d[1], d[2], d[3], d[4]]);
                        let now = accepted.elapsed().as_millis() as u32;
                        if fresh.check(now, stamp) {
                            let _ = got_tx.send(d[5..].to_vec());
                        }
                    }
                    Some(&CH_MAVLINK) => panic!("unstamped command after CAP_STAMPED"),
                    _ => {}
                }
            }
        });
        loop {
            let _ = conn.send_datagram(
                vec![
                    CH_CTRL,
                    LinkAccess::Granted as u8,
                    0,
                    0,
                    0,
                    0,
                    0,
                    0,
                    CAP_STAMPED,
                ]
                .into(),
            );
            let _ = conn.send_datagram([&[CH_MAVLINK][..], b"telemetry"].concat().into());
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    });

    let gcs = UdpSocket::bind("127.0.0.1:0").await.unwrap();
    let ground = offline().address_lookup(lookup).bind().await.unwrap();
    let link = Link::start(
        ground,
        drone_id,
        ConnectConfig {
            mavlink_target: gcs.local_addr().unwrap(),
            video_targets: vec![],
            audio_targets: vec![],
            device_name: "MavCraft test".into(),
            web_ports: vec![],
            direct_addrs: vec![],
        },
    );
    wait_for(&link, "approval", |s| s.access == LinkAccess::Granted).await;
    let mut buf = [0u8; 2048];
    let (_, from) = tokio::time::timeout(Duration::from_secs(10), gcs.recv_from(&mut buf))
        .await
        .unwrap()
        .unwrap();
    // Let the control notice with the flag arrive, then set the drone's base.
    tokio::time::sleep(Duration::from_millis(300)).await;
    for _ in 0..5 {
        gcs.send_to(b"warmup", from).await.unwrap();
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let got = tokio::time::timeout(Duration::from_secs(10), got_rx.recv())
        .await
        .unwrap();
    assert_eq!(got.as_deref(), Some(&b"warmup"[..]));

    tokio::time::sleep(Duration::from_millis(200)).await;
    while got_rx.try_recv().is_ok() {}

    // The command waits in the path for 3 s.
    paused.store(true, std::sync::atomic::Ordering::SeqCst);
    // The drone's reader is waiting in a read; this ends it, so the next
    // packet stays queued until the drone reads again.
    gcs.send_to(b"last-read", from).await.unwrap();
    let got = tokio::time::timeout(Duration::from_secs(10), got_rx.recv())
        .await
        .unwrap();
    assert_eq!(got.as_deref(), Some(&b"last-read"[..]));
    tokio::time::sleep(Duration::from_millis(100)).await;
    gcs.send_to(b"stale-arm", from).await.unwrap();
    tokio::time::sleep(Duration::from_secs(3)).await;
    paused.store(false, std::sync::atomic::Ordering::SeqCst);

    tokio::time::sleep(Duration::from_millis(300)).await;
    gcs.send_to(b"after", from).await.unwrap();
    let mut seen = Vec::new();
    loop {
        let got = tokio::time::timeout(Duration::from_secs(10), got_rx.recv())
            .await
            .unwrap()
            .unwrap();
        let done = got == b"after";
        seen.push(got);
        if done {
            break;
        }
    }
    assert!(!seen.iter().any(|m| m == b"stale-arm"), "{seen:?}");
}

/// The dashboard tunnel: one listener per drone on a port of its own, only the
/// page port reaches the drone, and only requests whose Host (and Origin) are
/// the tunnel itself; anything else gets 403 and never reaches the drone.
#[tokio::test(flavor = "multi_thread")]
async fn dashboard_tunnel_checks_host_and_origin() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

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
    // The drone: shares the dashboard, and answers each stream with what it
    // got after the stream header, so the test sees exactly what arrived.
    let (seen_tx, mut seen_rx) = tokio::sync::mpsc::channel::<Vec<u8>>(8);
    tokio::spawn(async move {
        let conn = drone.accept().await.unwrap().await.unwrap();
        let ctrl = conn.clone();
        tokio::spawn(async move {
            loop {
                let _ = ctrl.send_datagram(vec![CH_CTRL, LinkAccess::Granted as u8, 0, 1].into());
                tokio::time::sleep(Duration::from_millis(200)).await;
            }
        });
        while let Ok((mut send, mut recv)) = conn.accept_bi().await {
            let seen_tx = seen_tx.clone();
            tokio::spawn(async move {
                let mut buf = vec![0u8; 4096];
                let mut got = Vec::new();
                while !got.windows(4).any(|w| w == b"\r\n\r\n") {
                    match recv.read(&mut buf).await {
                        Ok(Some(n)) => got.extend_from_slice(&buf[..n]),
                        _ => break,
                    }
                }
                let _ = seen_tx.send(got.clone()).await;
                let _ = send
                    .write_all(
                        b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok",
                    )
                    .await;
                let _ = send.finish();
            });
        }
    });

    let ground = offline().address_lookup(lookup).bind().await.unwrap();
    let link = Link::start(
        ground,
        drone_id,
        ConnectConfig {
            mavlink_target: "127.0.0.1:9".parse().unwrap(),
            video_targets: vec![],
            audio_targets: vec![],
            device_name: "MavCraft test".into(),
            web_ports: uavmatrix_link::DRONE_WEB_PORTS.to_vec(),
            direct_addrs: vec![],
        },
    );
    wait_for(&link, "dashboard", |s| s.dashboard_url.is_some()).await;
    let url = link.status().dashboard_url.unwrap();
    let authority = url
        .trim_start_matches("http://")
        .trim_end_matches('/')
        .to_string();
    assert!(!authority.ends_with(":80"), "a port of its own: {url}");

    let request = |head: String| {
        let authority = authority.clone();
        async move {
            let mut tcp = tokio::net::TcpStream::connect(&authority).await.unwrap();
            tcp.write_all(head.as_bytes()).await.unwrap();
            let mut reply = Vec::new();
            let _ =
                tokio::time::timeout(Duration::from_secs(10), tcp.read_to_end(&mut reply)).await;
            String::from_utf8_lossy(&reply).to_string()
        }
    };

    // From the dashboard page: reaches the drone's port 80, head intact.
    let head = format!("GET / HTTP/1.1\r\nHost: {authority}\r\nOrigin: http://{authority}\r\n\r\n");
    assert!(request(head.clone()).await.ends_with("ok"));
    let seen = tokio::time::timeout(Duration::from_secs(5), seen_rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(&seen[..3], &[1, 0, 80], "stream to drone port 80");
    assert_eq!(&seen[3..], head.as_bytes());

    // Another site in the same browser, or DNS rebinding: refused locally.
    for bad in [
        "GET / HTTP/1.1\r\nHost: evil.example\r\n\r\n".to_string(),
        format!("POST /api HTTP/1.1\r\nHost: {authority}\r\nOrigin: http://evil.example\r\n\r\n"),
    ] {
        assert!(request(bad).await.starts_with("HTTP/1.1 403"));
    }
    assert!(
        tokio::time::timeout(Duration::from_millis(500), seen_rx.recv())
            .await
            .is_err(),
        "a refused request must not reach the drone"
    );
}

/// A WebSocket through the dashboard tunnel: the upgrade request passes the
/// page check, and the connection then stays open both ways, as the UAVcast
/// dashboard's live socket needs.
#[tokio::test(flavor = "multi_thread")]
async fn dashboard_websocket_stays_open_both_ways() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    // The drone's web server: answers the upgrade, then echoes every frame.
    let web = tokio::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
        .await
        .unwrap();
    let web_port = web.local_addr().unwrap().port();
    tokio::spawn(async move {
        let (mut tcp, _) = web.accept().await.unwrap();
        let mut buf = vec![0u8; 4096];
        let mut got = Vec::new();
        while !got.windows(4).any(|w| w == b"\r\n\r\n") {
            let n = tcp.read(&mut buf).await.unwrap();
            got.extend_from_slice(&buf[..n]);
        }
        tcp.write_all(b"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n")
            .await
            .unwrap();
        loop {
            let n = tcp.read(&mut buf).await.unwrap();
            if n == 0 {
                break;
            }
            tcp.write_all(&buf[..n]).await.unwrap();
        }
    });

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
    // The drone: forwards each dashboard stream to the web server, like UAVcast.
    tokio::spawn(async move {
        let conn = drone.accept().await.unwrap().await.unwrap();
        let ctrl = conn.clone();
        tokio::spawn(async move {
            loop {
                let _ = ctrl.send_datagram(vec![CH_CTRL, LinkAccess::Granted as u8, 0, 1].into());
                tokio::time::sleep(Duration::from_millis(200)).await;
            }
        });
        while let Ok((send, mut recv)) = conn.accept_bi().await {
            tokio::spawn(async move {
                let mut head = [0u8; 3];
                recv.read_exact(&mut head).await.unwrap();
                let mut tcp = tokio::net::TcpStream::connect((Ipv4Addr::LOCALHOST, web_port))
                    .await
                    .unwrap();
                let mut quic = tokio::io::join(recv, send);
                let _ = tokio::io::copy_bidirectional(&mut quic, &mut tcp).await;
            });
        }
    });

    let ground = offline().address_lookup(lookup).bind().await.unwrap();
    let link = Link::start(
        ground,
        drone_id,
        ConnectConfig {
            mavlink_target: "127.0.0.1:9".parse().unwrap(),
            video_targets: vec![],
            audio_targets: vec![],
            device_name: "MavCraft test".into(),
            web_ports: uavmatrix_link::DRONE_WEB_PORTS.to_vec(),
            direct_addrs: vec![],
        },
    );
    wait_for(&link, "dashboard", |s| s.dashboard_url.is_some()).await;
    let url = link.status().dashboard_url.unwrap();
    let authority = url
        .trim_start_matches("http://")
        .trim_end_matches('/')
        .to_string();

    // What a browser sends for the page's own socket.
    let mut tcp = tokio::net::TcpStream::connect(&authority).await.unwrap();
    tcp.write_all(
        format!(
            "GET /socket.io/?EIO=4&transport=websocket HTTP/1.1\r\nHost: {authority}\r\n\
             Origin: http://{authority}\r\nSec-Fetch-Site: same-origin\r\nUpgrade: websocket\r\n\
             Connection: Upgrade\r\nSec-WebSocket-Version: 13\r\n\
             Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n"
        )
        .as_bytes(),
    )
    .await
    .unwrap();
    let mut buf = vec![0u8; 4096];
    let n = tokio::time::timeout(Duration::from_secs(10), tcp.read(&mut buf))
        .await
        .unwrap()
        .unwrap();
    assert!(
        buf[..n].starts_with(b"HTTP/1.1 101"),
        "{}",
        String::from_utf8_lossy(&buf[..n])
    );

    // Frames keep flowing both ways, with pauses between them.
    for i in 0..5u8 {
        let frame = [0x81, 0x01, b'0' + i];
        tcp.write_all(&frame).await.unwrap();
        let mut echo = [0u8; 3];
        tokio::time::timeout(Duration::from_secs(5), tcp.read_exact(&mut echo))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(echo, frame);
        tokio::time::sleep(Duration::from_millis(400)).await;
    }
}
