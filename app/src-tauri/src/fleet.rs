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
pub async fn add_link(
    state: State<'_, AppState>,
    url: String,
    adopt: Option<bool>,
    only_sysid: Option<u8>,
) -> CmdResult<()> {
    let cfg = LinkConfig::parse(&url)?;
    // Added for a vehicle (Add vehicle): the first one heard there joins by itself.
    if adopt.unwrap_or(false) {
        state.gcs.expect_vehicle_on(&cfg.to_url());
    }
    // A simulator's link: only its own vehicle may ever join there.
    state.gcs.pin_link(&cfg.to_url(), only_sysid);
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

/// Keep `sysid` the active vehicle while a calibration or motor test runs on
/// it (a lease: call again within a few seconds to keep it).
#[tauri::command]
pub fn lock_active(
    state: State<'_, AppState>,
    sysid: u8,
    what: String,
    owner: String,
) -> CmdResult<()> {
    Ok(state.gcs.lock_active(sysid, &what, &owner)?)
}

#[tauri::command]
pub fn unlock_active(state: State<'_, AppState>, sysid: u8, owner: String) {
    state.gcs.unlock_active(sysid, &owner);
}

/// The vehicle that can't be switched away from now, and why.
#[tauri::command]
pub fn active_lock(state: State<'_, AppState>) -> Option<mavcraft_core::ActiveLockInfo> {
    state.gcs.active_lock()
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
    gap: Option<f32>,
) -> CmdResult<u64> {
    Ok(state
        .gcs
        .fleet_run_spaced(action, targets, gap.unwrap_or(0.0))?)
}

/// A camera aim that first looks something up: see `Gcs::aim_begin`.
#[tauri::command]
pub fn aim_begin(state: State<'_, AppState>, sysids: Vec<u8>) -> Vec<u64> {
    state.gcs.aim_begin(&sysids)
}

#[tauri::command]
pub fn latest_aims(state: State<'_, AppState>, sysids: Vec<u8>) -> Vec<u64> {
    state.gcs.latest_aims(&sysids)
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
pub async fn pair_swap(state: State<'_, AppState>, sysid: u8, link: String) -> CmdResult<()> {
    blocking(&state.gcs, move |g| g.pair_swap(sysid, &link)).await
}

#[tauri::command]
pub async fn pair_moved(
    state: State<'_, AppState>,
    sysid: u8,
    link: String,
    new_sysid: u8,
) -> CmdResult<()> {
    blocking(&state.gcs, move |g| g.pair_moved(sysid, &link, new_sysid)).await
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

/// How a simulated swarm is laid out on the ground.
#[derive(Clone, Copy)]
pub struct FleetGround {
    pub layout: mavcraft_sim::FleetLayout,
    /// Metres between neighbours.
    pub spacing: f32,
}

impl Default for FleetGround {
    fn default() -> Self {
        FleetGround {
            layout: mavcraft_sim::FleetLayout::Line,
            spacing: 12.0,
        }
    }
}

/// Like [`start_fleet`], with `tour` set each vehicle flies the demo script
/// (vehicle 1 leads, the others follow as wingmen).
pub fn launch_fleet(gcs: &Gcs, count: u8, tour: bool) -> Result<Vec<mavcraft_sim::Sim>, String> {
    launch_fleet_on(gcs, count, tour, FleetGround::default())
}

/// Like [`launch_fleet`], standing as `ground` says (line, grid or circle).
pub fn launch_fleet_on(
    gcs: &Gcs,
    count: u8,
    tour: bool,
    ground: FleetGround,
) -> Result<Vec<mavcraft_sim::Sim>, String> {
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
        gcs.mark_sim_link(&cfg.to_url());
        let r = if i == 0 {
            gcs.connect(&cfg)
        } else {
            gcs.add_link(&cfg)
        };
        r.map_err(|e| e.to_string())?;
        let address = format!("udpout:127.0.0.1:{port}");
        let opts = mavcraft_sim::SimOptions {
            sysid: *id,
            home: mavcraft_sim::fleet_layout_home(i, count as usize, ground.layout, ground.spacing),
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
    // The first heartbeat heard makes its vehicle active, and with several
    // links that can be any of them. Vehicle 1 (the demo's lead) should be.
    let g = gcs.clone();
    std::thread::spawn(move || {
        let t = std::time::Instant::now();
        while t.elapsed() < Duration::from_secs(10) {
            if g.target().0 == 1 || g.set_active(1).is_ok() {
                return;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
    });
    Ok(sims)
}

#[tauri::command]
pub async fn start_demo_fleet(
    state: State<'_, AppState>,
    count: u8,
    layout: Option<String>,
    spacing: Option<f32>,
) -> CmdResult<()> {
    crate::demo::end(&state);
    state.sim.lock().unwrap().take();
    state.fleet_sims.lock().unwrap().clear();
    crate::flight::stop_sim();
    let g = state.gcs.clone();
    let ground = FleetGround {
        layout: mavcraft_sim::FleetLayout::parse(layout.as_deref().unwrap_or("line")),
        spacing: spacing.unwrap_or(12.0),
    };
    let sims =
        tauri::async_runtime::spawn_blocking(move || launch_fleet_on(&g, count, false, ground))
            .await
            .map_err(io_err)?
            .map_err(io_err)?;
    *state.fleet_sims.lock().unwrap() = sims;
    Ok(())
}
