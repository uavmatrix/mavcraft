//! A command-mode session with a SiK radio.
//!
//! `+++` (after a second of silence) puts the radio on the port into command
//! mode; it answers `OK`. Commands are lines ending in CR LF and the radio
//! echoes them. `AT...` acts on this radio, `RT...` is relayed over the air
//! to the other one, whose answer comes back a little later (or never, if
//! the air radio is off or out of range). `ATO` goes back to data mode and
//! `ATZ` reboots.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use super::{parse_link_report, parse_registers, LinkReport, Port, RadioInfo, Register, Result};
use super::{Side, SikError};

/// Baud rates tried when the radio doesn't answer at the one given, most
/// common first.
pub const BAUDS: &[u32] = &[57600, 115200, 38400, 19200, 9600, 230400, 460800];

/// Silence the radio needs before and after `+++`.
const GUARD: Duration = Duration::from_millis(1100);

pub struct Session<P: Port> {
    port: P,
    in_command: bool,
    cancel: Arc<AtomicBool>,
}

/// How long to wait for an answer.
#[derive(Clone, Copy)]
struct Wait {
    total: Duration,
    /// Stop this long after the last byte, once something came.
    idle: Duration,
    /// Stop as soon as a line `OK` or `ERROR` arrives.
    until_status: bool,
}

impl Wait {
    fn local(until_status: bool) -> Self {
        Wait {
            total: Duration::from_millis(1200),
            idle: Duration::from_millis(250),
            until_status,
        }
    }
    fn remote(until_status: bool) -> Self {
        Wait {
            total: Duration::from_millis(2500),
            idle: Duration::from_millis(500),
            until_status,
        }
    }
}

/// Printable lines of an answer, without the echoed command.
fn answer_lines(raw: &[u8], cmd: &str) -> Vec<String> {
    let text: String = raw
        .iter()
        .map(|&b| {
            if b == b'\r' || b == b'\n' || (0x20..0x7f).contains(&b) {
                b as char
            } else {
                ' '
            }
        })
        .collect();
    text.split(['\r', '\n'])
        .map(|l| l.trim())
        // RFD firmware prefixes relayed answers with the node: "[1] OK".
        .map(|l| {
            if l.starts_with('[') {
                l.split_once(']').map(|(_, r)| r.trim()).unwrap_or(l)
            } else {
                l
            }
        })
        .filter(|l| !l.is_empty() && !l.eq_ignore_ascii_case(cmd))
        .map(str::to_string)
        .collect()
}

impl<P: Port> Session<P> {
    pub fn new(port: P) -> Self {
        Session {
            port,
            in_command: false,
            cancel: Arc::new(AtomicBool::new(false)),
        }
    }

    /// Set to stop a long operation (write, firmware) at the next step.
    pub fn cancel_flag(&self) -> Arc<AtomicBool> {
        self.cancel.clone()
    }

    pub fn port(&mut self) -> &mut P {
        &mut self.port
    }

    pub fn into_port(self) -> P {
        self.port
    }

    pub fn in_command_mode(&self) -> bool {
        self.in_command
    }

    pub(crate) fn check_cancel(&self) -> Result<()> {
        if self.cancel.load(Ordering::SeqCst) {
            return Err(SikError::Cancelled);
        }
        Ok(())
    }

    fn read_for(&mut self, wait: Wait, mut done: impl FnMut(&[u8]) -> bool) -> Result<Vec<u8>> {
        let start = self.port.now_ms();
        let total = wait.total.as_millis() as u64;
        let mut got = Vec::new();
        let mut last = None::<u64>;
        let mut buf = [0u8; 512];
        loop {
            let now = self.port.now_ms();
            if now >= start + total {
                break;
            }
            if let Some(t) = last {
                if now >= t + wait.idle.as_millis() as u64 {
                    break;
                }
            }
            let left = (start + total - now).min(50);
            let n = self
                .port
                .read(&mut buf, Duration::from_millis(left.max(1)))?;
            if n > 0 {
                got.extend_from_slice(&buf[..n]);
                last = Some(self.port.now_ms());
                if done(&got) {
                    break;
                }
            }
        }
        Ok(got)
    }

    /// Put the radio into command mode at the port's current baud rate.
    pub fn enter(&mut self) -> Result<()> {
        if self.in_command && self.ping() {
            return Ok(());
        }
        self.in_command = false;
        self.port.sleep(GUARD);
        self.port.clear_input()?;
        self.port.write_all(b"+++")?;
        let ok = self.read_for(
            Wait {
                total: Duration::from_millis(1600),
                idle: Duration::from_millis(1600),
                until_status: true,
            },
            |b| b.windows(2).any(|w| w == b"OK"),
        )?;
        let answered = ok.windows(2).any(|w| w == b"OK");
        // Either `+++` worked, or the radio was already in command mode
        // (then `+++` was just typed text): an `AT` answers OK both ways.
        if answered || self.ping() {
            self.in_command = true;
            self.port.clear_input()?;
            return Ok(());
        }
        Err(SikError::NoRadio)
    }

    /// Try `enter` at the port's baud, then at the common SiK rates. Returns
    /// the baud rate the radio answered at.
    pub fn enter_any_baud(&mut self) -> Result<u32> {
        let first = self.port.baud();
        let mut tried = Vec::new();
        for baud in std::iter::once(first).chain(BAUDS.iter().copied()) {
            if tried.contains(&baud) {
                continue;
            }
            tried.push(baud);
            self.check_cancel()?;
            self.port.set_baud(baud)?;
            if self.enter().is_ok() {
                return Ok(baud);
            }
        }
        self.port.set_baud(first)?;
        Err(SikError::NoRadio)
    }

    /// `AT` answered `OK`: the radio is in command mode.
    fn ping(&mut self) -> bool {
        let _ = self.port.clear_input();
        self.raw(Side::Local, "", true)
            .map(|l| l.iter().any(|l| l == "OK"))
            .unwrap_or(false)
    }

    /// Send `AT<cmd>` or `RT<cmd>` and return the answer's lines.
    fn raw(&mut self, side: Side, cmd: &str, until_status: bool) -> Result<Vec<String>> {
        let line = format!("{}{}", side.prefix(), cmd);
        self.port.write_all(format!("{line}\r\n").as_bytes())?;
        let wait = match side {
            Side::Local => Wait::local(until_status),
            Side::Remote => Wait::remote(until_status),
        };
        let raw = self.read_for(wait, |b| {
            if !wait.until_status {
                return false;
            }
            answer_lines(b, &line)
                .iter()
                .any(|l| l == "OK" || l == "ERROR")
        })?;
        Ok(answer_lines(&raw, &line))
    }

    /// A command, sent again (up to 3 times) when the air radio's answer is
    /// lost. `want` decides whether an answer counts.
    fn command(
        &mut self,
        side: Side,
        cmd: &str,
        until_status: bool,
        want: impl Fn(&[String]) -> bool,
    ) -> Result<Vec<String>> {
        if !self.in_command {
            return Err(SikError::NoRadio);
        }
        let tries = if side == Side::Remote { 3 } else { 2 };
        let mut last = Vec::new();
        for _ in 0..tries {
            self.check_cancel()?;
            last = self.raw(side, cmd, until_status)?;
            if want(&last) {
                return Ok(last);
            }
            if last.iter().any(|l| l == "ERROR") {
                return Err(SikError::Rejected(format!("{}{cmd}", side.prefix())));
            }
        }
        if side == Side::Remote && last.is_empty() {
            return Err(SikError::NoRemote);
        }
        Err(SikError::Rejected(format!("{}{cmd}", side.prefix())))
    }

    fn ok(&mut self, side: Side, cmd: &str) -> Result<()> {
        self.command(side, cmd, true, |l| l.iter().any(|l| l == "OK"))
            .map(|_| ())
    }

    /// Whether the air radio answers (`RTI`), with one quick try.
    pub fn remote_present(&mut self) -> bool {
        if !self.in_command {
            return false;
        }
        self.raw(Side::Remote, "I", false)
            .map(|l| l.iter().any(|l| l.contains("SiK") || l.contains(" on ")))
            .unwrap_or(false)
    }

    /// Read everything about one radio.
    pub fn info(&mut self, side: Side) -> Result<RadioInfo> {
        let banner = self
            .command(side, "I", false, |l| !l.is_empty())?
            .into_iter()
            .find(|l| l != "OK")
            .unwrap_or_default();
        let number = |l: &[String]| -> Option<u8> {
            l.iter().find_map(|s| {
                let s = s.trim();
                s.strip_prefix("0x")
                    .or_else(|| s.strip_prefix("0X"))
                    .and_then(|h| u8::from_str_radix(h, 16).ok())
                    .or_else(|| s.parse::<u8>().ok())
            })
        };
        let board = self
            .command(side, "I2", false, |l| number(l).is_some())
            .ok()
            .and_then(|l| number(&l));
        let band = self
            .command(side, "I3", false, |l| number(l).is_some())
            .ok()
            .and_then(|l| number(&l));
        let registers = self.registers(side)?;
        // Only RFD firmware knows AT&E; others answer ERROR or nothing.
        let has_key = registers.iter().any(|r| r.name == "ENCRYPTION_LEVEL");
        Ok(RadioInfo {
            banner,
            board,
            band,
            registers,
            has_key,
        })
    }

    /// `ATI5`: every register.
    pub fn registers(&mut self, side: Side) -> Result<Vec<Register>> {
        let lines = self.command(side, "I5", false, |l| {
            !parse_registers(&l.join("\n")).is_empty()
        })?;
        Ok(parse_registers(&lines.join("\n")))
    }

    /// Set one register (`ATS3=25`). Takes effect after save and reboot.
    pub fn set(&mut self, side: Side, reg: &Register, value: i64) -> Result<()> {
        self.ok(side, &format!("{}{}={value}", reg.bank, reg.index))
    }

    /// Keep the registers over a reboot (`AT&W`).
    pub fn save(&mut self, side: Side) -> Result<()> {
        self.ok(side, "&W")
    }

    /// Reboot onto the saved registers (`ATZ`). There is no answer; a local
    /// reboot leaves command mode.
    pub fn reboot(&mut self, side: Side) -> Result<()> {
        let line = format!("{}Z\r\n", side.prefix());
        self.port.write_all(line.as_bytes())?;
        if side == Side::Local {
            self.in_command = false;
        }
        // Give the radio time to take the command before anything else.
        self.port.sleep(Duration::from_millis(300));
        Ok(())
    }

    /// Back to data mode (`ATO`).
    pub fn exit(&mut self) -> Result<()> {
        if self.in_command {
            self.port.write_all(b"ATO\r\n")?;
            self.port.sleep(Duration::from_millis(100));
            self.in_command = false;
        }
        Ok(())
    }

    /// `ATI7`: RSSI and noise at both ends, as this radio sees them.
    pub fn link_report(&mut self) -> Result<Option<LinkReport>> {
        let l = self.command(Side::Local, "I7", false, |l| {
            parse_link_report(&l.join(" ")).is_some()
        });
        Ok(l.ok().and_then(|l| parse_link_report(&l.join(" "))))
    }

    /// Set the AES key (RFD firmware, `AT&E=<32 hex>`). The key is never logged.
    pub fn set_key(&mut self, side: Side, hex: &str) -> Result<()> {
        if hex.len() != 32 || !hex.chars().all(|c| c.is_ascii_hexdigit()) {
            return Err(SikError::Invalid("the key is 32 hex digits".into()));
        }
        self.ok(side, &format!("&E={hex}"))
    }

    /// The AES key (RFD firmware, `AT&E?`), or `None` if the radio has none.
    pub fn key(&mut self, side: Side) -> Result<Option<String>> {
        let is_key = |l: &String| l.len() == 32 && l.chars().all(|c| c.is_ascii_hexdigit());
        match self.command(side, "&E?", false, |l| l.iter().any(is_key)) {
            Ok(l) => Ok(l.into_iter().find(is_key).map(|k| k.to_ascii_uppercase())),
            Err(SikError::Rejected(_)) => Ok(None),
            Err(e) => Err(e),
        }
    }

    /// `AT&UPDATE`: reboot into the bootloader (local radio only).
    pub(crate) fn enter_bootloader(&mut self) -> Result<()> {
        if !self.in_command {
            return Err(SikError::NoRadio);
        }
        self.port.write_all(b"AT&UPDATE\r\n")?;
        self.port.sleep(Duration::from_millis(700));
        self.port.clear_input()?;
        self.in_command = false;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sik::sim::SimPair;

    #[test]
    fn answer_lines_drop_echo_and_noise() {
        let l = answer_lines(
            b"ATI5\r\nS0:FORMAT=25\r\n\x00\xfe junk\r\n[1] OK\r\n",
            "ATI5",
        );
        assert_eq!(l, vec!["S0:FORMAT=25", "junk", "OK"]);
    }

    #[test]
    fn reads_both_radios() {
        let pair = SimPair::new();
        let mut s = Session::new(pair.port(57600));
        s.enter().unwrap();
        let local = s.info(Side::Local).unwrap();
        assert!(local.banner.contains("SiK"));
        assert_eq!(local.board, Some(0x4e));
        assert_eq!(local.band_mhz(), Some(915));
        assert_eq!(local.get("NETID"), Some(25));
        assert!(s.remote_present());
        let remote = s.info(Side::Remote).unwrap();
        assert_eq!(remote.get("NETID"), Some(25));
        assert!(s.link_report().unwrap().is_some());
        s.exit().unwrap();
    }

    #[test]
    fn finds_the_baud_rate() {
        let pair = SimPair::new();
        pair.with(|p| p.ground.serial_baud = 115200);
        let mut s = Session::new(pair.port(57600));
        assert!(s.enter().is_err());
        assert_eq!(s.enter_any_baud().unwrap(), 115200);
    }

    #[test]
    fn no_air_radio() {
        let pair = SimPair::new();
        pair.with(|p| p.air_powered = false);
        let mut s = Session::new(pair.port(57600));
        s.enter().unwrap();
        assert!(!s.remote_present());
        assert_eq!(s.info(Side::Remote), Err(SikError::NoRemote));
    }

    #[test]
    fn nothing_on_the_port() {
        let pair = SimPair::new();
        pair.with(|p| p.ground_powered = false);
        let mut s = Session::new(pair.port(57600));
        assert_eq!(s.enter_any_baud(), Err(SikError::NoRadio));
    }
}
