//! The PX4/ArduPilot USB bootloader protocol (protocol revisions 3 to 5).
//! Every request ends with EOC; every answer ends with INSYNC + OK.

use std::io::{Read, Write};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use serde::Serialize;

use crate::image::FirmwareImage;
use crate::Error;

const INSYNC: u8 = 0x12;
const EOC: u8 = 0x20;
const OK: u8 = 0x10;
const FAILED: u8 = 0x11;
const INVALID: u8 = 0x13;
const BAD_SILICON_REV: u8 = 0x14;

const GET_SYNC: u8 = 0x21;
const GET_DEVICE: u8 = 0x22;
const CHIP_ERASE: u8 = 0x23;
const PROG_MULTI: u8 = 0x27;
const GET_CRC: u8 = 0x29;
const REBOOT: u8 = 0x30;

const INFO_BL_REV: u8 = 1;
const INFO_BOARD_ID: u8 = 2;
const INFO_BOARD_REV: u8 = 3;
const INFO_FLASH_SIZE: u8 = 4;

/// Bytes per PROG_MULTI (must be a multiple of 4).
pub const PROG_MULTI_MAX: usize = 252;
const BL_REV_MIN: u32 = 3;
const BL_REV_MAX: u32 = 5;

/// A byte stream to the bootloader. Reads time out with `TimedOut`/`WouldBlock`.
pub trait Port: Read + Write + Send {
    fn set_timeout(&mut self, t: Duration);
    fn clear_input(&mut self) {}
}

impl Port for Box<dyn serialport::SerialPort> {
    fn set_timeout(&mut self, t: Duration) {
        let _ = serialport::SerialPort::set_timeout(self.as_mut(), t);
    }
    fn clear_input(&mut self) {
        let _ = self.clear(serialport::ClearBuffer::Input);
    }
}

/// The board in bootloader mode.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct BoardInfo {
    pub port: String,
    pub bl_rev: u32,
    pub board_id: u32,
    pub board_rev: u32,
    pub flash_size: u32,
}

/// Flashing progress stages.
#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Stage {
    Erase,
    Program,
    Verify,
    Reboot,
}

pub struct Bootloader<P: Port> {
    port: P,
    pub info: BoardInfo,
}

impl<P: Port> Bootloader<P> {
    /// Sync with the bootloader and read the board's identity.
    pub fn open(mut port: P, name: &str) -> Result<Self, Error> {
        port.set_timeout(Duration::from_millis(250));
        port.clear_input();
        let mut synced = false;
        for _ in 0..3 {
            if sync(&mut port).is_ok() {
                synced = true;
                break;
            }
            port.clear_input();
        }
        if !synced {
            return Err(Error::NoBoard);
        }
        let bl_rev = get_device(&mut port, INFO_BL_REV)?;
        if !(BL_REV_MIN..=BL_REV_MAX).contains(&bl_rev) {
            return Err(Error::Bootloader(format!(
                "unsupported bootloader revision {bl_rev}"
            )));
        }
        let info = BoardInfo {
            port: name.to_string(),
            bl_rev,
            board_id: get_device(&mut port, INFO_BOARD_ID)?,
            board_rev: get_device(&mut port, INFO_BOARD_REV)?,
            flash_size: get_device(&mut port, INFO_FLASH_SIZE)?,
        };
        Ok(Bootloader { port, info })
    }

    /// Keep the bootloader from timing out while the user decides.
    pub fn keepalive(&mut self) -> Result<(), Error> {
        sync(&mut self.port)
    }

    /// Erase, program, verify and reboot. `progress(stage, done, total)`.
    pub fn flash(
        &mut self,
        fw: &FirmwareImage,
        progress: &dyn Fn(Stage, usize, usize),
        cancel: &AtomicBool,
    ) -> Result<(), Error> {
        let flash = self.info.flash_size;
        if fw.board_id != self.info.board_id {
            return Err(Error::WrongBoard {
                image: fw.board_id,
                board: self.info.board_id,
            });
        }
        if fw.needs_extf {
            return Err(Error::ExternalFlash);
        }
        if fw.image.len() > flash as usize {
            return Err(Error::TooBig {
                image: fw.image.len(),
                flash,
            });
        }
        if cancel.load(Ordering::Relaxed) {
            return Err(Error::Cancelled);
        }

        // Erase: H7 boards take up to ~20 s. Report time-based progress.
        progress(Stage::Erase, 0, 1);
        self.port.write_all(&[CHIP_ERASE, EOC])?;
        self.port.flush()?;
        let started = Instant::now();
        let deadline = Duration::from_secs(60);
        loop {
            match read_sync(&mut self.port) {
                Ok(()) => break,
                Err(Error::Bootloader(e)) if e == "timeout" => {
                    if started.elapsed() > deadline {
                        return Err(Error::Bootloader("erase timed out".into()));
                    }
                    let pct = (started.elapsed().as_secs_f32() / 20.0).min(0.95);
                    progress(Stage::Erase, (pct * 100.0) as usize, 100);
                }
                Err(e) => return Err(e),
            }
        }
        progress(Stage::Erase, 1, 1);

        // Program. Once erased there is no going back: no cancel from here.
        let total = fw.image.len();
        let mut last = Instant::now();
        for (i, chunk) in fw.image.chunks(PROG_MULTI_MAX).enumerate() {
            let mut req = Vec::with_capacity(chunk.len() + 3);
            req.push(PROG_MULTI);
            req.push(chunk.len() as u8);
            req.extend_from_slice(chunk);
            req.push(EOC);
            self.port.write_all(&req)?;
            read_sync(&mut self.port)?;
            if last.elapsed() > Duration::from_millis(80) {
                last = Instant::now();
                progress(Stage::Program, (i * PROG_MULTI_MAX).min(total), total);
            }
        }
        progress(Stage::Program, total, total);

        progress(Stage::Verify, 0, 1);
        let expected = padded_crc(&fw.image, flash as usize);
        self.port.write_all(&[GET_CRC, EOC])?;
        self.port.set_timeout(Duration::from_secs(5));
        let board = read_u32(&mut self.port)?;
        read_sync(&mut self.port)?;
        self.port.set_timeout(Duration::from_millis(250));
        if board != expected {
            return Err(Error::Verify { board, expected });
        }
        progress(Stage::Verify, 1, 1);

        progress(Stage::Reboot, 0, 1);
        self.reboot();
        progress(Stage::Reboot, 1, 1);
        Ok(())
    }

    /// Leave the bootloader and start the firmware.
    pub fn reboot(&mut self) {
        let _ = self.port.write_all(&[REBOOT, EOC]);
        let _ = self.port.flush();
        // The board may reset before answering.
        let _ = read_sync(&mut self.port);
    }
}

fn sync<P: Port>(port: &mut P) -> Result<(), Error> {
    port.write_all(&[GET_SYNC, EOC])?;
    port.flush()?;
    read_sync(port)
}

fn get_device<P: Port>(port: &mut P, what: u8) -> Result<u32, Error> {
    port.write_all(&[GET_DEVICE, what, EOC])?;
    port.flush()?;
    let v = read_u32(port)?;
    read_sync(port)?;
    Ok(v)
}

fn read_byte<P: Port>(port: &mut P) -> Result<u8, Error> {
    let mut b = [0u8; 1];
    loop {
        match port.read(&mut b) {
            Ok(1) => return Ok(b[0]),
            Ok(_) => return Err(Error::Bootloader("timeout".into())),
            Err(e)
                if matches!(
                    e.kind(),
                    std::io::ErrorKind::TimedOut | std::io::ErrorKind::WouldBlock
                ) =>
            {
                return Err(Error::Bootloader("timeout".into()))
            }
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(e.into()),
        }
    }
}

fn read_u32<P: Port>(port: &mut P) -> Result<u32, Error> {
    let mut v = [0u8; 4];
    for b in &mut v {
        *b = read_byte(port)?;
    }
    Ok(u32::from_le_bytes(v))
}

fn read_sync<P: Port>(port: &mut P) -> Result<(), Error> {
    let c = read_byte(port)?;
    if c != INSYNC {
        return Err(Error::Bootloader(format!("expected INSYNC, got {c:#04x}")));
    }
    match read_byte(port)? {
        OK => Ok(()),
        FAILED => Err(Error::Bootloader("operation failed".into())),
        INVALID => Err(Error::Bootloader("invalid operation".into())),
        BAD_SILICON_REV => Err(Error::Bootloader(
            "chip silicon revision too old for this firmware".into(),
        )),
        c => Err(Error::Bootloader(format!("unexpected status {c:#04x}"))),
    }
}

/// CRC-32 (reflected 0xEDB88320, start 0, no final xor) as the bootloader
/// computes it.
pub fn crc32(data: &[u8], mut crc: u32) -> u32 {
    static TABLE: std::sync::OnceLock<[u32; 256]> = std::sync::OnceLock::new();
    let t = TABLE.get_or_init(|| {
        let mut t = [0u32; 256];
        for (i, e) in t.iter_mut().enumerate() {
            let mut c = i as u32;
            for _ in 0..8 {
                c = if c & 1 != 0 {
                    (c >> 1) ^ 0xEDB8_8320
                } else {
                    c >> 1
                };
            }
            *e = c;
        }
        t
    });
    for &b in data {
        crc = t[((crc ^ b as u32) & 0xff) as usize] ^ (crc >> 8);
    }
    crc
}

/// The CRC the bootloader reports: the image followed by 0xFF up to the
/// whole flash.
pub fn padded_crc(image: &[u8], flash_size: usize) -> u32 {
    let mut crc = crc32(image, 0);
    let pad = [0xffu8; 4096];
    let mut left = flash_size.saturating_sub(image.len());
    while left > 0 {
        let n = left.min(pad.len());
        crc = crc32(&pad[..n], crc);
        left -= n;
    }
    crc
}

/// USB vendor ids of autopilot bootloaders (3DR/PX4, ArduPilot, CubePilot,
/// Holybro, mRo, CUAV and others).
const BOOTLOADER_VIDS: &[u16] = &[
    0x26ac, 0x1209, 0x2dae, 0x3162, 0x35a7, 0x1fc9, 0x0483, 0x3185, 0x27ac, 0x2341,
];

/// Look for a board in bootloader mode on the USB serial ports, for up to
/// `wait` (the user may be plugging it in).
pub fn find_bootloader(
    wait: Duration,
    cancel: &AtomicBool,
) -> Result<Bootloader<Box<dyn serialport::SerialPort>>, Error> {
    let deadline = Instant::now() + wait;
    loop {
        if cancel.load(Ordering::Relaxed) {
            return Err(Error::Cancelled);
        }
        let ports = serialport::available_ports().unwrap_or_default();
        // Known bootloader vendors first, other USB ports after.
        let mut usb: Vec<(String, bool)> = ports
            .into_iter()
            .filter_map(|p| match p.port_type {
                serialport::SerialPortType::UsbPort(u) => {
                    Some((p.port_name, BOOTLOADER_VIDS.contains(&u.vid)))
                }
                _ => None,
            })
            .collect();
        usb.sort_by_key(|(_, known)| !*known);
        for (name, _) in usb {
            let Ok(port) = serialport::new(&name, 115_200)
                .timeout(Duration::from_millis(250))
                .open()
            else {
                continue;
            };
            match Bootloader::open(port, &name) {
                Ok(bl) => return Ok(bl),
                Err(e) => log::debug!("{name}: not a bootloader ({e})"),
            }
        }
        if Instant::now() >= deadline {
            return Err(Error::NoBoard);
        }
        std::thread::sleep(Duration::from_millis(300));
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use std::collections::VecDeque;
    use std::sync::{Arc, Mutex};

    /// A simulated bootloader on the other end of a fake port.
    pub struct FakeBl {
        pub board_id: u32,
        pub flash: Vec<u8>,
        rx: Vec<u8>,
        tx: VecDeque<u8>,
        pub rebooted: bool,
        pub corrupt: bool,
        prog_at: usize,
    }

    impl FakeBl {
        pub fn new(board_id: u32, flash_size: usize) -> Self {
            FakeBl {
                board_id,
                flash: vec![0u8; flash_size],
                rx: Vec::new(),
                tx: VecDeque::new(),
                rebooted: false,
                corrupt: false,
                prog_at: 0,
            }
        }

        fn ok(&mut self) {
            self.tx.extend([INSYNC, OK]);
        }

        fn process(&mut self) {
            loop {
                let Some(&cmd) = self.rx.first() else { return };
                let need = match cmd {
                    GET_DEVICE => 3,
                    PROG_MULTI => {
                        if self.rx.len() < 2 {
                            return;
                        }
                        self.rx[1] as usize + 3
                    }
                    _ => 2,
                };
                if self.rx.len() < need {
                    return;
                }
                let req: Vec<u8> = self.rx.drain(..need).collect();
                assert_eq!(*req.last().unwrap(), EOC);
                match cmd {
                    GET_SYNC => self.ok(),
                    GET_DEVICE => {
                        let v: u32 = match req[1] {
                            INFO_BL_REV => 5,
                            INFO_BOARD_ID => self.board_id,
                            INFO_BOARD_REV => 0,
                            INFO_FLASH_SIZE => self.flash.len() as u32,
                            _ => 0,
                        };
                        self.tx.extend(v.to_le_bytes());
                        self.ok();
                    }
                    CHIP_ERASE => {
                        self.flash.iter_mut().for_each(|b| *b = 0xff);
                        self.prog_at = 0;
                        self.ok();
                    }
                    PROG_MULTI => {
                        let data = &req[2..req.len() - 1];
                        let at = self.prog_at;
                        self.flash[at..at + data.len()].copy_from_slice(data);
                        self.prog_at += data.len();
                        self.ok();
                    }
                    GET_CRC => {
                        let mut c = crc32(&self.flash, 0);
                        if self.corrupt {
                            c ^= 1;
                        }
                        self.tx.extend(c.to_le_bytes());
                        self.ok();
                    }
                    REBOOT => {
                        self.rebooted = true;
                        self.ok();
                    }
                    _ => self.tx.extend([INSYNC, INVALID]),
                }
            }
        }
    }

    #[derive(Clone)]
    pub struct FakePort(pub Arc<Mutex<FakeBl>>);

    impl Read for FakePort {
        fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
            let mut bl = self.0.lock().unwrap();
            match bl.tx.pop_front() {
                Some(b) => {
                    buf[0] = b;
                    Ok(1)
                }
                None => Err(std::io::ErrorKind::TimedOut.into()),
            }
        }
    }

    impl Write for FakePort {
        fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
            let mut bl = self.0.lock().unwrap();
            bl.rx.extend_from_slice(buf);
            bl.process();
            Ok(buf.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    impl Port for FakePort {
        fn set_timeout(&mut self, _: Duration) {}
    }

    #[test]
    fn flash_and_verify() {
        let bl = Arc::new(Mutex::new(FakeBl::new(140, 64 * 1024)));
        let mut b = Bootloader::open(FakePort(bl.clone()), "fake").unwrap();
        assert_eq!(b.info.board_id, 140);
        assert_eq!(b.info.flash_size, 65536);
        assert_eq!(b.info.bl_rev, 5);
        b.keepalive().unwrap();

        let img: Vec<u8> = (0..20_001u32).map(|i| (i * 7) as u8).collect();
        let fw = FirmwareImage::parse(&FirmwareImage::to_apj(140, &img, "test")).unwrap();
        let stages = Mutex::new(Vec::new());
        let no = AtomicBool::new(false);
        b.flash(&fw, &|s, _, _| stages.lock().unwrap().push(s), &no)
            .unwrap();
        let g = bl.lock().unwrap();
        assert_eq!(&g.flash[..img.len()], &img[..]);
        assert!(g.rebooted);
        let s = stages.lock().unwrap();
        assert_eq!(s.first(), Some(&Stage::Erase));
        assert_eq!(s.last(), Some(&Stage::Reboot));
    }

    #[test]
    fn refuses_wrong_board_and_bad_crc() {
        let bl = Arc::new(Mutex::new(FakeBl::new(9, 16 * 1024)));
        let mut b = Bootloader::open(FakePort(bl.clone()), "fake").unwrap();
        let no = AtomicBool::new(false);
        let fw = FirmwareImage::parse(&FirmwareImage::to_apj(50, &[1, 2, 3, 4], "x")).unwrap();
        assert!(matches!(
            b.flash(&fw, &|_, _, _| {}, &no),
            Err(Error::WrongBoard {
                image: 50,
                board: 9
            })
        ));
        let big = FirmwareImage::parse(&FirmwareImage::to_apj(9, &[0u8; 20_000], "x")).unwrap();
        assert!(matches!(
            b.flash(&big, &|_, _, _| {}, &no),
            Err(Error::TooBig { .. })
        ));
        bl.lock().unwrap().corrupt = true;
        let fw = FirmwareImage::parse(&FirmwareImage::to_apj(9, &[1u8; 1000], "x")).unwrap();
        assert!(matches!(
            b.flash(&fw, &|_, _, _| {}, &no),
            Err(Error::Verify { .. })
        ));
    }

    #[test]
    fn crc_padding() {
        // Padding computed in pieces equals CRC over the explicit buffer.
        let mut full = vec![0xffu8; 10_000];
        full[..5].copy_from_slice(b"hello");
        assert_eq!(padded_crc(b"hello", 10_000), crc32(&full, 0));
        // The standard CRC-32 check value, without the final xor and init.
        assert_eq!(!crc32(b"123456789", !0), 0xCBF4_3926);
    }
}
