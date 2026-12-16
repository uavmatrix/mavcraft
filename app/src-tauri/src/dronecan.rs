//! DroneCAN setup: thin commands over the core's CAN forwarding session
//! (`mavcraft_core::gcs::dronecan`).

use mavcraft_core::dronecan::codec::{NodeParam, Value};
use mavcraft_core::gcs::CanState;
use tauri::State;

use crate::{blocking, blocking_for, AppState, CmdResult};

/// Start watching `buses` (0-based CAN interfaces) on the active vehicle.
#[tauri::command]
pub async fn can_open(state: State<'_, AppState>, buses: Vec<u8>) -> CmdResult<()> {
    blocking(&state.gcs, move |g| g.can_open(buses)).await
}

/// Stop forwarding (joins the session's thread).
#[tauri::command]
pub async fn can_close(state: State<'_, AppState>) -> CmdResult<()> {
    blocking(&state.gcs, |g| {
        g.can_close();
        Ok(())
    })
    .await
}

#[tauri::command]
pub fn can_state(state: State<'_, AppState>, since: u64) -> CanState {
    state.gcs.can_state(since)
}

#[tauri::command]
pub fn can_capture(state: State<'_, AppState>, on: bool) {
    state.gcs.can_capture(on)
}

#[tauri::command]
pub fn can_focus(state: State<'_, AppState>, bus: Option<u8>) {
    state.gcs.can_focus(bus)
}

#[tauri::command]
pub async fn can_params(
    state: State<'_, AppState>,
    bus: u8,
    node: u8,
) -> CmdResult<Vec<NodeParam>> {
    blocking(&state.gcs, move |g| g.can_params(bus, node)).await
}

#[tauri::command]
pub async fn can_set_param(
    state: State<'_, AppState>,
    expect: Option<u8>,
    bus: u8,
    node: u8,
    name: String,
    value: Value,
) -> CmdResult<NodeParam> {
    blocking_for(&state.gcs, expect, move |g| {
        g.can_set_param(bus, node, &name, value)
    })
    .await
}

/// Save the node's parameters to its flash, or (`erase`) reset them to defaults.
#[tauri::command]
pub async fn can_save_params(
    state: State<'_, AppState>,
    expect: Option<u8>,
    bus: u8,
    node: u8,
    erase: bool,
) -> CmdResult<()> {
    blocking_for(&state.gcs, expect, move |g| {
        g.can_save_params(bus, node, erase)
    })
    .await
}

#[tauri::command]
pub async fn can_restart(
    state: State<'_, AppState>,
    expect: Option<u8>,
    bus: u8,
    node: u8,
) -> CmdResult<()> {
    blocking_for(&state.gcs, expect, move |g| g.can_restart(bus, node)).await
}

/// Pick a node firmware image: (path, file name, size), or None when cancelled.
#[tauri::command]
pub async fn can_firmware_pick() -> CmdResult<Option<(String, String, u64)>> {
    let Some(file) = crate::dialog::AsyncFileDialog::new()
        .add_filter("Node firmware", &["bin"])
        .pick_file()
        .await
    else {
        return Ok(None);
    };
    let path = file.path().to_path_buf();
    let size = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
    Ok(Some((path.display().to_string(), file.file_name(), size)))
}

#[tauri::command]
pub async fn can_firmware(
    state: State<'_, AppState>,
    bus: u8,
    node: u8,
    path: String,
    expect: Option<u8>,
) -> CmdResult<()> {
    blocking_for(&state.gcs, expect, move |g| {
        g.can_firmware(bus, node, &path)
    })
    .await
}

#[tauri::command]
pub fn can_firmware_cancel(state: State<'_, AppState>) {
    state.gcs.can_firmware_cancel()
}
