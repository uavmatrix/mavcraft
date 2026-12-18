//! mavcraft-firmware: install ArduPilot and PX4 firmware on flight controllers.
//!
//! - [`image`] reads `.apj` (ArduPilot) and `.px4` (PX4) firmware files.
//! - [`bootloader`] speaks the PX4/ArduPilot USB bootloader protocol (the one
//!   every Pixhawk-family board uses): identify, erase, program, verify, reboot.
//! - [`dfu`] flashes boards in their ROM DFU mode (BOOT held while plugging
//!   in): blank boards, broken bootloaders, boards running Betaflight.
//! - [`flash_image`] reads raw `.hex`/`.bin` images for DFU.
//! - [`manifest`] lists official firmware: the ArduPilot manifest and PX4's
//!   GitHub releases.
//! - [`sitl`] and [`px4_sitl`] start ArduPilot and PX4 simulators.
//!
//! Nothing here touches the UI thread; every call blocks and is meant for a
//! worker thread.

pub mod bootloader;
pub mod dfu;
pub mod flash_image;
pub mod image;
pub mod manifest;
pub mod px4_sitl;
pub mod sitl;

pub use bootloader::{find_bootloader, BoardInfo, Stage};
pub use image::FirmwareImage;

#[derive(Debug, thiserror::Error, serde::Serialize)]
#[serde(tag = "code", content = "detail", rename_all = "snake_case")]
pub enum Error {
    #[error("bad firmware file: {0}")]
    BadImage(String),
    #[error("no board in bootloader mode found")]
    NoBoard,
    #[error("bootloader: {0}")]
    Bootloader(String),
    #[error("firmware is for board {image}, the connected board is {board}")]
    WrongBoard { image: u32, board: u32 },
    #[error("firmware is {image} bytes, the board holds {flash}")]
    TooBig { image: usize, flash: u32 },
    #[error("verify failed: board CRC {board:08x}, expected {expected:08x}")]
    Verify { board: u32, expected: u32 },
    #[error("this board needs external flash, which is not supported yet")]
    ExternalFlash,
    #[error("download failed: {0}")]
    Download(String),
    #[error("cancelled")]
    Cancelled,
    #[error("the vehicle is armed")]
    Armed,
    #[error("DFU: {0}")]
    Dfu(String),
    #[error("more than one board in DFU mode: unplug the others")]
    DfuMany,
    #[error("no board in DFU mode found")]
    NoDfu,
    #[error("the board is in DFU mode but can't be opened: {0}")]
    DfuAccess(String),
    #[error("i/o: {0}")]
    Io(String),
    #[error("{0}")]
    Unsupported(String),
    #[error("simulator: {0}")]
    Sitl(String),
    /// Windows: WSL is missing or can't run the PX4 simulator.
    #[error("WSL: {0}")]
    Wsl(String),
}

impl From<std::io::Error> for Error {
    fn from(e: std::io::Error) -> Self {
        Error::Io(e.to_string())
    }
}
