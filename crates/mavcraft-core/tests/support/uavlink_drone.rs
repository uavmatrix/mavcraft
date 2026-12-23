//! Shared by the direct link tests: a stand-in for the UAVcast drone service.

// Each test uses some of these helpers.
#![allow(dead_code)]

use std::net::{Ipv4Addr, SocketAddr};
use std::sync::{Arc, Mutex};
use std::thread::sleep;
use std::time::{Duration, Instant};

use iroh::endpoint::presets;
use iroh::{Endpoint, RelayMode, SecretKey};
use mavcraft_core::uavlink;
use tokio::net::UdpSocket;
use uavmatrix_link::{ALPN, CH_CTRL, CH_HELLO, CH_MAVLINK, CH_VIDEO};

pub fn wait_until(what: &str, timeout: Duration, mut f: impl FnMut() -> bool) {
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
/// camera 1. A ground station may come back later: once approved it stays so.
/// Returns the drone's Connect ID and loopback address.
pub fn start_drone(
    rt: &tokio::runtime::Runtime,
    approve_after: Duration,
    hello: Arc<Mutex<Option<String>>>,
) -> (String, SocketAddr, u16) {
    start_drone_with(rt, approve_after, hello, false)
}

/// [`start_drone`], with `view_only`: once approved, this ground station may
/// only watch, and the drone drops its MAVLink.
pub fn start_drone_with(
    rt: &tokio::runtime::Runtime,
    approve_after: Duration,
    hello: Arc<Mutex<Option<String>>>,
    view_only: bool,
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
            let mut start = None;
            loop {
            let conn = drone.accept().await.unwrap().await.unwrap();
            let start = *start.get_or_insert_with(Instant::now);
            let granted = Arc::new(std::sync::atomic::AtomicBool::new(false));
            let sim_addr: Arc<Mutex<Option<SocketAddr>>> = Arc::default();
            // GCS -> vehicle.
            {
                let (conn, fc, sim_addr, granted, hello) =
                    (conn.clone(), fc.clone(), sim_addr.clone(), granted.clone(), hello.clone());
                tokio::spawn(async move {
                    while let Ok(d) = conn.read_datagram().await {
                        match d.first() {
                            Some(&CH_HELLO) => {
                                *hello.lock().unwrap() =
                                    Some(String::from_utf8_lossy(&d[1..]).into())
                            }
                            Some(&CH_MAVLINK)
                                if !view_only
                                    && granted.load(std::sync::atomic::Ordering::SeqCst) =>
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
            let mut buf = vec![0u8; 4096];
            let mut tick = tokio::time::interval(Duration::from_millis(200));
            loop {
                tokio::select! {
                    _ = conn.closed() => break,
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
                        let _ = conn.send_datagram([&[CH_CTRL, ok as u8, view_only as u8, 0][..], &654_321u32.to_le_bytes()].concat().into());
                        if ok {
                            let _ = conn.send_datagram([&[CH_VIDEO][..], b"rtp-cam-1"].concat().into());
                        }
                    }
                }
            }
            }
        });
        (id, SocketAddr::from((Ipv4Addr::LOCALHOST, port)), fc_port)
    })
}
