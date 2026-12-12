//! Airports and airspace for the map: area queries, the openAIP key in the
//! OS keychain, background fetches of openAIP countries, the OurAirports
//! download and OpenAir imports. The data and its parsing live in
//! `mavcraft_core::airspace`.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use mavcraft_core::airspace::openaip::{self, FetchError};
use mavcraft_core::airspace::store::{AirspaceDb, Status};
use mavcraft_core::airspace::{ourairports, Airport, Airspace};
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, State};

use crate::{io_err, CmdResult};

// Under the app identifier, like the NTRIP passwords (see rtk.rs).
const SERVICE: &str = "com.uavmatrix.oxide.openaip";
const ACCOUNT: &str = "api-key";
/// openAIP countries fetched for one view (and its vehicles) at most.
const MAX_COUNTRIES: usize = 4;
const EVENT: &str = "airspace:changed";

#[derive(Default)]
pub struct AirspaceState {
    db: Mutex<Option<Arc<AirspaceDb>>>,
    /// The key for this session when the OS has no keychain.
    session_key: Mutex<Option<String>>,
    fetching: AtomicBool,
    updating_airports: AtomicBool,
    last_error: Mutex<Option<FetchError>>,
    /// Countries that failed recently, so a bad key or no network isn't
    /// retried on every map move: country → (unix seconds, retry after s).
    failed: Mutex<HashMap<String, (u64, u64)>>,
    /// No openAIP fetch at all before this (unix seconds): set by failures
    /// that would hit every country alike (key, blocked, rate limit,
    /// offline), cleared when the key is saved.
    hold_until: Mutex<u64>,
    agent_name: Mutex<String>,
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn entry() -> Option<keyring::Entry> {
    keyring::Entry::new(SERVICE, ACCOUNT).ok()
}

fn key(st: &AirspaceState) -> Option<String> {
    if let Some(k) = st.session_key.lock().unwrap().clone() {
        return Some(k);
    }
    entry()
        .and_then(|e| e.get_password().ok())
        .filter(|k| !k.is_empty())
}

fn agent(st: &AirspaceState, timeout_s: u64) -> ureq::Agent {
    ureq::Agent::config_builder()
        .timeout_connect(Some(Duration::from_secs(8)))
        .timeout_global(Some(Duration::from_secs(timeout_s)))
        .http_status_as_error(false)
        .user_agent(st.agent_name.lock().unwrap().as_str())
        .build()
        .into()
}

fn get(
    agent: &ureq::Agent,
    url: &str,
    api_key: Option<&str>,
    limit: u64,
) -> Result<Vec<u8>, FetchError> {
    let mut req = agent.get(url);
    if let Some(k) = api_key {
        req = req.header("x-openaip-api-key", k);
    }
    let mut resp = req.call().map_err(|e| FetchError::offline(e.to_string()))?;
    let status = resp.status();
    if status.as_u16() != 200 {
        // openAIP explains itself in a small JSON body; keep a little of it.
        let body = resp
            .body_mut()
            .with_config()
            .limit(16 * 1024)
            .read_to_vec()
            .unwrap_or_default();
        return Err(openaip::http_error(
            status.as_u16(),
            status.canonical_reason().unwrap_or(""),
            &body,
        ));
    }
    resp.body_mut()
        .with_config()
        .limit(limit)
        .read_to_vec()
        .map_err(|e| FetchError::offline(format!("reading the answer: {e}")))
}

/// Open the store in the background (the airport list is ~10 MB of JSON)
/// and tell the UI when it is ready.
pub fn setup(app: &AppHandle) {
    let st = AirspaceState::default();
    let c = app.config();
    *st.agent_name.lock().unwrap() = format!(
        "{}/{} (+https://uavmatrix.com)",
        c.product_name.as_deref().unwrap_or("app").replace(' ', ""),
        c.version.as_deref().unwrap_or("0")
    );
    app.manage(st);
    let Ok(dir) = app.path().app_data_dir() else {
        return;
    };
    let app = app.clone();
    std::thread::spawn(move || {
        let db = Arc::new(AirspaceDb::open(&dir.join("airspace")));
        *app.state::<AirspaceState>().db.lock().unwrap() = Some(db);
        let _ = app.emit(EVENT, ());
    });
}

fn db(st: &AirspaceState) -> Option<Arc<AirspaceDb>> {
    st.db.lock().unwrap().clone()
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StatusOut {
    #[serde(flatten)]
    status: Option<Status>,
    loaded: bool,
    has_key: bool,
    fetching: bool,
    updating_airports: bool,
    /// What went wrong last: "key", "blocked", "rate", "offline", "server",
    /// "data" or "other" (see `FetchError`).
    error_kind: Option<&'static str>,
    /// The HTTP status and openAIP's message, or the network error.
    last_error: Option<String>,
}

#[tauri::command]
pub fn airspace_status(st: State<'_, AirspaceState>) -> StatusOut {
    let d = db(&st);
    // One lock, released before the fields below are built.
    let err = st.last_error.lock().unwrap().clone();
    StatusOut {
        loaded: d.is_some(),
        status: d.map(|d| d.status()),
        has_key: key(&st).is_some(),
        fetching: st.fetching.load(Ordering::SeqCst),
        updating_airports: st.updating_airports.load(Ordering::SeqCst),
        error_kind: err.as_ref().map(|e| e.kind),
        last_error: err.map(|e| e.detail),
    }
}

/// Store the openAIP API key (empty deletes it). Returns where it went.
#[tauri::command]
pub async fn airspace_set_key(app: AppHandle, key: String) -> CmdResult<&'static str> {
    tauri::async_runtime::spawn_blocking(move || {
        let st = app.state::<AirspaceState>();
        let key = key.trim().to_string();
        *st.session_key.lock().unwrap() = None;
        *st.last_error.lock().unwrap() = None;
        st.failed.lock().unwrap().clear();
        *st.hold_until.lock().unwrap() = 0;
        let e = entry();
        if key.is_empty() {
            if let Some(e) = e {
                let _ = e.delete_credential();
            }
            return "keychain";
        }
        match e.map(|e| e.set_password(&key)) {
            Some(Ok(())) => "keychain",
            other => {
                if let Some(Err(err)) = other {
                    log::warn!(
                        "keychain unavailable, keeping the openAIP key for this session: {err}"
                    );
                }
                *st.session_key.lock().unwrap() = Some(key);
                "session"
            }
        }
    })
    .await
    .map_err(io_err)
}

/// Airspace touching `bbox` (`[s, w, n, e]`). With `fetch`, the openAIP
/// countries the view needs (and those under `points`, the vehicles'
/// `[lat, lon]`) are fetched in the background when missing or old;
/// `airspace:changed` fires as each arrives.
#[tauri::command]
pub fn airspace_query(
    app: AppHandle,
    st: State<'_, AirspaceState>,
    bbox: [f64; 4],
    fetch: bool,
    points: Option<Vec<[f64; 2]>>,
) -> Vec<Airspace> {
    let Some(d) = db(&st) else { return vec![] };
    if fetch {
        start_fetch(&app, &st, &d, &bbox, points.as_deref().unwrap_or(&[]));
    }
    d.airspace_in(&bbox)
}

fn start_fetch(
    app: &AppHandle,
    st: &AirspaceState,
    d: &Arc<AirspaceDb>,
    bbox: &[f64; 4],
    points: &[[f64; 2]],
) {
    let t = now();
    if t < *st.hold_until.lock().unwrap() {
        return;
    }
    let wanted = d.countries_for(bbox, points, MAX_COUNTRIES);
    let countries: Vec<_> = {
        let failed = st.failed.lock().unwrap();
        d.stale_countries(&wanted, t)
            .into_iter()
            .filter(|c| {
                failed
                    .get(c)
                    .is_none_or(|(at, wait)| t.saturating_sub(*at) > *wait)
            })
            .collect()
    };
    if countries.is_empty() {
        return;
    }
    let Some(api_key) = key(st) else { return };
    if st.fetching.swap(true, Ordering::SeqCst) {
        return;
    }
    let (app, d) = (app.clone(), d.clone());
    std::thread::spawn(move || {
        // Clears `fetching` and tells the UI on every way out, a panic included.
        struct Done(AppHandle);
        impl Drop for Done {
            fn drop(&mut self) {
                self.0
                    .state::<AirspaceState>()
                    .fetching
                    .store(false, Ordering::SeqCst);
                let _ = self.0.emit(EVENT, ());
            }
        }
        let _done = Done(app.clone());
        let st = app.state::<AirspaceState>();
        let agent = agent(&st, 60);
        for c in countries {
            let mut fetch = |url: &str| get(&agent, url, Some(&api_key), 64 * 1024 * 1024);
            match d.fetch_country(&c, now(), &mut fetch) {
                Ok(n) => {
                    log::info!("openAIP airspace for {c}: {n}");
                    st.failed.lock().unwrap().remove(&c);
                    *st.last_error.lock().unwrap() = None;
                    let _ = app.emit(EVENT, ());
                }
                Err(e) => {
                    // The key itself is never logged, only what openAIP said.
                    log::warn!("openAIP airspace for {c}: {} ({})", e.detail, e.kind);
                    // No network: try again soon. Anything else: in 10 minutes
                    // (or when the key is saved again).
                    let wait = if e.kind == "offline" { 120 } else { 600 };
                    st.failed.lock().unwrap().insert(c, (now(), wait));
                    let stop = e.stops_all();
                    if stop {
                        // Every other country would fail the same way now.
                        *st.hold_until.lock().unwrap() = now() + wait;
                    }
                    *st.last_error.lock().unwrap() = Some(e);
                    let _ = app.emit(EVENT, ());
                    if stop {
                        break;
                    }
                }
            }
        }
    });
}

/// Airports inside `bbox` ranked at least `min_rank` (0 all, 1 small and up,
/// 2 medium and up, 3 large), biggest first.
#[tauri::command]
pub fn airports_query(st: State<'_, AirspaceState>, bbox: [f64; 4], min_rank: u8) -> Vec<Airport> {
    db(&st)
        .map(|d| d.airports_in(&bbox, min_rank, 1500))
        .unwrap_or_default()
}

/// Download the OurAirports list (about 12 MB). Returns how many airports.
#[tauri::command]
pub async fn airports_update(app: AppHandle) -> CmdResult<usize> {
    tauri::async_runtime::spawn_blocking(move || {
        let st = app.state::<AirspaceState>();
        let d = db(&st).ok_or_else(|| io_err("airspace store not ready"))?;
        if st.updating_airports.swap(true, Ordering::SeqCst) {
            return Err(io_err("already updating"));
        }
        let _ = app.emit(EVENT, ());
        let out = get(&agent(&st, 180), ourairports::URL, None, 64 * 1024 * 1024)
            .map_err(|e| e.detail)
            .and_then(|b| String::from_utf8(b).map_err(|e| e.to_string()))
            .and_then(|csv| d.set_airports_csv(&csv, now()));
        st.updating_airports.store(false, Ordering::SeqCst);
        let _ = app.emit(EVENT, ());
        out.map_err(io_err)
    })
    .await
    .map_err(io_err)?
}

#[derive(Serialize)]
pub struct Imported {
    name: String,
    count: usize,
    skipped: usize,
    error: Option<String>,
}

/// Pick OpenAir files and import them.
#[tauri::command]
pub async fn airspace_import(app: AppHandle) -> CmdResult<Vec<Imported>> {
    let Some(files) = crate::dialog::AsyncFileDialog::new()
        .add_filter("OpenAir", &["txt", "air", "openair"])
        .add_filter("All files", &["*"])
        .pick_files()
        .await
    else {
        return Ok(vec![]);
    };
    let paths: Vec<_> = files.iter().map(|f| f.path().to_path_buf()).collect();
    tauri::async_runtime::spawn_blocking(move || {
        let st = app.state::<AirspaceState>();
        let d = db(&st).ok_or_else(|| io_err("airspace store not ready"))?;
        let out = paths
            .iter()
            .map(|p| {
                let name = p
                    .file_name()
                    .map(|n| n.to_string_lossy().to_string())
                    .unwrap_or_default();
                // OpenAir files are often Latin-1.
                let text = std::fs::read(p).map(|b| match String::from_utf8(b) {
                    Ok(s) => s,
                    Err(e) => e.into_bytes().iter().map(|&c| c as char).collect(),
                });
                match text
                    .map_err(|e| e.to_string())
                    .and_then(|t| d.import_openair(&name, &t))
                {
                    Ok((count, skipped)) => Imported {
                        name,
                        count,
                        skipped,
                        error: None,
                    },
                    Err(e) => Imported {
                        name,
                        count: 0,
                        skipped: 0,
                        error: Some(e),
                    },
                }
            })
            .collect();
        let _ = app.emit(EVENT, ());
        Ok(out)
    })
    .await
    .map_err(io_err)?
}

#[tauri::command]
pub fn airspace_remove_import(app: AppHandle, st: State<'_, AirspaceState>, name: String) {
    if let Some(d) = db(&st) {
        d.remove_import(&name);
        let _ = app.emit(EVENT, ());
    }
}

/// Forget the openAIP countries kept on disk; they are fetched again when shown.
#[tauri::command]
pub fn airspace_clear_cache(app: AppHandle, st: State<'_, AirspaceState>) {
    if let Some(d) = db(&st) {
        d.clear_openaip();
        st.failed.lock().unwrap().clear();
        *st.hold_until.lock().unwrap() = 0;
        *st.last_error.lock().unwrap() = None;
        let _ = app.emit(EVENT, ());
    }
}
