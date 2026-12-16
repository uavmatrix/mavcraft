//! Harmonic notch setup from a log (Setup > Tuning > Notch filter). The
//! spectra and the suggestion come from `mavcraft_core::review::notch`; this
//! keeps the read log so estimates for edited settings are quick.

use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use mavcraft_core::review::notch::{Analysis, FilterSet, NotchError, NotchLog, Spectrum};
use mavcraft_core::review::ReviewLog;
use serde::Serialize;
use tauri::State;

use crate::{io_err, CmdError, CmdResult};

#[derive(Default)]
pub(crate) struct NotchState {
    log: Mutex<Option<Arc<NotchLog>>>,
}

impl From<NotchError> for CmdError {
    fn from(e: NotchError) -> Self {
        let v = serde_json::to_value(&e).unwrap_or_default();
        CmdError {
            code: format!(
                "notch_{}",
                v.get("code").and_then(|c| c.as_str()).unwrap_or("io")
            ),
            detail: None,
        }
    }
}

async fn off_thread<T: Send + 'static>(
    f: impl FnOnce() -> CmdResult<T> + Send + 'static,
) -> CmdResult<T> {
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(io_err)?
}

/// Read a log's gyro samples and analyse them. `imu` picks the IMU (the
/// first with samples when None).
#[tauri::command]
pub async fn notch_open(
    state: State<'_, NotchState>,
    path: String,
    imu: Option<u8>,
) -> CmdResult<Analysis> {
    let (nl, a) = off_thread(move || {
        let log = ReviewLog::open(&PathBuf::from(path))?;
        let nl = NotchLog::new(&log, imu)?;
        let a = nl.analyze();
        Ok((nl, a))
    })
    .await?;
    *state.log.lock().map_err(io_err)? = Some(Arc::new(nl));
    Ok(a)
}

#[derive(Serialize)]
pub struct Estimate {
    spectrum: Spectrum,
    rms: f64,
}

/// The noise after `set`, estimated from the log's pre-filter samples.
#[tauri::command]
pub async fn notch_estimate(state: State<'_, NotchState>, set: FilterSet) -> CmdResult<Estimate> {
    let nl = state
        .log
        .lock()
        .map_err(io_err)?
        .clone()
        .ok_or_else(|| CmdError {
            code: "notch_none".into(),
            detail: None,
        })?;
    off_thread(move || {
        let spectrum = nl.estimate(&set);
        Ok(Estimate {
            rms: nl.rms(&spectrum),
            spectrum,
        })
    })
    .await
}

#[tauri::command]
pub fn notch_close(state: State<'_, NotchState>) -> CmdResult<()> {
    *state.log.lock().map_err(io_err)? = None;
    Ok(())
}
