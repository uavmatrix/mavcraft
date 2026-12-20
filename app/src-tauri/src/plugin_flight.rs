//! Flying plugins: UI plugins and full-access programs (the Agent MCP is
//! one, from the registry) with the `flight.command` permission submit
//! typed plans through the broker (`app/src/lib/pluginHost.ts`) or the host
//! API (`plugin_native.rs`), and only through `mavcraft-agent`'s gate and
//! supervisor ([`mavcraft_agent::pilots`]). The pilot's limits (App ›
//! Plugins › Limits for flying plugins) hold for every one of them.
//!
//! The broker's calls (`plugin_flight_vehicles`, `_run`, `_job`, `_abort`)
//! name the plugin; every one is checked again here against what the app
//! knows about it now (installed, running, the pilot's agreement to
//! `flight.command`, registry or sideload) and the pilot's grant for each
//! vehicle. The pilot's own calls (approve, stop, grants, revoke) come from
//! the app's UI, never from a plugin.
//!
//! "Always" grants are kept in `plugin-flight.json` in the app data folder;
//! audit lines go to `plugin-flight-audit.jsonl` in the log folder, each
//! tagged with the plugin id. Real vehicles are refused whatever is granted
//! (`policy::REAL_VEHICLES_ALLOWED`), and a sideloaded plugin may only ever
//! command simulators.

use std::collections::{BTreeMap, HashMap};
use std::sync::{Arc, OnceLock};

use mavcraft_agent::agent::{JobSnapshot, Validation};
use mavcraft_agent::audit::Audit;
use mavcraft_agent::core_io::CoreIo;
use mavcraft_agent::pilots::{Access, Grant, Pilots, PluginJob};
use mavcraft_agent::{AgentConfig, LeaseBoard, Level, Limits, Plan, Refusal, VehicleRef};
use mavcraft_core::fleet::FleetJobEvent;
use mavcraft_core::{CoreEvent, Gcs};
use serde::Serialize;
use serde_json::Value;
use tauri::{AppHandle, Emitter, Manager};

use crate::{io_err, CmdResult};

pub const GRANTS_FILE: &str = "plugin-flight.json";

static PILOTS: OnceLock<Arc<Pilots>> = OnceLock::new();

/// Start with the app's core: one view of the fleet and one lease board for
/// every flying plugin, so a vehicle is never in two jobs. Job changes go to
/// the UI as `plugin-flight` events (`{ plugin, job }`).
pub fn init(app: &AppHandle, gcs: Gcs) {
    let io = Arc::new(CoreIo::new(gcs));
    let leases = LeaseBoard::new();
    let audit = app
        .path()
        .app_log_dir()
        .ok()
        .map(|d| Audit::new(d.join("plugin-flight-audit.jsonl")));
    let store = app.path().app_data_dir().ok().map(|d| d.join(GRANTS_FILE));
    let pilots = Arc::new(Pilots::new(
        io,
        AgentConfig::default(),
        leases,
        audit,
        store,
    ));
    if PILOTS.set(pilots.clone()).is_err() {
        return;
    }
    let rx = pilots.subscribe();
    let app = app.clone();
    let _ = std::thread::Builder::new()
        .name("plugin-flight-events".into())
        .spawn(move || {
            while let Ok(ev) = rx.recv() {
                // A full-access plugin's program hears of its own jobs.
                crate::plugin_native::on_flight_job(&ev);
                let _ = app.emit("plugin-flight", &ev);
            }
        });
}

fn pilots() -> CmdResult<&'static Arc<Pilots>> {
    PILOTS
        .get()
        .ok_or_else(|| io_err("plugin flight is not ready"))
}

fn on_fleet_job(ev: &FleetJobEvent) {
    if let Some(p) = PILOTS.get() {
        p.on_fleet_job(ev);
    }
}

/// Feed the core's fleet command progress to the supervisors. Call from the
/// core's event sink.
pub fn on_core(e: &CoreEvent) {
    if let CoreEvent::FleetJob(j) = e {
        on_fleet_job(j);
    }
}

/// The pilot's limits for every flying plugin (App › Plugins). The app sends
/// them at start and on every change; until then the defaults hold.
#[tauri::command]
pub async fn plugin_flight_limits(limits: Limits) -> CmdResult<Limits> {
    let l = limits.clamped();
    pilots()?.set_limits(l);
    Ok(l)
}

/// The pilot's vehicle names ("sysid@link" -> name), so plugins (and the
/// agents behind them) can say "Egeland".
#[tauri::command]
pub async fn plugin_flight_set_names(names: HashMap<String, String>) -> CmdResult<()> {
    let names = names
        .into_iter()
        .filter(|(k, v)| k.len() <= 300 && !v.trim().is_empty())
        .map(|(k, v)| (k, v.chars().take(64).collect()))
        .collect::<HashMap<String, String>>();
    pilots()?.set_names(names);
    Ok(())
}

/// The plugins changed (switched, blocked, All plugins off, a permission
/// withdrawn by an update): each flying plugin that may no longer fly stops
/// every job at once.
pub fn sync() {
    let Some(p) = PILOTS.get() else { return };
    for id in p.plugins() {
        p.sync_with(&id, &|| crate::plugins::flight_access(&id));
    }
}

/// The plugin's code is about to change (update, roll back): stop its jobs.
pub fn plugin_stopped(id: &str, why: &str) {
    if let Some(p) = PILOTS.get() {
        p.stop_plugin(id, why);
    }
}

/// The plugin is being removed: stop its jobs and forget its grants.
pub fn forget(id: &str) {
    if let Some(p) = PILOTS.get() {
        p.forget(id);
    }
}

/// Every plugin's jobs stop when the app quits; their holds go out first.
pub fn shutdown() {
    if let Some(p) = PILOTS.get() {
        if !p.stop_all_and_wait("MavCraft is closing", std::time::Duration::from_secs(3)) {
            log::warn!("plugin flight jobs still stopping when MavCraft closed");
        }
    }
}

fn refused(r: Refusal) -> crate::CmdError {
    io_err(r.message)
}

// ------------------------------------------------------------ the broker's (for a plugin)

/// What the plugin may see: every vehicle, its level for this plugin, and
/// what each accepts now.
#[tauri::command]
pub async fn plugin_flight_vehicles(plugin: String) -> CmdResult<Value> {
    tauri::async_runtime::spawn_blocking(move || vehicles_for(&plugin, &|| true))
        .await
        .map_err(io_err)?
}

/// The plugin's view of the vehicles (broker and full-access programs).
/// `live`: whether the caller may still act for the plugin (a full-access
/// program that is still the running one), read with its access.
pub(crate) fn vehicles_for(plugin: &str, live: &dyn Fn() -> bool) -> CmdResult<Value> {
    pilots()?
        .vehicles_checked(plugin, &|| access_if(plugin, live))
        .map_err(refused)
}

/// The plugin's flight access, none at all when `live` says it is stopped.
fn access_if(plugin: &str, live: &dyn Fn() -> bool) -> Access {
    if live() {
        crate::plugins::flight_access(plugin)
    } else {
        Access::default()
    }
}

/// Run a plan for a plugin, blocking (full-access programs call this on
/// their own worker thread). Access is read at the moment the job is
/// admitted: a request queued before a switch-off can't fly after it.
pub(crate) fn run_for(plugin: &str, plan: Value, live: &dyn Fn() -> bool) -> CmdResult<RunResult> {
    let plan = plan_of(plan)?;
    Ok(
        match pilots()?.run_checked(plugin, &|| access_if(plugin, live), plan) {
            Ok(job) => RunResult {
                ok: true,
                job: Some(job),
                refused: None,
            },
            Err(v) => RunResult {
                ok: false,
                job: None,
                refused: Some(v),
            },
        },
    )
}

pub(crate) fn job_for(plugin: &str, id: u64) -> CmdResult<Option<JobSnapshot>> {
    let access = crate::plugins::flight_access(plugin);
    pilots()?.job(plugin, access, id).map_err(refused)
}

pub(crate) fn abort_for(plugin: &str, id: u64, why: Option<&str>) -> CmdResult<bool> {
    let access = crate::plugins::flight_access(plugin);
    pilots()?
        .abort_why(plugin, access, id, why)
        .map_err(refused)
}

fn plan_of(plan: Value) -> CmdResult<Plan> {
    serde_json::from_value(plan).map_err(|e| io_err(format!("not a plan: {e}")))
}

fn vehicle_of(v: Value) -> CmdResult<VehicleRef> {
    serde_json::from_value(v)
        .map_err(|_| io_err("vehicle: a system id (1 to 255) or the pilot's name for it"))
}

/// What running a plan would say now (full-access programs).
pub(crate) fn validate_for(plugin: &str, plan: Value) -> CmdResult<Validation> {
    let access = crate::plugins::flight_access(plugin);
    pilots()?
        .validate(plugin, access, &plan_of(plan)?)
        .map_err(refused)
}

/// One vehicle's state, read only (full-access programs).
pub(crate) fn state_for(plugin: &str, vehicle: Value) -> CmdResult<Value> {
    let access = crate::plugins::flight_access(plugin);
    pilots()?
        .vehicle_state(plugin, access, &vehicle_of(vehicle)?)
        .map_err(refused)
}

/// Read up to 20 parameters, read only (full-access programs).
pub(crate) fn params_for(plugin: &str, vehicle: Value, names: Vec<String>) -> CmdResult<Value> {
    let access = crate::plugins::flight_access(plugin);
    pilots()?
        .params(plugin, access, &vehicle_of(vehicle)?, &names)
        .map_err(refused)
}

/// The plugin's own recent jobs (full-access programs).
pub(crate) fn jobs_for(plugin: &str) -> CmdResult<Vec<JobSnapshot>> {
    let access = crate::plugins::flight_access(plugin);
    pilots()?.jobs_of(plugin, access).map_err(refused)
}

/// Why a plan was refused, as the plugin gets it.
#[derive(Serialize)]
pub struct RunResult {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub job: Option<JobSnapshot>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub refused: Option<Validation>,
}

/// Start a plan for the plugin. A refusal is an answer, not an error, so
/// the plugin can read each reason.
#[tauri::command]
pub async fn plugin_flight_run(plugin: String, plan: Value) -> CmdResult<RunResult> {
    tauri::async_runtime::spawn_blocking(move || run_for(&plugin, plan, &|| true))
        .await
        .map_err(io_err)?
}

/// One of the plugin's own jobs (null: no such job).
#[tauri::command]
pub async fn plugin_flight_job(plugin: String, id: u64) -> CmdResult<Option<JobSnapshot>> {
    job_for(&plugin, id)
}

/// The plugin stops one of its own jobs; its vehicles hold.
#[tauri::command]
pub async fn plugin_flight_abort(plugin: String, id: u64) -> CmdResult<bool> {
    abort_for(&plugin, id, None)
}

// ------------------------------------------------------------ the pilot's (app UI only)

#[tauri::command]
pub async fn plugin_flight_jobs() -> CmdResult<Vec<PluginJob>> {
    Ok(pilots()?.jobs())
}

/// The pilot's answer to a plugin's job waiting for approval.
#[tauri::command]
pub async fn plugin_flight_approve(plugin: String, id: u64, ok: bool) -> CmdResult<bool> {
    Ok(pilots()?.approve(&plugin, id, ok))
}

/// Stop a plugin's job, every job of a plugin (`id` none) or every
/// plugin's (`plugin` none too).
#[tauri::command]
pub async fn plugin_flight_stop(plugin: Option<String>, id: Option<u64>) -> CmdResult<usize> {
    Ok(pilots()?.stop(plugin.as_deref(), id))
}

/// What the gate knows about each connected vehicle ("sysid@link"):
/// `sim` (a proven simulator, the only kind that can be granted while real
/// vehicles are refused), `demo` (a demo mode drone: simulated, but never
/// counted as a simulator for plugins, so refused too), `real`, or
/// `checking` (not known yet).
#[tauri::command]
pub async fn plugin_flight_simulators(app: AppHandle) -> CmdResult<BTreeMap<String, &'static str>> {
    let gcs = app.try_state::<crate::AppState>().map(|s| s.gcs.clone());
    Ok(pilots()?
        .simulators()
        .into_iter()
        .map(|(key, sim)| {
            let link = key.split_once('@').map_or("", |(_, l)| l);
            let demo = gcs.as_ref().is_some_and(|g| g.is_sim_link(link));
            // The gate never counts a demo drone as a simulator
            // (`CoreIo` answers false for them at once).
            let status = match sim {
                Some(true) => "sim",
                Some(false) if demo => "demo",
                Some(false) => "real",
                None => "checking",
            };
            (key, status)
        })
        .collect())
}

#[tauri::command]
pub async fn plugin_flight_grants(plugin: String) -> CmdResult<BTreeMap<String, Grant>> {
    Ok(pilots()?.grants(&plugin))
}

/// Grant a plugin `level` on one vehicle ("sysid@link"), for this session
/// or always. Read removes the grant (and stops its job there).
#[tauri::command]
pub async fn plugin_flight_grant(
    plugin: String,
    vehicle: String,
    level: Level,
    always: bool,
) -> CmdResult<BTreeMap<String, Grant>> {
    let p = pilots()?;
    if level.may_command() && !crate::plugins::flight_access(&plugin).acked {
        return Err(io_err("this plugin may not fly"));
    }
    p.set_grant(&plugin, &vehicle, level, always)
        .map_err(io_err)?;
    Ok(p.grants(&plugin))
}

/// Revoke: stop the plugin's jobs (on one vehicle, or all) and drop its
/// grants there to Read. Returns the grants left.
#[tauri::command]
pub async fn plugin_flight_revoke(
    plugin: String,
    vehicle: Option<String>,
) -> CmdResult<BTreeMap<String, Grant>> {
    let p = pilots()?;
    p.revoke(&plugin, vehicle.as_deref());
    Ok(p.grants(&plugin))
}
