//! App updates on Android: the APK comes from the UAVmatrix Store, but the
//! in-app updater is not wired up yet, so the app reports updates as not
//! supported and the UI hides the update notice.

use serde::Serialize;
use tauri::{ipc::Channel, AppHandle, State};

use crate::{CmdError, CmdResult};

/// Same shape as the desktop state (a field keeps `Updates::default()` a plain call).
#[derive(Default)]
pub struct Updates {
    _none: (),
}

#[derive(Serialize, Clone)]
pub struct UpdateInfo {
    version: String,
}

#[derive(Serialize, Clone)]
pub struct Progress {
    done: u64,
}

fn unsupported() -> CmdError {
    CmdError {
        code: "update_unsupported".into(),
        detail: Some("updates are not supported in this build".into()),
    }
}

#[tauri::command]
pub fn update_supported(_app: AppHandle) -> bool {
    false
}

#[tauri::command]
pub async fn update_check(
    _app: AppHandle,
    _updates: State<'_, Updates>,
    _channel: String,
) -> CmdResult<Option<UpdateInfo>> {
    Ok(None)
}

#[tauri::command]
pub async fn update_download(
    _updates: State<'_, Updates>,
    _progress: Channel<Progress>,
) -> CmdResult<()> {
    Err(unsupported())
}

#[tauri::command]
pub async fn update_install_now(_app: AppHandle, _updates: State<'_, Updates>) -> CmdResult<()> {
    Err(unsupported())
}

pub fn install_on_exit(_app: &AppHandle) {}
