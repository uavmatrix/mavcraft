//! Ground station position, follow-me and antenna trackers. Thin wrappers
//! over mavcraft-core.

use mavcraft_core::follow::{self, Settings};
use mavcraft_core::formation;
use mavcraft_core::ground::{self, DevicePosition, Source};
use mavcraft_core::tracker::TrackerView;
use serde::Serialize;
use tauri::State;

use crate::{blocking, AppState, CmdResult};

/// Everything the follow and tracker UI shows, in one call.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Overview {
    ground: ground::Status,
    follow: follow::Status,
    trackers: Vec<TrackerView>,
}

#[tauri::command]
pub fn follow_overview(state: State<'_, AppState>) -> Overview {
    Overview {
        ground: state.gcs.ground_status(),
        follow: state.gcs.follow_status(),
        trackers: state.gcs.trackers(),
    }
}

/// Start reading the ground station's position, or stop with `null`.
#[tauri::command]
pub async fn ground_source(state: State<'_, AppState>, source: Option<Source>) -> CmdResult<()> {
    // Stopping joins the reader thread: not on the UI's thread.
    blocking(&state.gcs, move |g| {
        g.ground_source(source);
        Ok(())
    })
    .await
}

/// A position from the computer's location service.
#[tauri::command]
pub fn ground_push(state: State<'_, AppState>, position: DevicePosition) {
    state.gcs.ground_push(position);
}

#[tauri::command]
pub async fn follow_start(
    state: State<'_, AppState>,
    sysid: u8,
    settings: Settings,
) -> CmdResult<()> {
    blocking(&state.gcs, move |g| g.follow_start(sysid, settings)).await
}

#[tauri::command]
pub async fn follow_stop(state: State<'_, AppState>) -> CmdResult<()> {
    blocking(&state.gcs, |g| {
        g.follow_stop();
        Ok(())
    })
    .await
}

#[tauri::command]
pub fn follow_settings(state: State<'_, AppState>, settings: Settings) {
    state.gcs.follow_settings(settings);
}

#[tauri::command]
pub fn tracker_set_target(
    state: State<'_, AppState>,
    sysid: u8,
    target: Option<u8>,
) -> CmdResult<()> {
    Ok(state.gcs.tracker_set_target(sysid, target)?)
}

#[tauri::command]
pub async fn tracker_mode(state: State<'_, AppState>, sysid: u8, mode: String) -> CmdResult<()> {
    blocking(&state.gcs, move |g| g.tracker_mode(sysid, &mode)).await
}

#[tauri::command]
pub async fn tracker_restart(state: State<'_, AppState>, sysid: u8) -> CmdResult<()> {
    blocking(&state.gcs, move |g| g.tracker_restart(sysid)).await
}

#[tauri::command]
pub async fn tracker_set_position(
    state: State<'_, AppState>,
    sysid: u8,
    lat: f64,
    lon: f64,
    alt: f32,
) -> CmdResult<()> {
    blocking(&state.gcs, move |g| {
        g.tracker_set_position(sysid, lat, lon, alt)
    })
    .await
}

#[tauri::command]
pub async fn tracker_read_params(
    state: State<'_, AppState>,
    sysid: u8,
    names: Vec<String>,
) -> CmdResult<std::collections::BTreeMap<String, f32>> {
    blocking(&state.gcs, move |g| g.tracker_read_params(sysid, &names)).await
}

#[tauri::command]
pub async fn tracker_set_param(
    state: State<'_, AppState>,
    sysid: u8,
    name: String,
    value: f32,
) -> CmdResult<f32> {
    blocking(&state.gcs, move |g| {
        g.tracker_set_param(sysid, &name, value)
    })
    .await
}

#[tauri::command]
pub async fn tracker_test_servo(
    state: State<'_, AppState>,
    sysid: u8,
    axis: String,
    pwm: u16,
) -> CmdResult<()> {
    blocking(&state.gcs, move |g| g.tracker_test_servo(sysid, &axis, pwm)).await
}

// ------------------------------------------------------------ formation flight

/// Every formation (running, or stopped and not yet dismissed).
#[tauri::command]
pub fn formation_list(state: State<'_, AppState>) -> Vec<formation::Status> {
    state.gcs.formations()
}

#[tauri::command]
pub async fn formation_start(
    state: State<'_, AppState>,
    leader: u8,
    wingmen: Vec<u8>,
    settings: formation::Settings,
) -> CmdResult<formation::Status> {
    blocking(&state.gcs, move |g| {
        g.formation_start(leader, wingmen, settings)
    })
    .await
}

#[tauri::command]
pub async fn formation_stop(state: State<'_, AppState>, leader: Option<u8>) -> CmdResult<()> {
    blocking(&state.gcs, move |g| {
        match leader {
            Some(l) => g.formation_stop(l),
            None => g.formation_stop_all(),
        }
        Ok(())
    })
    .await
}

#[tauri::command]
pub fn formation_settings(state: State<'_, AppState>, leader: u8, settings: formation::Settings) {
    state.gcs.formation_settings(leader, settings);
}

#[tauri::command]
pub fn formation_remove(state: State<'_, AppState>, leader: u8, sysid: u8) {
    state.gcs.formation_remove(leader, sysid);
}

#[tauri::command]
pub fn formation_dismiss(state: State<'_, AppState>, leader: u8) {
    state.gcs.formation_dismiss(leader);
}
