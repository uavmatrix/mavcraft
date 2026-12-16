//! The flight logbook: where its file lives, reading and changing it, and
//! saving exports (CSV, PDF) the UI makes.

use mavcraft_core::gcs::LogbookView;
use mavcraft_core::logbook::Op;
use mavcraft_core::Gcs;
use tauri::{AppHandle, Manager, State};

use crate::{blocking, io_err, AppState, CmdResult};

/// The logbook file: `Documents/<Product>/Logbook/logbook.json`, beside the
/// Logs folder, where it is easy to find and back up. Called once at startup.
pub fn init(app: &AppHandle, gcs: &Gcs) {
    let path = app
        .path()
        .document_dir()
        .or_else(|_| app.path().home_dir())
        .map(|d| {
            d.join(&app.package_info().name)
                .join("Logbook")
                .join("logbook.json")
        });
    match path {
        Ok(p) => gcs.open_logbook(p),
        Err(e) => log::warn!("logbook: no documents folder: {e}"),
    }
}

#[tauri::command]
pub fn logbook_get(state: State<'_, AppState>) -> LogbookView {
    state.gcs.logbook()
}

#[tauri::command]
pub async fn logbook_apply(state: State<'_, AppState>, op: Op) -> CmdResult<()> {
    blocking(&state.gcs, move |g| g.logbook_apply(op)).await
}

/// Save an export through a save dialog. `pdf`: `text` holds one byte per
/// character (the UI writes PDF as Latin-1 text); otherwise it is UTF-8.
/// Returns the file written, or None when cancelled.
#[tauri::command]
pub async fn logbook_export(name: String, pdf: bool, text: String) -> CmdResult<Option<String>> {
    let bytes: Vec<u8> = if pdf {
        text.chars()
            .map(|c| u8::try_from(c as u32).map_err(|_| io_err("PDF text outside Latin-1")))
            .collect::<CmdResult<_>>()?
    } else {
        text.into_bytes()
    };
    let (label, ext) = if pdf { ("PDF", "pdf") } else { ("CSV", "csv") };
    let Some(file) = crate::dialog::AsyncFileDialog::new()
        .set_file_name(&name)
        .add_filter(label, &[ext])
        .save_file()
        .await
    else {
        return Ok(None);
    };
    file.write(&bytes).await.map_err(io_err)?;
    Ok(Some(file.path().display().to_string()))
}
