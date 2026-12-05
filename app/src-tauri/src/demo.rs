//! Demo mode: one click starts a simulated swarm that flies on its own (the
//! lead boots, flies a mission with warnings on the way, wingmen follow, an
//! ADS-B helicopter passes by), so every part of the app has something to show.
//!
//! It never mixes with a real link: the simulators talk to the app on
//! localhost ports of their own, starting a real link ends the demo, and while
//! it runs the app keeps an ear on the usual UDP port. The first MAVLink packet
//! there ends the demo and connects to that vehicle.

use std::net::UdpSocket;
use std::sync::atomic::Ordering;
use std::sync::mpsc;
use std::time::Duration;

use mavcraft_core::LinkConfig;
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, State};

use crate::{fleet, io_err, AppState, CmdResult};

/// Vehicles in the demo: the lead and three wingmen.
pub const DEMO_SIZE: u8 = 4;

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct DemoEnded {
    /// "vehicle": a real vehicle was heard on `url`.
    reason: &'static str,
    url: String,
    error: Option<String>,
}

/// End any demo watch: once this returns, the watched port is free for a real link.
pub fn end(state: &AppState) {
    state.demo_gen.fetch_add(1, Ordering::SeqCst);
    let rx = state.demo_watch.lock().unwrap().take();
    if let Some(rx) = rx {
        // The watcher checks every 400 ms; its sender drops when it has let go of the port.
        let _ = rx.recv_timeout(Duration::from_secs(2));
    }
}

/// Start demo mode. `listen` is the link to watch for a real vehicle meanwhile
/// (a UDP listen URL; anything else is not watched).
#[tauri::command]
pub async fn start_demo_mode(
    app: AppHandle,
    state: State<'_, AppState>,
    listen: Option<String>,
) -> CmdResult<()> {
    end(&state);
    state.sim.lock().unwrap().take();
    state.fleet_sims.lock().unwrap().clear();
    crate::flight::stop_sim();
    let g = state.gcs.clone();
    let sims =
        tauri::async_runtime::spawn_blocking(move || fleet::launch_fleet(&g, DEMO_SIZE, true))
            .await
            .map_err(io_err)?
            .map_err(io_err)?;
    *state.fleet_sims.lock().unwrap() = sims;
    let gen = state.demo_gen.fetch_add(1, Ordering::SeqCst) + 1;
    let port = listen
        .as_deref()
        .and_then(|u| LinkConfig::parse(u).ok())
        .and_then(|c| match c {
            LinkConfig::Udp { port, .. } => Some(port),
            _ => None,
        });
    if let Some(port) = port {
        let (tx, rx) = mpsc::channel::<()>();
        *state.demo_watch.lock().unwrap() = Some(rx);
        std::thread::Builder::new()
            .name("demo-watch".into())
            .spawn(move || {
                let _done = tx; // dropped when the watch ends
                watch(app, port, gen)
            })
            .map_err(io_err)?;
    }
    Ok(())
}

/// Wait for MAVLink on UDP `port` while this demo runs; then end the demo and connect there.
fn watch(app: AppHandle, port: u16, gen: u64) {
    let sock = match UdpSocket::bind(("0.0.0.0", port)) {
        Ok(s) => s,
        Err(e) => {
            log::info!("demo: not watching UDP {port}: {e}");
            return;
        }
    };
    let _ = sock.set_read_timeout(Some(Duration::from_millis(400)));
    let mut buf = [0u8; 512];
    loop {
        {
            let st = app.state::<AppState>();
            let running = st.demo_gen.load(Ordering::SeqCst) == gen
                && !st.fleet_sims.lock().unwrap().is_empty();
            if !running {
                return;
            }
        }
        // MAVLink 2 starts with 0xFD, MAVLink 1 with 0xFE.
        if let Ok((n, _)) = sock.recv_from(&mut buf) {
            if n >= 8 && matches!(buf[0], 0xFD | 0xFE) {
                break;
            }
        }
    }
    drop(sock);
    let st = app.state::<AppState>();
    if st.demo_gen.load(Ordering::SeqCst) != gen {
        return;
    }
    log::info!("demo: MAVLink on UDP {port}, ending the demo");
    st.demo_gen.fetch_add(1, Ordering::SeqCst);
    st.gcs.disconnect();
    st.fleet_sims.lock().unwrap().clear();
    st.sim.lock().unwrap().take();
    st.gcs.clear_trusted();
    let cfg = LinkConfig::Udp {
        bind: "0.0.0.0".into(),
        port,
    };
    let error = st.gcs.connect(&cfg).err().map(|e| e.to_string());
    let _ = app.emit(
        "demo-ended",
        DemoEnded {
            reason: "vehicle",
            url: format!("udpin:0.0.0.0:{port}"),
            error,
        },
    );
}
