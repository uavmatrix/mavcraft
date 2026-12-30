//! Weather for the maps and the launch-site briefing, and the OGN glider
//! feed: fetching, caching and the Open-Meteo key in the OS keychain. The
//! URLs and parsing live in `mavcraft_core::weather` and `mavcraft_core::ogn`.
//!
//! Every answer is cached: MET Norway until its `Expires`, Open-Meteo and the
//! Kp index for half an hour, the radar frame list for five minutes. A failed
//! source is not asked again for a minute.

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use mavcraft_core::weather::{self as wx, Aloft, Hour, Kp, RadarFrame, WindGrid};
use serde::Serialize;
use tauri::{AppHandle, Manager, State};

use crate::{io_err, AppState, CmdResult};

// Under the app identifier, like the openAIP key (see airspace.rs).
const SERVICE: &str = "com.uavmatrix.oxide.openmeteo";
const ACCOUNT: &str = "api-key";
const OPEN_METEO_TTL: Duration = Duration::from_secs(30 * 60);
const KP_TTL: Duration = Duration::from_secs(30 * 60);
const RADAR_TTL: Duration = Duration::from_secs(5 * 60);
const FAIL_HOLD: Duration = Duration::from_secs(60);
/// Hours of wind field fetched at once (now and the next 12).
const GRID_HOURS: u32 = 13;
/// Hours of winds aloft and gusts in the briefing: the 24 it shows, the one after
/// them (gusts are for the hour before their time), and one for an answer kept from the hour before.
const ALOFT_HOURS: u32 = 26;
const MAX_CACHE: usize = 64;

struct Cached<T> {
    at: Instant,
    ttl: Duration,
    v: Result<T, String>,
}

impl<T: Clone> Cached<T> {
    fn fresh(&self) -> Option<Result<T, String>> {
        let ttl = if self.v.is_ok() { self.ttl } else { FAIL_HOLD };
        (self.at.elapsed() < ttl).then(|| self.v.clone())
    }
}

#[derive(Default)]
pub struct WeatherState {
    agent: Mutex<String>,
    session_key: Mutex<Option<String>>,
    surface: Mutex<HashMap<String, Cached<Vec<Hour>>>>,
    aloft: Mutex<HashMap<String, Cached<Aloft>>>,
    grid: Mutex<HashMap<String, Cached<WindGrid>>>,
    kp: Mutex<Option<Cached<Kp>>>,
    radar: Mutex<Option<Cached<Vec<RadarFrame>>>>,
}

pub fn setup(app: &AppHandle) {
    let st = WeatherState::default();
    // MET Norway asks for the app's name and a way to reach its makers.
    *st.agent.lock().unwrap() = format!(
        "{} (+https://github.com/uavmatrix/mavcraft)",
        crate::app_agent(app)
    );
    app.manage(st);
}

fn entry() -> Option<keyring::Entry> {
    keyring::Entry::new(SERVICE, ACCOUNT).ok()
}

fn key(st: &WeatherState) -> Option<String> {
    if let Some(k) = st.session_key.lock().unwrap().clone() {
        return Some(k);
    }
    entry()
        .and_then(|e| e.get_password().ok())
        .filter(|k| !k.is_empty())
}

fn prune<T>(m: &mut HashMap<String, Cached<T>>) {
    if m.len() > MAX_CACHE {
        m.retain(|_, c| c.at.elapsed() < c.ttl.max(FAIL_HOLD));
        while m.len() > MAX_CACHE {
            let Some(k) = m.iter().min_by_key(|(_, c)| c.at).map(|(k, _)| k.clone()) else {
                break;
            };
            m.remove(&k);
        }
    }
}

/// Debug builds only: `MAVCRAFT_WEATHER_MOCK=http://127.0.0.1:8098` sends every
/// weather request to a local stand-in (the services can't be reached from CI).
fn route(url: &str) -> String {
    #[cfg(debug_assertions)]
    if let Ok(base) = std::env::var("MAVCRAFT_WEATHER_MOCK") {
        if let Some(rest) = url.strip_prefix("https://") {
            let path = rest.find('/').map(|i| &rest[i..]).unwrap_or("/");
            return format!("{}{path}", base.trim_end_matches('/'));
        }
    }
    url.to_string()
}

/// GET `url`: the body (any status: Open-Meteo explains errors in JSON) and
/// how long the answer may be kept, from `Expires`.
fn get(
    st: &WeatherState,
    url: &str,
    limit: u64,
) -> Result<(u16, Vec<u8>, Option<Duration>), String> {
    let agent: ureq::Agent = ureq::Agent::config_builder()
        .timeout_connect(Some(Duration::from_secs(8)))
        .timeout_global(Some(Duration::from_secs(20)))
        .http_status_as_error(false)
        .user_agent(st.agent.lock().unwrap().as_str())
        .build()
        .into();
    let mut resp = agent
        .get(&route(url))
        .call()
        .map_err(|e| format!("offline: {e}"))?;
    let status = resp.status().as_u16();
    let expires = resp
        .headers()
        .get("expires")
        .and_then(|v| v.to_str().ok())
        .and_then(wx::parse_http_date)
        .and_then(|t| {
            let now = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .ok()?
                .as_secs() as i64;
            (t > now).then(|| Duration::from_secs((t - now) as u64))
        });
    let body = resp
        .body_mut()
        .with_config()
        .limit(limit)
        .read_to_vec()
        .map_err(|e| format!("reading the answer: {e}"))?;
    Ok((status, body, expires))
}

fn http_err(source: &str, status: u16, body: &[u8]) -> String {
    let text = String::from_utf8_lossy(&body[..body.len().min(200)])
        .trim()
        .to_string();
    match status {
        429 => format!("{source}: too many requests (HTTP 429)"),
        403 => format!("{source}: refused (HTTP 403) {text}"),
        _ => format!("{source}: HTTP {status} {text}"),
    }
}

fn surface(st: &WeatherState, lat: f64, lon: f64) -> Result<Vec<Hour>, String> {
    let k = format!("{:.2},{:.2}", wx::round2(lat), wx::round2(lon));
    if let Some(v) = st.surface.lock().unwrap().get(&k).and_then(|c| c.fresh()) {
        return v;
    }
    let r = get(st, &wx::metno_url(lat, lon), 4 << 20).and_then(|(status, body, exp)| {
        if status != 200 {
            return Err(http_err("MET Norway", status, &body));
        }
        wx::parse_metno(&body).map(|h| (h, exp))
    });
    let (v, ttl) = match r {
        // At least 10 minutes, at most 2 hours, whatever Expires says.
        Ok((h, exp)) => (
            Ok(h),
            exp.unwrap_or(Duration::from_secs(1800))
                .clamp(Duration::from_secs(600), Duration::from_secs(7200)),
        ),
        Err(e) => (Err(e), FAIL_HOLD),
    };
    let mut m = st.surface.lock().unwrap();
    m.insert(
        k,
        Cached {
            at: Instant::now(),
            ttl,
            v: v.clone(),
        },
    );
    prune(&mut m);
    v
}

fn open_meteo(
    st: &WeatherState,
    points: &[(f64, f64)],
    levels: &[&str],
    hours: u32,
    surface: bool,
) -> Result<Vec<Aloft>, String> {
    let k = key(st);
    let url = wx::open_meteo_url(points, levels, hours, surface, k.as_deref());
    let (status, body, _) = get(st, &url, 8 << 20)?;
    open_meteo_answer(status, &body, levels)
}

/// Open-Meteo's answer read: its own reason for an error, keeping "HTTP 429"
/// on a rate limit so the UI can tell the user (see weatherErrorKind).
fn open_meteo_answer(status: u16, body: &[u8], levels: &[&str]) -> Result<Vec<Aloft>, String> {
    // Errors come as {"error":true,"reason":...}, which the parser reports.
    match wx::parse_open_meteo(body, levels) {
        Ok(v) if status == 200 => Ok(v),
        Err(e) if e.starts_with("Open-Meteo:") && status == 429 => Err(format!("{e} (HTTP 429)")),
        Err(e) if e.starts_with("Open-Meteo:") => Err(e),
        _ if status != 200 => Err(http_err("Open-Meteo", status, body)),
        other => other,
    }
}

fn aloft(st: &WeatherState, lat: f64, lon: f64) -> Result<Aloft, String> {
    let k = format!("{:.2},{:.2}", wx::round2(lat), wx::round2(lon));
    if let Some(v) = st.aloft.lock().unwrap().get(&k).and_then(|c| c.fresh()) {
        return v;
    }
    let v = open_meteo(
        st,
        &[(wx::round2(lat), wx::round2(lon))],
        wx::LEVELS,
        ALOFT_HOURS,
        true,
    )
    .and_then(|mut a| {
        a.pop()
            .ok_or_else(|| "Open-Meteo gave no point".to_string())
    });
    let mut m = st.aloft.lock().unwrap();
    m.insert(
        k,
        Cached {
            at: Instant::now(),
            ttl: OPEN_METEO_TTL,
            v: v.clone(),
        },
    );
    prune(&mut m);
    v
}

fn kp(st: &WeatherState) -> Result<Kp, String> {
    if let Some(v) = st.kp.lock().unwrap().as_ref().and_then(|c| c.fresh()) {
        // The slot that holds "now" moves on; the series stays the same.
        return v;
    }
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    let v = get(st, wx::KP_URL, 1 << 20).and_then(|(status, body, _)| {
        if status != 200 {
            return Err(http_err("NOAA", status, &body));
        }
        wx::parse_kp(&body, now)
    });
    *st.kp.lock().unwrap() = Some(Cached {
        at: Instant::now(),
        ttl: KP_TTL,
        v: v.clone(),
    });
    v
}

#[derive(Serialize)]
pub struct Briefing {
    lat: f64,
    lon: f64,
    surface: Option<Vec<Hour>>,
    surface_error: Option<String>,
    aloft: Option<Aloft>,
    aloft_error: Option<String>,
    kp: Option<Kp>,
    kp_error: Option<String>,
}

fn split<T>(r: Result<T, String>) -> (Option<T>, Option<String>) {
    match r {
        Ok(v) => (Some(v), None),
        Err(e) => (None, Some(e)),
    }
}

/// The launch-site briefing for a point: surface forecast, winds aloft and
/// the Kp index. Each part fails on its own.
#[tauri::command]
pub async fn weather_brief(app: AppHandle, lat: f64, lon: f64) -> CmdResult<Briefing> {
    if !(lat.is_finite() && lon.is_finite() && lat.abs() <= 90.0 && lon.abs() <= 180.0) {
        return Err(mavcraft_core::Error::BadAddress(format!("{lat},{lon}")).into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let st = app.state::<WeatherState>();
        let (s, a, k) = std::thread::scope(|sc| {
            let s = sc.spawn(|| surface(&st, lat, lon));
            let a = sc.spawn(|| aloft(&st, lat, lon));
            let k = kp(&st);
            (
                s.join().unwrap_or_else(|_| Err("failed".into())),
                a.join().unwrap_or_else(|_| Err("failed".into())),
                k,
            )
        });
        let (mut surface, surface_error) = split(s);
        let (aloft, aloft_error) = split(a);
        if let (Some(hours), Some(a)) = (surface.as_mut(), aloft.as_ref()) {
            wx::fill_gaps(hours, a);
        }
        let (kp, kp_error) = split(k);
        Briefing {
            lat,
            lon,
            surface,
            surface_error,
            aloft,
            aloft_error,
            kp,
            kp_error,
        }
    })
    .await
    .map_err(io_err)
}

/// The wind field over an area ([south, west, north, east]) at one level,
/// for now and the next 12 hours.
#[tauri::command]
pub async fn weather_wind(
    app: AppHandle,
    bbox: [f64; 4],
    level: String,
    density: u32,
) -> CmdResult<WindGrid> {
    if !wx::known_level(&level) || bbox.iter().any(|v| !v.is_finite()) {
        return Err(mavcraft_core::Error::BadAddress(level).into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let st = app.state::<WeatherState>();
        let (b, cols, rows) = wx::snap_grid(bbox, density.clamp(3, 10));
        let k = format!(
            "{level}|{:.4},{:.4},{:.4},{:.4}|{cols}x{rows}",
            b[0], b[1], b[2], b[3]
        );
        if let Some(v) = st.grid.lock().unwrap().get(&k).and_then(|c| c.fresh()) {
            return v;
        }
        let pts = wx::grid_points(b, cols, rows);
        let v = open_meteo(&st, &pts, &[level.as_str()], GRID_HOURS, false)
            .and_then(|a| wx::grid_from(&a, b, cols, rows, &level));
        let mut m = st.grid.lock().unwrap();
        m.insert(
            k,
            Cached {
                at: Instant::now(),
                ttl: OPEN_METEO_TTL,
                v: v.clone(),
            },
        );
        prune(&mut m);
        v
    })
    .await
    .map_err(io_err)?
    .map_err(|e| mavcraft_core::Error::Open("wind".into(), e).into())
}

/// RainViewer's radar frames of the last two hours.
#[tauri::command]
pub async fn weather_radar(app: AppHandle) -> CmdResult<Vec<RadarFrame>> {
    tauri::async_runtime::spawn_blocking(move || {
        let st = app.state::<WeatherState>();
        if let Some(v) = st.radar.lock().unwrap().as_ref().and_then(|c| c.fresh()) {
            return v;
        }
        let v = get(&st, wx::RAINVIEWER_URL, 1 << 20).and_then(|(status, body, _)| {
            if status != 200 {
                return Err(http_err("RainViewer", status, &body));
            }
            wx::parse_rainviewer(&body)
        });
        *st.radar.lock().unwrap() = Some(Cached {
            at: Instant::now(),
            ttl: RADAR_TTL,
            v: v.clone(),
        });
        v
    })
    .await
    .map_err(io_err)?
    .map_err(|e| mavcraft_core::Error::Open("radar".into(), e).into())
}

/// Whether an Open-Meteo key is set.
#[tauri::command]
pub async fn weather_has_key(app: AppHandle) -> CmdResult<bool> {
    tauri::async_runtime::spawn_blocking(move || key(&app.state::<WeatherState>()).is_some())
        .await
        .map_err(io_err)
}

/// Store the Open-Meteo customer key (empty deletes it). Returns where it went.
#[tauri::command]
pub async fn weather_set_key(app: AppHandle, key: String) -> CmdResult<&'static str> {
    tauri::async_runtime::spawn_blocking(move || {
        let st = app.state::<WeatherState>();
        let key = key.trim().to_string();
        *st.session_key.lock().unwrap() = None;
        // Answers fetched with the other key (or none) are dropped.
        st.aloft.lock().unwrap().clear();
        st.grid.lock().unwrap().clear();
        let e = entry();
        if key.is_empty() {
            // A key that stays in the keychain would still be used: say so.
            if let Some(e) = e {
                match e.delete_credential() {
                    Ok(()) | Err(keyring::Error::NoEntry) => {}
                    Err(err) => return Err(io_err(format!("keychain: {err}"))),
                }
            }
            return Ok("keychain");
        }
        Ok(match e.map(|e| e.set_password(&key)) {
            Some(Ok(())) => "keychain",
            other => {
                if let Some(Err(err)) = other {
                    log::warn!(
                        "keychain unavailable, keeping the Open-Meteo key for this session: {err}"
                    );
                }
                *st.session_key.lock().unwrap() = Some(key);
                "session"
            }
        })
    })
    .await
    .map_err(io_err)?
}

/// Glider traffic from the Open Glider Network (`cfg`), or off (`null`).
#[tauri::command]
pub async fn ogn_feed(
    app: AppHandle,
    state: State<'_, AppState>,
    cfg: Option<mavcraft_core::ogn::Config>,
) -> CmdResult<()> {
    let ddb_file = app
        .path()
        .app_data_dir()
        .ok()
        .map(|d| d.join("ogn").join("ddb.json"));
    let agent = app.state::<WeatherState>().agent.lock().unwrap().clone();
    let software = crate::app_agent(&app).replacen('/', " ", 1);
    #[allow(unused_mut)]
    let mut env = mavcraft_core::ogn::FeedEnv {
        ddb_file,
        user_agent: agent,
        software,
        ..Default::default()
    };
    // Debug builds only: a local stand-in APRS server and database (see `route`).
    #[cfg(debug_assertions)]
    if let Ok(m) = std::env::var("MAVCRAFT_OGN_MOCK") {
        if let Some((h, p)) = m.rsplit_once(':') {
            env.server = (h.to_string(), p.parse().unwrap_or(14580));
        }
        env.ddb_url = route(mavcraft_core::ogn::DDB_URL);
        env.ddb_file = None;
    }
    let g = state.gcs.clone();
    // Stopping a feed joins its thread: not on the UI's thread.
    tauri::async_runtime::spawn_blocking(move || g.ogn(cfg, env))
        .await
        .map_err(io_err)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn open_meteo_rate_limit_keeps_http_429() {
        let body = br#"{"error":true,"reason":"Daily API request limit exceeded. Please try again tomorrow."}"#;
        let e = open_meteo_answer(429, body, wx::LEVELS).unwrap_err();
        assert!(
            e.starts_with("Open-Meteo: Daily API request limit exceeded"),
            "{e}"
        );
        assert!(e.contains("HTTP 429"), "{e}");
        let e = open_meteo_answer(429, b"not json", wx::LEVELS).unwrap_err();
        assert!(e.contains("HTTP 429"), "{e}");
        // Any other refusal keeps Open-Meteo's own words only.
        let e = open_meteo_answer(400, br#"{"error":true,"reason":"Bad level"}"#, wx::LEVELS)
            .unwrap_err();
        assert_eq!(e, "Open-Meteo: Bad level");
    }
}
