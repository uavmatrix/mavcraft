//! The user's own keys for the 3D view (a Cesium ion token, a Google Maps
//! Platform key), kept in the OS keychain like the NTRIP password. The 3D
//! view asks the services for tiles from the webview, so unlike the NTRIP
//! password the UI reads the key back; the keychain only keeps it off disk
//! in plain text.

use std::collections::HashMap;
use std::sync::Mutex;

use crate::{io_err, CmdError, CmdResult};

// The app identifier keeps the old name (see AGENTS.md); the service follows it.
const SERVICE: &str = "com.uavmatrix.oxide.map3d";

/// Keys kept for this session only, when the OS has no keychain.
static SESSION: Mutex<Option<HashMap<String, String>>> = Mutex::new(None);

fn check(id: &str) -> CmdResult<()> {
    match id {
        "cesium" | "google" => Ok(()),
        _ => Err(CmdError {
            code: "io".into(),
            detail: Some(format!("unknown key {id}")),
        }),
    }
}

fn entry(id: &str) -> Option<keyring::Entry> {
    keyring::Entry::new(SERVICE, id).ok()
}

/// The saved key, or None.
#[tauri::command]
pub async fn map3d_key_get(id: String) -> CmdResult<Option<String>> {
    check(&id)?;
    tauri::async_runtime::spawn_blocking(move || {
        if let Some(k) = SESSION.lock().unwrap().as_ref().and_then(|m| m.get(&id)) {
            return Some(k.clone());
        }
        entry(&id).and_then(|e| e.get_password().ok())
    })
    .await
    .map_err(io_err)
}

/// Save a key; an empty one deletes it. Says where it went.
#[tauri::command]
pub async fn map3d_key_set(id: String, value: String) -> CmdResult<crate::rtk::Stored> {
    check(&id)?;
    tauri::async_runtime::spawn_blocking(move || {
        let mut session = SESSION.lock().unwrap();
        let session = session.get_or_insert_with(HashMap::new);
        session.remove(&id);
        let e = entry(&id);
        if value.is_empty() {
            if let Some(e) = e {
                let _ = e.delete_credential();
            }
            return crate::rtk::Stored::Keychain;
        }
        match e.map(|e| e.set_password(&value)) {
            Some(Ok(())) => crate::rtk::Stored::Keychain,
            other => {
                if let Some(Err(err)) = other {
                    log::warn!(
                        "keychain unavailable, keeping the 3D map key for this session: {err}"
                    );
                }
                session.insert(id, value);
                crate::rtk::Stored::Session
            }
        }
    })
    .await
    .map_err(io_err)
}
