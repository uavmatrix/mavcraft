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
    /// The USB product name of the bootloader, without its "-BL" suffix
    /// (ArduPilot bootloaders name themselves after the board target, e.g.
    /// "CubeBlack-BL"). Not every OS reports it.
    pub usb_product: Option<String>,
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
        port.set_timeout(Duration::from_millis(200));
        port.clear_input();
        let mut synced = false;
        for _ in 0..2 {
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
            usb_product: None,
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

/// Errors where trying again can't help: the file doesn't fit the board, or
/// the user stopped. All of them happen before anything is erased.
pub fn is_final(e: &Error) -> bool {
    matches!(
        e,
        Error::WrongBoard { .. }
            | Error::TooBig { .. }
            | Error::ExternalFlash
            | Error::Cancelled
            | Error::Armed
            | Error::BadImage(_)
    )
}

/// Flash with retries. A failed or interrupted write (cable pulled, bad
/// verify) starts over from erase, up to `attempts` times, on a board that
/// `find(attempt)` finds again. That is safe: the bootloader itself is never
/// written, and a board without valid firmware stays in its bootloader.
///
/// `board` is a board already found (or None to `find` one first). On a
/// final error the board is handed back, still in its bootloader.
#[allow(clippy::type_complexity)]
pub fn install<P: Port>(
    fw: &FirmwareImage,
    board: Option<Bootloader<P>>,
    attempts: u32,
    find: &mut dyn FnMut(u32) -> Result<Bootloader<P>, Error>,
    progress: &dyn Fn(Stage, usize, usize),
    on_retry: &dyn Fn(u32, &Error),
    cancel: &AtomicBool,
) -> Result<(), (Error, Option<Bootloader<P>>)> {
    let mut board = board;
    let mut last = Error::NoBoard;
    for attempt in 1..=attempts.max(1) {
        let mut bl = match board.take() {
            Some(b) => b,
            None => find(attempt).map_err(|e| (e, None))?,
        };
        match bl.flash(fw, progress, cancel) {
            Ok(()) => return Ok(()),
            Err(e) if is_final(&e) => return Err((e, Some(bl))),
            Err(e) => {
                log::warn!("flash attempt {attempt} failed: {e}");
                // Close the port so the board can be found again.
                drop(bl);
                if attempt < attempts {
                    on_retry(attempt + 1, &e);
                }
                last = e;
            }
        }
    }
    Err((last, None))
}

/// A serial port that may be a board in its bootloader.
#[derive(Debug, Clone)]
struct Candidate {
    name: String,
    /// USB vendor id of a known autopilot maker.
    known: bool,
    product: Option<String>,
}

fn candidates() -> Vec<Candidate> {
    serialport::available_ports()
        .unwrap_or_default()
        .into_iter()
        .filter_map(|p| match p.port_type {
            serialport::SerialPortType::UsbPort(u) => Some(Candidate {
                name: p.port_name,
                known: BOOTLOADER_VIDS.contains(&u.vid),
                product: u.product.as_deref().and_then(board_from_usb_product),
            }),
            // Windows lists some USB CDC ports (the second interface of a
            // composite device, or one whose driver details it can't read)
            // without their USB details: try those too. Elsewhere unknown
            // ports are on-board UARTs (/dev/ttyS*), which are never a board.
            serialport::SerialPortType::Unknown if cfg!(windows) => Some(Candidate {
                name: p.port_name,
                known: false,
                product: None,
            }),
            _ => None,
        })
        .collect()
}

/// Probe order: ports that appeared after the search started (the board
/// just plugged in or restarted), then known autopilot vendors, then the rest.
fn probe_order(ports: &mut [Candidate], at_start: &std::collections::HashSet<String>) {
    ports.sort_by_key(|c| (at_start.contains(&c.name), !c.known));
}

/// Look for a board in bootloader mode on the USB serial ports, for up to
/// `wait` (the user may be plugging it in).
pub fn find_bootloader(
    wait: Duration,
    cancel: &AtomicBool,
) -> Result<Bootloader<Box<dyn serialport::SerialPort>>, Error> {
    find_bootloader_with(wait, cancel, &|_| {})
}

/// [`find_bootloader`], calling `tick(time left)` about twice a second.
///
/// The bootloader only waits a few seconds after power-up before starting
/// the firmware, and Windows takes a second or two to list a new port, so
/// each round is kept short: new ports are tried first, a port that isn't a
/// bootloader costs at most ~0.4 s, and the list is re-read every 100 ms.
pub fn find_bootloader_with(
    wait: Duration,
    cancel: &AtomicBool,
    tick: &dyn Fn(Duration),
) -> Result<Bootloader<Box<dyn serialport::SerialPort>>, Error> {
    let started = Instant::now();
    let deadline = started + wait;
    let at_start: std::collections::HashSet<String> =
        candidates().into_iter().map(|c| c.name).collect();
    let mut last_tick: Option<Instant> = None;
    loop {
        if cancel.load(Ordering::Relaxed) {
            return Err(Error::Cancelled);
        }
        let now = Instant::now();
        if last_tick.is_none_or(|t| now.duration_since(t) >= Duration::from_millis(500)) {
            last_tick = Some(now);
            tick(deadline.saturating_duration_since(now));
        }
        let mut ports = candidates();
        probe_order(&mut ports, &at_start);
        for c in ports {
            if cancel.load(Ordering::Relaxed) {
                return Err(Error::Cancelled);
            }
            // Many USB CDC stacks only pass data once DTR is set (pyserial,
            // which the reference uploader uses, sets it by default).
            let port = match serialport::new(&c.name, 115_200)
                .timeout(Duration::from_millis(200))
                .dtr_on_open(true)
                .open()
            {
                Ok(p) => p,
                // In use, or just listed and not ready yet: next round.
                Err(e) => {
                    log::debug!("{}: {e}", c.name);
                    continue;
                }
            };
            match Bootloader::open(port, &c.name) {
                Ok(mut bl) => {
                    bl.info.usb_product = c.product;
                    return Ok(bl);
                }
                Err(e) => log::debug!("{}: not a bootloader ({e})", c.name),
            }
        }
        if Instant::now() >= deadline {
            return Err(Error::NoBoard);
        }
        std::thread::sleep(Duration::from_millis(100));
    }
}

/// The board target in a bootloader's USB product name: "CubeBlack-BL" →
/// "CubeBlack". Generic names ("PX4 BL FMU v2.x", "USB Serial Device") give none.
pub fn board_from_usb_product(product: &str) -> Option<String> {
    // Windows reports the friendly name, "CubeBlack-BL (COM5)".
    let p = product.trim();
    let p = match p.rfind(" (COM") {
        Some(i) if p.ends_with(')') => p[..i].trim(),
        _ => p,
    };
    let name = p
        .strip_suffix("-BL")
        .or_else(|| p.strip_suffix("_BL"))
        .or_else(|| p.strip_suffix(" BL"))
        .unwrap_or(p)
        .trim();
    let generic =
        name.is_empty() || name.contains(' ') || name.contains("(COM") || name.starts_with("PX4");
    (!generic).then(|| name.to_string())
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
        /// Stop answering after this many write chunks (cable pulled).
        pub unplug_after: Option<usize>,
        pub dead: bool,
        chunks: usize,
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
                unplug_after: None,
                dead: false,
                chunks: 0,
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
                if self.dead {
                    continue;
                }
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
                        self.chunks += 1;
                        if self.unplug_after == Some(self.chunks) {
                            self.unplug_after = None;
                            self.dead = true;
                            continue;
                        }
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

    fn image(board: u32) -> (Vec<u8>, FirmwareImage) {
        let img: Vec<u8> = (0..20_001u32).map(|i| (i * 7) as u8).collect();
        let fw = FirmwareImage::parse(&FirmwareImage::to_apj(board, &img, "test")).unwrap();
        (img, fw)
    }

    /// "Plug the board back in": a fresh connection to the same board.
    fn replug(bl: &Arc<Mutex<FakeBl>>) -> Result<Bootloader<FakePort>, Error> {
        let mut g = bl.lock().unwrap();
        g.dead = false;
        g.rx.clear();
        g.tx.clear();
        drop(g);
        Bootloader::open(FakePort(bl.clone()), "fake")
    }

    #[test]
    fn install_recovers_from_unplug_mid_write() {
        let bl = Arc::new(Mutex::new(FakeBl::new(140, 64 * 1024)));
        bl.lock().unwrap().unplug_after = Some(20);
        let (img, fw) = image(140);
        let retries = Mutex::new(Vec::new());
        let finds = Mutex::new(Vec::new());
        let no = AtomicBool::new(false);
        let first = Bootloader::open(FakePort(bl.clone()), "fake").unwrap();
        install(
            &fw,
            Some(first),
            3,
            &mut |n| {
                finds.lock().unwrap().push(n);
                replug(&bl)
            },
            &|_, _, _| {},
            &|n, _| retries.lock().unwrap().push(n),
            &no,
        )
        .map_err(|(e, _)| e)
        .unwrap();
        assert_eq!(*retries.lock().unwrap(), vec![2]);
        assert_eq!(*finds.lock().unwrap(), vec![2]);
        let g = bl.lock().unwrap();
        assert_eq!(&g.flash[..img.len()], &img[..]);
        assert!(g.rebooted);
    }

    #[test]
    fn install_gives_up_after_three_bad_verifies() {
        let bl = Arc::new(Mutex::new(FakeBl::new(140, 64 * 1024)));
        bl.lock().unwrap().corrupt = true;
        let (_, fw) = image(140);
        let no = AtomicBool::new(false);
        let tries = Mutex::new(0);
        let r = install(
            &fw,
            None,
            3,
            &mut |_| {
                *tries.lock().unwrap() += 1;
                replug(&bl)
            },
            &|_, _, _| {},
            &|_, _| {},
            &no,
        );
        assert!(matches!(r, Err((Error::Verify { .. }, None))));
        assert_eq!(*tries.lock().unwrap(), 3);
        // Never told to start a half-written firmware.
        assert!(!bl.lock().unwrap().rebooted);
    }

    #[test]
    fn install_stops_at_once_for_the_wrong_board() {
        let bl = Arc::new(Mutex::new(FakeBl::new(9, 64 * 1024)));
        let (_, fw) = image(140);
        let no = AtomicBool::new(false);
        let first = Bootloader::open(FakePort(bl.clone()), "fake").unwrap();
        let r = install(
            &fw,
            Some(first),
            3,
            &mut |_| panic!("no retry"),
            &|_, _, _| {},
            &|_, _| {},
            &no,
        );
        match r {
            Err((
                Error::WrongBoard {
                    image: 140,
                    board: 9,
                },
                Some(b),
            )) => assert_eq!(b.info.board_id, 9),
            other => panic!("{:?}", other.map_err(|(e, _)| e)),
        }
        // Nothing erased.
        assert!(bl.lock().unwrap().flash.iter().all(|b| *b == 0));
    }

    #[test]
    fn install_reports_a_board_that_never_comes_back() {
        let bl = Arc::new(Mutex::new(FakeBl::new(140, 64 * 1024)));
        bl.lock().unwrap().unplug_after = Some(5);
        let (_, fw) = image(140);
        let no = AtomicBool::new(false);
        let first = Bootloader::open(FakePort(bl.clone()), "fake").unwrap();
        let r = install(
            &fw,
            Some(first),
            3,
            &mut |_| Err(Error::NoBoard),
            &|_, _, _| {},
            &|_, _| {},
            &no,
        );
        assert!(matches!(r, Err((Error::NoBoard, None))));
    }

    #[test]
    fn cancel_before_erase_writes_nothing() {
        let bl = Arc::new(Mutex::new(FakeBl::new(140, 64 * 1024)));
        let (_, fw) = image(140);
        let yes = AtomicBool::new(true);
        let first = Bootloader::open(FakePort(bl.clone()), "fake").unwrap();
        let r = install(
            &fw,
            Some(first),
            3,
            &mut |_| panic!("no retry"),
            &|_, _, _| {},
            &|_, _| {},
            &yes,
        );
        assert!(matches!(r, Err((Error::Cancelled, Some(_)))));
        assert!(bl.lock().unwrap().flash.iter().all(|b| *b == 0));
    }

    #[test]
    fn new_ports_first() {
        let c = |name: &str, known: bool| Candidate {
            name: name.into(),
            known,
            product: None,
        };
        let mut v = vec![
            c("COM1", false),
            c("COM4", true),
            c("COM7", false),
            c("COM9", true),
        ];
        let at_start = ["COM1".to_string(), "COM4".to_string()]
            .into_iter()
            .collect();
        probe_order(&mut v, &at_start);
        let names: Vec<_> = v.iter().map(|c| c.name.as_str()).collect();
        assert_eq!(names, vec!["COM9", "COM7", "COM4", "COM1"]);
    }

    #[test]
    fn usb_product_names() {
        assert_eq!(
            board_from_usb_product("CubeBlack-BL").as_deref(),
            Some("CubeBlack")
        );
        assert_eq!(
            board_from_usb_product("MatekH743").as_deref(),
            Some("MatekH743")
        );
        assert_eq!(board_from_usb_product("PX4 BL FMU v2.x"), None);
        assert_eq!(board_from_usb_product("USB Serial Device (COM5)"), None);
    }
}
