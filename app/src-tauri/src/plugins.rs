//! Plugins: the Tauri side of `mavcraft-plugins`.
//!
//! - Commands the Plugins page and the App drawer use: the installed list,
//!   the registry's signed list, install, update, roll back, remove, on/off,
//!   "All plugins off" and loading a developer's folder.
//! - The `mcplugin` scheme, which serves each running UI plugin's files (and
//!   the SDK) to its sandboxed frame with a strict content security policy.
//!   The frame has an opaque origin and no Tauri access; it can only
//!   postMessage the UI's broker (`app/src/lib/pluginHost.ts`).
//! - The two things the broker asks of Rust for a plugin: an https GET to a
//!   domain the plugin's manifest lists, and its small settings store.
//!
//! - Plugin settings (`[[settings]]` in plugin.toml): read and set from the
//!   plugin's page, checked against the manifest, kept in the plugin data
//!   folder (secrets, `kind = "secret"`, in the system keychain), and passed
//!   on to the plugin's program or frames.
//!
//! `mavcraft --no-plugins` is safe start: every plugin stays off.

use std::collections::{BTreeMap, BTreeSet};
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use mavcraft_plugins::manifest::{safe_rel_path, Manifest};
use mavcraft_plugins::registry::{self, Entry, Index};
use mavcraft_plugins::store::{Installed, Source, Store};
use mavcraft_plugins::{Kind, Permission};
use serde::Serialize;
use tauri::http::{Request, Response, StatusCode};
use tauri::{AppHandle, Manager};

use crate::{io_err, CmdResult};

const SDK_JS: &str = include_str!("../../../packages/plugin-sdk/mavcraft.js");
const SDK_CSS: &str = include_str!("../../../packages/plugin-sdk/mavcraft.css");

/// How long the registry list is reused before asking again (the Plugins
/// page asks with `force` when it opens).
const INDEX_TTL: Duration = Duration::from_secs(3600);
/// The largest answer `net.fetch` passes on: whole feeds such as a country's
/// NOTAM bulletin run to a few megabytes.
const MAX_FETCH_BYTES: u64 = 8 << 20;
const MAX_FETCH_BODY: usize = 64 << 10;
const MAX_STORAGE_BYTES: usize = 256 << 10;

/// Plugins built into MavCraft (none now: the Agent MCP is a registry
/// plugin). The store still knows the built-in source for old installs.
pub fn builtins() -> Vec<Manifest> {
    Vec::new()
}

/// Drop installs of built-in plugins that MavCraft no longer has (the Agent
/// MCP, now in the registry). Returns their ids, so the app can tell the
/// pilot once where they went.
fn retire_builtins(store: &mut Store) -> Vec<String> {
    let have: Vec<String> = builtins().into_iter().map(|m| m.id).collect();
    let gone: Vec<String> = store
        .state
        .plugins
        .values()
        .filter(|p| p.source == Source::Builtin && !have.contains(&p.id))
        .map(|p| p.id.clone())
        .collect();
    for id in &gone {
        store.state.plugins.remove(id);
    }
    if !gone.is_empty() {
        if let Err(e) = store.save() {
            log::warn!("plugins: can't save after retiring {gone:?}: {e}");
        }
        log::info!("plugins: retired built-in plugins {gone:?}");
    }
    gone
}

struct CachedIndex {
    index: Index,
    at: Instant,
    fetched_unix: u64,
    error: Option<String>,
}

struct Host {
    store: Mutex<Store>,
    index: Mutex<Option<CachedIndex>>,
    safe: bool,
    version: String,
    agent: String,
    data_dir: PathBuf,
    app: AppHandle,
    /// Built-in plugins dropped at this start (shown to the pilot once).
    retired: Vec<String>,
}

static HOST: OnceLock<Host> = OnceLock::new();

/// Whether MavCraft was started with `--no-plugins`.
pub fn safe_start() -> bool {
    std::env::args().any(|a| a == "--no-plugins")
}

/// Tells every window about safe start before its first paint, so a plugin
/// theme saved for a fast start (`app/src/lib/themeBoot.ts`) is dropped
/// instead of drawn.
pub fn boot_script<R: tauri::Runtime>() -> tauri::plugin::TauriPlugin<R> {
    let b = tauri::plugin::Builder::new("mcplugin-boot");
    if safe_start() {
        b.js_init_script("window.__MC_NO_PLUGINS__ = true;").build()
    } else {
        b.build()
    }
}

pub fn init(app: &AppHandle) {
    let Ok(dir) = app.path().app_data_dir() else {
        log::warn!("plugins: no app data folder");
        return;
    };
    let root = dir.join("plugins");
    let safe = safe_start();
    if safe {
        log::info!("plugins: safe start (--no-plugins), every plugin is off");
    }
    let version = app.package_info().version.to_string();
    // The last verified list, so its block list holds from the first moment,
    // before (and without) the network. Marked stale: fetched again at once.
    let keys = keys();
    let key_refs: Vec<&str> = keys.iter().map(String::as_str).collect();
    let cached = cached_index(&root, &key_refs).map(|(index, fetched_unix)| CachedIndex {
        index,
        at: Instant::now()
            .checked_sub(INDEX_TTL * 2)
            .unwrap_or_else(Instant::now),
        fetched_unix,
        error: Some("not fetched yet".into()),
    });
    let mut store = Store::open(&root);
    let retired = retire_builtins(&mut store);
    let _ = HOST.set(Host {
        store: Mutex::new(store),
        retired,
        index: Mutex::new(cached),
        safe,
        version,
        agent: crate::app_agent(app),
        data_dir: root.join("data"),
        app: app.clone(),
    });
}

fn host() -> CmdResult<&'static Host> {
    HOST.get().ok_or_else(|| io_err("plugins are not ready"))
}

/// Whether a plugin may run now: installed, on, not "All plugins off", not
/// safe start, and not on the registry's block list.
pub fn runs(id: &str) -> bool {
    let Some(h) = HOST.get() else { return false };
    if h.safe || !h.store.lock().unwrap().runs(id) {
        return false;
    }
    !h.index
        .lock()
        .unwrap()
        .as_ref()
        .is_some_and(|c| c.index.is_blocked(id))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InstalledView {
    #[serde(flatten)]
    pub installed: Installed,
    pub manifest: Option<Manifest>,
    /// Why its manifest can't be read (a broken sideload folder).
    pub problem: Option<String>,
    pub runs: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginsState {
    pub safe: bool,
    pub all_off: bool,
    pub allow_unverified: bool,
    /// Developer switch: unverified full-access plugins may start (never
    /// with a real drone connected).
    pub allow_unverified_native: bool,
    pub api: u32,
    pub version: String,
    pub installed: Vec<InstalledView>,
    pub builtins: Vec<Manifest>,
    /// Built-in plugins MavCraft dropped at this start because they moved
    /// to the registry (`com.uavmatrix.agent-mcp`).
    pub retired: Vec<String>,
}

fn state_of(h: &Host) -> PluginsState {
    let builtins = builtins();
    let installed: Vec<InstalledView> = {
        let st = h.store.lock().unwrap();
        st.state
            .plugins
            .values()
            .cloned()
            .collect::<Vec<_>>()
            .into_iter()
            .map(|p| {
                let (manifest, problem) = match p.source {
                    Source::Builtin => (builtins.iter().find(|b| b.id == p.id).cloned(), None),
                    _ => match st.manifest_of(&p.id) {
                        Ok(m) => (Some(m), None),
                        Err(e) => (None, Some(e.to_string())),
                    },
                };
                InstalledView {
                    installed: p,
                    manifest,
                    problem,
                    runs: false,
                }
            })
            .collect()
    };
    let installed = installed
        .into_iter()
        .map(|mut v| {
            v.runs = v.manifest.is_some() && runs(&v.installed.id);
            v
        })
        .collect();
    let st = h.store.lock().unwrap();
    PluginsState {
        safe: h.safe,
        all_off: st.state.all_off,
        allow_unverified: st.state.allow_unverified,
        allow_unverified_native: st.state.allow_unverified_native,
        api: mavcraft_plugins::API,
        version: h.version.clone(),
        installed,
        builtins,
        retired: h.retired.clone(),
    }
}

/// A plugin was installed, switched, updated or removed.
fn changed() {
    // A flying plugin that was switched off, blocked or lost its
    // permission stops every job at once.
    crate::plugin_flight::sync();
    // Full-access programs start or stop at the supervisor's next look.
    crate::plugin_native::refresh();
    // Every window that shows plugin gadgets reloads the list.
    if let Some(h) = HOST.get() {
        let _ = tauri::Emitter::emit(&h.app, "plugins-changed", ());
    }
}

#[tauri::command]
pub async fn plugins_state() -> CmdResult<PluginsState> {
    Ok(state_of(host()?))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexView {
    /// The newest version of each plugin that fits this MavCraft.
    pub entries: Vec<Entry>,
    pub blocked: Vec<String>,
    /// When the list was last fetched (unix seconds), 0 for never.
    pub fetched: u64,
    pub error: Option<String>,
}

fn keys() -> Vec<String> {
    let mut k: Vec<String> = registry::KEYS.iter().map(|s| s.to_string()).collect();
    // Debug builds only: a test key, so the registry flow can be tried end
    // to end against a local list.
    if cfg!(debug_assertions) {
        if let Ok(extra) = std::env::var("MAVCRAFT_PLUGIN_KEY") {
            k.push(extra);
        }
    }
    k
}

/// The lists to try, in order: the full one, then the older one (so a
/// registry that hasn't published the full one yet still gives a list and
/// its block list).
fn index_urls() -> Vec<(String, String)> {
    if cfg!(debug_assertions) {
        if let Ok(u) = std::env::var("MAVCRAFT_PLUGIN_INDEX") {
            return vec![(u.clone(), format!("{u}.sig"))];
        }
    }
    vec![
        (
            registry::INDEX_URL.to_string(),
            registry::SIG_URL.to_string(),
        ),
        (
            registry::LEGACY_INDEX_URL.to_string(),
            registry::LEGACY_SIG_URL.to_string(),
        ),
    ]
}

fn http(agent: &str, timeout: Duration) -> ureq::Agent {
    ureq::Agent::config_builder()
        .timeout_connect(Some(Duration::from_secs(8)))
        .timeout_global(Some(timeout))
        .http_status_as_error(false)
        .user_agent(agent)
        .build()
        .into()
}

fn get_bytes(agent: &ureq::Agent, url: &str, limit: u64) -> Result<Vec<u8>, String> {
    let mut r = agent.get(url).call().map_err(|e| format!("offline: {e}"))?;
    let status = r.status().as_u16();
    if status != 200 {
        return Err(format!("HTTP {status}"));
    }
    r.body_mut()
        .with_config()
        .limit(limit)
        .read_to_vec()
        .map_err(|e| e.to_string())
}

fn now_unix() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// The last list saved on disk, checked again (it may have been tampered
/// with), and when it was fetched.
fn cached_index(root: &std::path::Path, keys: &[&str]) -> Option<(Index, u64)> {
    let d = std::fs::read(root.join("index.json")).ok()?;
    let sig = std::fs::read_to_string(root.join("index.json.sig")).ok()?;
    let idx = Index::parse_signed(&d, &sig, keys).ok()?;
    let when = std::fs::metadata(root.join("index.json"))
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
        .unwrap_or(0);
    Some((idx, when))
}

/// Fetch and check the registry's list, or fall back to the last good copy.
fn load_index(h: &Host) -> CachedIndex {
    let keys = keys();
    let key_refs: Vec<&str> = keys.iter().map(String::as_str).collect();
    let root = h.store.lock().unwrap().root().to_path_buf();
    let agent = http(&h.agent, Duration::from_secs(20));
    let fetch = |iurl: &str, surl: &str| {
        get_bytes(&agent, iurl, registry::MAX_INDEX_BYTES as u64).and_then(|data| {
            let sig = get_bytes(&agent, surl, 4096)?;
            let sig = String::from_utf8_lossy(&sig).to_string();
            let idx = Index::parse_signed(&data, &sig, &key_refs).map_err(|e| e.to_string())?;
            let _ = std::fs::create_dir_all(&root);
            let _ = std::fs::write(root.join("index.json"), &data);
            let _ = std::fs::write(root.join("index.json.sig"), sig.as_bytes());
            Ok(idx)
        })
    };
    let mut fresh = Err("no list".to_string());
    for (iurl, surl) in index_urls() {
        fresh = fetch(&iurl, &surl);
        match &fresh {
            Ok(_) => break,
            Err(e) => log::info!("plugins: registry list {iurl}: {e}"),
        }
    }
    match fresh {
        Ok(index) => CachedIndex {
            index,
            at: Instant::now(),
            fetched_unix: now_unix(),
            error: None,
        },
        Err(e) => {
            log::info!("plugins: registry list: {e}");
            let (index, fetched_unix) = cached_index(&root, &key_refs).unwrap_or((
                Index {
                    format: 1,
                    generated: None,
                    plugins: vec![],
                    blocked: vec![],
                },
                0,
            ));
            CachedIndex {
                index,
                at: Instant::now(),
                fetched_unix,
                error: Some(e),
            }
        }
    }
}

fn view(h: &Host, c: &CachedIndex) -> IndexView {
    IndexView {
        entries: c.index.latest(&h.version).into_iter().cloned().collect(),
        blocked: c.index.blocked.clone(),
        fetched: c.fetched_unix,
        error: c.error.clone(),
    }
}

/// The registry's list: from memory if fetched within the hour (unless
/// `force`), else from the registry, else the last good copy on disk.
#[tauri::command]
pub async fn plugins_index(force: bool) -> CmdResult<IndexView> {
    let h = host()?;
    {
        let g = h.index.lock().unwrap();
        if let Some(c) = g.as_ref() {
            // A failed fetch is retried after a minute even without force.
            let ttl = if c.error.is_some() {
                Duration::from_secs(60)
            } else {
                INDEX_TTL
            };
            if !force && c.at.elapsed() < ttl {
                return Ok(view(h, c));
            }
        }
    }
    let c = tauri::async_runtime::spawn_blocking(move || load_index(h))
        .await
        .map_err(io_err)?;
    let v = view(h, &c);
    *h.index.lock().unwrap() = Some(c);
    changed();
    Ok(v)
}

/// Install (or update to) a plugin. Built-in ones are just switched on;
/// registry ones are downloaded and checked against the signed list.
/// `acked`: the permissions the pilot agreed to in the install dialog,
/// which must cover every permission the plugin asks for.
/// True while a live vehicle is armed. Plugin code isn't replaced then
/// (updates and roll backs wait); a replayed log doesn't count.
fn any_armed(app: &AppHandle) -> bool {
    app.try_state::<crate::AppState>()
        .map(|s| !s.gcs.is_replaying() && s.gcs.fleet().iter().any(|v| v.armed))
        .unwrap_or(false)
}

#[tauri::command]
pub async fn plugins_install(
    app: AppHandle,
    id: String,
    version: String,
    acked: Vec<String>,
) -> CmdResult<PluginsState> {
    let h = host()?;
    if let Some(b) = builtins().into_iter().find(|b| b.id == id) {
        if !b.permissions.iter().all(|p| acked.contains(p)) {
            return Err(io_err("every permission must be agreed to"));
        }
        h.store
            .lock()
            .unwrap()
            .install_builtin(&b, acked)
            .map_err(io_err)?;
        changed();
        return Ok(state_of(h));
    }
    let entry = {
        let g = h.index.lock().unwrap();
        let c = g
            .as_ref()
            .ok_or_else(|| io_err("the plugin list isn't loaded"))?;
        if c.index.is_blocked(&id) {
            return Err(io_err("this plugin is on the registry's block list"));
        }
        c.index
            .find(&id, &version)
            .cloned()
            .ok_or_else(|| io_err(format!("{id} {version} isn't in the plugin list")))?
    };
    if !entry.manifest.permissions.iter().all(|p| acked.contains(p)) {
        return Err(io_err("every permission must be agreed to"));
    }
    if entry.manifest.kind == Kind::Native && !entry.manifest.is_helper() {
        return Err(io_err(
            "native plugins without a program ship inside MavCraft",
        ));
    }
    // Full access: listed only open source and after a maintainer's review.
    if entry.manifest.full_access() && (!entry.reviewed || entry.manifest.source.is_none()) {
        return Err(io_err(
            "full-access plugins install only after a maintainer's review of their source",
        ));
    }
    if entry.manifest.is_helper() && cfg!(mobile) {
        return Err(io_err("full-access plugins run on desktop computers only"));
    }
    let pkg = entry
        .package
        .clone()
        .ok_or_else(|| io_err("nothing to download"))?;
    let (limit, _) = mavcraft_plugins::package::limits(entry.manifest.kind);
    let agent = http(&h.agent, Duration::from_secs(300));
    let data =
        tauri::async_runtime::spawn_blocking(move || get_bytes(&agent, &route(&pkg.url), limit))
            .await
            .map_err(io_err)?
            .map_err(io_err)?;
    // Checked again after the download: a drone may have armed meanwhile.
    let updating = h.store.lock().unwrap().state.plugins.contains_key(&id);
    if updating && any_armed(&app) {
        return Err(io_err("updates wait until every drone is disarmed"));
    }
    if updating {
        // New code: nothing the old one started keeps flying, and its
        // program (if any) ends before its files are replaced.
        crate::plugin_flight::plugin_stopped(&id, "the plugin is being updated");
        crate::plugin_native::stop_now(&id, "the plugin is being updated");
    }
    let r = h
        .store
        .lock()
        .unwrap()
        .install_package(&data, &entry, acked);
    // Its program (stopped for the update) may start again, new or old.
    crate::plugin_native::resume(&id);
    r.map_err(io_err)?;
    log::info!("plugins: installed {id} {version}");
    changed();
    Ok(state_of(h))
}

#[tauri::command]
pub async fn plugins_set_enabled(id: String, on: bool) -> CmdResult<PluginsState> {
    let h = host()?;
    h.store
        .lock()
        .unwrap()
        .set_enabled(&id, on)
        .map_err(io_err)?;
    changed();
    Ok(state_of(h))
}

#[tauri::command]
pub async fn plugins_all_off(on: bool) -> CmdResult<PluginsState> {
    let h = host()?;
    {
        let mut st = h.store.lock().unwrap();
        st.state.all_off = on;
        st.save().map_err(io_err)?;
    }
    changed();
    Ok(state_of(h))
}

#[tauri::command]
pub async fn plugins_allow_unverified(on: bool) -> CmdResult<PluginsState> {
    let h = host()?;
    let mut st = h.store.lock().unwrap();
    st.state.allow_unverified = on;
    st.save().map_err(io_err)?;
    drop(st);
    changed();
    Ok(state_of(h))
}

/// Developer switch in App › Plugins: unverified (sideloaded) full-access
/// plugins may start their program. Off by default; never with a real
/// drone connected whatever it says.
#[tauri::command]
pub async fn plugins_allow_unverified_native(on: bool) -> CmdResult<PluginsState> {
    let h = host()?;
    let mut st = h.store.lock().unwrap();
    st.state.allow_unverified_native = on;
    st.save().map_err(io_err)?;
    drop(st);
    changed();
    Ok(state_of(h))
}

#[tauri::command]
pub async fn plugins_remove(id: String) -> CmdResult<PluginsState> {
    let h = host()?;
    // Its secrets go first: every one it ever stored (also those an earlier
    // version had), as well as the ones its manifest names. A keychain that
    // refuses stops the removal here, so the pilot can try again.
    if mavcraft_plugins::manifest::valid_id(&id) {
        let mut secrets = tracked_secrets(h, &id);
        if let Ok(m) = manifest_in(h, &id) {
            secrets.extend(
                m.settings
                    .iter()
                    .filter(|d| is_secret(d))
                    .map(|d| d.id.clone()),
            );
        }
        for k in &secrets {
            secret_set(h, &id, k, "").map_err(io_err)?;
        }
        let _ = std::fs::remove_file(secrets_path(h, &id));
    }
    crate::plugin_flight::forget(&id);
    let stop_id = id.clone();
    tauri::async_runtime::spawn_blocking(move || crate::plugin_native::forget(&stop_id))
        .await
        .map_err(io_err)?;
    if let Err(e) = h.store.lock().unwrap().remove(&id) {
        // Still installed: its program may start again.
        crate::plugin_native::resume(&id);
        return Err(io_err(e));
    }
    if mavcraft_plugins::manifest::valid_id(&id) {
        let _ = std::fs::remove_file(h.data_dir.join(format!("{id}.json")));
        let _ = std::fs::remove_file(settings_path(h, &id));
        let _ = std::fs::remove_dir_all(h.data_dir.join(&id));
    }
    crate::plugin_drivers::forget(&id);
    changed();
    Ok(state_of(h))
}

#[tauri::command]
pub async fn plugins_rollback(app: AppHandle, id: String) -> CmdResult<PluginsState> {
    let h = host()?;
    if any_armed(&app) {
        return Err(io_err("roll back waits until every drone is disarmed"));
    }
    crate::plugin_flight::plugin_stopped(&id, "the plugin is being rolled back");
    let stop_id = id.clone();
    tauri::async_runtime::spawn_blocking(move || {
        crate::plugin_native::stop_now(&stop_id, "the plugin is being rolled back")
    })
    .await
    .map_err(io_err)?;
    let r = h.store.lock().unwrap().rollback(&id);
    crate::plugin_native::resume(&id);
    r.map_err(io_err)?;
    changed();
    Ok(state_of(h))
}

/// Developer mode: load a plugin from a folder. It shows as "Unverified" and
/// its frames run only with simulators, demo or replay unless the pilot
/// allows unverified plugins on real drones.
#[tauri::command]
pub async fn plugins_sideload(path: Option<String>) -> CmdResult<Option<PluginsState>> {
    let h = host()?;
    let dir = match path {
        Some(p) => PathBuf::from(p),
        None => {
            let picked = crate::dialog::AsyncFileDialog::new().pick_folder().await;
            match picked {
                Some(f) => f.path().to_path_buf(),
                None => return Ok(None),
            }
        }
    };
    h.store.lock().unwrap().sideload(&dir).map_err(io_err)?;
    changed();
    Ok(Some(state_of(h)))
}

// ------------------------------------------------------------ for flying plugins

/// What a plugin may do with `flight.command` now: it runs, it is a UI
/// plugin or a full-access program that asks for it and the pilot agreed,
/// and whether it came from the registry (a sideload only ever flies
/// simulators).
pub(crate) fn flight_access(id: &str) -> mavcraft_agent::pilots::Access {
    use mavcraft_agent::pilots::Access;
    let Some(h) = HOST.get() else {
        return Access::default();
    };
    let runs = runs(id);
    let (m, source) = {
        let st = h.store.lock().unwrap();
        (st.manifest_of(id).ok(), st.get(id).map(|p| p.source))
    };
    let Some(m) = m else {
        return Access::default();
    };
    Access {
        runs,
        acked: (m.kind == Kind::Ui || m.is_helper()) && granted(h, &m, Permission::FlightCommand),
        verified: source == Some(Source::Registry),
    }
}

// ------------------------------------------------------------ for full-access plugins

/// Installed full-access plugins (whether they run or not).
pub(crate) fn helper_ids() -> Vec<String> {
    let Some(h) = HOST.get() else {
        return Vec::new();
    };
    let st = h.store.lock().unwrap();
    st.state
        .plugins
        .keys()
        .filter(|id| st.manifest_of(id).is_ok_and(|m| m.is_helper()))
        .cloned()
        .collect()
}

/// What a full-access plugin's program needs to start now, or why it
/// can't (a code its page translates): `off` (switched off, All plugins
/// off, safe start, blocked, not installed), `notGranted` (the pilot hasn't
/// agreed to system.full), `noProgram` (nothing for this computer, or a
/// registry plugin without a signed hash), `unverified` (a sideload and the
/// developer switch is off), `realVehicle` (a sideload while a real drone
/// is connected) or `desktop`.
pub(crate) fn native_may_run(
    id: &str,
) -> Result<(Manifest, mavcraft_plugins::store::Program), &'static str> {
    if cfg!(mobile) {
        return Err("desktop");
    }
    let h = HOST.get().ok_or("off")?;
    if h.safe || !runs(id) {
        return Err("off");
    }
    let (m, prog, sideload, allow) = {
        let st = h.store.lock().unwrap();
        let m = st.manifest_of(id).map_err(|_| "off")?;
        let prog = st.program_of(id, &m);
        let sideload = st.get(id).is_some_and(|p| p.source == Source::Sideload);
        (m, prog, sideload, st.state.allow_unverified_native)
    };
    if !m.is_helper() {
        return Err("off");
    }
    if !granted(h, &m, Permission::SystemFull) {
        return Err("notGranted");
    }
    let prog = prog.ok_or("noProgram")?;
    if sideload {
        if !allow {
            return Err("unverified");
        }
        if !only_simulators(&h.app) {
            return Err("realVehicle");
        }
    }
    Ok((m, prog))
}

/// The full-access plugin runs and the pilot agreed to `p` for it.
pub(crate) fn native_granted(id: &str, p: Permission) -> bool {
    let Some(h) = HOST.get() else { return false };
    if h.safe || !runs(id) {
        return false;
    }
    let m = h.store.lock().unwrap().manifest_of(id);
    m.is_ok_and(|m| m.is_helper() && granted(h, &m, p) && granted(h, &m, Permission::SystemFull))
}

/// What `hello` tells a program: the app's version and the permissions it
/// asks for that the pilot agreed to.
pub(crate) fn native_hello(id: &str) -> Option<(String, Manifest, Vec<String>)> {
    let h = HOST.get()?;
    let st = h.store.lock().unwrap();
    let m = st.manifest_of(id).ok()?;
    let acked = st.get(id)?.acked.clone();
    let perms = m
        .permissions
        .iter()
        .filter(|p| acked.contains(p))
        .cloned()
        .collect();
    Some((h.version.clone(), m, perms))
}

// ------------------------------------------------------------ for drivers

/// An installed plugin's manifest, whether it runs or not (for a driver's
/// page: its port can be assigned before it is turned on).
pub(crate) fn installed_manifest(id: &str) -> Option<Manifest> {
    let h = HOST.get()?;
    let st = h.store.lock().unwrap();
    st.get(id)?;
    st.manifest_of(id).ok()
}

/// What a driver needs to run now, or why it can't (a code the plugin page
/// translates): `off` (switched off, "All plugins off", safe start,
/// blocked or not installed), `notDriver`, `notGranted` (an update added
/// device.port and the pilot hasn't agreed yet) or `unverified` (a
/// sideload while a real drone is connected).
pub(crate) fn driver_may_run(id: &str) -> Result<(Manifest, PathBuf), &'static str> {
    let h = HOST.get().ok_or("off")?;
    if !runs(id) {
        return Err("off");
    }
    let (m, dir, sideload, allow) = {
        let st = h.store.lock().unwrap();
        let m = st.manifest_of(id).map_err(|_| "off")?;
        let dir = st.dir_of(id).ok_or("off")?;
        let sideload = st.get(id).is_some_and(|p| p.source == Source::Sideload);
        (m, dir, sideload, st.state.allow_unverified)
    };
    if m.kind != Kind::Driver || m.driver.is_none() {
        return Err("notDriver");
    }
    if !granted(h, &m, Permission::DevicePort) {
        return Err("notGranted");
    }
    if sideload && !allow && !only_simulators(&h.app) {
        return Err("unverified");
    }
    Ok((m, dir))
}

/// No real drone is connected: a replay runs, or every vehicle is on a
/// simulator link of the app's (demo mode's included). A running demo or
/// simulator alone isn't enough: a real drone can join the fleet beside it.
fn only_simulators(app: &AppHandle) -> bool {
    // Not set up yet: nothing is known about the drones, so no.
    let Some(s) = app.try_state::<crate::AppState>() else {
        return false;
    };
    if s.gcs.is_replaying() {
        return true;
    }
    s.gcs
        .fleet()
        .iter()
        .all(|v| v.sim || s.gcs.is_sim_link(&v.link))
}

// ------------------------------------------------------------ for the broker

fn running_manifest(h: &Host, id: &str) -> CmdResult<Manifest> {
    if !runs(id) {
        return Err(io_err("this plugin is off"));
    }
    h.store.lock().unwrap().manifest_of(id).map_err(io_err)
}

/// Whether the pilot agreed to `p` for this plugin (an update that adds a
/// permission keeps it unusable until they agree again).
fn granted(h: &Host, m: &Manifest, p: Permission) -> bool {
    m.has(p)
        && h.store
            .lock()
            .unwrap()
            .get(&m.id)
            .is_some_and(|i| i.acked.iter().any(|a| a == p.name()))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FetchResult {
    pub status: u16,
    pub content_type: String,
    pub body: String,
}

/// The host of an https URL, if it is one MavCraft will fetch for a plugin.
pub fn https_host(url: &str) -> Option<String> {
    let rest = url.strip_prefix("https://")?;
    let auth = rest.split(['/', '?', '#']).next()?;
    if auth.contains('@') || auth.contains(':') || auth.is_empty() {
        return None;
    }
    Some(auth.to_ascii_lowercase())
}

/// A POST body: at most 64 KB, sent as a form or as JSON only.
fn fetch_body(
    body: Option<String>,
    content_type: Option<String>,
) -> CmdResult<(&'static str, String)> {
    let body = body.unwrap_or_default();
    if body.len() > MAX_FETCH_BODY {
        return Err(io_err("a POST body may be at most 64 KB"));
    }
    let ct = match content_type
        .as_deref()
        .map(|c| c.trim().to_ascii_lowercase())
        .as_deref()
    {
        None | Some("") | Some("application/x-www-form-urlencoded") => {
            "application/x-www-form-urlencoded"
        }
        Some("application/json") => "application/json",
        Some(other) => {
            return Err(io_err(format!(
                "content type {other} isn't allowed (form or JSON)"
            )))
        }
    };
    Ok((ct, body))
}

fn route(url: &str) -> String {
    // Debug builds only: send plugin requests to a local test server.
    if cfg!(debug_assertions) {
        if let Ok(mock) = std::env::var("MAVCRAFT_PLUGIN_NET_MOCK") {
            if let Some(rest) = url.strip_prefix("https://") {
                return format!("{}/{rest}", mock.trim_end_matches('/'));
            }
        }
    }
    url.to_string()
}

/// A GET for a plugin, only to a domain its manifest lists.
#[tauri::command]
pub async fn plugin_fetch(
    id: String,
    url: String,
    method: Option<String>,
    body: Option<String>,
    content_type: Option<String>,
) -> CmdResult<FetchResult> {
    let h = host()?;
    let m = running_manifest(h, &id)?;
    if !granted(h, &m, Permission::Net) {
        return Err(io_err("this plugin may not use the internet"));
    }
    let host_name =
        https_host(&url).ok_or_else(|| io_err("only https:// URLs, without a port or user"))?;
    if !m.net.domains.contains(&host_name) {
        return Err(io_err(format!(
            "{host_name} isn't in this plugin's [net] domains"
        )));
    }
    let post = match method.as_deref().map(str::to_ascii_uppercase).as_deref() {
        None | Some("GET") => None,
        Some("POST") => Some(fetch_body(body, content_type)?),
        Some(other) => {
            return Err(io_err(format!(
                "method {other} isn't allowed (GET or POST)"
            )))
        }
    };
    let ua = format!("{} plugin/{}", h.agent, m.id);
    fetch(ua, route(&url), post).await
}

/// The request itself. On desktops it goes through the system's own TLS
/// (SChannel, Secure Transport, OpenSSL): some public services (the FAA
/// NOTAM Search, behind Akamai) turn away rustls' handshake with a 403.
/// No redirects: a listed host must not be able to send the plugin's
/// request on to a host it doesn't list. A 3xx comes back as it is.
#[cfg(not(any(target_os = "android", target_os = "ios")))]
async fn fetch(
    ua: String,
    url: String,
    post: Option<(&'static str, String)>,
) -> CmdResult<FetchResult> {
    let client = reqwest::Client::builder()
        .tls_backend_native()
        .connect_timeout(Duration::from_secs(8))
        .timeout(Duration::from_secs(20))
        .redirect(reqwest::redirect::Policy::none())
        .user_agent(ua)
        .build()
        .map_err(io_err)?;
    let req = match post {
        None => client.get(&url),
        Some((ct, b)) => client.post(&url).header("content-type", ct).body(b),
    };
    let mut r = req
        .send()
        .await
        .map_err(|e| io_err(format!("offline: {e}")))?;
    let status = r.status().as_u16();
    let content_type = r
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();
    let mut body = Vec::new();
    while let Some(chunk) = r.chunk().await.map_err(io_err)? {
        if body.len() as u64 + chunk.len() as u64 > MAX_FETCH_BYTES {
            return Err(io_err("the answer is larger than 8 MB"));
        }
        body.extend_from_slice(&chunk);
    }
    Ok(FetchResult {
        status,
        content_type,
        body: String::from_utf8_lossy(&body).to_string(),
    })
}

#[cfg(any(target_os = "android", target_os = "ios"))]
async fn fetch(
    ua: String,
    url: String,
    post: Option<(&'static str, String)>,
) -> CmdResult<FetchResult> {
    let agent: ureq::Agent = ureq::Agent::config_builder()
        .timeout_connect(Some(Duration::from_secs(8)))
        .timeout_global(Some(Duration::from_secs(20)))
        .http_status_as_error(false)
        .max_redirects(0)
        .user_agent(ua)
        .build()
        .into();
    tauri::async_runtime::spawn_blocking(move || {
        let sent = match post {
            None => agent.get(&url).call(),
            Some((ct, b)) => agent
                .post(&url)
                .header("content-type", ct)
                .send(b.as_bytes()),
        };
        let mut r = sent.map_err(|e| io_err(format!("offline: {e}")))?;
        let status = r.status().as_u16();
        let content_type = r
            .headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_string();
        let body = r
            .body_mut()
            .with_config()
            .limit(MAX_FETCH_BYTES)
            .read_to_vec()
            .map_err(io_err)?;
        Ok(FetchResult {
            status,
            content_type,
            body: String::from_utf8_lossy(&body).to_string(),
        })
    })
    .await
    .map_err(io_err)?
}

/// A plugin's settings store: `value` none reads it, else replaces it.
#[tauri::command]
pub async fn plugin_storage(
    id: String,
    value: Option<serde_json::Value>,
) -> CmdResult<serde_json::Value> {
    storage_rw(&id, value)
}

// ------------------------------------------------------------ settings

/// A plugin's settings: what it declares and the values now. Secret
/// settings show as "" here unless revealed; `secrets_set` says which of
/// them have a value.
#[derive(Serialize)]
pub struct SettingsView {
    pub defs: Vec<mavcraft_plugins::settings::SettingDef>,
    pub values: serde_json::Map<String, serde_json::Value>,
    pub secrets_set: Vec<String>,
    /// Secrets kept for this run only: no system keychain took them.
    pub secrets_session: Vec<String>,
}

/// `settings/<id>.json`: its own folder, so no plugin's storage file
/// (`<id>.json`, ids have a dot) or data folder can be another's settings.
fn settings_path(h: &Host, id: &str) -> PathBuf {
    h.data_dir.join("settings").join(format!("{id}.json"))
}

/// One settings change at a time: read, merge, write and tell the program
/// as one step, so two windows can't lose each other's change.
static SETTINGS_LOCK: Mutex<()> = Mutex::new(());

fn kept_settings(h: &Host, id: &str) -> serde_json::Value {
    std::fs::read(settings_path(h, id))
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_else(|| serde_json::json!({}))
}

fn manifest_in(h: &Host, id: &str) -> CmdResult<Manifest> {
    if !mavcraft_plugins::manifest::valid_id(id) {
        return Err(io_err("not a plugin id"));
    }
    h.store.lock().unwrap().manifest_of(id).map_err(io_err)
}

// Secret settings (`kind = "secret"`) live in the system keychain, one entry
// per plugin and setting. Where no keychain answers (a Linux desktop without
// a secret service), they are kept for this run only, and the plugin page
// says so. Which settings have an entry is noted (names, never values) in
// `secrets/<id>.json`, so removing the plugin finds every one, also those of
// a setting a later version dropped.
const SECRET_SERVICE: &str = "com.uavmatrix.oxide.plugins";
static SESSION_SECRETS: Mutex<BTreeMap<String, String>> = Mutex::new(BTreeMap::new());

fn secret_account(id: &str, key: &str) -> String {
    format!("{id}/{key}")
}

/// `secrets/<id>.json`: the names of the settings it has a keychain entry for.
fn secrets_path(h: &Host, id: &str) -> PathBuf {
    h.data_dir.join("secrets").join(format!("{id}.json"))
}

fn tracked_secrets(h: &Host, id: &str) -> BTreeSet<String> {
    std::fs::read(secrets_path(h, id))
        .ok()
        .and_then(|b| serde_json::from_slice::<BTreeSet<String>>(&b).ok())
        .unwrap_or_default()
}

fn track_secret(h: &Host, id: &str, key: &str, has: bool) {
    let mut keys = tracked_secrets(h, id);
    let changed = if has {
        keys.insert(key.to_string())
    } else {
        keys.remove(key)
    };
    if !changed {
        return;
    }
    let path = secrets_path(h, id);
    let res = (|| -> std::io::Result<()> {
        if let Some(d) = path.parent() {
            std::fs::create_dir_all(d)?;
        }
        let tmp = path.with_extension("json.tmp");
        std::fs::write(&tmp, serde_json::to_vec(&keys)?)?;
        std::fs::rename(&tmp, &path)
    })();
    if let Err(e) = res {
        log::warn!("plugin secrets list for {id}: {e}");
    }
}

fn secret_get(id: &str, key: &str) -> String {
    let acct = secret_account(id, key);
    if let Some(v) = SESSION_SECRETS.lock().unwrap().get(&acct) {
        return v.clone();
    }
    keyring::Entry::new(SECRET_SERVICE, &acct)
        .ok()
        .and_then(|e| e.get_password().ok())
        .unwrap_or_default()
}

fn secret_in_session(id: &str, key: &str) -> bool {
    SESSION_SECRETS
        .lock()
        .unwrap()
        .contains_key(&secret_account(id, key))
}

/// Store (or with "" remove) one secret. A refused delete is an error: the
/// old value would still be there. A refused write keeps it for this run
/// only (secrets_session tells the plugin page).
fn secret_set(h: &Host, id: &str, key: &str, value: &str) -> Result<(), String> {
    let acct = secret_account(id, key);
    let entry = keyring::Entry::new(SECRET_SERVICE, &acct).ok();
    let mut session = SESSION_SECRETS.lock().unwrap();
    if value.is_empty() {
        session.remove(&acct);
        return match entry.map(|e| e.delete_credential()) {
            None | Some(Ok(())) | Some(Err(keyring::Error::NoEntry)) => {
                drop(session);
                track_secret(h, id, key, false);
                Ok(())
            }
            Some(Err(e)) => Err(format!("the system keychain refused to remove it: {e}")),
        };
    }
    match entry.map(|e| e.set_password(value)) {
        Some(Ok(())) => {
            session.remove(&acct);
            drop(session);
            track_secret(h, id, key, true);
        }
        other => {
            if let Some(Err(e)) = other {
                log::warn!("plugin secret {acct}: keychain refused ({e}), kept for this run only");
            } else {
                log::warn!("plugin secret {acct}: no keychain, kept for this run only");
            }
            session.insert(acct, value.to_string());
        }
    }
    Ok(())
}

fn is_secret(d: &mavcraft_plugins::settings::SettingDef) -> bool {
    d.kind == mavcraft_plugins::settings::SettingKind::Secret
}

/// What the settings are now: every value (secrets from the keychain when
/// `reveal`, else ""), which secrets have a value, and which of those are
/// kept for this run only.
struct Values {
    values: serde_json::Map<String, serde_json::Value>,
    set: Vec<String>,
    session: Vec<String>,
}

fn all_values(h: &Host, m: &Manifest, reveal: bool) -> Values {
    let mut values = mavcraft_plugins::settings::values(&m.settings, &kept_settings(h, &m.id));
    let mut set = Vec::new();
    let mut session = Vec::new();
    for d in m.settings.iter().filter(|d| is_secret(d)) {
        let v = secret_get(&m.id, &d.id);
        if !v.is_empty() {
            set.push(d.id.clone());
            if secret_in_session(&m.id, &d.id) {
                session.push(d.id.clone());
            }
        }
        values.insert(
            d.id.clone(),
            serde_json::Value::String(if reveal { v } else { String::new() }),
        );
    }
    Values {
        values,
        set,
        session,
    }
}

/// Every setting's value now (defaults where the pilot set none, secrets
/// included), for an installed plugin, whether it runs or not: what the
/// plugin itself reads.
pub(crate) fn settings_of(id: &str) -> CmdResult<serde_json::Map<String, serde_json::Value>> {
    let h = host()?;
    let m = manifest_in(h, id)?;
    Ok(all_values(h, &m, true).values)
}

/// `reveal`: secrets too (for the broker, which hands them to the plugin's
/// own pages); the plugin page asks without.
#[tauri::command]
pub async fn plugin_settings_get(id: String, reveal: Option<bool>) -> CmdResult<SettingsView> {
    let h = host()?;
    let m = manifest_in(h, &id)?;
    let v = all_values(h, &m, reveal.unwrap_or(false));
    Ok(SettingsView {
        defs: m.settings,
        values: v.values,
        secrets_set: v.set,
        secrets_session: v.session,
    })
}

/// The pilot set one value on the plugin's page. Checked against the
/// manifest; the plugin's program gets a `settings` notification and its
/// frames a `settings` event (`plugin-settings`, `{ id, values }`, secrets
/// as ""; the broker reads them again for the plugin's frames).
#[tauri::command]
pub async fn plugin_settings_set(
    id: String,
    key: String,
    value: serde_json::Value,
) -> CmdResult<SettingsView> {
    let h = host()?;
    let m = manifest_in(h, &id)?;
    let _one = SETTINGS_LOCK.lock().unwrap();
    let mut values =
        mavcraft_plugins::settings::set(&m.settings, &kept_settings(h, &id), &key, &value)
            .map_err(io_err)?;
    // Secrets go to the keychain; the file never holds them.
    for d in m.settings.iter().filter(|d| is_secret(d)) {
        if d.id == key {
            secret_set(
                h,
                &id,
                &key,
                values.get(&key).and_then(|v| v.as_str()).unwrap_or(""),
            )
            .map_err(io_err)?;
        }
        values.remove(&d.id);
    }
    let path = settings_path(h, &id);
    if let Some(d) = path.parent() {
        std::fs::create_dir_all(d).map_err(io_err)?;
    }
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, serde_json::to_vec_pretty(&values).map_err(io_err)?).map_err(io_err)?;
    std::fs::rename(&tmp, &path).map_err(io_err)?;
    crate::plugin_native::on_settings(&id, &all_values(h, &m, true).values);
    let v = all_values(h, &m, false);
    let _ = tauri::Emitter::emit(
        &h.app,
        "plugin-settings",
        serde_json::json!({ "id": id, "values": v.values, "secrets_set": v.set, "secrets_session": v.session }),
    );
    Ok(SettingsView {
        defs: m.settings,
        values: v.values,
        secrets_set: v.set,
        secrets_session: v.session,
    })
}

/// A full-access plugin's own data folder (`<app data>/plugins/data/<id>/`),
/// made on first use, readable by this user only (Unix). It stays across
/// updates and goes with the plugin.
pub(crate) fn plugin_data_dir(id: &str) -> Option<PathBuf> {
    let h = HOST.get()?;
    if !mavcraft_plugins::manifest::valid_id(id) {
        return None;
    }
    let d = h.data_dir.join(id);
    std::fs::create_dir_all(&d).ok()?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&d, std::fs::Permissions::from_mode(0o700));
    }
    Some(d)
}

/// The settings store, for the broker and full-access programs alike.
pub(crate) fn storage_rw(
    id: &str,
    value: Option<serde_json::Value>,
) -> CmdResult<serde_json::Value> {
    let h = host()?;
    let m = running_manifest(h, id)?;
    if !granted(h, &m, Permission::Storage) {
        return Err(io_err("this plugin has no storage permission"));
    }
    let path = h.data_dir.join(format!("{}.json", m.id));
    match value {
        None => Ok(std::fs::read(&path)
            .ok()
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or_else(|| serde_json::json!({}))),
        Some(v) => {
            let bytes = serde_json::to_vec(&v).map_err(io_err)?;
            if bytes.len() > MAX_STORAGE_BYTES {
                return Err(io_err("more than 256 KB"));
            }
            std::fs::create_dir_all(&h.data_dir).map_err(io_err)?;
            std::fs::write(&path, bytes).map_err(io_err)?;
            Ok(v)
        }
    }
}

/// Where plugin `id`'s downloaded voice `voice` lives.
fn voice_download_dir(h: &Host, id: &str, voice: &str) -> PathBuf {
    h.data_dir.join(id).join("voices").join(voice)
}

/// The folder of a running plugin's voice (in the plugin, or downloaded) and
/// the name of its sample in it.
fn voice_folder(h: &Host, id: &str, voice: &str) -> CmdResult<(PathBuf, String)> {
    let m = running_manifest(h, id)?;
    let v = m
        .voices
        .iter()
        .find(|v| v.id == voice)
        .ok_or_else(|| io_err("no such voice in this plugin"))?;
    match v.local_dir() {
        Some(rel) => {
            let dir = h
                .store
                .lock()
                .unwrap()
                .dir_of(id)
                .ok_or_else(|| io_err("not installed"))?;
            let sample = v
                .sample
                .as_deref()
                .and_then(|x| x.strip_prefix(&format!("{rel}/")))
                .unwrap_or("")
                .to_string();
            Ok((dir.join(rel), sample))
        }
        None => Ok((voice_download_dir(h, id, voice), "sample.mp3".into())),
    }
}

/// A file of a running plugin's recorded voice: its `voice.json`, a clip it
/// names (`clips/<name>.mp3`) or its sample, as bytes. Nothing else in the
/// plugin's folder can be read this way.
#[tauri::command]
pub async fn plugin_voice_file(
    id: String,
    voice: String,
    file: String,
) -> CmdResult<tauri::ipc::Response> {
    use mavcraft_plugins::manifest::{
        voice_clip_name, MAX_VOICE_CLIP_BYTES, MAX_VOICE_INDEX_BYTES,
    };
    let h = host()?;
    let (dir, sample) = voice_folder(h, &id, &voice)?;
    let limit = if file == "voice.json" {
        MAX_VOICE_INDEX_BYTES
    } else if file == sample || voice_clip_name(&file) {
        MAX_VOICE_CLIP_BYTES
    } else {
        return Err(io_err("not a file of this voice"));
    };
    let root = h
        .store
        .lock()
        .unwrap()
        .dir_of(&id)
        .ok_or_else(|| io_err("not installed"))?;
    let data = h.data_dir.join(&id);
    tauri::async_runtime::spawn_blocking(move || {
        let full = dir.join(&file);
        let inside = match full.canonicalize() {
            Ok(f) => [&root, &data]
                .iter()
                .any(|d| d.canonicalize().is_ok_and(|d| f.starts_with(d))),
            _ => false,
        };
        if !inside {
            return Err(io_err("not in the plugin"));
        }
        if std::fs::metadata(&full).map_err(io_err)?.len() > limit {
            return Err(io_err("too big"));
        }
        Ok(tauri::ipc::Response::new(
            std::fs::read(&full).map_err(io_err)?,
        ))
    })
    .await
    .map_err(io_err)?
}

/// Which of a running plugin's downloadable voices are on this computer.
#[tauri::command]
pub async fn plugin_voices_here(id: String) -> CmdResult<Vec<String>> {
    let h = host()?;
    let m = running_manifest(h, &id)?;
    Ok(m.voices
        .iter()
        .filter(|v| {
            v.archive.is_some()
                && voice_download_dir(h, &id, &v.id)
                    .join("voice.json")
                    .is_file()
        })
        .map(|v| v.id.clone())
        .collect())
}

/// Download a running plugin's voice: the archive its signed manifest names,
/// checked against its size and SHA-256, unpacked and checked again.
#[tauri::command]
pub async fn plugin_voice_download(id: String, voice: String) -> CmdResult<()> {
    let h = host()?;
    let m = running_manifest(h, &id)?;
    let a = m
        .voices
        .iter()
        .find(|v| v.id == voice)
        .and_then(|v| v.archive.clone())
        .ok_or_else(|| io_err("this voice isn't a download"))?;
    let dest = voice_download_dir(h, &id, &voice);
    let agent_name = format!("{} plugin/{id}", h.agent);
    tauri::async_runtime::spawn_blocking(move || {
        let agent = http(&agent_name, Duration::from_secs(300));
        let bytes = get_bytes(&agent, &a.url, a.size).map_err(io_err)?;
        mavcraft_plugins::package::check(&bytes, &a.sha256, a.size).map_err(io_err)?;
        let tmp = dest.with_extension("part");
        let _ = std::fs::remove_dir_all(&tmp);
        if let Some(p) = tmp.parent() {
            std::fs::create_dir_all(p).map_err(io_err)?;
        }
        mavcraft_plugins::package::unpack_tree(
            std::io::Cursor::new(bytes),
            &tmp,
            mavcraft_plugins::manifest::MAX_VOICE_ARCHIVE_BYTES * 2,
        )
        .map_err(io_err)?;
        if let Err(e) = mavcraft_plugins::manifest::check_voice_dir(&tmp) {
            let _ = std::fs::remove_dir_all(&tmp);
            return Err(io_err(e));
        }
        let _ = std::fs::remove_dir_all(&dest);
        std::fs::rename(&tmp, &dest).map_err(io_err)
    })
    .await
    .map_err(io_err)?
}

/// Remove a downloaded voice from this computer.
#[tauri::command]
pub async fn plugin_voice_remove(id: String, voice: String) -> CmdResult<()> {
    let h = host()?;
    if !mavcraft_plugins::manifest::valid_id(&id)
        || !voice.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
        || voice.is_empty()
    {
        return Err(io_err("bad name"));
    }
    let dest = voice_download_dir(h, &id, &voice);
    match std::fs::remove_dir_all(&dest) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(io_err(e)),
        _ => Ok(()),
    }
}

/// A content file of a running plugin (a HUD layout, GeoJSON layer or Lua
/// script it lists in plugin.toml), as text for the app. Nothing else in the
/// plugin's folder can be read this way.
#[tauri::command]
pub async fn plugin_content(id: String, file: String) -> CmdResult<String> {
    let h = host()?;
    let m = running_manifest(h, &id)?;
    if !m.content_files().contains(&file.as_str()) {
        return Err(io_err("not a content file of this plugin"));
    }
    let css = m
        .themes
        .iter()
        .any(|t| t.css.as_deref() == Some(file.as_str()));
    let limit = if css {
        mavcraft_plugins::manifest::MAX_THEME_CSS_BYTES
    } else if m.scripts.iter().any(|x| x.file == file) {
        if !granted(h, &m, Permission::VehicleScripts) {
            return Err(io_err("this plugin has no vehicle.scripts permission"));
        }
        mavcraft_plugins::manifest::MAX_SCRIPT_BYTES
    } else {
        mavcraft_plugins::manifest::MAX_CONTENT_BYTES
    };
    let dir = h
        .store
        .lock()
        .unwrap()
        .dir_of(&id)
        .ok_or_else(|| io_err("not installed"))?;
    tauri::async_runtime::spawn_blocking(move || {
        let full = dir.join(&file);
        let inside = match (full.canonicalize(), dir.canonicalize()) {
            (Ok(f), Ok(d)) => f.starts_with(&d),
            _ => false,
        };
        if !inside {
            return Err(io_err("not in the plugin"));
        }
        let len = std::fs::metadata(&full).map_err(io_err)?.len();
        if len > limit {
            return Err(io_err("too big"));
        }
        let text = std::fs::read_to_string(&full).map_err(io_err)?;
        // A theme's style sheet goes on every screen: checked again here
        // (and in the app) whatever the package check said.
        if css {
            mavcraft_plugins::manifest::check_theme_css(&text)
                .map_err(|e| io_err(format!("{file}: {e}")))?;
        }
        Ok(text)
    })
    .await
    .map_err(io_err)?
}

// --------------------------------------------------------- mctile scheme

/// Largest map tile a plugin layer may send.
const MAX_TILE_BYTES: u64 = 2 << 20;

/// Map tiles of a plugin's `[[map_layers]]` `tiles`, fetched here rather
/// than by the map so the same rules as `net.fetch` hold: the plugin runs,
/// has `net` granted, the host is in its `[net] domains`, https, and no
/// redirects to anywhere else. Path: `/<plugin>/<layer>/<z>/<x>/<y>`.
pub fn tile_protocol(req: Request<Vec<u8>>, responder: tauri::UriSchemeResponder) {
    let path = req.uri().path().to_string();
    tauri::async_runtime::spawn_blocking(move || responder.respond(serve_tile(&path)));
}

fn tile_reply(status: StatusCode, ctype: &str, body: Vec<u8>) -> Response<Vec<u8>> {
    Response::builder()
        .status(status)
        .header("Content-Type", ctype)
        .header("Access-Control-Allow-Origin", "*")
        .header("X-Content-Type-Options", "nosniff")
        .header("Cache-Control", "max-age=3600")
        .body(body)
        .unwrap_or_else(|_| Response::new(Vec::new()))
}

/// The tile URL for `/<plugin>/<layer>/<z>/<x>/<y>`, if that layer may load it.
fn tile_url(h: &Host, path: &str) -> Result<(String, String), &'static str> {
    let parts: Vec<&str> = path.trim_start_matches('/').split('/').collect();
    let [id, layer, z, x, y] = parts[..] else {
        return Err("bad path");
    };
    let (Ok(z), Ok(x), Ok(y)) = (z.parse::<u32>(), x.parse::<u32>(), y.parse::<u32>()) else {
        return Err("bad tile");
    };
    if z > 22 || x >= 1 << z || y >= 1 << z {
        return Err("bad tile");
    }
    let m = running_manifest(h, id).map_err(|_| "plugin off")?;
    if !granted(h, &m, Permission::Net) {
        return Err("no net permission");
    }
    let tmpl = m
        .map_layers
        .iter()
        .find(|l| l.id == layer)
        .and_then(|l| l.tiles.clone())
        .ok_or("no such layer")?;
    let url = tmpl
        .replace("{z}", &z.to_string())
        .replace("{x}", &x.to_string())
        .replace("{y}", &y.to_string());
    let host = https_host(&url).ok_or("not https")?;
    if !m.net.domains.contains(&host) {
        return Err("host not in [net] domains");
    }
    Ok((url, m.id))
}

fn serve_tile(path: &str) -> Response<Vec<u8>> {
    let Some(h) = HOST.get() else {
        return tile_reply(StatusCode::SERVICE_UNAVAILABLE, "text/plain", Vec::new());
    };
    let (url, id) = match tile_url(h, path) {
        Ok(x) => x,
        Err(why) => return tile_reply(StatusCode::FORBIDDEN, "text/plain", why.into()),
    };
    let agent: ureq::Agent = ureq::Agent::config_builder()
        .timeout_connect(Some(Duration::from_secs(8)))
        .timeout_global(Some(Duration::from_secs(20)))
        .http_status_as_error(false)
        .max_redirects(0)
        .user_agent(format!("{} plugin/{}", h.agent, id))
        .build()
        .into();
    let Ok(mut r) = agent.get(&route(&url)).call() else {
        return tile_reply(StatusCode::BAD_GATEWAY, "text/plain", Vec::new());
    };
    let status = r.status();
    let ctype = r
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();
    // Only images go to the map; a redirect or an error page is a missing tile.
    if !status.is_success() || !ctype.starts_with("image/") || ctype.contains("svg") {
        return tile_reply(StatusCode::NOT_FOUND, "text/plain", Vec::new());
    }
    match r
        .body_mut()
        .with_config()
        .limit(MAX_TILE_BYTES)
        .read_to_vec()
    {
        Ok(b) => tile_reply(StatusCode::OK, &ctype, b),
        Err(_) => tile_reply(StatusCode::BAD_GATEWAY, "text/plain", Vec::new()),
    }
}

// --------------------------------------------------------- mcplugin scheme

/// The policy every plugin page gets: its own files and the SDK only; no
/// network (fetches go through the broker), no frames, no forms.
pub const CSP: &str = "default-src 'none'; script-src mcplugin: http://mcplugin.localhost https://mcplugin.localhost; style-src 'unsafe-inline' mcplugin: http://mcplugin.localhost https://mcplugin.localhost; img-src data: blob: mcplugin: http://mcplugin.localhost https://mcplugin.localhost; font-src data: mcplugin: http://mcplugin.localhost https://mcplugin.localhost; media-src blob: mcplugin: http://mcplugin.localhost https://mcplugin.localhost; connect-src 'none'; frame-src 'none'; worker-src blob:; form-action 'none'; base-uri 'none'";

fn content_type(path: &str) -> &'static str {
    match path
        .rsplit('.')
        .next()
        .unwrap_or("")
        .to_ascii_lowercase()
        .as_str()
    {
        "html" | "htm" => "text/html; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" => "application/json",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "gif" => "image/gif",
        "woff2" => "font/woff2",
        "woff" => "font/woff",
        "ttf" => "font/ttf",
        "otf" => "font/otf",
        "wasm" => "application/wasm",
        "txt" | "md" => "text/plain; charset=utf-8",
        _ => "application/octet-stream",
    }
}

fn reply(status: StatusCode, ctype: &str, body: Vec<u8>) -> Response<Vec<u8>> {
    let b = Response::builder();
    // A theme's style sheet (in the app's own page) may use the plugin's
    // fonts, which the webview loads only with CORS.
    let b = if ctype.starts_with("font/") {
        b.header("Access-Control-Allow-Origin", "*")
    } else {
        b
    };
    b.status(status)
        .header("Content-Type", ctype)
        .header("Content-Security-Policy", CSP)
        .header("X-Content-Type-Options", "nosniff")
        .header("Cache-Control", "no-store")
        .header("Referrer-Policy", "no-referrer")
        .body(body)
        .unwrap_or_else(|_| Response::new(Vec::new()))
}

/// What a plugin URL path names: the plugin and the file in it.
pub fn split_path(path: &str) -> Option<(String, String)> {
    let p = path.trim_start_matches('/');
    let (id, rest) = p.split_once('/')?;
    let rest = rest.split(['?', '#']).next().unwrap_or("");
    let rest = percent_decode(rest)?;
    if !mavcraft_plugins::manifest::valid_id(id) || !safe_rel_path(&rest) {
        return None;
    }
    Some((id.to_string(), rest))
}

fn percent_decode(s: &str) -> Option<String> {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' {
            let h = std::str::from_utf8(b.get(i + 1..i + 3)?).ok()?;
            out.push(u8::from_str_radix(h, 16).ok()?);
            i += 3;
        } else {
            out.push(b[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

pub fn protocol(req: Request<Vec<u8>>, responder: tauri::UriSchemeResponder) {
    let path = req.uri().path().to_string();
    tauri::async_runtime::spawn_blocking(move || responder.respond(serve(&path)));
}

fn serve(path: &str) -> Response<Vec<u8>> {
    let Some((id, file)) = split_path(path) else {
        return reply(StatusCode::BAD_REQUEST, "text/plain", Vec::new());
    };
    let Some(h) = HOST.get() else {
        return reply(StatusCode::SERVICE_UNAVAILABLE, "text/plain", Vec::new());
    };
    if !runs(&id) {
        return reply(StatusCode::NOT_FOUND, "text/plain", b"plugin off".to_vec());
    }
    match file.as_str() {
        "_sdk/mavcraft.js" => {
            return reply(
                StatusCode::OK,
                content_type(&file),
                SDK_JS.as_bytes().to_vec(),
            )
        }
        "_sdk/mavcraft.css" => {
            return reply(
                StatusCode::OK,
                content_type(&file),
                SDK_CSS.as_bytes().to_vec(),
            )
        }
        _ => {}
    }
    let Some(dir) = h.store.lock().unwrap().dir_of(&id) else {
        return reply(StatusCode::NOT_FOUND, "text/plain", Vec::new());
    };
    let full = dir.join(&file);
    // Nothing outside the plugin's folder, even through a link.
    let inside = match (full.canonicalize(), dir.canonicalize()) {
        (Ok(f), Ok(d)) => f.starts_with(&d),
        _ => false,
    };
    if !inside {
        return reply(StatusCode::NOT_FOUND, "text/plain", Vec::new());
    }
    match std::fs::read(&full) {
        Ok(b) if b.len() <= 25 << 20 => reply(StatusCode::OK, content_type(&file), b),
        _ => reply(StatusCode::NOT_FOUND, "text/plain", Vec::new()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_post_body_is_a_form_or_json_and_small() {
        assert_eq!(
            fetch_body(Some("a=1".into()), None).unwrap().0,
            "application/x-www-form-urlencoded"
        );
        assert_eq!(
            fetch_body(None, Some("Application/JSON".into())).unwrap(),
            ("application/json", String::new())
        );
        assert!(fetch_body(None, Some("text/xml".into())).is_err());
        assert!(fetch_body(Some("x".repeat(MAX_FETCH_BODY + 1)), None).is_err());
    }

    #[test]
    fn the_old_built_in_agent_mcp_is_retired_once() {
        // Built in until it moved to the registry as a full-access plugin.
        const MCP_ID: &str = "com.uavmatrix.agent-mcp";
        let dir = std::env::temp_dir().join(format!("mcp-retire-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let old = Manifest::parse(&format!(
            "id = \"{MCP_ID}\"\nname = \"Agent MCP\"\nversion = \"0.1.0\"\napi = 1\nkind = \"native\"\nauthor = \"UAVmatrix\"\nlicense = \"GPL-3.0-or-later\"\ndescription = \"Old.\"\npermissions = [\"telemetry.read\"]\n"
        ))
        .unwrap();
        let mut st = Store::open(&dir);
        st.install_builtin(&old, vec!["telemetry.read".into()])
            .unwrap();
        assert!(builtins().is_empty());
        let mut st = Store::open(&dir);
        assert_eq!(retire_builtins(&mut st), vec![MCP_ID.to_string()]);
        assert!(st.get(MCP_ID).is_none());
        // Saved: the next start finds nothing to retire.
        let mut st = Store::open(&dir);
        assert!(retire_builtins(&mut st).is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn plugin_paths() {
        assert_eq!(
            split_path("/com.x.y/index.html?gadget=a"),
            Some(("com.x.y".into(), "index.html".into()))
        );
        assert_eq!(
            split_path("/com.x.y/a%20b.js"),
            Some(("com.x.y".into(), "a b.js".into()))
        );
        for bad in [
            "/com.x.y/../z",
            "/com.x.y/%2e%2e/z",
            "/Bad/x",
            "/com.x.y/",
            "/com.x.y/a%2fb/../../c",
            "/com.x.y/%zz",
        ] {
            assert!(split_path(bad).is_none(), "{bad}");
        }
    }

    #[test]
    fn fetch_hosts() {
        assert_eq!(
            https_host("https://api.open-meteo.com/v1/forecast?x=1").as_deref(),
            Some("api.open-meteo.com")
        );
        assert_eq!(
            https_host("https://API.open-meteo.com").as_deref(),
            Some("api.open-meteo.com")
        );
        for bad in [
            "http://a.com/",
            "https://a.com:444/",
            "https://u@a.com/",
            "ftp://a.com",
            "https:///x",
        ] {
            assert!(https_host(bad).is_none(), "{bad}");
        }
    }

    #[test]
    fn csp_blocks_network_and_frames() {
        assert!(CSP.contains("connect-src 'none'"));
        assert!(CSP.contains("frame-src 'none'"));
        assert!(CSP.contains("default-src 'none'"));
    }
}
