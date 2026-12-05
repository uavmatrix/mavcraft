//! A simulated pair of SiK radios: the ground radio on a "serial port" and
//! the air radio it reaches over a pretend link. Runs in virtual time (each
//! read or sleep moves the clock), so tests don't wait for guard times and
//! reboots. Faults can be switched on to test the safe-write and rollback
//! paths. Demo mode uses it so the radio page can be tried without hardware.

use std::collections::{BTreeMap, VecDeque};
use std::io;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use super::{must_match, Port, Register};

/// What a radio's serial side is doing.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Mode {
    Data,
    Command,
    Bootloader,
}

#[derive(Debug, Clone)]
pub struct SimRadio {
    pub banner: String,
    pub board: u8,
    pub band: u8,
    /// Registers as edited (ATS).
    pub regs: Vec<Register>,
    /// Registers saved with AT&W.
    pub eeprom: Vec<Register>,
    /// Registers the radio runs on (from the last boot).
    pub active: Vec<Register>,
    /// The serial port's baud rate (from SERIAL_SPEED at boot).
    pub serial_baud: u32,
    pub mode: Mode,
    pub key: String,
    /// The key the radio runs on (from the last boot).
    pub active_key: String,
    /// Flash written through the bootloader.
    pub flash: BTreeMap<u32, u8>,
    pub reboots: u32,
    line: Vec<u8>,
}

fn reg(bank: char, index: u8, name: &str, value: i64) -> Register {
    Register {
        bank,
        index,
        name: name.into(),
        value,
    }
}

/// Registers of a 915 MHz HM-TRP radio (3DR, Holybro) as shipped.
pub fn default_registers() -> Vec<Register> {
    [
        ("FORMAT", 25),
        ("SERIAL_SPEED", 57),
        ("AIR_SPEED", 64),
        ("NETID", 25),
        ("TXPOWER", 20),
        ("ECC", 0),
        ("MAVLINK", 1),
        ("OPPRESEND", 0),
        ("MIN_FREQ", 915_000),
        ("MAX_FREQ", 928_000),
        ("NUM_CHANNELS", 50),
        ("DUTY_CYCLE", 100),
        ("LBT_RSSI", 0),
        ("MANCHESTER", 0),
        ("RTSCTS", 0),
        ("MAX_WINDOW", 131),
    ]
    .iter()
    .enumerate()
    .map(|(i, (n, v))| reg('S', i as u8, n, *v))
    .collect()
}

/// SERIAL_SPEED code to baud rate.
pub fn serial_speed_baud(code: i64) -> u32 {
    match code {
        1 => 1200,
        2 => 2400,
        4 => 4800,
        9 => 9600,
        19 => 19200,
        38 => 38400,
        57 => 57600,
        115 => 115200,
        230 => 230400,
        460 => 460800,
        1000 => 1_000_000,
        _ => 57600,
    }
}

impl SimRadio {
    pub fn hm_trp() -> Self {
        let regs = default_registers();
        SimRadio {
            banner: "SiK 2.0 on HM-TRP".into(),
            board: 0x4e,
            band: 0x91,
            eeprom: regs.clone(),
            active: regs.clone(),
            regs,
            serial_baud: 57600,
            mode: Mode::Data,
            key: "00000000000000000000000000000000".into(),
            active_key: "00000000000000000000000000000000".into(),
            flash: BTreeMap::new(),
            reboots: 0,
            line: Vec::new(),
        }
    }

    pub fn get(&self, name: &str) -> Option<i64> {
        self.regs.iter().find(|r| r.name == name).map(|r| r.value)
    }

    /// Change a register everywhere (RAM, EEPROM and running), as if it had
    /// been set long ago.
    pub fn preset(&mut self, name: &str, value: i64) {
        for set in [&mut self.regs, &mut self.eeprom, &mut self.active] {
            if let Some(r) = set.iter_mut().find(|r| r.name == name) {
                r.value = value;
            }
        }
        if name == "SERIAL_SPEED" {
            self.serial_baud = serial_speed_baud(value);
        }
    }

    fn boot(&mut self) {
        self.regs = self.eeprom.clone();
        self.active = self.eeprom.clone();
        self.active_key = self.key.clone();
        self.mode = Mode::Data;
        self.line.clear();
        self.reboots += 1;
        let speed = self
            .active
            .iter()
            .find(|r| r.name == "SERIAL_SPEED")
            .map(|r| r.value)
            .unwrap_or(57);
        self.serial_baud = serial_speed_baud(speed);
    }

    fn link_key(&self) -> Vec<(String, i64)> {
        self.active
            .iter()
            .filter(|r| must_match(&r.name))
            .map(|r| (r.name.clone(), r.value))
            .collect()
    }
}

#[derive(Debug)]
pub struct PairState {
    pub ground: SimRadio,
    pub air: SimRadio,
    pub ground_powered: bool,
    pub air_powered: bool,
    /// The air radio says OK to RT&W but doesn't save.
    pub air_drops_save: bool,
    /// The air radio ignores RTZ.
    pub air_ignores_reboot: bool,
    /// The two radios can't hear each other whatever their settings
    /// (out of range).
    pub out_of_range: bool,
    now_ms: u64,
    port_baud: u32,
    out: VecDeque<(u64, u8)>,
    last_rx_ms: u64,
    plus: u8,
    plus_ready_at: Option<u64>,
    boot_buf: Vec<u8>,
    boot_addr: u32,
}

impl PairState {
    /// Whether the radios hear each other.
    pub fn link_up(&self) -> bool {
        self.ground_powered
            && self.air_powered
            && !self.out_of_range
            && self.ground.mode != Mode::Bootloader
            && self.ground.link_key() == self.air.link_key()
            && (self
                .ground
                .active
                .iter()
                .all(|r| r.name != "ENCRYPTION_LEVEL")
                || self.ground.active_key == self.air.active_key)
    }

    pub fn now_ms(&self) -> u64 {
        self.now_ms
    }

    fn send(&mut self, delay_ms: u64, data: &[u8]) {
        let at = self.now_ms + delay_ms;
        for &b in data {
            self.out.push_back((at, b));
        }
    }

    fn advance_to(&mut self, t: u64) {
        if let Some(at) = self.plus_ready_at {
            if at <= t {
                self.plus_ready_at = None;
                self.plus = 0;
                if self.ground.mode == Mode::Data {
                    self.ground.mode = Mode::Command;
                    self.now_ms = self.now_ms.max(at);
                    self.send(0, b"OK\r\n");
                }
            }
        }
        self.now_ms = self.now_ms.max(t);
    }

    fn on_byte(&mut self, b: u8) {
        if !self.ground_powered || self.port_baud != self.ground.serial_baud {
            self.last_rx_ms = self.now_ms;
            return;
        }
        match self.ground.mode {
            Mode::Data => {
                let quiet = self.now_ms.saturating_sub(self.last_rx_ms) >= 1000;
                if b == b'+' && (self.plus > 0 || quiet) {
                    self.plus += 1;
                    if self.plus == 3 {
                        self.plus_ready_at = Some(self.now_ms + 1000);
                    } else if self.plus > 3 {
                        self.plus = 0;
                        self.plus_ready_at = None;
                    }
                } else {
                    self.plus = 0;
                    self.plus_ready_at = None;
                }
            }
            Mode::Command => {
                self.send(1, &[b]);
                if b == b'\r' {
                    let line = String::from_utf8_lossy(&self.ground.line)
                        .trim()
                        .to_string();
                    self.ground.line.clear();
                    self.run_line(&line);
                } else if b != b'\n' {
                    self.ground.line.push(b);
                }
            }
            Mode::Bootloader => {
                self.boot_buf.push(b);
                self.bootloader();
            }
        }
        self.last_rx_ms = self.now_ms;
    }

    fn run_line(&mut self, line: &str) {
        let upper = line.to_ascii_uppercase();
        if let Some(cmd) = upper.strip_prefix("AT") {
            let cmd = &line[2..2 + cmd.len()];
            if let Some(r) = exec(&mut self.ground, cmd, true) {
                self.send(2, r.as_bytes());
            }
            if cmd.eq_ignore_ascii_case("I7") {
                let r = self.link_report();
                self.send(2, r.as_bytes());
            }
            if self.ground.mode == Mode::Bootloader {
                self.out.clear();
            }
        } else if let Some(cmd) = upper.strip_prefix("RT") {
            let cmd = line[2..2 + cmd.len()].to_string();
            if !self.link_up() {
                return;
            }
            if cmd.eq_ignore_ascii_case("Z") && self.air_ignores_reboot {
                return;
            }
            if cmd.eq_ignore_ascii_case("&W") && self.air_drops_save {
                self.send(150, b"OK\r\n");
                return;
            }
            // Remote bootloader isn't possible over the air.
            if cmd.to_ascii_uppercase().starts_with("&UPDATE") {
                return;
            }
            if let Some(r) = exec(&mut self.air, &cmd, false) {
                self.send(150, r.as_bytes());
            }
        } else if !line.is_empty() {
            self.send(2, b"ERROR\r\n");
        }
    }

    fn link_report(&self) -> String {
        let wobble = ((self.now_ms / 700) % 9) as i64 - 4;
        let (l, r) = if self.link_up() {
            (182 + wobble, 176 - wobble)
        } else {
            (0, 0)
        };
        format!(
            "L/R RSSI: {l}/{r}  L/R noise: 41/45 pkts: {}  txe=0 rxe=0 stx=0 srx=0 ecc=0/{} temp=38 dco=0\r\n",
            self.now_ms / 50,
            (self.now_ms / 9000) % 5
        )
    }

    fn bootloader(&mut self) {
        const OK: [u8; 2] = [0x12, 0x10];
        const EOC: u8 = 0x20;
        loop {
            let b = &self.boot_buf;
            if b.is_empty() {
                return;
            }
            let consumed = match b[0] {
                0x00 => 1,
                0x21 | 0x23 | 0x29 if b.len() >= 2 => {
                    if b[1] == EOC {
                        if b[0] == 0x23 {
                            self.ground.flash.clear();
                        }
                        self.send(5, &OK);
                    }
                    2
                }
                0x22 if b.len() >= 2 => {
                    if b[1] == EOC {
                        let (id, band) = (self.ground.board, self.ground.band);
                        self.send(2, &[id, band, OK[0], OK[1]]);
                    }
                    2
                }
                0x24 if b.len() >= 4 => {
                    if b[3] == EOC {
                        self.boot_addr = b[1] as u32 | (b[2] as u32) << 8;
                        self.send(2, &OK);
                        4
                    } else if b.len() >= 5 && b[4] == EOC {
                        self.boot_addr = b[1] as u32 | (b[2] as u32) << 8 | (b[3] as u32) << 16;
                        self.send(2, &OK);
                        5
                    } else if b.len() >= 5 {
                        1
                    } else {
                        return;
                    }
                }
                0x27 if b.len() >= 2 => {
                    let n = b[1] as usize;
                    if b.len() < n + 3 {
                        return;
                    }
                    if b[n + 2] == EOC {
                        for i in 0..n {
                            self.ground
                                .flash
                                .insert(self.boot_addr + i as u32, b[2 + i]);
                        }
                        self.boot_addr += n as u32;
                        self.send(3, &OK);
                    }
                    n + 3
                }
                0x28 if b.len() >= 3 => {
                    let n = b[1] as usize;
                    if b[2] == EOC {
                        let data: Vec<u8> = (0..n)
                            .map(|i| {
                                *self
                                    .ground
                                    .flash
                                    .get(&(self.boot_addr + i as u32))
                                    .unwrap_or(&0xff)
                            })
                            .collect();
                        self.boot_addr += n as u32;
                        self.send(3, &data);
                        self.send(3, &OK);
                    }
                    3
                }
                0x30 => {
                    self.boot_buf.clear();
                    self.ground.boot();
                    return;
                }
                0x21..=0x30 => return, // wait for the rest
                _ => 1,
            };
            self.boot_buf.drain(..consumed.min(self.boot_buf.len()));
        }
    }
}

/// Run one command (without its AT/RT prefix) on a radio.
fn exec(r: &mut SimRadio, cmd: &str, local: bool) -> Option<String> {
    let c = cmd.trim().to_ascii_uppercase();
    let ok = || Some("OK\r\n".to_string());
    match c.as_str() {
        "" => ok(),
        "I" => Some(format!("{}\r\n", r.banner)),
        "I2" => Some(format!("{}\r\n", r.board)),
        "I3" => Some(format!("{}\r\n", r.band)),
        "I4" => Some("0\r\n".into()),
        "I5" => Some(
            r.regs
                .iter()
                .map(|g| format!("{}{}:{}={}\r\n", g.bank, g.index, g.name, g.value))
                .collect(),
        ),
        "I7" => None,
        "&W" => {
            r.eeprom = r.regs.clone();
            ok()
        }
        "Z" => {
            r.boot();
            None
        }
        "O" if local => {
            r.mode = Mode::Data;
            None
        }
        "&F" => {
            r.regs = default_registers();
            ok()
        }
        "&UPDATE" if local => {
            r.mode = Mode::Bootloader;
            r.serial_baud = 115200;
            None
        }
        "&E?" => Some(format!("{}\r\n", r.key)),
        _ => {
            if let Some(k) = c.strip_prefix("&E=") {
                if k.len() == 32 && k.chars().all(|c| c.is_ascii_hexdigit()) {
                    r.key = k.to_string();
                    return ok();
                }
                return Some("ERROR\r\n".into());
            }
            let (bank, rest) = c.split_at(1.min(c.len()));
            let bank = bank.chars().next()?;
            if bank != 'S' && bank != 'R' {
                return Some("ERROR\r\n".into());
            }
            if let Some(idx) = rest.strip_suffix('?') {
                let i: u8 = idx.parse().ok()?;
                return r
                    .regs
                    .iter()
                    .find(|g| g.bank == bank && g.index == i)
                    .map(|g| format!("{}\r\n", g.value))
                    .or(Some("ERROR\r\n".into()));
            }
            let (idx, val) = rest.split_once('=')?;
            let (Ok(i), Ok(v)) = (idx.parse::<u8>(), val.parse::<i64>()) else {
                return Some("ERROR\r\n".into());
            };
            match r.regs.iter_mut().find(|g| g.bank == bank && g.index == i) {
                Some(g) if g.name != "FORMAT" && v >= 0 => {
                    g.value = v;
                    ok()
                }
                _ => Some("ERROR\r\n".into()),
            }
        }
    }
}

/// A pair of simulated radios. Clones share the same pair.
#[derive(Clone)]
pub struct SimPair(Arc<Mutex<PairState>>);

impl Default for SimPair {
    fn default() -> Self {
        Self::new()
    }
}

impl SimPair {
    pub fn new() -> Self {
        SimPair(Arc::new(Mutex::new(PairState {
            ground: SimRadio::hm_trp(),
            air: SimRadio::hm_trp(),
            ground_powered: true,
            air_powered: true,
            air_drops_save: false,
            air_ignores_reboot: false,
            out_of_range: false,
            now_ms: 10_000,
            port_baud: 57600,
            out: VecDeque::new(),
            last_rx_ms: 0,
            plus: 0,
            plus_ready_at: None,
            boot_buf: Vec::new(),
            boot_addr: 0,
        })))
    }

    /// The ground radio's serial port, opened at `baud`.
    pub fn port(&self, baud: u32) -> SimPort {
        self.0.lock().unwrap().port_baud = baud;
        SimPort {
            pair: self.clone(),
            baud,
        }
    }

    pub fn with<R>(&self, f: impl FnOnce(&mut PairState) -> R) -> R {
        f(&mut self.0.lock().unwrap())
    }
}

pub struct SimPort {
    pair: SimPair,
    baud: u32,
}

impl Port for SimPort {
    fn write_all(&mut self, data: &[u8]) -> io::Result<()> {
        let mut s = self.pair.0.lock().unwrap();
        s.port_baud = self.baud;
        for &b in data {
            let t = s.now_ms;
            s.advance_to(t);
            s.on_byte(b);
        }
        Ok(())
    }

    fn read(&mut self, buf: &mut [u8], timeout: Duration) -> io::Result<usize> {
        let mut s = self.pair.0.lock().unwrap();
        let deadline = s.now_ms + timeout.as_millis() as u64;
        let next = s.out.front().map(|(t, _)| *t);
        let plus = s.plus_ready_at;
        let wake = [Some(deadline), next, plus]
            .into_iter()
            .flatten()
            .min()
            .unwrap_or(deadline)
            .min(deadline);
        s.advance_to(wake);
        let wrong_baud = self.baud != s.ground.serial_baud;
        let mut n = 0;
        while n < buf.len() {
            match s.out.front() {
                Some((t, _)) if *t <= s.now_ms => {
                    let (_, b) = s.out.pop_front().unwrap();
                    // At the wrong baud rate bytes arrive mangled.
                    buf[n] = if wrong_baud { b ^ 0x5a } else { b };
                    n += 1;
                }
                _ => break,
            }
        }
        Ok(n)
    }

    fn set_baud(&mut self, baud: u32) -> io::Result<()> {
        self.baud = baud;
        self.pair.0.lock().unwrap().port_baud = baud;
        Ok(())
    }

    fn baud(&self) -> u32 {
        self.baud
    }

    fn clear_input(&mut self) -> io::Result<()> {
        let mut s = self.pair.0.lock().unwrap();
        let now = s.now_ms;
        s.out.retain(|(t, _)| *t > now);
        Ok(())
    }

    fn sleep(&mut self, d: Duration) {
        let mut s = self.pair.0.lock().unwrap();
        let t = s.now_ms + d.as_millis() as u64;
        s.advance_to(t);
    }

    fn now_ms(&self) -> u64 {
        self.pair.0.lock().unwrap().now_ms
    }
}
