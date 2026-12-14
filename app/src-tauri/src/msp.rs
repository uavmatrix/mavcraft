//! Setup of iNav and Betaflight boards (MSP): thin wrappers over the core.

use mavcraft_core::msp::ports::{BfSetting, InavPort};
use mavcraft_core::msp::setup::{ModeRange, ModeSetup};
use tauri::State;

use crate::{blocking_for, AppState, CmdResult};

/// The board's flight modes and mode activation ranges.
#[tauri::command]
pub async fn msp_modes(state: State<'_, AppState>, expect: Option<u8>) -> CmdResult<ModeSetup> {
    blocking_for(&state.gcs, expect, |g| g.msp_modes()).await
}

/// Write one mode activation range (not saved until `msp_save`).
#[tauri::command]
pub async fn msp_set_mode_range(
    state: State<'_, AppState>,
    expect: Option<u8>,
    slot: u8,
    range: ModeRange,
) -> CmdResult<()> {
    blocking_for(&state.gcs, expect, move |g| {
        g.msp_set_mode_range(slot, range)
    })
    .await
}

/// Save the board's settings to its flash.
#[tauri::command]
pub async fn msp_save(state: State<'_, AppState>, expect: Option<u8>) -> CmdResult<()> {
    blocking_for(&state.gcs, expect, |g| g.msp_save()).await
}

/// iNav: every serial port with its functions and bauds.
#[tauri::command]
pub async fn msp_inav_ports(
    state: State<'_, AppState>,
    expect: Option<u8>,
) -> CmdResult<Vec<InavPort>> {
    blocking_for(&state.gcs, expect, |g| g.msp_inav_ports()).await
}

/// iNav: write serial ports, save and read them back, on one board.
#[tauri::command]
pub async fn msp_apply_inav_ports(
    state: State<'_, AppState>,
    expect: Option<u8>,
    ports: Vec<InavPort>,
) -> CmdResult<Vec<InavPort>> {
    blocking_for(&state.gcs, expect, move |g| g.msp_apply_inav_ports(ports)).await
}

/// Betaflight: settings by name.
#[tauri::command]
pub async fn msp_bf_settings(
    state: State<'_, AppState>,
    expect: Option<u8>,
    names: Vec<String>,
) -> CmdResult<Vec<BfSetting>> {
    blocking_for(&state.gcs, expect, move |g| g.msp_bf_settings(names)).await
}

/// Betaflight: set settings, save and read `names` back, on one board.
#[tauri::command]
pub async fn msp_apply_bf_settings(
    state: State<'_, AppState>,
    expect: Option<u8>,
    changes: Vec<(String, String)>,
    names: Vec<String>,
) -> CmdResult<Vec<BfSetting>> {
    blocking_for(&state.gcs, expect, move |g| {
        g.msp_apply_bf_settings(changes, names)
    })
    .await
}
