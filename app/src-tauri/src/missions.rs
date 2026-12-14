//! The mission library: saved missions per site as `.plan` files under
//! `Documents/<Product>/Missions` (core: `mavcraft_core::mission_library`).

use std::path::PathBuf;

use mavcraft_core::mission::{self, MissionItem};
use mavcraft_core::mission_library::{self as library, Entry, Error};
use mavcraft_core::plan_file::{self, PlanFence, PlanVehicle, RallyPoint};
use tauri::{AppHandle, Manager};

use crate::{CmdError, CmdResult, Opened};

fn root(app: &AppHandle) -> CmdResult<PathBuf> {
    app.path()
        .document_dir()
        .or_else(|_| app.path().home_dir())
        .map(|d| d.join(&app.package_info().name).join("Missions"))
        .map_err(crate::io_err)
}

fn err(e: Error) -> CmdError {
    let (code, detail) = match e {
        Error::EmptyName => ("mission_name", None),
        Error::Exists(n) => ("mission_exists", Some(n)),
        Error::Outside(p) => ("mission_outside", Some(p)),
        Error::BadFile(d) => ("bad_file", Some(d)),
        Error::Io(d) => ("io", Some(d)),
    };
    CmdError {
        code: code.into(),
        detail,
    }
}

#[derive(serde::Serialize)]
pub struct Library {
    root: String,
    missions: Vec<Entry>,
    /// Site folders, empty ones too.
    sites: Vec<String>,
}

#[tauri::command]
pub async fn missions_list(app: AppHandle) -> CmdResult<Library> {
    let root = root(&app)?;
    tauri::async_runtime::spawn_blocking(move || Library {
        missions: library::list(&root),
        sites: library::sites(&root),
        root: root.display().to_string(),
    })
    .await
    .map_err(crate::io_err)
}

/// Save the planner's mission (home in slot 0) with its fence and rally points
/// as `<site>/<name>.plan`. Returns the file written.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub fn missions_save(
    app: AppHandle,
    site: String,
    name: String,
    items: Vec<MissionItem>,
    fence: Option<PlanFence>,
    rally: Option<Vec<RallyPoint>>,
    vehicle: Option<PlanVehicle>,
    overwrite: bool,
) -> CmdResult<String> {
    let mut items = items;
    mission::renumber(&mut items);
    let text = plan_file::to_plan_file(
        &items,
        &fence.unwrap_or_default(),
        &rally.unwrap_or_default(),
        vehicle.unwrap_or_default(),
    );
    library::save(&root(&app)?, &site, &name, &text, overwrite)
        .map(|p| p.display().to_string())
        .map_err(err)
}

#[tauri::command]
pub fn missions_open(app: AppHandle, path: String) -> CmdResult<Opened> {
    let file = library::read(&root(&app)?, &path).map_err(err)?;
    let name = std::path::Path::new(&path)
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    Ok(Opened::Mission { name, file })
}

/// Rename a mission or move it to another site. Returns its new path.
#[tauri::command]
pub fn missions_move(
    app: AppHandle,
    path: String,
    site: String,
    name: String,
) -> CmdResult<String> {
    library::move_to(&root(&app)?, &path, &site, &name)
        .map(|p| p.display().to_string())
        .map_err(err)
}

#[tauri::command]
pub fn missions_delete(app: AppHandle, path: String) -> CmdResult<()> {
    library::delete(&root(&app)?, &path).map_err(err)
}
