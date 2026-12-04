//! App updates from the UAVmatrix Store, through Tauri's updater plugin.
//!
//! The feed URL and public key come from branding.toml (written into
//! tauri.conf.json by scripts/apply-branding.mjs). Nothing happens on its own:
//! the UI asks for a check, the user chooses to download, and the update is
//! installed either when the app quits or when the user asks to restart.
//! Installing is refused while a connected vehicle is armed.

use std::sync::Mutex;
use std::time::Duration;

use serde::Serialize;
use tauri::ipc::Channel;
use tauri::{AppHandle, Manager, State};
use tauri_plugin_updater::{Update, UpdaterExt};

use crate::{io_err, AppState, CmdError, CmdResult};

#[derive(Default)]
pub struct Updates {
    /// The update found by the last check.
    found: Mutex<Option<Update>>,
    /// A downloaded, signature-checked update waiting to be installed.
    ready: Mutex<Option<(Update, Vec<u8>)>>,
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

fn err(code: &str, detail: impl Into<String>) -> CmdError {
    CmdError {
        code: code.into(),
        detail: Some(detail.into()),
    }
}

/// The feed endpoints from tauri.conf.json with the channel added.
fn endpoints(app: &AppHandle, channel: &str) -> Option<Vec<url::Url>> {
    let cfg = app.config().plugins.0.get("updater")?;
    let pubkey = cfg.get("pubkey")?.as_str()?;
    if pubkey.trim().is_empty() {
        return None; // unsigned builds (dev, forks) don't update
    }
    let list = cfg
        .get("endpoints")?
        .as_array()?
        .iter()
        .filter_map(|e| e.as_str())
        .filter_map(|e| url::Url::parse(e).ok())
        .map(|mut u| {
            u.query_pairs_mut().append_pair("channel", channel);
            u
        })
        .collect::<Vec<_>>();
    (!list.is_empty()).then_some(list)
}

/// True while the connected vehicle is armed: no installing then.
fn vehicle_armed(app: &AppHandle) -> bool {
    app.try_state::<AppState>()
        .map(|s| s.gcs.is_connected() && s.gcs.telemetry().armed)
        .unwrap_or(false)
}

/// Whether this build can update itself at all (has a feed and a key).
#[tauri::command]
pub fn update_supported(app: AppHandle) -> bool {
    endpoints(&app, "stable").is_some()
}

/// Ask the Store for a newer version. `None` when up to date.
#[tauri::command]
pub async fn update_check(
    app: AppHandle,
    updates: State<'_, Updates>,
    channel: String,
) -> CmdResult<Option<UpdateInfo>> {
    let channel = if channel == "beta" { "beta" } else { "stable" };
    let Some(urls) = endpoints(&app, channel) else {
        return Ok(None);
    };
    let updater = app
        .updater_builder()
        .endpoints(urls)
        .map_err(io_err)?
        .timeout(Duration::from_secs(20))
        .build()
        .map_err(io_err)?;
    let update = updater
        .check()
        .await
        .map_err(|e| err("update_check", e.to_string()))?;
    let info = update.as_ref().map(|u| UpdateInfo {
        version: u.version.clone(),
        current: u.current_version.clone(),
        notes: u.body.clone().unwrap_or_default(),
        date: u.date.map(|d| d.to_string()),
    });
    // A different version than what is already downloaded replaces it.
    if let Some(u) = &update {
        let mut ready = updates.ready.lock().unwrap();
        if ready.as_ref().is_some_and(|(r, _)| r.version != u.version) {
            *ready = None;
        }
    }
    *updates.found.lock().unwrap() = update;
    Ok(info)
}

/// Download the found update and check its signature. Progress goes to `progress`.
#[tauri::command]
pub async fn update_download(
    updates: State<'_, Updates>,
    progress: Channel<Progress>,
) -> CmdResult<()> {
    let Some(update) = updates.found.lock().unwrap().clone() else {
        return Err(err("update_none", "no update found"));
    };
    if updates
        .ready
        .lock()
        .unwrap()
        .as_ref()
        .is_some_and(|(r, _)| r.version == update.version)
    {
        return Ok(());
    }
    let mut done = 0u64;
    let mut last = std::time::Instant::now();
    let bytes = update
        .download(
            |chunk, total| {
                done += chunk as u64;
                if last.elapsed() > Duration::from_millis(200) {
                    last = std::time::Instant::now();
                    let _ = progress.send(Progress { done, total });
                }
            },
            || {},
        )
        .await
        .map_err(|e| err("update_download", e.to_string()))?;
    let _ = progress.send(Progress {
        done: bytes.len() as u64,
        total: Some(bytes.len() as u64),
    });
    *updates.ready.lock().unwrap() = Some((update, bytes));
    Ok(())
}

/// Install the downloaded update now and restart. Refused while armed.
#[tauri::command]
pub async fn update_install_now(app: AppHandle, updates: State<'_, Updates>) -> CmdResult<()> {
    if vehicle_armed(&app) {
        return Err(err("update_armed", "vehicle is armed"));
    }
    let Some((update, bytes)) = updates.ready.lock().unwrap().take() else {
        return Err(err("update_none", "nothing downloaded"));
    };
    // On Windows this hands over to the installer, which restarts the app.
    update
        .install(&bytes)
        .map_err(|e| err("update_install", e.to_string()))?;
    app.restart();
}

/// Called as the app exits: install a downloaded update, unless armed.
pub fn install_on_exit(app: &AppHandle) {
    let Some(updates) = app.try_state::<Updates>() else {
        return;
    };
    let Some((update, bytes)) = updates.ready.lock().unwrap().take() else {
        return;
    };
    if vehicle_armed(app) {
        log::warn!("update {} not installed: vehicle armed", update.version);
        return;
    }
    // On Windows, don't reopen the app the user just closed.
    let update = update.restart_after_install(false);
    match update.install(&bytes) {
        Ok(()) => log::info!(
            "update {} installed, applies on next launch",
            update.version
        ),
        Err(e) => log::warn!("update {} not installed: {e}", update.version),
    }
}
