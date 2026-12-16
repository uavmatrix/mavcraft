//! SiK firmware update through the radio's bootloader.
//!
//! `AT&UPDATE` reboots the radio into its bootloader, which talks a small
//! binary protocol at 115200 baud: every command ends with `EOC` (0x20) and
//! is answered with `INSYNC OK` (0x12 0x10). Firmware comes as Intel HEX
//! (`.ihx`). Only the Si1000-based boards (3DR, Holybro, HM-TRP, RFD900,
//! RFD900A/U/P) use this bootloader; the RFD900x family has its own and is
//! refused before anything is erased.

use std::collections::BTreeMap;
use std::time::Duration;

use serde::Serialize;

use super::at::Session;
use super::{board_name, Port, Result, Side, SikError};

const OK: u8 = 0x10;
const INSYNC: u8 = 0x12;
const EOC: u8 = 0x20;
const GET_SYNC: u8 = 0x21;
const GET_DEVICE: u8 = 0x22;
const CHIP_ERASE: u8 = 0x23;
const LOAD_ADDRESS: u8 = 0x24;
const PROG_MULTI: u8 = 0x27;
const READ_MULTI: u8 = 0x28;
const REBOOT: u8 = 0x30;

/// Bytes per program command; more upsets some USB-serial adapters.
const PROG_CHUNK: usize = 32;
const READ_CHUNK: usize = 255;
const BOOT_BAUD: u32 = 115200;

/// A firmware image: contiguous runs of bytes by start address.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Image {
    pub runs: BTreeMap<u32, Vec<u8>>,
    /// Addresses above 64 KiB: the bootloader needs 24-bit addresses.
    pub banked: bool,
}

impl Image {
    pub fn len(&self) -> usize {
        self.runs.values().map(Vec::len).sum()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    /// Parse Intel HEX. Data (00), end (01) and extended linear address (04)
    /// records are used; others are skipped. Checksums are checked.
    pub fn parse_ihx(text: &str) -> Result<Image> {
        let bad = |n: usize, why: &str| SikError::Firmware(format!("line {n}: {why}"));
        let mut upper: u32 = 0;
        let mut img = Image::default();
        let mut bytes: BTreeMap<u32, u8> = BTreeMap::new();
        let mut ended = false;
        for (i, line) in text.lines().enumerate() {
            let n = i + 1;
            let line = line.trim();
            let Some(hex) = line.strip_prefix(':') else {
                continue;
            };
            if hex.len() < 10 || hex.len() % 2 != 0 {
                return Err(bad(n, "bad length"));
            }
            let raw: Vec<u8> = (0..hex.len())
                .step_by(2)
                .map(|j| u8::from_str_radix(&hex[j..j + 2], 16))
                .collect::<std::result::Result<_, _>>()
                .map_err(|_| bad(n, "not hex"))?;
            let len = raw[0] as usize;
            if raw.len() != len + 5 {
                return Err(bad(n, "length mismatch"));
            }
            if raw.iter().fold(0u8, |a, b| a.wrapping_add(*b)) != 0 {
                return Err(bad(n, "checksum"));
            }
            let addr = (raw[1] as u32) << 8 | raw[2] as u32;
            let data = &raw[4..4 + len];
            match raw[3] {
                0 => {
                    for (k, b) in data.iter().enumerate() {
                        bytes.insert((upper << 16) + addr + k as u32, *b);
                    }
                }
                1 => {
                    ended = true;
                    break;
                }
                4 if len == 2 => {
                    upper = (data[0] as u32) << 8 | data[1] as u32;
                    if upper != 0 {
                        img.banked = true;
                    }
                }
                _ => {}
            }
        }
        if !ended {
            return Err(SikError::Firmware("no end record".into()));
        }
        if bytes.is_empty() {
            return Err(SikError::Firmware("no data".into()));
        }
        let mut start = None::<u32>;
        let mut run: Vec<u8> = Vec::new();
        let mut prev = 0u32;
        for (a, b) in bytes {
            if start.is_some() && a != prev + 1 {
                img.runs.insert(start.unwrap(), std::mem::take(&mut run));
                start = None;
            }
            if start.is_none() {
                start = Some(a);
            }
            run.push(b);
            prev = a;
        }
        if let Some(s) = start {
            img.runs.insert(s, run);
        }
        Ok(img)
    }
}

/// File name of the stable SiK firmware for a board.
pub fn firmware_file(board: u8) -> Option<&'static str> {
    Some(match board {
        0x4e => "radio~hm_trp.ihx",
        0x4d => "radio~rf50.ihx",
        0x42 => "radio~rfd900.ihx",
        0x43 => "radio~rfd900a.ihx",
        0x81 => "radio~rfd900u.ihx",
        0x82 => "radio~rfd900p.ihx",
        _ => return None,
    })
}

/// Where the stable SiK firmware for a board is published.
pub fn firmware_url(board: u8) -> Option<String> {
    firmware_file(board).map(|f| format!("https://firmware.ardupilot.org/SiK/stable/{f}"))
}

/// Download a SiK firmware image.
pub fn download(url: &str) -> Result<Image> {
    let text = ureq::get(url)
        .call()
        .map_err(|e| SikError::Firmware(format!("download failed: {e}")))?
        .into_body()
        .with_config()
        .limit(1 << 20)
        .read_to_string()
        .map_err(|e| SikError::Firmware(format!("download failed: {e}")))?;
    Image::parse_ihx(&text)
}

/// Progress of a firmware update.
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(tag = "stage", rename_all = "camelCase")]
pub enum FlashProgress {
    Bootloader,
    Erase,
    Program { done: usize, total: usize },
    Verify { done: usize, total: usize },
    Reboot,
}

impl<P: Port> Session<P> {
    fn boot_send(&mut self, data: &[u8]) -> Result<()> {
        self.port().write_all(data)?;
        Ok(())
    }

    fn boot_read(&mut self, n: usize, timeout: Duration) -> Result<Vec<u8>> {
        let mut out = Vec::with_capacity(n);
        let start = self.port().now_ms();
        let mut buf = [0u8; 256];
        while out.len() < n {
            if self.port().now_ms() > start + timeout.as_millis() as u64 {
                return Err(SikError::Firmware(
                    "the bootloader stopped answering".into(),
                ));
            }
            let want = (n - out.len()).min(buf.len());
            let got = self
                .port()
                .read(&mut buf[..want], Duration::from_millis(100))?;
            out.extend_from_slice(&buf[..got]);
        }
        Ok(out)
    }

    fn boot_sync(&mut self, timeout: Duration) -> Result<()> {
        let r = self.boot_read(2, timeout)?;
        if r != [INSYNC, OK] {
            return Err(SikError::Firmware(format!(
                "unexpected bootloader answer {:02x} {:02x}",
                r[0], r[1]
            )));
        }
        Ok(())
    }

    /// Whether the bootloader answers GET_SYNC.
    fn boot_hello(&mut self) -> bool {
        let _ = self.boot_send(&[0u8; PROG_CHUNK + 2]);
        self.port().sleep(Duration::from_millis(50));
        let _ = self.port().clear_input();
        self.boot_send(&[GET_SYNC, EOC]).is_ok()
            && self.boot_sync(Duration::from_millis(500)).is_ok()
    }

    fn boot_address(&mut self, addr: u32, banked: bool) -> Result<()> {
        let mut cmd = vec![LOAD_ADDRESS, addr as u8, (addr >> 8) as u8];
        if banked {
            cmd.push((addr >> 16) as u8);
        }
        cmd.push(EOC);
        self.boot_send(&cmd)?;
        self.boot_sync(Duration::from_secs(1))
    }

    /// Update the ground radio's firmware. The radio must be in command mode
    /// (from [`Session::enter`]), or already in its bootloader. Its board must
    /// be one the SiK bootloader serves, checked before anything is erased.
    /// Settings are kept (the parameter area isn't erased).
    pub fn flash(&mut self, img: &Image, mut progress: impl FnMut(FlashProgress)) -> Result<u8> {
        if img.is_empty() {
            return Err(SikError::Firmware("empty image".into()));
        }
        let at_baud = self.port().baud();
        progress(FlashProgress::Bootloader);
        if self.in_command_mode() {
            let board = self.info(Side::Local)?.board;
            if board.and_then(board_name).is_none() {
                return Err(SikError::Firmware(format!(
                    "unsupported board {}",
                    board.map(|b| format!("0x{b:02x}")).unwrap_or("?".into())
                )));
            }
            self.enter_bootloader()?;
        }
        self.port().set_baud(BOOT_BAUD)?;
        let mut synced = false;
        for _ in 0..5 {
            if self.boot_hello() {
                synced = true;
                break;
            }
            self.port().sleep(Duration::from_millis(300));
        }
        if !synced {
            self.port().set_baud(at_baud)?;
            return Err(SikError::Firmware("no answer from the bootloader".into()));
        }
        self.boot_send(&[GET_DEVICE, EOC])?;
        let dev = self.boot_read(2, Duration::from_secs(1))?;
        self.boot_sync(Duration::from_secs(1))?;
        let board = dev[0];
        if board_name(board).is_none() {
            // Leave the bootloader untouched and boot the old firmware.
            let _ = self.boot_send(&[REBOOT]);
            self.port().set_baud(at_baud)?;
            return Err(SikError::Firmware(format!(
                "unsupported board 0x{board:02x}"
            )));
        }
        self.check_cancel()?;

        progress(FlashProgress::Erase);
        self.boot_send(&[CHIP_ERASE, EOC])?;
        self.boot_sync(Duration::from_secs(10))?;

        let total = img.len();
        let mut done = 0;
        for (addr, data) in &img.runs {
            self.boot_address(*addr, img.banked)?;
            for chunk in data.chunks(PROG_CHUNK) {
                let mut cmd = Vec::with_capacity(chunk.len() + 3);
                cmd.push(PROG_MULTI);
                cmd.push(chunk.len() as u8);
                cmd.extend_from_slice(chunk);
                cmd.push(EOC);
                self.boot_send(&cmd)?;
                self.boot_sync(Duration::from_secs(2))?;
                done += chunk.len();
                progress(FlashProgress::Program { done, total });
            }
        }

        let mut done = 0;
        for (addr, data) in &img.runs {
            self.boot_address(*addr, img.banked)?;
            for chunk in data.chunks(READ_CHUNK) {
                self.boot_send(&[READ_MULTI, chunk.len() as u8, EOC])?;
                let back = self.boot_read(chunk.len(), Duration::from_secs(2))?;
                self.boot_sync(Duration::from_secs(1))?;
                if back != chunk {
                    return Err(SikError::Firmware(format!(
                        "verify failed near 0x{:x}",
                        addr + done as u32
                    )));
                }
                done += chunk.len();
                progress(FlashProgress::Verify { done, total });
            }
        }

        progress(FlashProgress::Reboot);
        self.boot_send(&[REBOOT])?;
        self.port().set_baud(at_baud)?;
        self.port().sleep(Duration::from_millis(2000));
        Ok(board)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sik::sim::{Mode, SimPair};

    fn ihx(records: &[(u8, u16, &[u8])]) -> String {
        let mut s = String::new();
        for (kind, addr, data) in records {
            let mut raw = vec![data.len() as u8, (addr >> 8) as u8, *addr as u8, *kind];
            raw.extend_from_slice(data);
            let sum = raw.iter().fold(0u8, |a, b| a.wrapping_add(*b));
            raw.push(sum.wrapping_neg());
            s.push(':');
            for b in raw {
                s.push_str(&format!("{b:02X}"));
            }
            s.push('\n');
        }
        s
    }

    fn sample() -> Image {
        let data: Vec<u8> = (0..300u32).map(|i| (i * 7) as u8).collect();
        let mut recs: Vec<(u8, u16, &[u8])> = Vec::new();
        for (i, c) in data.chunks(16).enumerate() {
            recs.push((0, 0x0400 + (i * 16) as u16, c));
        }
        recs.push((0, 0x2000, &[1, 2, 3]));
        recs.push((1, 0, &[]));
        Image::parse_ihx(&ihx(&recs)).unwrap()
    }

    #[test]
    fn parses_intel_hex_into_runs() {
        let img = sample();
        assert_eq!(img.runs.len(), 2);
        assert_eq!(img.runs[&0x0400].len(), 300);
        assert_eq!(img.runs[&0x2000], vec![1, 2, 3]);
        assert!(!img.banked);
        let banked = ihx(&[(4, 0, &[0, 1]), (0, 0x10, &[9]), (1, 0, &[])]);
        let b = Image::parse_ihx(&banked).unwrap();
        assert!(b.banked);
        assert_eq!(b.runs[&0x10010], vec![9]);
    }

    #[test]
    fn rejects_broken_hex() {
        assert!(Image::parse_ihx(":0100000001FF\n").is_err()); // checksum
        assert!(Image::parse_ihx(&ihx(&[(0, 0, &[1])])).is_err()); // no end
        assert!(Image::parse_ihx(&ihx(&[(1, 0, &[])])).is_err()); // no data
        assert!(Image::parse_ihx(":zz\n").is_err());
    }

    #[test]
    fn flashes_and_verifies_through_the_bootloader() {
        let pair = SimPair::new();
        let mut s = Session::new(pair.port(57600));
        s.enter().unwrap();
        let img = sample();
        let mut stages = Vec::new();
        let board = s
            .flash(&img, |p| {
                if !matches!(stages.last(), Some(l) if std::mem::discriminant(l) == std::mem::discriminant(&p)) {
                    stages.push(p);
                }
            })
            .unwrap();
        assert_eq!(board, 0x4e);
        assert_eq!(stages.len(), 5);
        assert_eq!(s.port().baud(), 57600);
        pair.with(|p| {
            assert_eq!(p.ground.mode, Mode::Data);
            assert_eq!(p.ground.flash.len(), 303);
            assert_eq!(p.ground.flash[&0x0401], 7);
            assert_eq!(p.ground.flash[&0x2002], 3);
            // Settings survive the update.
            assert_eq!(p.ground.get("NETID"), Some(25));
        });
        // The radio answers again afterwards.
        s.enter().unwrap();
        assert!(s.info(Side::Local).unwrap().banner.contains("SiK"));
    }

    #[test]
    fn unknown_board_is_refused_before_erasing() {
        let pair = SimPair::new();
        pair.with(|p| p.ground.board = 0x99);
        let mut s = Session::new(pair.port(57600));
        s.enter().unwrap();
        assert!(matches!(
            s.flash(&sample(), |_| {}),
            Err(SikError::Firmware(_))
        ));
        pair.with(|p| {
            assert_ne!(p.ground.mode, Mode::Bootloader);
            assert!(p.ground.flash.is_empty());
        });
    }

    #[test]
    fn firmware_names() {
        assert_eq!(
            firmware_url(0x4e).as_deref(),
            Some("https://firmware.ardupilot.org/SiK/stable/radio~hm_trp.ihx")
        );
        assert!(firmware_url(0x99).is_none());
    }
}
