//! App updates on Android for the APK the UAVmatrix Store offered until v0.2.36.
//! Users now get the app from Google Play, which allows no updates but its own, so
//! that build never asks; nor does the one on iPhone and iPad, which TestFlight and
//! the App Store update. The Store answers the APK with a page about moving over.
//!
//! The check asks the same Store feed as the desktop updater, as platform
//! `android-<arch>` with bundle `apk`, and gets the newest published version.
//! "Download" opens the APK link in the browser; Android then offers to
//! install it over this version (same package and signing key, so settings
//! stay). Nothing installs on its own, and the UI refuses while armed.

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tauri::{ipc::Channel, AppHandle, Manager, State};
use tauri_plugin_opener::OpenerExt;

use crate::{AppState, CmdError, CmdResult};

#[derive(Default)]
pub struct Updates {
    /// Download link of the update found by the newest check.
    found: Mutex<Option<String>>,
    /// Number of the newest check: an older one that answers late (say a
    /// stable check after a switch to beta) must not replace its link.
    latest: AtomicU64,
}

#[derive(Serialize, Clone)]
pub struct UpdateInfo {
    version: String,
    current: String,
    notes: String,
    date: Option<String>,
}

#[derive(Serialize, Clone)]
pub struct Progress {
    done: u64,
    total: Option<u64>,
}

/// What the Store feed answers when there is a newer version.
#[derive(Deserialize)]
struct Feed {
    version: String,
    #[serde(default)]
    notes: String,
    pub_date: Option<String>,
    url: String,
}

fn err(code: &str, detail: impl Into<String>) -> CmdError {
    CmdError {
        code: code.into(),
        detail: Some(detail.into()),
    }
}

/// The version in the source tree: a dev or CI build, which never asks the Store.
const DEV_VERSION: &str = "0.1.0";

/// The feed URL for this phone, or None for builds that don't update.
fn feed_url(app: &AppHandle, channel: &str) -> Option<String> {
    let version = app.package_info().version.to_string();
    if cfg!(target_os = "ios")
        || cfg!(google_play)
        || cfg!(debug_assertions)
        || version == DEV_VERSION
    {
        return None;
    }
    let cfg = app.config().plugins.0.get("updater")?;
    // Same switch as desktop: a build without the update key (forks) doesn't update.
    if cfg.get("pubkey")?.as_str()?.trim().is_empty() {
        return None;
    }
    let tpl = cfg.get("endpoints")?.as_array()?.first()?.as_str()?;
    let url = tpl
        .replace("{{target}}", "android")
        .replace("{{arch}}", std::env::consts::ARCH)
        .replace("{{current_version}}", &version)
        .replace("{{bundle_type}}", "apk");
    let mut u = url::Url::parse(&url).ok()?;
    u.query_pairs_mut().append_pair("channel", channel);
    Some(u.to_string())
}

/// Whether this build can update itself at all (has a feed and a key).
#[tauri::command]
pub fn update_supported(app: AppHandle) -> bool {
    feed_url(&app, "stable").is_some()
}

/// Ask the Store for a newer version. `None` when up to date.
#[tauri::command]
pub async fn update_check(
    app: AppHandle,
    updates: State<'_, Updates>,
    channel: String,
) -> CmdResult<Option<UpdateInfo>> {
    let channel = if channel == "beta" { "beta" } else { "stable" };
    let Some(url) = feed_url(&app, channel) else {
        return Ok(None);
    };
    let current = app.package_info().version.to_string();
    let this = updates.latest.fetch_add(1, Ordering::SeqCst) + 1;
    let feed = tauri::async_runtime::spawn_blocking(move || -> Result<Option<Feed>, String> {
        let agent: ureq::Agent = ureq::Agent::config_builder()
            .timeout_global(Some(Duration::from_secs(20)))
            .http_status_as_error(false)
            .build()
            .into();
        let mut resp = agent.get(&url).call().map_err(|e| e.to_string())?;
        match resp.status().as_u16() {
            204 => Ok(None),
            200 => {
                let body = resp
                    .body_mut()
                    .with_config()
                    .limit(64 * 1024)
                    .read_to_string()
                    .map_err(|e| e.to_string())?;
                serde_json::from_str(&body)
                    .map(Some)
                    .map_err(|e| e.to_string())
            }
            code => Err(format!("HTTP {code}")),
        }
    })
    .await
    .map_err(|e| err("update_check", e.to_string()))?
    .map_err(|e| err("update_check", e))?;

    // Only an https link from the Store is ever opened.
    let feed = feed.filter(|f| f.url.starts_with("https://"));
    {
        // Checked and replaced under the lock, so a late answer can't slip in between.
        let mut found = updates.found.lock().unwrap();
        if updates.latest.load(Ordering::SeqCst) != this {
            return Err(err("update_check", "a newer check replaced this one"));
        }
        *found = feed.as_ref().map(|f| f.url.clone());
    }
    Ok(feed.map(|f| UpdateInfo {
        version: f.version,
        current,
        notes: f.notes,
        date: f.pub_date,
    }))
}

/// True while a live vehicle is armed (a replayed log doesn't count), as on desktop.
fn vehicle_armed(app: &AppHandle) -> bool {
    app.try_state::<AppState>()
        .map(|s| s.gcs.is_connected() && !s.gcs.is_replaying() && s.gcs.telemetry().armed)
        .unwrap_or(false)
}

/// Open the found APK in the browser: it downloads there and Android offers to install it.
/// Refused while armed: installing replaces the running app.
#[tauri::command]
pub async fn update_download(
    app: AppHandle,
    updates: State<'_, Updates>,
    _progress: Channel<Progress>,
) -> CmdResult<()> {
    if vehicle_armed(&app) {
        return Err(err("update_armed", "vehicle is armed"));
    }
    let Some(url) = updates.found.lock().unwrap().clone() else {
        return Err(err("update_none", "no update found"));
    };
    app.opener()
        .open_url(url, None::<&str>)
        .map_err(|e| err("update_download", e.to_string()))
}

/// Android installs from the downloaded file, never from inside the app.
#[tauri::command]
pub async fn update_install_now(_app: AppHandle, _updates: State<'_, Updates>) -> CmdResult<()> {
    Err(err(
        "update_unsupported",
        "open the downloaded file to install the update",
    ))
}

pub fn install_on_exit(_app: &AppHandle) {}
