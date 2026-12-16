//! RTK corrections: start and stop the core's NTRIP or serial base source,
//! list a caster's mountpoints, and keep the caster password in the OS
//! keychain (Keychain on macOS, Credential Manager on Windows, Secret
//! Service on Linux). The UI never sees a stored password.

use std::collections::HashMap;
use std::sync::Mutex;

use mavcraft_core::rtk::ntrip::{self, Mountpoint, Version};
use mavcraft_core::rtk::{Source, Status};
use tauri::{AppHandle, State};

use crate::{io_err, AppState, CmdError, CmdResult};

// Kept from the app's old name (Oxide): it is the app identifier, and a
// new name would lose the NTRIP passwords already saved in the keychain.
const SERVICE: &str = "com.uavmatrix.oxide.ntrip";

/// Passwords kept for this session only, when the OS has no keychain
/// (a Linux desktop without a Secret Service).
static SESSION: Mutex<Option<HashMap<String, String>>> = Mutex::new(None);

fn account(host: &str, port: u16, user: &str) -> String {
    format!(
        "{}@{}:{port}",
        user.trim(),
        host.trim().to_ascii_lowercase()
    )
}

fn entry(acct: &str) -> Option<keyring::Entry> {
    keyring::Entry::new(SERVICE, acct).ok()
}

fn load(acct: &str) -> Option<String> {
    if let Some(p) = SESSION.lock().unwrap().as_ref().and_then(|m| m.get(acct)) {
        return Some(p.clone());
    }
    entry(acct).and_then(|e| e.get_password().ok())
}

fn agent(app: &AppHandle) -> String {
    let c = app.config();
    format!(
        "{}/{}",
        c.product_name.as_deref().unwrap_or("app").replace(' ', ""),
        c.version.as_deref().unwrap_or("0")
    )
}

/// Start corrections from `source`, or stop with `null`. An NTRIP source
/// gets its password from the keychain.
#[tauri::command]
pub async fn rtk_start(
    app: AppHandle,
    state: State<'_, AppState>,
    source: Option<Source>,
) -> CmdResult<()> {
    let source = source.map(|mut s| {
        if let Source::Ntrip {
            host,
            port,
            username,
            password,
            ..
        } = &mut s
        {
            if !username.trim().is_empty() {
                *password = load(&account(host, *port, username)).unwrap_or_default();
            }
        }
        s
    });
    let ua = agent(&app);
    let g = state.gcs.clone();
    // Stopping a source joins its thread: not on the UI's thread.
    tauri::async_runtime::spawn_blocking(move || g.rtk(source, &ua))
        .await
        .map_err(io_err)
}

#[tauri::command]
pub fn rtk_status(state: State<'_, AppState>) -> Status {
    state.gcs.rtk_status()
}

/// Where a password went: the keychain, or this session only.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Stored {
    Keychain,
    Session,
}

/// Store the caster password for `username` (empty deletes it).
#[tauri::command]
pub async fn rtk_set_password(
    host: String,
    port: u16,
    username: String,
    password: String,
) -> CmdResult<Stored> {
    tauri::async_runtime::spawn_blocking(move || {
        let acct = account(&host, port, &username);
        let mut session = SESSION.lock().unwrap();
        let session = session.get_or_insert_with(HashMap::new);
        session.remove(&acct);
        let e = entry(&acct);
        if password.is_empty() {
            if let Some(e) = e {
                let _ = e.delete_credential();
            }
            return Stored::Keychain;
        }
        match e.map(|e| e.set_password(&password)) {
            Some(Ok(())) => Stored::Keychain,
            other => {
                if let Some(Err(err)) = other {
                    log::warn!(
                        "keychain unavailable, keeping the NTRIP password for this session: {err}"
                    );
                }
                session.insert(acct, password);
                Stored::Session
            }
        }
    })
    .await
    .map_err(io_err)
}

/// Where the password for this caster and user is kept, `None` when there is none.
#[tauri::command]
pub async fn rtk_has_password(
    host: String,
    port: u16,
    username: String,
) -> CmdResult<Option<Stored>> {
    tauri::async_runtime::spawn_blocking(move || {
        let acct = account(&host, port, &username);
        if SESSION
            .lock()
            .unwrap()
            .as_ref()
            .is_some_and(|m| m.contains_key(&acct))
        {
            return Some(Stored::Session);
        }
        entry(&acct)
            .and_then(|e| e.get_password().ok())
            .map(|_| Stored::Keychain)
    })
    .await
    .map_err(io_err)
}

/// The caster's mountpoints.
#[tauri::command]
pub async fn rtk_sourcetable(
    app: AppHandle,
    host: String,
    port: u16,
    username: String,
    version: Version,
) -> CmdResult<Vec<Mountpoint>> {
    let ua = agent(&app);
    tauri::async_runtime::spawn_blocking(move || {
        let host = host.trim().to_string();
        let pass = if username.trim().is_empty() {
            String::new()
        } else {
            load(&account(&host, port, &username)).unwrap_or_default()
        };
        ntrip::fetch_sourcetable(&host, port, username.trim(), &pass, version, &ua)
    })
    .await
    .map_err(io_err)?
    .map_err(|e| {
        let v = serde_json::to_value(&e).unwrap_or_default();
        CmdError {
            code: format!(
                "rtk_{}",
                v.get("code").and_then(|c| c.as_str()).unwrap_or("bad")
            ),
            detail: v.get("detail").and_then(|d| d.as_str()).map(str::to_string),
        }
    })
}
