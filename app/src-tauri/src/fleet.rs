//! Fleet commands: links, the vehicle list, the active vehicle, pairing and
//! commands for several vehicles at once. Thin wrappers over mavcraft-core.

use std::time::Duration;

use mavcraft_core::autopilot::FlightMode;
use mavcraft_core::fleet::{FleetAction, FleetVehicle, ForgetOutcome, PairingState};
use mavcraft_core::{Gcs, LinkConfig};
use tauri::ipc::Channel;
use tauri::State;

use crate::{blocking, io_err, AppState, CmdResult};

/// Push the fleet to the UI 4 times a second while there is one.
pub fn start_pump(gcs: Gcs, channels: crate::FleetChannels) {
    std::thread::Builder::new()
        .name("fleet-pump".into())
        .spawn(move || {
            let mut was_empty = true;
            loop {
                std::thread::sleep(Duration::from_millis(250));
                let f = gcs.fleet();
                if f.is_empty() && was_empty {
                    continue;
                }
                was_empty = f.is_empty();
                for c in channels.lock().unwrap().values() {
                    let _ = c.send(f.clone());
                }
            }
        })
        .expect("fleet thread");
}

#[tauri::command]
pub fn subscribe_fleet(
    window: tauri::Window,
    state: State<'_, AppState>,
    channel: Channel<Vec<FleetVehicle>>,
) {
    state
        .fleet_channel
        .lock()
        .unwrap()
        .insert(window.label().to_string(), channel);
}

#[tauri::command]
pub fn fleet_list(state: State<'_, AppState>) -> Vec<FleetVehicle> {
    state.gcs.fleet()
}

#[tauri::command]
pub async fn add_link(state: State<'_, AppState>, url: String) -> CmdResult<()> {
    let cfg = LinkConfig::parse(&url)?;
    blocking(&state.gcs, move |g| g.add_link(&cfg)).await
}

#[tauri::command]
pub async fn remove_link(state: State<'_, AppState>, url: String) -> CmdResult<()> {
    blocking(&state.gcs, move |g| g.remove_link(&url)).await
}

#[tauri::command]
pub async fn set_active(state: State<'_, AppState>, sysid: u8) -> CmdResult<()> {
    blocking(&state.gcs, move |g| g.set_active(sysid)).await
}

#[tauri::command]
pub fn fleet_modes(state: State<'_, AppState>, sysid: u8) -> CmdResult<Vec<FlightMode>> {
    Ok(state.gcs.fleet_modes(sysid)?)
}

#[tauri::command]
pub fn fleet_run(
    state: State<'_, AppState>,
    action: FleetAction,
    targets: Vec<u8>,
) -> CmdResult<u64> {
    Ok(state.gcs.fleet_run(action, targets)?)
}

#[tauri::command]
pub async fn fleet_forget(state: State<'_, AppState>, sysid: u8) -> CmdResult<ForgetOutcome> {
    blocking(&state.gcs, move |g| g.fleet_forget(sysid)).await
}

// ------------------------------------------------------------------ pairing

#[tauri::command]
pub fn set_paired(state: State<'_, AppState>, sysids: Vec<u8>) {
    state.gcs.set_paired(sysids);
}

#[tauri::command]
pub fn pair_start(state: State<'_, AppState>, secs: u32, allow_armed: bool) -> CmdResult<()> {
    Ok(state.gcs.pair_start(secs, allow_armed)?)
}

#[tauri::command]
pub fn pair_stop(state: State<'_, AppState>) {
    state.gcs.pair_stop();
}

#[tauri::command]
pub fn pairing_state(state: State<'_, AppState>) -> PairingState {
    state.gcs.pairing()
}

#[tauri::command]
pub async fn pair_add(state: State<'_, AppState>, sysid: u8, link: String) -> CmdResult<()> {
    blocking(&state.gcs, move |g| g.pair_add(sysid, &link)).await
}

#[tauri::command]
pub fn pair_reassign(
    state: State<'_, AppState>,
    sysid: u8,
    link: String,
    new_sysid: u8,
) -> CmdResult<u64> {
    Ok(state.gcs.pair_reassign(sysid, &link, new_sysid)?)
}

#[tauri::command]
pub fn link_reassign(
    state: State<'_, AppState>,
    sysid: u8,
    link: String,
    new_sysid: u8,
) -> CmdResult<u64> {
    Ok(state.gcs.link_reassign(sysid, &link, new_sysid)?)
}

#[tauri::command]
pub async fn unpair(state: State<'_, AppState>, sysid: u8) -> CmdResult<()> {
    blocking(&state.gcs, move |g| g.unpair(sysid)).await
}

// ------------------------------------------------------------------ demo fleet

/// First UDP port of the simulated fleet; vehicle n sends to port + n - 1.
pub const DEMO_FLEET_PORT: u16 = 14600;

/// Start `count` simulated copters, each on its own link (like drones that
/// each send to their own port), 12 m apart. They are paired for this session.
pub fn start_fleet(gcs: &Gcs, count: u8) -> Result<Vec<mavcraft_sim::Sim>, String> {
    launch_fleet(gcs, count, false)
}

/// Like [`start_fleet`], with `tour` set each vehicle flies the demo script
/// (vehicle 1 leads, the others follow as wingmen).
pub fn launch_fleet(gcs: &Gcs, count: u8, tour: bool) -> Result<Vec<mavcraft_sim::Sim>, String> {
    let count = count.clamp(1, 20);
    gcs.disconnect();
    let ids: Vec<u8> = (1..=count).collect();
    gcs.pair_trusted(&ids);
    let mut sims = Vec::new();
    for (i, id) in ids.iter().enumerate() {
        let port = DEMO_FLEET_PORT + i as u16;
        let cfg = LinkConfig::Udp {
            bind: "127.0.0.1".into(),
            port,
        };
        let r = if i == 0 {
            gcs.connect(&cfg)
        } else {
            gcs.add_link(&cfg)
        };
        r.map_err(|e| e.to_string())?;
        let address = format!("udpout:127.0.0.1:{port}");
        let opts = mavcraft_sim::SimOptions {
            sysid: *id,
            home: mavcraft_sim::fleet_home(i),
            px4: false,
            ..Default::default()
        };
        let sim = if tour {
            let role = match i {
                0 => mavcraft_sim::TourRole::Lead,
                n => mavcraft_sim::TourRole::Wingman(n as u8),
            };
            mavcraft_sim::Sim::start_tour(&address, opts, role)
        } else {
            mavcraft_sim::Sim::start_with(&address, opts)
        }
        .map_err(|e| e.to_string())?;
        sims.push(sim);
    }
    gcs.set_param_defaults(crate::sim_defaults());
    Ok(sims)
}

#[tauri::command]
pub async fn start_demo_fleet(state: State<'_, AppState>, count: u8) -> CmdResult<()> {
    crate::demo::end(&state);
    state.sim.lock().unwrap().take();
    state.fleet_sims.lock().unwrap().clear();
    crate::flight::stop_sim();
    let g = state.gcs.clone();
    let sims = tauri::async_runtime::spawn_blocking(move || start_fleet(&g, count))
        .await
        .map_err(io_err)?
        .map_err(io_err)?;
    *state.fleet_sims.lock().unwrap() = sims;
    Ok(())
}
