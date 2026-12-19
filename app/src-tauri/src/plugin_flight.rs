//! Flying plugins: community UI plugins with the `flight.command`
//! permission submit typed plans (the same JSON as the Agent MCP's plan
//! tool) through the broker (`app/src/lib/pluginHost.ts`), and only through
//! `mavcraft-agent`'s gate and supervisor ([`mavcraft_agent::pilots`]).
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
use mavcraft_agent::{AgentConfig, LeaseBoard, Level, Limits, Plan, Refusal};
use mavcraft_core::fleet::FleetJobEvent;
use serde::Serialize;
use serde_json::Value;
use tauri::{AppHandle, Emitter, Manager};

use crate::{io_err, CmdResult};

pub const GRANTS_FILE: &str = "plugin-flight.json";

static PILOTS: OnceLock<Arc<Pilots>> = OnceLock::new();

/// Start with the Agent MCP's fleet view and lease board. Job changes go to
/// the UI as `plugin-flight` events (`{ plugin, job }`).
pub fn init(app: &AppHandle, io: Arc<CoreIo>, leases: Arc<LeaseBoard>) {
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

pub fn on_fleet_job(ev: &FleetJobEvent) {
    if let Some(p) = PILOTS.get() {
        p.on_fleet_job(ev);
    }
}

pub fn set_limits(l: Limits) {
    if let Some(p) = PILOTS.get() {
        p.set_limits(l);
    }
}

pub fn set_names(names: HashMap<String, String>) {
    if let Some(p) = PILOTS.get() {
        p.set_names(names);
    }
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
    let plan: Plan =
        serde_json::from_value(plan).map_err(|e| io_err(format!("not a plan: {e}")))?;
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

pub(crate) fn abort_for(plugin: &str, id: u64) -> CmdResult<bool> {
    let access = crate::plugins::flight_access(plugin);
    pilots()?.abort(plugin, access, id).map_err(refused)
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
    abort_for(&plugin, id)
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
