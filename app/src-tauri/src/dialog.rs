//! Native file dialogs. Desktop uses rfd. Android has no rfd backend, so
//! there every picker answers "nothing picked" for now and emits
//! `dialog-unsupported`, which the UI shows as a toast (opening and saving
//! files is not in the phone app yet), so a tap never silently does nothing.

/// Where the mobile stub reports a picker it can't show.
#[cfg(mobile)]
static APP: std::sync::OnceLock<tauri::AppHandle> = std::sync::OnceLock::new();

/// Called once at startup.
#[allow(unused_variables)]
pub fn init(app: &tauri::AppHandle) {
    #[cfg(mobile)]
    let _ = APP.set(app.clone());
}

#[cfg(desktop)]
pub use rfd::AsyncFileDialog;

#[cfg(mobile)]
pub use mobile::AsyncFileDialog;

#[cfg(mobile)]
mod mobile {
    use std::path::{Path, PathBuf};
    use tauri::Emitter;

    fn unsupported() {
        if let Some(app) = super::APP.get() {
            let _ = app.emit("dialog-unsupported", ());
        }
    }

    pub struct FileHandle(PathBuf);

    impl FileHandle {
        pub fn path(&self) -> &Path {
            &self.0
        }
        pub fn file_name(&self) -> String {
            self.0
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_default()
        }
        pub async fn write(&self, data: &[u8]) -> std::io::Result<()> {
            std::fs::write(&self.0, data)
        }
        pub async fn read(&self) -> Vec<u8> {
            std::fs::read(&self.0).unwrap_or_default()
        }
    }

    #[derive(Default)]
    pub struct AsyncFileDialog;

    impl AsyncFileDialog {
        pub fn new() -> Self {
            Self
        }
        pub fn add_filter(self, _name: impl Into<String>, _ext: &[impl ToString]) -> Self {
            self
        }
        pub fn set_file_name(self, _name: impl Into<String>) -> Self {
            self
        }
        pub fn set_directory<P: AsRef<Path>>(self, _dir: P) -> Self {
            self
        }
        pub async fn pick_file(self) -> Option<FileHandle> {
            unsupported();
            None
        }
        pub async fn pick_files(self) -> Option<Vec<FileHandle>> {
            unsupported();
            None
        }
        pub async fn pick_folder(self) -> Option<FileHandle> {
            unsupported();
            None
        }
        pub async fn save_file(self) -> Option<FileHandle> {
            unsupported();
            None
        }
    }
}
