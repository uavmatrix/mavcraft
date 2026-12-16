//! Joystick: exposes mavcraft-joystick to the UI. Status changes and button
//! results go out as `joystick` events; the Joystick page subscribes to live
//! values (about 30 times a second) over a channel. No protocol logic here.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use mavcraft_core::Gcs;
use mavcraft_joystick::{JoyError, Joystick, Live, Profile, Status};
use tauri::ipc::Channel;
use tauri::{AppHandle, Emitter, Manager, State};

use crate::{CmdError, CmdResult};

pub struct JoyState {
    joy: Joystick,
    /// Live subscribers by window label.
    subs: Arc<Mutex<HashMap<String, Channel<Live>>>>,
    /// Windows that have focus (input can stop without it on Windows).
    focused: Mutex<HashSet<String>>,
}

impl From<JoyError> for CmdError {
    fn from(e: JoyError) -> Self {
        let v = serde_json::to_value(&e).unwrap_or_default();
        CmdError {
            code: v
                .get("code")
                .and_then(|c| c.as_str())
                .unwrap_or("io")
                .to_string(),
            detail: v.get("detail").map(|d| match d {
                serde_json::Value::String(s) => s.clone(),
                other => other.to_string(),
            }),
        }
    }
}

pub fn setup(app: &AppHandle, gcs: Gcs) {
    let path = app
        .path()
        .app_config_dir()
        .ok()
        .map(|d| d.join("joystick.json"));
    let emitter = app.clone();
    let joy = Joystick::start(
        gcs,
        path,
        Arc::new(move |e| {
            let _ = emitter.emit("joystick", e);
        }),
    );
    let subs: Arc<Mutex<HashMap<String, Channel<Live>>>> = Default::default();
    {
        let (joy, subs) = (joy.clone(), subs.clone());
        std::thread::Builder::new()
            .name("joystick-pump".into())
            .spawn(move || loop {
                std::thread::sleep(Duration::from_millis(33));
                let subs = subs.lock().unwrap();
                if subs.is_empty() {
                    continue;
                }
                let live = joy.live();
                for c in subs.values() {
                    let _ = c.send(live.clone());
                }
            })
            .expect("joystick pump");
    }
    app.manage(JoyState {
        joy,
        subs,
        focused: Mutex::new(HashSet::from(["main".to_string()])),
    });
}

/// Track focus across all windows of the app.
pub fn on_focus(app: &AppHandle, label: &str, focused: bool) {
    if let Some(s) = app.try_state::<JoyState>() {
        let mut f = s.focused.lock().unwrap();
        if focused {
            f.insert(label.to_string());
        } else {
            f.remove(label);
        }
        s.joy.set_focused(!f.is_empty());
    }
}

pub fn on_window_closed(app: &AppHandle, label: &str) {
    if let Some(s) = app.try_state::<JoyState>() {
        s.subs.lock().unwrap().remove(label);
    }
    on_focus(app, label, false);
}

/// Hand control back before the app quits.
pub fn shutdown(app: &AppHandle) {
    if let Some(s) = app.try_state::<JoyState>() {
        s.joy.shutdown();
    }
}

#[tauri::command]
pub fn joy_subscribe(window: tauri::Window, state: State<'_, JoyState>, channel: Channel<Live>) {
    state
        .subs
        .lock()
        .unwrap()
        .insert(window.label().to_string(), channel);
}

#[tauri::command]
pub fn joy_unsubscribe(window: tauri::Window, state: State<'_, JoyState>) {
    state.subs.lock().unwrap().remove(window.label());
}

#[tauri::command]
pub fn joy_status(state: State<'_, JoyState>) -> Status {
    state.joy.status()
}

#[tauri::command]
pub fn joy_profile(state: State<'_, JoyState>, key: String) -> Profile {
    state.joy.profile(&key)
}

#[tauri::command]
pub fn joy_set_profile(state: State<'_, JoyState>, key: String, profile: Profile) {
    state.joy.set_profile(&key, profile)
}

#[tauri::command]
pub fn joy_delete_profile(state: State<'_, JoyState>, key: String) {
    state.joy.delete_profile(&key)
}

#[tauri::command]
pub fn joy_select(state: State<'_, JoyState>, key: Option<String>) {
    state.joy.select(key)
}

/// Start sending; `armed_ok` confirms taking over an armed vehicle.
#[tauri::command]
pub fn joy_enable(state: State<'_, JoyState>, armed_ok: bool) -> CmdResult<()> {
    Ok(state.joy.enable(armed_ok)?)
}

/// Confirm taking over armed vehicle `sysid`, which the joystick moved to and
/// waits for (refused if it now waits for another vehicle).
#[tauri::command]
pub fn joy_take_over(state: State<'_, JoyState>, sysid: u8) -> CmdResult<()> {
    Ok(state.joy.take_over(sysid)?)
}

#[tauri::command]
pub fn joy_disable(state: State<'_, JoyState>) {
    state.joy.disable()
}

/// Feed the on-screen sticks (left x, left y, right x, right y); `null` hides them.
#[tauri::command]
pub fn joy_virtual(state: State<'_, JoyState>, sticks: Option<[f32; 4]>) {
    state.joy.set_virtual(sticks)
}

/// Take control with the on-screen sticks.
#[tauri::command]
pub fn joy_virtual_enable(state: State<'_, JoyState>, armed_ok: bool) -> CmdResult<()> {
    Ok(state
        .joy
        .enable_device(mavcraft_joystick::VIRTUAL_KEY, armed_ok)?)
}
