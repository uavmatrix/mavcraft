//! Flashing STM32 (and AT32) boards in their ROM DFU bootloader: the USB
//! mode a board enters when it is plugged in with its BOOT button held.
//!
//! This is how a blank board, a board whose bootloader is broken, or a board
//! running another firmware (Betaflight, INAV) gets the ArduPilot bootloader.
//! The ROM bootloader is in read-only memory, so a failed write can always
//! be retried: the board comes back in DFU mode with BOOT held.
//!
//! The chips speak DfuSe, ST's extension of USB DFU 1.1: download block 0
//! carries commands (set address, erase), blocks 2 and up carry data at the
//! address set. The flash layout comes from the interface's name, e.g.
//! `@Internal Flash  /0x08000000/04*016Kg,01*064Kg,07*128Kg`.
//!
//! [`Dfu`] runs the protocol over any [`DfuIo`]; [`usb`] is the real one
//! (nusb: WinUSB on Windows, usbfs on Linux, IOKit on macOS, no C library).

use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use serde::Serialize;

use crate::flash_image::FlashImage;
use crate::{Error, Stage};

// DFU class requests.
const DNLOAD: u8 = 1;
const UPLOAD: u8 = 2;
const GETSTATUS: u8 = 3;
const CLRSTATUS: u8 = 4;
const ABORT: u8 = 6;

// DfuSe commands (download block 0).
const CMD_SET_ADDRESS: u8 = 0x21;
const CMD_ERASE: u8 = 0x41;

/// DFU states.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum State {
    AppIdle,
    AppDetach,
    Idle,
    DnloadSync,
    DnBusy,
    DnloadIdle,
    ManifestSync,
    Manifest,
    ManifestWaitReset,
    UploadIdle,
    Error,
    Unknown(u8),
}

impl From<u8> for State {
    fn from(v: u8) -> Self {
        match v {
            0 => State::AppIdle,
            1 => State::AppDetach,
            2 => State::Idle,
            3 => State::DnloadSync,
            4 => State::DnBusy,
            5 => State::DnloadIdle,
            6 => State::ManifestSync,
            7 => State::Manifest,
            8 => State::ManifestWaitReset,
            9 => State::UploadIdle,
            10 => State::Error,
            x => State::Unknown(x),
        }
    }
}

impl State {
    pub fn code(self) -> u8 {
        match self {
            State::AppIdle => 0,
            State::AppDetach => 1,
            State::Idle => 2,
            State::DnloadSync => 3,
            State::DnBusy => 4,
            State::DnloadIdle => 5,
            State::ManifestSync => 6,
            State::Manifest => 7,
            State::ManifestWaitReset => 8,
            State::UploadIdle => 9,
            State::Error => 10,
            State::Unknown(x) => x,
        }
    }
}

/// DFU_GETSTATUS answer.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Status {
    pub status: u8,
    pub poll: Duration,
    pub state: State,
}

impl Status {
    fn parse(b: &[u8]) -> Result<Status, Error> {
        if b.len() < 6 {
            return Err(Error::Dfu(format!(
                "DFU status is {} bytes, expected 6",
                b.len()
            )));
        }
        Ok(Status {
            status: b[0],
            poll: Duration::from_millis(u32::from_le_bytes([b[1], b[2], b[3], 0]) as u64),
            state: State::from(b[4]),
        })
    }
}

/// What a DFU status code means, in words.
pub fn status_text(s: u8) -> &'static str {
    match s {
        0x00 => "ok",
        0x01 => "the address or the file is not for this chip",
        0x02 => "file check failed",
        0x03 => "could not write",
        0x04 => "could not erase",
        0x05 => "erase check failed",
        0x06 => "programming failed",
        0x07 => "verify failed",
        0x08 => "address out of range",
        0x09 => "data ended too early",
        0x0A => "firmware is corrupt",
        0x0B => "vendor error (the flash may be read-protected)",
        0x0C => "unexpected USB reset",
        0x0D => "unexpected power-on reset",
        0x0E => "unknown error",
        0x0F => "request stalled",
        _ => "error",
    }
}

/// Control transfers to the DFU interface. `value` is wValue; the interface
/// number goes in wIndex and is the implementation's business.
pub trait DfuIo: Send {
    fn control_out(
        &mut self,
        request: u8,
        value: u16,
        data: &[u8],
        timeout: Duration,
    ) -> Result<(), Error>;
    fn control_in(
        &mut self,
        request: u8,
        value: u16,
        len: u16,
        timeout: Duration,
    ) -> Result<Vec<u8>, Error>;
}

/// A run of equal sectors.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct SectorRun {
    pub count: u32,
    pub size: u32,
    pub readable: bool,
    pub erasable: bool,
    pub writable: bool,
}

/// A memory region at one address.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Region {
    pub start: u32,
    pub runs: Vec<SectorRun>,
}

impl Region {
    pub fn size(&self) -> u64 {
        self.runs
            .iter()
            .map(|r| r.count as u64 * r.size as u64)
            .sum()
    }
    pub fn end(&self) -> u64 {
        self.start as u64 + self.size()
    }
}

/// The DfuSe memory layout of one alternate setting.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Layout {
    pub name: String,
    pub regions: Vec<Region>,
}

/// One sector: start, size and what may be done to it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Sector {
    pub start: u32,
    pub size: u32,
    pub erasable: bool,
    pub writable: bool,
}

impl Layout {
    /// Parse `@Name /0xADDR/NN*SSSKg,.../0xADDR/...`. Units: ' ' bytes, K, M.
    /// The last letter's low bits: 1 readable, 2 erasable, 4 writable.
    pub fn parse(s: &str) -> Option<Layout> {
        let s = s.trim().strip_prefix('@')?;
        let mut parts = s.split('/');
        let name = parts.next()?.trim().to_string();
        let mut regions = Vec::new();
        let parts: Vec<&str> = parts.collect();
        let mut i = 0;
        while i + 1 < parts.len() {
            let addr = parts[i].trim();
            let addr = addr
                .strip_prefix("0x")
                .or_else(|| addr.strip_prefix("0X"))?;
            let start = u32::from_str_radix(addr, 16).ok()?;
            let mut runs = Vec::new();
            for r in parts[i + 1].split(',') {
                let r = r.trim();
                if r.is_empty() {
                    continue;
                }
                let (count, rest) = r.split_once('*')?;
                let count: u32 = count.trim().parse().ok()?;
                let rest = rest.trim();
                let kind = *rest.as_bytes().last()?;
                if !(b'a'..=b'g').contains(&kind) {
                    return None;
                }
                let body = &rest[..rest.len() - 1];
                let digits: String = body.chars().take_while(|c| c.is_ascii_digit()).collect();
                let unit = body[digits.len()..].trim();
                let mut size: u32 = digits.parse().ok()?;
                size = match unit {
                    "" | "B" => size,
                    "K" => size.checked_mul(1024)?,
                    "M" => size.checked_mul(1024 * 1024)?,
                    _ => return None,
                };
                let bits = kind.wrapping_sub(b'a').wrapping_add(1) & 7;
                runs.push(SectorRun {
                    count,
                    size,
                    readable: bits & 1 != 0,
                    erasable: bits & 2 != 0,
                    writable: bits & 4 != 0,
                });
            }
            regions.push(Region { start, runs });
            i += 2;
        }
        if regions.is_empty() {
            return None;
        }
        Some(Layout { name, regions })
    }

    pub fn sectors(&self) -> impl Iterator<Item = Sector> + '_ {
        let mut out = Vec::new();
        for r in &self.regions {
            let mut at = r.start as u64;
            for run in &r.runs {
                for _ in 0..run.count {
                    if at > u32::MAX as u64 {
                        break;
                    }
                    out.push(Sector {
                        start: at as u32,
                        size: run.size,
                        erasable: run.erasable,
                        writable: run.writable,
                    });
                    at += run.size as u64;
                }
            }
        }
        out.into_iter()
    }

    /// Writable bytes.
    pub fn flash_size(&self) -> u64 {
        self.sectors()
            .filter(|s| s.writable)
            .map(|s| s.size as u64)
            .sum()
    }

    pub fn start(&self) -> u32 {
        self.regions.first().map(|r| r.start).unwrap_or(0)
    }

    /// "4×16K, 1×64K, 7×128K".
    pub fn summary(&self) -> String {
        self.regions
            .iter()
            .flat_map(|r| r.runs.iter())
            .map(|r| format!("{}×{}", r.count, fmt_size(r.size as u64)))
            .collect::<Vec<_>>()
            .join(", ")
    }

    /// The internal flash, from the names of all alternate settings.
    pub fn is_internal_flash(&self) -> bool {
        let n = self.name.to_ascii_lowercase();
        n.contains("internal flash")
            || (n.contains("flash") && !n.contains("option") && !n.contains("otp"))
    }

    /// The sectors to erase for `img`, or why it doesn't fit.
    pub fn sectors_for(&self, img: &FlashImage) -> Result<Vec<Sector>, Error> {
        let sectors: Vec<Sector> = self.sectors().collect();
        let mut out: Vec<Sector> = Vec::new();
        for seg in &img.segments {
            let (a, b) = (seg.addr as u64, seg.end());
            // Every byte must be in a writable, erasable sector.
            let mut covered = a;
            for s in &sectors {
                let (sa, sb) = (s.start as u64, s.start as u64 + s.size as u64);
                if sb <= a || sa >= b {
                    continue;
                }
                if !s.writable || !s.erasable {
                    return Err(Error::Dfu(format!(
                        "the file writes to 0x{:08x}, which this chip doesn't allow",
                        s.start
                    )));
                }
                if sa > covered {
                    break;
                }
                covered = covered.max(sb);
                if out.last().is_none_or(|l| l.start < s.start) {
                    out.push(*s);
                }
            }
            if covered < b {
                return Err(Error::TooBig {
                    image: (img.end().saturating_sub(img.start() as u64)) as usize,
                    flash: self.flash_size().min(u32::MAX as u64) as u32,
                });
            }
        }
        Ok(out)
    }

    /// The chip family, guessed from the layout (DFU doesn't say): a hint
    /// for picking the right board, never a check.
    pub fn family(&self, vendor_id: u16) -> Option<&'static str> {
        if vendor_id == 0x2E3C {
            return Some("AT32");
        }
        let first = self.sectors().next()?.size;
        let uniform = self
            .regions
            .iter()
            .flat_map(|r| r.runs.iter())
            .all(|r| r.size == first);
        Some(match (first / 1024, uniform) {
            (128, true) => "H7",
            (16, false) => "F4",
            (32, false) => "F7",
            (2, true) | (2, false) => "G4",
            (1, _) => "F1",
            _ => return None,
        })
    }
}

fn fmt_size(b: u64) -> String {
    if b >= 1024 * 1024 && b % (1024 * 1024) == 0 {
        format!("{}M", b / (1024 * 1024))
    } else if b >= 1024 && b % 1024 == 0 {
        format!("{}K", b / 1024)
    } else {
        format!("{b}")
    }
}

/// The board in DFU mode, for the UI.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct DfuBoard {
    /// Stable id to open it again (bus and address, or the OS path).
    pub id: String,
    pub vendor_id: u16,
    pub product_id: u16,
    /// USB product name: "STM32  BOOTLOADER" or "DFU in FS Mode".
    pub product: Option<String>,
    pub serial: Option<String>,
    /// Flash layout name and sectors.
    pub layout: String,
    pub sectors: String,
    pub flash_start: u32,
    pub flash_size: u64,
    /// "H7", "F4", "F7", "G4", "F1", "AT32": a hint from the layout.
    pub family: Option<&'static str>,
    pub transfer_size: u16,
}

/// A DFU session on one interface, alternate setting already selected.
pub struct Dfu<I: DfuIo> {
    io: I,
    pub layout: Layout,
    transfer: u16,
}

const T_CTRL: Duration = Duration::from_secs(5);

impl<I: DfuIo> Dfu<I> {
    pub fn new(io: I, layout: Layout, transfer: u16) -> Self {
        Dfu {
            io,
            layout,
            transfer: transfer.clamp(64, 4096),
        }
    }

    pub fn status(&mut self) -> Result<Status, Error> {
        let b = self.io.control_in(GETSTATUS, 0, 6, T_CTRL)?;
        Status::parse(&b)
    }

    /// Get to dfuIDLE from wherever the chip is (an error left by an
    /// earlier tool, a half-finished download, an upload).
    pub fn idle(&mut self) -> Result<(), Error> {
        for _ in 0..4 {
            let st = self.status()?;
            match st.state {
                State::Idle => return Ok(()),
                State::Error => self.io.control_out(CLRSTATUS, 0, &[], T_CTRL)?,
                State::DnBusy | State::Manifest => {
                    std::thread::sleep(st.poll.max(Duration::from_millis(10)))
                }
                _ => self.io.control_out(ABORT, 0, &[], T_CTRL)?,
            }
        }
        Err(Error::Dfu(
            "the DFU bootloader doesn't come back to idle".into(),
        ))
    }

    /// After a download: poll until the chip has done it.
    fn wait_done(&mut self, what: &str, deadline: Duration) -> Result<(), Error> {
        let started = Instant::now();
        loop {
            let st = self.status()?;
            if st.status != 0 || st.state == State::Error {
                let code = st.status;
                let _ = self.io.control_out(CLRSTATUS, 0, &[], T_CTRL);
                return Err(Error::Dfu(format!(
                    "{what}: {} (DFU status {code})",
                    status_text(code)
                )));
            }
            match st.state {
                State::DnloadIdle | State::Idle => return Ok(()),
                State::DnBusy | State::DnloadSync => {
                    if started.elapsed() > deadline {
                        return Err(Error::Dfu(format!("{what}: timed out")));
                    }
                    std::thread::sleep(
                        st.poll
                            .clamp(Duration::from_millis(1), Duration::from_secs(5)),
                    );
                }
                s => {
                    return Err(Error::Dfu(format!(
                        "{what}: unexpected DFU state {}",
                        s.code()
                    )))
                }
            }
        }
    }

    fn command(&mut self, cmd: u8, addr: u32, what: &str, deadline: Duration) -> Result<(), Error> {
        let mut b = vec![cmd];
        b.extend_from_slice(&addr.to_le_bytes());
        self.io.control_out(DNLOAD, 0, &b, T_CTRL)?;
        self.wait_done(what, deadline)
    }

    pub fn set_address(&mut self, addr: u32) -> Result<(), Error> {
        self.command(
            CMD_SET_ADDRESS,
            addr,
            &format!("set address 0x{addr:08x}"),
            Duration::from_secs(5),
        )
    }

    /// Erase the sector holding `addr`. H7 sectors take up to ~4 s.
    pub fn erase_sector(&mut self, addr: u32) -> Result<(), Error> {
        self.command(
            CMD_ERASE,
            addr,
            &format!("erase 0x{addr:08x}"),
            Duration::from_secs(20),
        )
    }

    /// Write `data` (at most the transfer size) at `addr`.
    pub fn write_block(&mut self, addr: u32, data: &[u8]) -> Result<(), Error> {
        self.set_address(addr)?;
        self.io.control_out(DNLOAD, 2, data, T_CTRL)?;
        self.wait_done(&format!("write 0x{addr:08x}"), Duration::from_secs(5))
    }

    /// Read `len` bytes from `addr`.
    pub fn read(
        &mut self,
        addr: u32,
        len: usize,
        progress: &mut dyn FnMut(usize),
    ) -> Result<Vec<u8>, Error> {
        self.set_address(addr)?;
        self.idle()?;
        let t = self.transfer as usize;
        let mut out = Vec::with_capacity(len);
        let mut block: u32 = 2;
        while out.len() < len {
            let want = (len - out.len()).min(t);
            // The chip always sends whole transfers from the block's start.
            let b = self
                .io
                .control_in(UPLOAD, block as u16, self.transfer, T_CTRL)?;
            if b.is_empty() {
                return Err(Error::Dfu(
                    "reading the flash back failed (it may be read-protected)".into(),
                ));
            }
            out.extend_from_slice(&b[..want.min(b.len())]);
            progress(out.len());
            block += 1;
            if block > u16::MAX as u32 {
                // Start a new run of blocks from the next address.
                let next = addr + out.len() as u32;
                self.io.control_out(ABORT, 0, &[], T_CTRL)?;
                self.set_address(next)?;
                self.idle()?;
                block = 2;
            }
        }
        self.io.control_out(ABORT, 0, &[], T_CTRL)?;
        Ok(out)
    }

    /// Erase what `img` needs (or the whole flash), write, read back and
    /// compare. Cancel works until erasing starts.
    pub fn flash(
        &mut self,
        img: &FlashImage,
        erase_all: bool,
        progress: &dyn Fn(Stage, usize, usize),
        cancel: &AtomicBool,
    ) -> Result<(), Error> {
        let mut sectors = self.layout.sectors_for(img)?;
        if erase_all {
            sectors = self
                .layout
                .sectors()
                .filter(|s| s.erasable && s.writable)
                .collect();
        }
        self.idle()?;
        if cancel.load(Ordering::Relaxed) {
            return Err(Error::Cancelled);
        }

        let n = sectors.len();
        progress(Stage::Erase, 0, n);
        for (i, s) in sectors.iter().enumerate() {
            self.erase_sector(s.start)?;
            progress(Stage::Erase, i + 1, n);
        }

        let total = img.size() as usize;
        let t = self.transfer as usize;
        let mut done = 0;
        let mut last = Instant::now();
        progress(Stage::Program, 0, total);
        for seg in &img.segments {
            for (i, chunk) in seg.data.chunks(t).enumerate() {
                self.write_block(seg.addr + (i * t) as u32, chunk)?;
                done += chunk.len();
                if last.elapsed() > Duration::from_millis(80) {
                    last = Instant::now();
                    progress(Stage::Program, done, total);
                }
            }
        }
        progress(Stage::Program, total, total);

        progress(Stage::Verify, 0, total);
        let mut base = 0;
        for seg in &img.segments {
            let back = self.read(seg.addr, seg.data.len(), &mut |n| {
                progress(Stage::Verify, base + n, total)
            })?;
            if let Some(at) = back.iter().zip(&seg.data).position(|(a, b)| a != b) {
                return Err(Error::Dfu(format!(
                    "verify failed at 0x{:08x}",
                    seg.addr as usize + at
                )));
            }
            base += seg.data.len();
        }
        progress(Stage::Verify, total, total);
        Ok(())
    }

    /// Leave DFU and start the code at the start of flash. The chip resets,
    /// so the last request may fail: that is the expected outcome.
    pub fn leave(&mut self) {
        let start = self.layout.start();
        if self.set_address(start).is_err() {
            let _ = self.idle();
            let _ = self.set_address(start);
        }
        let _ = self.io.control_out(DNLOAD, 0, &[], T_CTRL);
        // ST chips jump to the new code on the first status, some clones
        // only on the second.
        for _ in 0..2 {
            if self
                .io
                .control_in(GETSTATUS, 0, 6, Duration::from_secs(1))
                .is_err()
            {
                break;
            }
        }
    }
}

/// Real USB access.
#[cfg(not(any(target_os = "android", target_os = "ios")))]
pub mod usb {
    use std::time::{Duration, Instant};

    use nusb::descriptors::language_id::US_ENGLISH;
    use nusb::transfer::{ControlIn, ControlOut, ControlType, Recipient};
    use nusb::MaybeFuture;

    use super::{DfuBoard, DfuIo, Layout};
    use crate::Error;

    /// ST's ROM bootloader and Artery's (AT32F435, used by several ArduPilot
    /// boards). Any other DfuSe device is accepted too if its flash layout
    /// reads like one.
    pub const KNOWN: &[(u16, u16)] = &[(0x0483, 0xDF11), (0x2E3C, 0xDF11)];

    pub struct UsbIo {
        iface: nusb::Interface,
        number: u8,
    }

    fn usb_err(e: impl std::fmt::Display) -> Error {
        Error::Dfu(format!("USB: {e}"))
    }

    impl DfuIo for UsbIo {
        fn control_out(
            &mut self,
            request: u8,
            value: u16,
            data: &[u8],
            timeout: Duration,
        ) -> Result<(), Error> {
            self.iface
                .control_out(
                    ControlOut {
                        control_type: ControlType::Class,
                        recipient: Recipient::Interface,
                        request,
                        value,
                        index: self.number as u16,
                        data,
                    },
                    timeout,
                )
                .wait()
                .map_err(usb_err)
        }

        fn control_in(
            &mut self,
            request: u8,
            value: u16,
            len: u16,
            timeout: Duration,
        ) -> Result<Vec<u8>, Error> {
            self.iface
                .control_in(
                    ControlIn {
                        control_type: ControlType::Class,
                        recipient: Recipient::Interface,
                        request,
                        value,
                        index: self.number as u16,
                        length: len,
                    },
                    timeout,
                )
                .wait()
                .map_err(usb_err)
        }
    }

    /// DFU-mode devices on USB, without opening them.
    fn candidates() -> Vec<nusb::DeviceInfo> {
        let Ok(list) = nusb::list_devices().wait() else {
            return Vec::new();
        };
        list.filter(|d| {
            KNOWN.contains(&(d.vendor_id(), d.product_id()))
                || d.interfaces()
                    .any(|i| i.class() == 0xFE && i.subclass() == 0x01 && i.protocol() == 0x02)
        })
        .collect()
    }

    fn id_of(d: &nusb::DeviceInfo) -> String {
        format!("{:?}", d.id())
    }

    /// Open a DFU-mode device and select its internal flash.
    pub fn open(d: &nusb::DeviceInfo) -> Result<(super::Dfu<UsbIo>, DfuBoard), Error> {
        let dev = d
            .open()
            .wait()
            .map_err(|e| Error::DfuAccess(e.to_string()))?;
        let cfg = dev.active_configuration().map_err(usb_err)?;
        let timeout = Duration::from_secs(2);
        // DFU functional descriptor: wTransferSize at offset 5.
        let mut transfer: u16 = 0;
        let mut found: Option<(u8, u8, Layout)> = None;
        let mut first: Option<(u8, u8, Layout)> = None;
        for iface in cfg.interfaces() {
            for alt in iface.alt_settings() {
                if !(alt.class() == 0xFE && alt.subclass() == 0x01) {
                    continue;
                }
                for desc in alt.descriptors() {
                    if desc.len() >= 7 && desc[1] == 0x21 {
                        transfer = u16::from_le_bytes([desc[5], desc[6]]);
                    }
                }
                let Some(idx) = alt.string_index() else {
                    continue;
                };
                let Ok(name) = dev.get_string_descriptor(idx, US_ENGLISH, timeout).wait() else {
                    continue;
                };
                let Some(layout) = Layout::parse(&name) else {
                    continue;
                };
                let entry = (alt.interface_number(), alt.alternate_setting(), layout);
                if entry.2.is_internal_flash() && found.is_none() {
                    found = Some(entry);
                } else if first.is_none() {
                    first = Some(entry);
                }
            }
        }
        let (number, alt, layout) = found
            .or(first)
            .ok_or_else(|| Error::Dfu("this DFU device doesn't list its flash memory".into()))?;
        let iface = dev
            .claim_interface(number)
            .wait()
            .map_err(|e| Error::DfuAccess(e.to_string()))?;
        if alt != 0 {
            iface.set_alt_setting(alt).wait().map_err(usb_err)?;
        }
        let transfer = if transfer == 0 { 2048 } else { transfer };
        let product = d.product_string().map(str::to_string);
        let serial = d.serial_number().map(str::to_string);
        let board = DfuBoard {
            id: id_of(d),
            vendor_id: d.vendor_id(),
            product_id: d.product_id(),
            product,
            serial,
            layout: layout.name.clone(),
            sectors: layout.summary(),
            flash_start: layout.start(),
            flash_size: layout.flash_size(),
            family: layout.family(d.vendor_id()),
            transfer_size: transfer,
        };
        Ok((
            super::Dfu::new(UsbIo { iface, number }, layout, transfer),
            board,
        ))
    }

    /// Wait up to `wait` for a board in DFU mode and open it. `tick(time
    /// left)` about twice a second. A device that is found but can't be
    /// opened (no WinUSB driver on Windows, no permission on Linux) fails
    /// at once with [`Error::DfuAccess`], so the UI can say what to do.
    ///
    /// With `id` (from an earlier find) only that device is opened, so a
    /// board swapped in meanwhile is never written. Without it, two boards
    /// in DFU mode at once are refused rather than picking one.
    pub fn find(
        wait: Duration,
        id: Option<&str>,
        cancel: &std::sync::atomic::AtomicBool,
        tick: &dyn Fn(Duration),
    ) -> Result<(super::Dfu<UsbIo>, DfuBoard), Error> {
        let deadline = Instant::now() + wait;
        let mut last_tick: Option<Instant> = None;
        let mut access_err: Option<(Instant, Error)> = None;
        loop {
            if cancel.load(std::sync::atomic::Ordering::Relaxed) {
                return Err(Error::Cancelled);
            }
            let now = Instant::now();
            if last_tick.is_none_or(|t| now.duration_since(t) >= Duration::from_millis(500)) {
                last_tick = Some(now);
                tick(deadline.saturating_duration_since(now));
            }
            let mut found: Vec<nusb::DeviceInfo> = candidates()
                .into_iter()
                .filter(|d| id.is_none_or(|id| id_of(d) == id))
                .collect();
            if id.is_none() && found.len() > 1 {
                return Err(Error::DfuMany);
            }
            for d in found.drain(..) {
                match open(&d) {
                    Ok(x) => return Ok(x),
                    Err(e @ Error::DfuAccess(_)) => {
                        log::info!(
                            "DFU device {:04x}:{:04x}: {e}",
                            d.vendor_id(),
                            d.product_id()
                        );
                        // Windows binds the driver a moment after the device
                        // shows up: give it two seconds before giving up.
                        let first = access_err.as_ref().map(|(t, _)| *t).unwrap_or(now);
                        if now.duration_since(first) > Duration::from_secs(2) {
                            return Err(e);
                        }
                        access_err = Some((first, e));
                    }
                    Err(e) => log::info!(
                        "DFU device {:04x}:{:04x}: {e}",
                        d.vendor_id(),
                        d.product_id()
                    ),
                }
            }
            if Instant::now() >= deadline {
                return Err(access_err.map(|(_, e)| e).unwrap_or(Error::NoDfu));
            }
            std::thread::sleep(Duration::from_millis(300));
        }
    }

    /// Whether a DFU device is on USB at all (no open), and its Windows
    /// driver name if the OS says.
    pub fn present() -> Option<(u16, u16, Option<String>)> {
        candidates().first().map(|d| {
            #[cfg(target_os = "windows")]
            let driver = d.driver().map(str::to_string);
            #[cfg(not(target_os = "windows"))]
            let driver = None;
            (d.vendor_id(), d.product_id(), driver)
        })
    }
}

#[cfg(test)]
pub(crate) mod fake {
    //! A DfuSe chip in memory: flash with sectors, DFU states, poll delays,
    //! the rule that flash only goes from erased (0xFF) to written.
    use super::*;
    use std::sync::{Arc, Mutex};

    pub struct Chip {
        pub layout: Layout,
        pub mem: Vec<u8>,
        pub state: State,
        pub status: u8,
        pub addr: u32,
        pending: Option<(u16, Vec<u8>)>,
        pub left: bool,
        pub erases: Vec<u32>,
        pub read_protected: bool,
        pub transfer: usize,
    }

    impl Chip {
        pub fn new(layout: &str) -> Self {
            let layout = Layout::parse(layout).unwrap();
            let size = layout.regions.last().unwrap().end() - layout.start() as u64;
            Chip {
                mem: vec![0x5A; size as usize],
                layout,
                state: State::Idle,
                status: 0,
                addr: 0,
                pending: None,
                left: false,
                erases: Vec::new(),
                read_protected: false,
                transfer: 2048,
            }
        }

        fn off(&self, a: u32) -> Option<usize> {
            let s = self.layout.start();
            (a >= s && ((a - s) as usize) < self.mem.len()).then(|| (a - s) as usize)
        }

        fn fail(&mut self, code: u8) {
            self.status = code;
            self.state = State::Error;
        }

        fn execute(&mut self) {
            let Some((block, data)) = self.pending.take() else {
                return;
            };
            if block == 0 {
                if data.len() < 5 {
                    return self.fail(0x0F);
                }
                let addr = u32::from_le_bytes(data[1..5].try_into().unwrap());
                match data[0] {
                    CMD_SET_ADDRESS => match self.off(addr) {
                        Some(_) => self.addr = addr,
                        None => return self.fail(0x08),
                    },
                    CMD_ERASE => {
                        if self.read_protected {
                            return self.fail(0x0B);
                        }
                        let Some(s) = self
                            .layout
                            .sectors()
                            .find(|s| s.start <= addr && addr < s.start + s.size)
                        else {
                            return self.fail(0x08);
                        };
                        let o = self.off(s.start).unwrap();
                        self.mem[o..o + s.size as usize].fill(0xFF);
                        self.erases.push(s.start);
                    }
                    _ => return self.fail(0x0F),
                }
            } else {
                let a = self.addr + (block as u32 - 2) * self.transfer as u32;
                let Some(o) = self.off(a) else {
                    return self.fail(0x08);
                };
                for (i, b) in data.iter().enumerate() {
                    // Writing over something not erased: programming fails.
                    if self.mem[o + i] != 0xFF {
                        return self.fail(0x06);
                    }
                    self.mem[o + i] = *b;
                }
            }
            self.state = State::DnloadIdle;
        }
    }

    #[derive(Clone)]
    pub struct FakeIo(pub Arc<Mutex<Chip>>);

    impl DfuIo for FakeIo {
        fn control_out(
            &mut self,
            request: u8,
            value: u16,
            data: &[u8],
            _: Duration,
        ) -> Result<(), Error> {
            let mut c = self.0.lock().unwrap();
            if c.left {
                return Err(Error::Dfu("USB: gone".into()));
            }
            match request {
                DNLOAD => {
                    if !matches!(c.state, State::Idle | State::DnloadIdle) {
                        c.fail(0x0F);
                        return Err(Error::Dfu("USB: stall".into()));
                    }
                    c.pending = Some((value, data.to_vec()));
                    c.state = State::DnloadSync;
                }
                CLRSTATUS => {
                    c.status = 0;
                    c.state = State::Idle;
                }
                ABORT => c.state = State::Idle,
                _ => return Err(Error::Dfu("USB: stall".into())),
            }
            Ok(())
        }

        fn control_in(
            &mut self,
            request: u8,
            value: u16,
            len: u16,
            _: Duration,
        ) -> Result<Vec<u8>, Error> {
            let mut c = self.0.lock().unwrap();
            if c.left {
                return Err(Error::Dfu("USB: gone".into()));
            }
            match request {
                GETSTATUS => {
                    let poll = match c.state {
                        // First status after a download: busy, then done.
                        // A zero-length download, then status: leave DFU.
                        State::DnloadSync if c.pending.as_ref().is_some_and(|p| p.1.is_empty()) => {
                            c.pending = None;
                            c.left = true;
                            c.state = State::Manifest;
                            0
                        }
                        State::DnloadSync => {
                            c.state = State::DnBusy;
                            1
                        }
                        State::DnBusy => {
                            c.execute();
                            0
                        }
                        State::ManifestSync => {
                            c.state = State::Manifest;
                            0
                        }
                        _ => 0,
                    };
                    Ok(vec![c.status, poll, 0, 0, c.state.code(), 0])
                }
                UPLOAD => {
                    if c.state != State::Idle && c.state != State::UploadIdle {
                        c.fail(0x0F);
                        return Err(Error::Dfu("USB: stall".into()));
                    }
                    if c.read_protected {
                        c.fail(0x0B);
                        return Err(Error::Dfu("USB: stall".into()));
                    }
                    c.state = State::UploadIdle;
                    let a = c.addr + (value as u32 - 2) * c.transfer as u32;
                    let o = c.off(a).unwrap();
                    let end = (o + len as usize).min(c.mem.len());
                    Ok(c.mem[o..end].to_vec())
                }
                _ => Err(Error::Dfu("USB: stall".into())),
            }
        }
    }
}

/// Phone and tablet builds never flash over USB: the same calls, always "not found".
#[cfg(any(target_os = "android", target_os = "ios"))]
pub mod usb {
    use std::time::Duration;

    use super::{DfuBoard, DfuIo};
    use crate::Error;

    pub const KNOWN: &[(u16, u16)] = &[];

    pub struct UsbIo;

    impl DfuIo for UsbIo {
        fn control_out(&mut self, _r: u8, _v: u16, _d: &[u8], _t: Duration) -> Result<(), Error> {
            Err(Error::Dfu("USB is not available in this build".into()))
        }
        fn control_in(&mut self, _r: u8, _v: u16, _l: u16, _t: Duration) -> Result<Vec<u8>, Error> {
            Err(Error::Dfu("USB is not available in this build".into()))
        }
    }

    pub fn find(
        _wait: Duration,
        _id: Option<&str>,
        _cancel: &std::sync::atomic::AtomicBool,
        _tick: &dyn Fn(Duration),
    ) -> Result<(super::Dfu<UsbIo>, DfuBoard), Error> {
        Err(Error::Dfu("USB is not available in this build".into()))
    }

    pub fn present() -> Option<(u16, u16, Option<String>)> {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::fake::*;
    use super::*;
    use crate::flash_image::Segment;
    use std::sync::{Arc, Mutex};

    const F405: &str = "@Internal Flash  /0x08000000/04*016Kg,01*064Kg,07*128Kg";
    const H743: &str = "@Internal Flash   /0x08000000/8*128Kg/0x08100000/8*128Kg";

    #[test]
    fn layouts() {
        let l = Layout::parse(F405).unwrap();
        assert_eq!(l.name, "Internal Flash");
        assert_eq!(l.flash_size(), 1024 * 1024);
        assert_eq!(l.summary(), "4×16K, 1×64K, 7×128K");
        assert_eq!(l.family(0x0483), Some("F4"));
        assert!(l.is_internal_flash());
        let s: Vec<_> = l.sectors().map(|s| s.start).collect();
        assert_eq!(
            &s[..6],
            &[
                0x0800_0000,
                0x0800_4000,
                0x0800_8000,
                0x0800_C000,
                0x0801_0000,
                0x0802_0000
            ]
        );

        let h = Layout::parse(H743).unwrap();
        assert_eq!(h.regions.len(), 2);
        assert_eq!(h.flash_size(), 2 * 1024 * 1024);
        assert_eq!(h.family(0x0483), Some("H7"));

        let f7 = Layout::parse("@Internal Flash  /0x08000000/04*032Kg,01*128Kg,03*256Kg").unwrap();
        assert_eq!(f7.family(0x0483), Some("F7"));
        assert_eq!(f7.flash_size(), 1024 * 1024);

        let opt = Layout::parse("@Option Bytes  /0x1FFFC000/01*016 e").unwrap();
        assert!(!opt.is_internal_flash());
        let r = &opt.regions[0].runs[0];
        assert_eq!(
            (r.size, r.readable, r.erasable, r.writable),
            (16, true, false, true)
        );
        assert!(Layout::parse("not a layout").is_none());
        assert!(Layout::parse("@Flash /0x08000000/4*16Q").is_none());
    }

    fn img(parts: &[(u32, usize, u8)]) -> FlashImage {
        let segs: Vec<Segment> = parts
            .iter()
            .map(|(a, n, v)| Segment {
                addr: *a,
                data: (0..*n).map(|i| v.wrapping_add(i as u8)).collect(),
            })
            .collect();
        FlashImage { segments: segs }
    }

    fn dfu(chip: &Arc<Mutex<Chip>>) -> Dfu<FakeIo> {
        let layout = chip.lock().unwrap().layout.clone();
        Dfu::new(FakeIo(chip.clone()), layout, 2048)
    }

    #[test]
    fn flash_with_bootloader_and_firmware() {
        let chip = Arc::new(Mutex::new(Chip::new(F405)));
        // A board that an earlier tool left in an error state.
        chip.lock().unwrap().state = State::Error;
        chip.lock().unwrap().status = 0x0E;
        let image = img(&[(0x0800_0000, 15_000, 1), (0x0800_4000, 70_000, 7)]);
        let mut d = dfu(&chip);
        let stages = Mutex::new(Vec::new());
        d.flash(
            &image,
            false,
            &|s, done, total| stages.lock().unwrap().push((s, done, total)),
            &AtomicBool::new(false),
        )
        .unwrap();
        d.leave();
        let c = chip.lock().unwrap();
        // 16K + 16K + 16K + 16K (to 0x08010000) + the 64K sector.
        assert_eq!(
            c.erases,
            vec![
                0x0800_0000,
                0x0800_4000,
                0x0800_8000,
                0x0800_C000,
                0x0801_0000
            ]
        );
        for seg in &image.segments {
            let o = (seg.addr - 0x0800_0000) as usize;
            assert_eq!(&c.mem[o..o + seg.data.len()], &seg.data[..]);
        }
        // Past the image: erased, never written.
        assert_eq!(c.mem[0x0801_8000 - 0x0800_0000], 0xFF);
        // Beyond the erased sectors: untouched (parameters stay).
        assert_eq!(c.mem[0x0802_0000 - 0x0800_0000], 0x5A);
        assert!(c.left);
        let st = stages.lock().unwrap();
        assert!(st.contains(&(Stage::Erase, 5, 5)));
        assert!(st.contains(&(Stage::Verify, 85_000, 85_000)));
    }

    #[test]
    fn erase_all_for_a_bootloader_only() {
        let chip = Arc::new(Mutex::new(Chip::new(F405)));
        let mut d = dfu(&chip);
        d.flash(
            &img(&[(0x0800_0000, 4096, 3)]),
            true,
            &|_, _, _| {},
            &AtomicBool::new(false),
        )
        .unwrap();
        let c = chip.lock().unwrap();
        assert_eq!(c.erases.len(), 12);
        assert!(c.mem[4096..].iter().all(|b| *b == 0xFF));
    }

    #[test]
    fn refuses_what_does_not_fit() {
        let chip = Arc::new(Mutex::new(Chip::new(F405)));
        let mut d = dfu(&chip);
        let big = img(&[(0x0800_0000, 1024 * 1024 + 64, 0)]);
        assert!(matches!(
            d.flash(&big, false, &|_, _, _| {}, &AtomicBool::new(false)),
            Err(Error::TooBig { .. })
        ));
        let elsewhere = img(&[(0x2000_0000, 64, 0)]);
        assert!(d
            .flash(&elsewhere, false, &|_, _, _| {}, &AtomicBool::new(false))
            .is_err());
        // Nothing erased.
        assert!(chip.lock().unwrap().erases.is_empty());
    }

    #[test]
    fn cancel_before_erase() {
        let chip = Arc::new(Mutex::new(Chip::new(H743)));
        let mut d = dfu(&chip);
        let r = d.flash(
            &img(&[(0x0800_0000, 64, 0)]),
            false,
            &|_, _, _| {},
            &AtomicBool::new(true),
        );
        assert!(matches!(r, Err(Error::Cancelled)));
        assert!(chip.lock().unwrap().erases.is_empty());
    }

    #[test]
    fn read_protected_chip_reports_why() {
        let chip = Arc::new(Mutex::new(Chip::new(F405)));
        chip.lock().unwrap().read_protected = true;
        let mut d = dfu(&chip);
        let e = d
            .flash(
                &img(&[(0x0800_0000, 64, 0)]),
                false,
                &|_, _, _| {},
                &AtomicBool::new(false),
            )
            .unwrap_err();
        assert!(e.to_string().contains("read-protected"), "{e}");
    }

    #[test]
    fn retry_after_a_failed_write_works() {
        // A write over non-erased flash fails; a second full run succeeds.
        let chip = Arc::new(Mutex::new(Chip::new(H743)));
        let mut d = dfu(&chip);
        let e = d.write_block(0x0800_0000, &[1; 32]).unwrap_err();
        assert!(e.to_string().contains("programming failed"), "{e}");
        d.flash(
            &img(&[(0x0800_0000, 5000, 9)]),
            false,
            &|_, _, _| {},
            &AtomicBool::new(false),
        )
        .unwrap();
        assert_eq!(chip.lock().unwrap().erases, vec![0x0800_0000]);
    }
}
