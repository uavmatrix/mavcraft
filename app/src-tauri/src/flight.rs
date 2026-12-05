//! Balloon and rocket flight tracking, and the simulated balloon and rocket.
//! Thin wrappers over oxide-core and oxide-sim.

use std::sync::Mutex;

use oxide_core::flight::{FlightView, Settings};
use oxide_core::{Gcs, LinkConfig};
use oxide_sim::highalt::{HighAltKind, HighAltOptions, HighAltSim};
use tauri::State;

use crate::{blocking, demo, AppState, CmdResult};

/// The simulated balloon or rocket, while it flies.
static SIM: Mutex<Option<HighAltSim>> = Mutex::new(None);

const PORT: u16 = 14599;

#[tauri::command]
pub fn flight_status(state: State<'_, AppState>) -> FlightView {
    state.gcs.flight()
}

#[tauri::command]
pub fn flight_settings(state: State<'_, AppState>, settings: Settings) {
    state.gcs.set_flight_settings(settings);
}

#[tauri::command]
pub fn flight_reset(state: State<'_, AppState>) {
    state.gcs.flight_reset();
}

pub(crate) fn stop_sim() {
    SIM.lock().unwrap().take();
}

pub(crate) fn options(kind: &str, speed: f64) -> HighAltOptions {
    let base = if kind == "rocket" {
        HighAltOptions::rocket()
    } else {
        HighAltOptions::balloon()
    };
    let speed = speed.clamp(1.0, 500.0);
    HighAltOptions {
        speed,
        // A position report about every second of flight, at most 20 a second.
        rate_hz: match base.kind {
            HighAltKind::Balloon => (speed / 2.0).clamp(1.0, 20.0),
            HighAltKind::Rocket => 10.0,
        },
        ..base
    }
}

/// Connect to a simulated balloon or rocket (for trying the flight view).
pub(crate) fn start_sim(gcs: &Gcs, opts: HighAltOptions) -> Result<(), String> {
    gcs.pair_trusted(&[opts.sysid]);
    gcs.connect(&LinkConfig::Udp {
        bind: "127.0.0.1".into(),
        port: PORT,
    })
    .map_err(|e| e.to_string())?;
    let sim =
        HighAltSim::start(&format!("udpout:127.0.0.1:{PORT}"), opts).map_err(|e| e.to_string())?;
    *SIM.lock().unwrap() = Some(sim);
    Ok(())
}

/// `kind`: "balloon" or "rocket"; `speed`: flight seconds per second.
#[tauri::command]
pub async fn start_demo_flight(
    state: State<'_, AppState>,
    kind: String,
    speed: f64,
) -> CmdResult<()> {
    state.gcs.disconnect();
    demo::end(&state);
    state.sim.lock().unwrap().take();
    state.fleet_sims.lock().unwrap().clear();
    stop_sim();
    let opts = options(&kind, speed);
    blocking(&state.gcs, move |g| {
        g.flight_reset();
        start_sim(&g, opts).map_err(oxide_core::Error::Io)
    })
    .await
}
