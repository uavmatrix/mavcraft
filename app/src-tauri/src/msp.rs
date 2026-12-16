//! Setup of iNav and Betaflight boards (MSP): thin wrappers over the core.

use mavcraft_core::msp::calibration::{Calibration, Sensor};
use mavcraft_core::msp::firmware::MspBoard;
use mavcraft_core::msp::mixer::{MixerChange, MixerSetup};
use mavcraft_core::msp::motors::Motors;
use mavcraft_core::msp::osd::{OsdChange, OsdSetup};
use mavcraft_core::msp::ports::InavPort;
use mavcraft_core::msp::servos::{ServoChange, Servos};
use mavcraft_core::msp::settings::{MspSetting, RxChange, RxSetup};
use mavcraft_core::msp::setup::{ModeRange, ModeSetup};
use mavcraft_core::msp::tuning::{Profiles, Tuning};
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

/// Settings by name, as the board's CLI names them.
#[tauri::command]
pub async fn msp_settings(
    state: State<'_, AppState>,
    expect: Option<u8>,
    names: Vec<String>,
) -> CmdResult<Vec<MspSetting>> {
    blocking_for(&state.gcs, expect, move |g| g.msp_settings(names)).await
}

/// Set settings, save and read `names` back, on one board.
#[tauri::command]
pub async fn msp_apply_settings(
    state: State<'_, AppState>,
    expect: Option<u8>,
    changes: Vec<(String, String)>,
    names: Vec<String>,
) -> CmdResult<Vec<MspSetting>> {
    blocking_for(&state.gcs, expect, move |g| {
        g.msp_apply_settings(changes, names)
    })
    .await
}

/// The receiver page: settings, channel map and (Betaflight) receiver type.
#[tauri::command]
pub async fn msp_receiver(
    state: State<'_, AppState>,
    expect: Option<u8>,
    names: Vec<String>,
) -> CmdResult<RxSetup> {
    blocking_for(&state.gcs, expect, move |g| g.msp_receiver(names)).await
}

/// Write receiver changes, save and read the page back, on one board.
#[tauri::command]
pub async fn msp_apply_receiver(
    state: State<'_, AppState>,
    expect: Option<u8>,
    change: RxChange,
    names: Vec<String>,
) -> CmdResult<RxSetup> {
    blocking_for(&state.gcs, expect, move |g| {
        g.msp_apply_receiver(change, names)
    })
    .await
}

/// The active PID/rate profiles and the settings named, in them.
#[tauri::command]
pub async fn msp_tuning(
    state: State<'_, AppState>,
    expect: Option<u8>,
    names: Vec<String>,
) -> CmdResult<Tuning> {
    blocking_for(&state.gcs, expect, move |g| g.msp_tuning(names)).await
}

/// Switch the active profile (`rate`: Betaflight's rate profile), save it
/// and read the page back.
#[tauri::command]
pub async fn msp_select_profile(
    state: State<'_, AppState>,
    expect: Option<u8>,
    rate: bool,
    index: u8,
    names: Vec<String>,
) -> CmdResult<Tuning> {
    blocking_for(&state.gcs, expect, move |g| {
        g.msp_select_profile(rate, index, names)
    })
    .await
}

/// Write tuning settings into the profiles the page showed, save and read
/// back, on one board.
#[tauri::command]
pub async fn msp_apply_tuning(
    state: State<'_, AppState>,
    expect: Option<u8>,
    changes: Vec<(String, String)>,
    names: Vec<String>,
    profiles: Profiles,
) -> CmdResult<Tuning> {
    blocking_for(&state.gcs, expect, move |g| {
        g.msp_apply_tuning(changes, names, profiles)
    })
    .await
}

/// The board's motor outputs now.
#[tauri::command]
pub async fn msp_motors(state: State<'_, AppState>, expect: Option<u8>) -> CmdResult<Motors> {
    blocking_for(&state.gcs, expect, |g| g.msp_motors()).await
}

/// Spin motors for a test (percent of the way from stop to full, per
/// motor). Lasts about a second unless sent again.
#[tauri::command]
pub async fn msp_motor_test(
    state: State<'_, AppState>,
    expect: Option<u8>,
    stop: Vec<u16>,
    percent: Vec<f32>,
) -> CmdResult<()> {
    blocking_for(&state.gcs, expect, move |g| g.msp_motor_test(stop, percent)).await
}

/// Stop a motor test and check the outputs went back to stop.
#[tauri::command]
pub async fn msp_motor_stop(
    state: State<'_, AppState>,
    expect: Option<u8>,
    stop: Vec<u16>,
) -> CmdResult<Motors> {
    blocking_for(&state.gcs, expect, move |g| g.msp_motor_stop(stop)).await
}

/// The Frame page: the settings named and the mixer.
#[tauri::command]
pub async fn msp_mixer(
    state: State<'_, AppState>,
    expect: Option<u8>,
    names: Vec<String>,
) -> CmdResult<MixerSetup> {
    blocking_for(&state.gcs, expect, move |g| g.msp_mixer(names)).await
}

/// Write Frame changes, save and read back (takes effect after a restart).
#[tauri::command]
pub async fn msp_apply_mixer(
    state: State<'_, AppState>,
    expect: Option<u8>,
    change: MixerChange,
    names: Vec<String>,
) -> CmdResult<MixerSetup> {
    blocking_for(&state.gcs, expect, move |g| {
        g.msp_apply_mixer(change, names)
    })
    .await
}

/// The Servos page (INAV): servo settings and servo mixer rules.
#[tauri::command]
pub async fn msp_servos(state: State<'_, AppState>, expect: Option<u8>) -> CmdResult<Servos> {
    blocking_for(&state.gcs, expect, |g| g.msp_servos()).await
}

/// The servo outputs now.
#[tauri::command]
pub async fn msp_servo_outputs(
    state: State<'_, AppState>,
    expect: Option<u8>,
) -> CmdResult<Vec<i16>> {
    blocking_for(&state.gcs, expect, |g| g.msp_servo_outputs()).await
}

/// Write servo settings and rules, save and read back.
#[tauri::command]
pub async fn msp_apply_servos(
    state: State<'_, AppState>,
    expect: Option<u8>,
    change: ServoChange,
) -> CmdResult<Servos> {
    blocking_for(&state.gcs, expect, move |g| g.msp_apply_servos(change)).await
}

/// The OSD page (INAV): one layout's item positions and the settings named.
#[tauri::command]
pub async fn msp_osd(
    state: State<'_, AppState>,
    expect: Option<u8>,
    layout: u8,
    names: Vec<String>,
) -> CmdResult<OsdSetup> {
    blocking_for(&state.gcs, expect, move |g| g.msp_osd(layout, names)).await
}

/// Move, show or hide OSD items in one layout, save and read back.
#[tauri::command]
pub async fn msp_apply_osd(
    state: State<'_, AppState>,
    expect: Option<u8>,
    change: OsdChange,
    names: Vec<String>,
) -> CmdResult<OsdSetup> {
    blocking_for(&state.gcs, expect, move |g| g.msp_apply_osd(change, names)).await
}

/// The Accelerometer and Compass pages: sensors, results, whether a calibration runs.
#[tauri::command]
pub async fn msp_calibration(
    state: State<'_, AppState>,
    expect: Option<u8>,
) -> CmdResult<Calibration> {
    blocking_for(&state.gcs, expect, move |g| g.msp_calibration()).await
}

/// Take an accelerometer reading or start the compass calibration.
#[tauri::command]
pub async fn msp_calibrate(
    state: State<'_, AppState>,
    expect: Option<u8>,
    sensor: Sensor,
) -> CmdResult<Calibration> {
    blocking_for(&state.gcs, expect, move |g| g.msp_calibrate(sensor)).await
}

/// What the INAV or Betaflight board runs: firmware, version, build target.
#[tauri::command]
pub async fn msp_board_info(state: State<'_, AppState>, expect: Option<u8>) -> CmdResult<MspBoard> {
    blocking_for(&state.gcs, expect, move |g| g.msp_board_info()).await
}

/// Restart the board into its ROM bootloader (DFU mode) for new firmware.
#[tauri::command]
pub async fn msp_reboot_dfu(state: State<'_, AppState>, expect: Option<u8>) -> CmdResult<()> {
    blocking_for(&state.gcs, expect, move |g| g.msp_reboot_dfu()).await
}
