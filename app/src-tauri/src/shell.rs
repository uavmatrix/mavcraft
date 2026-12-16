//! MAVLink shell (PX4 NSH) and serial passthrough (ArduPilot ports): open,
//! type, close. Output goes to the UI on the `shell` event. The protocol
//! lives in `mavcraft_core::shell`.

use std::sync::{Arc, Mutex};

use mavcraft_core::shell::{self, Device, DeviceInfo, ShellEvent, ShellSlot};
use mavcraft_core::shell_tcp::{BridgeStatus, TcpBridge};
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
/// tags its `shell` events. `baud` 0 keeps the port's rate. Stops the TCP
/// bridge first: the shell and the bridge never run at the same time, so
/// they can't share a port or close each other's passthrough.
#[tauri::command]
pub async fn shell_open(
    app: AppHandle,
    state: State<'_, AppState>,
    slot: State<'_, Arc<ShellSlot>>,
    bridge: State<'_, Arc<BridgeSlot>>,
    device: Device,
    baud: u32,
) -> CmdResult<u64> {
    let (gcs, slot, bridge) = (
        state.gcs.clone(),
        slot.inner().clone(),
        bridge.inner().clone(),
    );
    tauri::async_runtime::spawn_blocking(move || {
        bridge.0.lock().unwrap().take();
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

/// The TCP port onto a passthrough (u-center and the like).
#[derive(Default)]
pub struct BridgeSlot(Mutex<Option<TcpBridge>>);

/// Serve `device` on 127.0.0.1:`port`; closes the Shell page's session first,
/// since one port can't be passed through twice (and `shell_open` stops the
/// bridge, so the two never overlap).
#[tauri::command]
pub async fn shell_tcp_start(
    state: State<'_, AppState>,
    slot: State<'_, Arc<ShellSlot>>,
    bridge: State<'_, Arc<BridgeSlot>>,
    device: Device,
    baud: u32,
    port: u16,
) -> CmdResult<BridgeStatus> {
    let (gcs, slot, bridge) = (
        state.gcs.clone(),
        slot.inner().clone(),
        bridge.inner().clone(),
    );
    tauri::async_runtime::spawn_blocking(move || {
        slot.close();
        let mut b = bridge.0.lock().unwrap();
        b.take();
        let started = TcpBridge::start(gcs, device, baud, port)?;
        let status = started.status();
        *b = Some(started);
        Ok(status)
    })
    .await
    .map_err(crate::io_err)?
}

#[tauri::command]
pub async fn shell_tcp_stop(bridge: State<'_, Arc<BridgeSlot>>) -> CmdResult<()> {
    let bridge = bridge.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        bridge.0.lock().unwrap().take();
    })
    .await
    .map_err(crate::io_err)
}

#[tauri::command]
pub fn shell_tcp_status(bridge: State<'_, Arc<BridgeSlot>>) -> BridgeStatus {
    bridge
        .0
        .lock()
        .unwrap()
        .as_ref()
        .map(|b| b.status())
        .unwrap_or_default()
}
