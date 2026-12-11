//! Files opened with the app: double-clicked in Explorer/Finder/a file manager,
//! or picked in "Open with". Logs (.tlog, .bin, .ulg) open in Log review,
//! missions (.plan, .waypoints) in Plan.
//!
//! They arrive three ways: on the command line at start, from a second launch
//! while the app runs (the single-instance plugin forwards its argv), and on
//! macOS as an `Opened` run event. Each goes into a queue and the main window
//! is told; the UI drains the queue with `opened_files_take` once it is ready,
//! so a file opened before the UI has loaded is not lost.

use std::path::{Path, PathBuf};
use std::sync::Mutex;

use tauri::{AppHandle, Emitter, Manager};

/// Extensions the app opens (lower case, no dot).
pub const EXTENSIONS: &[&str] = &["tlog", "bin", "ulg", "plan", "waypoints"];

/// Files waiting for the UI.
#[derive(Default)]
pub struct OpenedFiles(Mutex<Vec<String>>);

/// The files among command line arguments: existing paths with one of
/// [`EXTENSIONS`], resolved against `cwd`. Options (`--demo`, `--connect url`)
/// and the program path are left out.
pub fn files_in_args<I, S>(args: I, cwd: &Path) -> Vec<String>
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    args.into_iter()
        .skip(1)
        .filter_map(|a| {
            let a = a.as_ref();
            if a.starts_with('-') {
                return None;
            }
            let p = PathBuf::from(a);
            let ext = p.extension()?.to_str()?.to_ascii_lowercase();
            if !EXTENSIONS.contains(&ext.as_str()) {
                return None;
            }
            let p = if p.is_absolute() { p } else { cwd.join(p) };
            p.is_file().then(|| p.to_string_lossy().into_owned())
        })
        .collect()
}

/// Queue files for the UI and tell the main window. Brings the window to the front.
pub fn open(app: &AppHandle, files: Vec<String>) {
    if files.is_empty() {
        return;
    }
    log::info!("opening {} file(s) from the system", files.len());
    if let Some(state) = app.try_state::<OpenedFiles>() {
        state.0.lock().unwrap().extend(files);
    }
    #[cfg(desktop)]
    if let Some(main) = app.get_webview_window("main") {
        let _ = main.unminimize();
        let _ = main.set_focus();
    }
    let _ = app.emit_to("main", "opened-files", ());
}

/// The files opened since the last call, oldest first.
#[tauri::command]
pub fn opened_files_take(state: tauri::State<'_, OpenedFiles>) -> Vec<String> {
    std::mem::take(&mut *state.0.lock().unwrap())
}

/// Windows: open Settings › Default apps on this app's page, where the user
/// picks it for .tlog and the rest. Windows doesn't let an app make itself the
/// default; the user has to choose. Elsewhere: false (the UI shows how instead).
#[tauri::command]
pub fn open_default_apps_settings(app: AppHandle) -> Result<bool, String> {
    #[cfg(target_os = "windows")]
    {
        // The installer registers the product name under RegisteredApplications.
        let name = urlencode(&app.package_info().name);
        let page = format!("ms-settings:defaultapps?registeredAppUser={name}");
        std::process::Command::new("explorer")
            .arg(page)
            .spawn()
            .map_err(|e| e.to_string())?;
        Ok(true)
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = app;
        Ok(false)
    }
}

#[cfg(target_os = "windows")]
fn urlencode(s: &str) -> String {
    s.bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' => (b as char).to_string(),
            _ => format!("%{b:02X}"),
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn picks_files_with_known_extensions() {
        let dir = std::env::temp_dir().join(format!("mavcraft-open-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        for f in ["a.tlog", "B.BIN", "c.ulg", "m.plan", "w.waypoints", "x.txt"] {
            std::fs::write(dir.join(f), b"").unwrap();
        }
        let abs = dir.join("a.tlog").to_string_lossy().into_owned();
        let args = [
            "mavcraft",
            "--connect",
            "udp:0.0.0.0:14550",
            abs.as_str(),
            "B.BIN",
            "c.ulg",
            "m.plan",
            "w.waypoints",
            "x.txt",
            "missing.tlog",
        ];
        let got = files_in_args(args, &dir);
        let names: Vec<_> = got
            .iter()
            .map(|p| {
                Path::new(p)
                    .file_name()
                    .unwrap()
                    .to_string_lossy()
                    .into_owned()
            })
            .collect();
        assert_eq!(names, ["a.tlog", "B.BIN", "c.ulg", "m.plan", "w.waypoints"]);
        assert!(got.iter().all(|p| Path::new(p).is_absolute()));
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn program_path_is_skipped() {
        let dir = std::env::temp_dir();
        assert!(files_in_args(["C:\\x\\mavcraft.log"], &dir).is_empty());
    }
}
