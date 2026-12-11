//! Native file dialogs. Desktop uses rfd. Android has no rfd backend, so
//! there every picker answers "nothing picked" for now; the mobile app hides
//! the actions that need one.

#[cfg(desktop)]
pub use rfd::AsyncFileDialog;

#[cfg(mobile)]
pub use mobile::AsyncFileDialog;

#[cfg(mobile)]
mod mobile {
    use std::path::{Path, PathBuf};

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
            None
        }
        pub async fn pick_files(self) -> Option<Vec<FileHandle>> {
            None
        }
        pub async fn pick_folder(self) -> Option<FileHandle> {
            None
        }
        pub async fn save_file(self) -> Option<FileHandle> {
            None
        }
    }
}
