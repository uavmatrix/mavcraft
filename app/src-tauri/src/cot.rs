//! Cursor-on-Target output for TAK clients: the core's sender, started and
//! stopped from the Connections drawer.

use std::sync::{Arc, Mutex};

use mavcraft_core::cot::{CotConfig, CotOut, CotStatus};
use tauri::State;

use crate::{AppState, CmdResult};

#[derive(Default)]
pub struct CotState(Arc<Mutex<Option<CotOut>>>);

/// Send every vehicle to `target` as CoT, or stop with `target` None. Off
/// the UI thread: stopping waits for the sender and starting resolves the
/// target's host name.
#[tauri::command]
pub async fn cot_set(
    state: State<'_, AppState>,
    cot: State<'_, CotState>,
    target: Option<String>,
    callsign: Option<String>,
    affiliation: Option<String>,
) -> CmdResult<()> {
    let (gcs, slot) = (state.gcs.clone(), cot.0.clone());
    tauri::async_runtime::spawn_blocking(move || -> CmdResult<()> {
        let mut slot = slot.lock().unwrap();
        if let Some(old) = slot.take() {
            old.stop();
        }
        let Some(target) = target.filter(|t| !t.trim().is_empty()) else {
            return Ok(());
        };
        let mut cfg = CotConfig {
            target,
            ..Default::default()
        };
        if let Some(c) = callsign {
            cfg.callsign = c;
        }
        if let Some(a) = affiliation.and_then(|a| a.chars().next()) {
            cfg.affiliation = a;
        }
        *slot = Some(CotOut::start(gcs, cfg)?);
        Ok(())
    })
    .await
    .map_err(crate::io_err)?
}

#[tauri::command]
pub fn cot_status(cot: State<'_, CotState>) -> CotStatus {
    cot.0
        .lock()
        .unwrap()
        .as_ref()
        .map(|c| c.status())
        .unwrap_or_default()
}
