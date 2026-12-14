//! Balloon and rocket flight tracking, and the simulated balloon and rocket.
//! Thin wrappers over mavcraft-core and mavcraft-sim.

use std::sync::Mutex;

use mavcraft_core::flight::{FlightView, Settings};
use mavcraft_core::forecast::{Forecast, Request, SONDEHUB_TAWHIRI};
use mavcraft_core::servo::Release;
use mavcraft_core::{Gcs, LinkConfig};
use mavcraft_sim::highalt::{HighAltKind, HighAltOptions, HighAltSim};
use tauri::{AppHandle, State};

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

/// Ask SondeHub's Tawhiri for a flight from forecast winds. The tracker
/// then predicts with those winds where it hasn't measured its own.
#[tauri::command]
pub async fn flight_forecast(
    app: AppHandle,
    state: State<'_, AppState>,
    request: Request,
) -> CmdResult<Forecast> {
    let ua = user_agent(&app);
    blocking(&state.gcs, move |g| {
        g.flight_forecast(SONDEHUB_TAWHIRI, &request, &ua)
    })
    .await
}

#[tauri::command]
pub fn flight_clear_forecast(state: State<'_, AppState>) {
    state.gcs.flight_clear_forecast();
}

/// Cut down the payload or release its parachute, the way it is set up.
#[tauri::command]
pub async fn flight_release(state: State<'_, AppState>, release: Release) -> CmdResult<()> {
    blocking(&state.gcs, move |g| g.release(release)).await
}

fn user_agent(app: &AppHandle) -> String {
    let c = app.config();
    format!(
        "{}/{}",
        c.product_name.as_deref().unwrap_or("app").replace(' ', ""),
        c.version.as_deref().unwrap_or("0")
    )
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
    let cfg = LinkConfig::Udp {
        bind: "127.0.0.1".into(),
        port: PORT,
    };
    gcs.mark_sim_link(&cfg.to_url());
    gcs.connect(&cfg).map_err(|e| e.to_string())?;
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
        start_sim(&g, opts).map_err(mavcraft_core::Error::Io)
    })
    .await
}
