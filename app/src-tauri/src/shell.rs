//! MAVLink shell (PX4 NSH) and serial passthrough (ArduPilot ports): open,
//! type, close. Output goes to the UI on the `shell` event. The protocol
//! lives in `mavcraft_core::shell`.

use std::sync::Arc;

use mavcraft_core::shell::{self, Device, DeviceInfo, ShellEvent, ShellSlot};
use serde::Serialize;
use tauri::{AppHandle, Emitter, State};

use crate::{AppState, CmdError, CmdResult};

#[derive(Clone, Serialize)]
struct Payload {
    session: u64,
    #[serde(flatten)]
    event: ShellEvent,
}

/// The devices the active vehicle offers (PX4 the shell, ArduPilot its
/// ports), each with why it can't be opened.
#[tauri::command]
pub fn shell_devices(state: State<'_, AppState>) -> Vec<DeviceInfo> {
    state.gcs.shell_devices()
}

/// Open `device` (closing any open session); returns the session id that
/// tags its `shell` events. `baud` 0 keeps the port's rate.
#[tauri::command]
pub async fn shell_open(
    app: AppHandle,
    state: State<'_, AppState>,
    slot: State<'_, Arc<ShellSlot>>,
    device: Device,
    baud: u32,
) -> CmdResult<u64> {
    let (gcs, slot) = (state.gcs.clone(), slot.inner().clone());
    tauri::async_runtime::spawn_blocking(move || {
        let sink: shell::ShellSink = Arc::new(move |session, event| {
            let _ = app.emit("shell", Payload { session, event });
        });
        slot.open(&gcs, device, baud, sink).map_err(CmdError::from)
    })
    .await
    .map_err(crate::io_err)?
}

#[tauri::command]
pub fn shell_write(slot: State<'_, Arc<ShellSlot>>, data: Vec<u8>) -> CmdResult<()> {
    slot.write(&data).map_err(CmdError::from)
}

#[tauri::command]
pub async fn shell_close(slot: State<'_, Arc<ShellSlot>>) -> CmdResult<()> {
    let slot = slot.inner().clone();
    tauri::async_runtime::spawn_blocking(move || slot.close())
        .await
        .map_err(crate::io_err)
}
