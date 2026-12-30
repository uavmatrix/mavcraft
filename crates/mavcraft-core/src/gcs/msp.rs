//! Setup of iNav and Betaflight boards over MSP (see `crate::msp::setup`).

use super::Gcs;
use crate::autopilot::Firmware;
use crate::link::LinkGuard;
use crate::msp::calibration as ca;
use crate::msp::decode as dc;
use crate::msp::firmware as fw;
use crate::msp::mixer as mx;
use crate::msp::motors as mo;
use crate::msp::osd as od;
use crate::msp::port::{self, Mailbox};
use crate::msp::ports::{self as pt, InavPort};
use crate::msp::servos as sv;
use crate::msp::settings::{self as st, MspSetting};
use crate::msp::setup::{self as su, ModeRange, ModeSetup};
use crate::msp::tuning as tu;
use crate::msp::Variant;
use crate::Error;

/// The board a Setup operation talks to, pinned when it starts: the active
/// vehicle's board, on the link that vehicle was accepted on.
struct Board {
    sys: u8,
    variant: Variant,
    mailbox: Mailbox,
}

impl Gcs {
    fn msp_board(&self) -> Result<Board, Error> {
        let (sys, _) = self.require_vehicle()?;
        let variant = match self.firmware() {
            Firmware::Inav => Variant::Inav,
            Firmware::Betaflight => Variant::Betaflight,
            _ => return Err(Error::NotForVehicle("MSP setup".into())),
        };
        let link = self
            .inner
            .fleet
            .lock()
            .unwrap()
            .link_of(sys)
            .ok_or(Error::NoVehicle)?;
        let mailbox = self
            .msp_mailbox(link)
            .ok_or_else(|| Error::NotForVehicle("MSP setup".into()))?;
        Ok(Board {
            sys,
            variant,
            mailbox,
        })
    }

    /// The MSP bridge's mailbox of link `id`, if that is an MSP link.
    fn msp_mailbox(&self, id: u32) -> Option<Mailbox> {
        let pick = |l: &super::ActiveLink| match &l._guard {
            Some(LinkGuard::Msp(g)) if l.id == id => Some(g.mailbox.clone()),
            _ => None,
        };
        if let Some(m) = self.inner.link.lock().unwrap().as_ref().and_then(pick) {
            return Some(m);
        }
        self.inner.extra_links.lock().unwrap().iter().find_map(pick)
    }

    /// One MSP request to `b`, only while it is still the active vehicle
    /// (and the one this handle is bound to): checked under the lock a
    /// vehicle switch takes, so a request never reaches another board.
    fn msp_ask(&self, b: &Board, cmd: u16, payload: &[u8], write: bool) -> Result<Vec<u8>, Error> {
        let pending = {
            let _tx = self.inner.tx_lock.lock().unwrap();
            self.check_expect()?;
            if self.target().0 != b.sys {
                return Err(Error::WrongVehicle(b.sys));
            }
            b.mailbox
                .send(cmd, payload, write)
                .map_err(Error::Rejected)?
        };
        pending.wait().map_err(|e| {
            if e == port::ARMED {
                Error::Armed
            } else {
                Error::Rejected(e)
            }
        })
    }

    /// A request that changes the board: refused in view only and while
    /// armed (configurators change nothing in flight). The bridge checks
    /// the board's armed state again right before sending it.
    fn msp_write(&self, b: &Board, cmd: u16, payload: &[u8]) -> Result<Vec<u8>, Error> {
        if self.view_only() {
            return Err(Error::ViewOnly);
        }
        self.require_disarmed()?;
        self.msp_ask(b, cmd, payload, true)
    }

    /// The board's flight modes and every mode activation range.
    pub fn msp_modes(&self) -> Result<ModeSetup, Error> {
        let b = self.msp_board()?;
        let v = b.variant;
        let (names, ids) = match v {
            Variant::Inav => (
                su::box_names(&self.msp_ask(&b, su::cmd::BOXNAMES, &[], false)?),
                self.msp_ask(&b, su::cmd::BOXIDS, &[], false)?,
            ),
            // Betaflight pages both lists, 32 modes a page (msp_box.c
            // serializeBoxReply).
            Variant::Betaflight => {
                let (mut names, mut ids) = (Vec::new(), Vec::new());
                for page in 0..4u8 {
                    let n = su::box_names(&self.msp_ask(&b, su::cmd::BOXNAMES, &[page], false)?);
                    let i = self.msp_ask(&b, su::cmd::BOXIDS, &[page], false)?;
                    let full = i.len() == 32;
                    names.extend(n);
                    ids.extend(i);
                    if !full {
                        break;
                    }
                }
                (names, ids)
            }
        };
        let ranges = self.msp_ranges(&b)?;
        Ok(ModeSetup {
            modes: su::modes(&names, &ids),
            ranges,
        })
    }

    /// Every mode range slot; on Betaflight with its links.
    fn msp_ranges(&self, b: &Board) -> Result<Vec<ModeRange>, Error> {
        let mut ranges = su::mode_ranges(&self.msp_ask(b, su::cmd::MODE_RANGES, &[], false)?);
        if ranges.len() != su::mode_slots(b.variant) {
            return Err(Error::Rejected(format!(
                "the board sent {} mode ranges, expected {}",
                ranges.len(),
                su::mode_slots(b.variant)
            )));
        }
        if b.variant == Variant::Betaflight {
            let extra = self.msp_ask(b, su::cmd::MODE_RANGES_EXTRA, &[], false)?;
            su::apply_ranges_extra(&mut ranges, &extra);
        }
        Ok(ranges)
    }

    /// Write mode range `slot` and read it back. Not saved until
    /// [`Gcs::msp_save`].
    pub fn msp_set_mode_range(&self, slot: u8, r: ModeRange) -> Result<(), Error> {
        let b = self.msp_board()?;
        let v = b.variant;
        if slot as usize >= su::mode_slots(v) {
            return Err(Error::Rejected(format!("no mode range {slot}")));
        }
        // A linked slot (Betaflight) keeps its link through a 5-byte write,
        // so writing it would change a range MavCraft doesn't show.
        if self.msp_ranges(&b)?[slot as usize].linked.is_some() {
            return Err(Error::Rejected(
                "can't change a linked mode range here: use Betaflight Configurator".into(),
            ));
        }
        self.msp_write(&b, su::cmd::SET_MODE_RANGE, &su::set_mode_range(slot, &r))?;
        let back = self.msp_ranges(&b)?;
        let want = su::mode_ranges(&su::set_mode_range(slot, &r)[1..]);
        match (back.get(slot as usize), want.first()) {
            (Some(b), Some(w)) if b.same_range(w) => Ok(()),
            // An unused slot reads back as whatever mode it names; only the
            // steps matter there.
            (Some(b), _) if !r.used() && !b.used() => Ok(()),
            _ => Err(Error::Rejected(
                "the board didn't keep the mode range".into(),
            )),
        }
    }

    /// Save the board's settings to its flash (MSP_EEPROM_WRITE).
    pub fn msp_save(&self) -> Result<(), Error> {
        let b = self.msp_board()?;
        self.msp_write(&b, su::cmd::EEPROM_WRITE, &[]).map(|_| ())
    }
}

impl Gcs {
    /// iNav: every serial port the board has, with its functions and bauds.
    pub fn msp_inav_ports(&self) -> Result<Vec<InavPort>, Error> {
        let b = self.msp_board()?;
        if b.variant != Variant::Inav {
            return Err(Error::NotForVehicle("INAV serial ports".into()));
        }
        Ok(pt::inav_ports(&self.msp_ask(
            &b,
            pt::cmd::SERIAL_CONFIG,
            &[],
            false,
        )?))
    }

    /// iNav: write every port (checked against iNav's own rules first, as
    /// iNav resets the whole setup when it finds them broken) and read them
    /// back. Not saved until [`Gcs::msp_save`].
    pub fn msp_set_inav_ports(&self, ports: Vec<InavPort>) -> Result<(), Error> {
        let b = self.msp_inav_board()?;
        self.inav_set_ports(&b, &ports)
    }

    /// iNav: write `ports`, save and read every port back, all on the board
    /// that was active when it started (a vehicle switch in between fails
    /// the rest instead of reaching another board).
    pub fn msp_apply_inav_ports(&self, ports: Vec<InavPort>) -> Result<Vec<InavPort>, Error> {
        let b = self.msp_inav_board()?;
        if !ports.is_empty() {
            self.inav_set_ports(&b, &ports)?;
        }
        self.msp_write(&b, su::cmd::EEPROM_WRITE, &[])?;
        Ok(pt::inav_ports(&self.msp_ask(
            &b,
            pt::cmd::SERIAL_CONFIG,
            &[],
            false,
        )?))
    }

    fn msp_inav_board(&self) -> Result<Board, Error> {
        let b = self.msp_board()?;
        if b.variant != Variant::Inav {
            return Err(Error::NotForVehicle("INAV serial ports".into()));
        }
        Ok(b)
    }

    fn inav_set_ports(&self, b: &Board, ports: &[InavPort]) -> Result<(), Error> {
        let now = pt::inav_ports(&self.msp_ask(b, pt::cmd::SERIAL_CONFIG, &[], false)?);
        // Only ports the board has, each once.
        let mut ids: Vec<u8> = ports.iter().map(|p| p.id).collect();
        ids.sort_unstable();
        ids.dedup();
        if ids.len() != ports.len() || ports.iter().any(|p| !now.iter().any(|n| n.id == p.id)) {
            return Err(Error::Rejected("invalid serial port list".into()));
        }
        if ports.iter().any(|p| {
            [p.msp_baud, p.gps_baud, p.telemetry_baud, p.peripheral_baud]
                .iter()
                .any(|b| *b as usize >= pt::INAV_BAUDS.len())
        }) {
            return Err(Error::Rejected("invalid baud rate".into()));
        }
        // The rules hold over every port, so check the board's full set
        // with these changes in.
        let merged: Vec<InavPort> = now
            .iter()
            .map(|n| *ports.iter().find(|p| p.id == n.id).unwrap_or(n))
            .collect();
        pt::inav_check(&merged).map_err(Error::Rejected)?;
        self.msp_write(b, pt::cmd::SET_SERIAL_CONFIG, &pt::set_inav_ports(ports))?;
        let back = pt::inav_ports(&self.msp_ask(b, pt::cmd::SERIAL_CONFIG, &[], false)?);
        if ports.iter().all(|p| back.contains(p)) {
            Ok(())
        } else {
            Err(Error::Rejected(
                "the board didn't keep the serial ports".into(),
            ))
        }
    }

    /// Settings by name (as the board's CLI names them), with the values a
    /// lookup setting takes and a number's range. A setting this build
    /// doesn't have comes back with no value.
    pub fn msp_settings(&self, names: Vec<String>) -> Result<Vec<MspSetting>, Error> {
        let b = self.msp_board()?;
        self.settings_read(&b, &names)
    }

    /// Set each of `changes`, save, and read `names` back, all on the board
    /// that was active when it started.
    pub fn msp_apply_settings(
        &self,
        changes: Vec<(String, String)>,
        names: Vec<String>,
    ) -> Result<Vec<MspSetting>, Error> {
        let b = self.msp_board()?;
        for (n, v) in &changes {
            self.setting_set(&b, n, v)?;
        }
        self.msp_write(&b, su::cmd::EEPROM_WRITE, &[])?;
        self.settings_read(&b, &names)
    }

    /// Set one setting and check the board kept it. Not saved until
    /// [`Gcs::msp_save`].
    pub fn msp_set_setting(&self, name: &str, value: &str) -> Result<(), Error> {
        let b = self.msp_board()?;
        self.setting_set(&b, name, value)
    }

    fn settings_read(&self, b: &Board, names: &[String]) -> Result<Vec<MspSetting>, Error> {
        names.iter().map(|n| self.setting_read(b, n)).collect()
    }

    fn setting_read(&self, b: &Board, name: &str) -> Result<MspSetting, Error> {
        if !pt::bf_token_ok(name) {
            return Err(Error::Rejected(format!("invalid setting name {name:?}")));
        }
        match b.variant {
            Variant::Inav => match self.inav_info(b, name)? {
                Some(i) => Ok(i.setting()),
                None => Ok(MspSetting::missing(name)),
            },
            Variant::Betaflight => {
                let value = match self.msp_ask(b, pt::cmd::BF_CLI_SETTING, name.as_bytes(), false) {
                    Ok(a) => pt::bf_value(name, &a),
                    Err(e) if refused(&e) => None,
                    Err(e) => return Err(e),
                };
                Ok(match value {
                    Some(v) => st::bf_setting(name, Some(v), &self.msp_bf_info(b, name)?),
                    None => MspSetting::missing(name),
                })
            }
        }
    }

    /// iNav MSP2_COMMON_SETTING_INFO; `None` for a name this build lacks.
    fn inav_info(&self, b: &Board, name: &str) -> Result<Option<st::InavInfo>, Error> {
        match self.msp_ask(
            b,
            st::cmd::INAV_SETTING_INFO,
            &st::inav_request(name),
            false,
        ) {
            Ok(a) => st::inav_info(&a)
                .map(Some)
                .ok_or_else(|| Error::Rejected(format!("invalid answer for setting {name}"))),
            Err(e) if refused(&e) => Ok(None),
            Err(e) => Err(e),
        }
    }

    fn setting_set(&self, b: &Board, name: &str, value: &str) -> Result<(), Error> {
        if !pt::bf_token_ok(name) || !pt::bf_token_ok(value) {
            return Err(Error::Rejected(format!("invalid setting {name} = {value}")));
        }
        let refusal = |e: Error| {
            if refused(&e) {
                Error::Rejected(format!("the board refused {name} = {value}"))
            } else {
                e
            }
        };
        let held = match b.variant {
            Variant::Inav => {
                let info = self
                    .inav_info(b, name)?
                    .ok_or_else(|| Error::Rejected(format!("the board has no setting {name}")))?;
                let raw = info.encode(value).map_err(Error::Rejected)?;
                let mut p = st::inav_request(name);
                p.extend_from_slice(&raw);
                self.msp_write(b, st::cmd::INAV_SET_SETTING, &p)
                    .map_err(refusal)?;
                self.inav_info(b, name)?.and_then(|i| i.text())
            }
            Variant::Betaflight => {
                let line = format!("{name} = {value}");
                let a = self
                    .msp_write(b, pt::cmd::BF_CLI_SETTING, line.as_bytes())
                    .map_err(refusal)?;
                pt::bf_value(name, &a)
            }
        };
        match held {
            Some(v) if same_value(&v, value) => Ok(()),
            Some(v) => Err(Error::Rejected(format!(
                "the board didn't keep {name} = {value} (it holds {v})"
            ))),
            None => Err(Error::Rejected(format!("the board didn't confirm {name}"))),
        }
    }

    /// The whole MSP2_CLI_SETTING_INFO text, a window at a time.
    fn msp_bf_info(&self, b: &Board, name: &str) -> Result<String, Error> {
        let mut text = Vec::new();
        loop {
            let a = self.msp_ask(
                b,
                pt::cmd::BF_CLI_SETTING_INFO,
                &pt::bf_info_request(name, text.len()),
                false,
            )?;
            let Some((total, w)) = pt::bf_info_window(&a) else {
                break;
            };
            text.extend_from_slice(w);
            if w.is_empty() || text.len() >= total {
                break;
            }
        }
        Ok(String::from_utf8_lossy(&text).into_owned())
    }
}

/// An MSP error frame from the board (as opposed to no answer).
fn refused(e: &Error) -> bool {
    matches!(e, Error::Rejected(r) if r.starts_with("the board refused"))
}

/// The board's echo of a value: names compare without case, numbers by value
/// (iNav prints "3" for a float written as "3.0").
fn same_value(held: &str, sent: &str) -> bool {
    held.eq_ignore_ascii_case(sent)
        || matches!((held.parse::<f64>(), sent.parse::<f64>()), (Ok(a), Ok(b)) if (a - b).abs() <= 1e-6 * a.abs().max(1.0))
}

impl Gcs {
    /// The receiver page: `names` settings, the channel map and (Betaflight)
    /// the receiver type.
    pub fn msp_receiver(&self, names: Vec<String>) -> Result<st::RxSetup, Error> {
        let b = self.msp_board()?;
        self.receiver_read(&b, &names)
    }

    /// Write receiver changes, save, and read the page back, all on the
    /// board that was active when it started. A receiver type takes effect
    /// once the board restarts.
    pub fn msp_apply_receiver(
        &self,
        change: st::RxChange,
        names: Vec<String>,
    ) -> Result<st::RxSetup, Error> {
        let b = self.msp_board()?;
        for (n, v) in &change.settings {
            self.setting_set(&b, n, v)?;
        }
        if let Some(map) = &change.map {
            let len = self.msp_ask(&b, st::rx_cmd::RX_MAP, &[], false)?.len();
            if !st::rx_map_ok(map, len) {
                return Err(Error::Rejected("invalid channel map".into()));
            }
            self.msp_write(&b, st::rx_cmd::SET_RX_MAP, map)?;
            if &self.msp_ask(&b, st::rx_cmd::RX_MAP, &[], false)? != map {
                return Err(Error::Rejected(
                    "the board didn't keep the channel map".into(),
                ));
            }
        }
        if let Some(t) = &change.rx_type {
            if b.variant != Variant::Betaflight {
                return Err(Error::Rejected(
                    "invalid receiver change: INAV sets it with receiver_type".into(),
                ));
            }
            let now = u32_of(&self.msp_ask(&b, st::rx_cmd::FEATURE_CONFIG, &[], false)?)?;
            let want = st::bf_with_rx_type(now, t)
                .ok_or_else(|| Error::Rejected(format!("invalid receiver type {t}")))?;
            self.msp_write(&b, st::rx_cmd::SET_FEATURE_CONFIG, &want.to_le_bytes())?;
        }
        self.msp_write(&b, su::cmd::EEPROM_WRITE, &[])?;
        self.receiver_read(&b, &names)
    }

    fn receiver_read(&self, b: &Board, names: &[String]) -> Result<st::RxSetup, Error> {
        let settings = self.settings_read(b, names)?;
        let map = self.msp_ask(b, st::rx_cmd::RX_MAP, &[], false)?;
        let rx_type = match b.variant {
            Variant::Betaflight => st::bf_rx_type(u32_of(&self.msp_ask(
                b,
                st::rx_cmd::FEATURE_CONFIG,
                &[],
                false,
            )?)?),
            Variant::Inav => None,
        };
        Ok(st::RxSetup {
            settings,
            map,
            rx_type,
        })
    }
}

fn u32_of(p: &[u8]) -> Result<u32, Error> {
    p.get(..4)
        .map(|b| u32::from_le_bytes([b[0], b[1], b[2], b[3]]))
        .ok_or_else(|| Error::Rejected("invalid answer from the board".into()))
}

impl Gcs {
    /// The active profiles and the settings named, in those profiles.
    pub fn msp_tuning(&self, names: Vec<String>) -> Result<tu::Tuning, Error> {
        let b = self.msp_board()?;
        self.tuning_read(&b, &names)
    }

    /// Switch the active profile (`rate` picks Betaflight's rate profile),
    /// save it, check the board took it and read the page back.
    pub fn msp_select_profile(
        &self,
        rate: bool,
        index: u8,
        names: Vec<String>,
    ) -> Result<tu::Tuning, Error> {
        let b = self.msp_board()?;
        let now = self.profiles(&b)?;
        let count = if rate {
            now.rate_profiles
        } else {
            Some(now.profiles)
        };
        let Some(count) = count else {
            return Err(Error::Rejected(
                "this board has no separate rate profiles".into(),
            ));
        };
        if index >= count {
            return Err(Error::Rejected(format!("invalid profile {}", index + 1)));
        }
        let arg = if rate { index | tu::BF_RATE_BIT } else { index };
        self.msp_write(&b, tu::cmd::SELECT_SETTING, &[arg])?;
        if b.variant == Variant::Betaflight {
            // iNav saves the selection itself.
            self.msp_write(&b, su::cmd::EEPROM_WRITE, &[])?;
        }
        let back = self.tuning_read(&b, &names)?;
        let got = if rate {
            back.profiles.rate_profile
        } else {
            Some(back.profiles.profile)
        };
        if got != Some(index) {
            return Err(Error::Rejected("the board didn't switch profile".into()));
        }
        Ok(back)
    }

    /// Write settings into the profiles the page showed, save, and read
    /// back. Refused if the board has switched profile since (a transmitter
    /// switch can), so values never land in another profile.
    pub fn msp_apply_tuning(
        &self,
        changes: Vec<(String, String)>,
        names: Vec<String>,
        expect: tu::Profiles,
    ) -> Result<tu::Tuning, Error> {
        let b = self.msp_board()?;
        // Checked before every write and before saving, and on the read
        // back: a switch part way stops the rest landing in another profile
        // and keeps it from being saved.
        let check = || -> Result<(), Error> {
            let now = self.profiles(&b)?;
            if now.profile != expect.profile || now.rate_profile != expect.rate_profile {
                return Err(Error::Rejected(
                    "can't save: the board switched profile since the page was read".into(),
                ));
            }
            Ok(())
        };
        for (n, v) in &changes {
            check()?;
            self.setting_set(&b, n, v)?;
        }
        check()?;
        self.msp_write(&b, su::cmd::EEPROM_WRITE, &[])?;
        let back = self.tuning_read(&b, &names)?;
        if back.profiles.profile != expect.profile
            || back.profiles.rate_profile != expect.rate_profile
        {
            return Err(Error::Rejected(
                "can't confirm the save: the board switched profile".into(),
            ));
        }
        Ok(back)
    }

    fn profiles(&self, b: &Board) -> Result<tu::Profiles, Error> {
        let parsed = match b.variant {
            Variant::Inav => {
                tu::inav_profiles(&self.msp_ask(b, dc::cmd::INAV_STATUS, &[], false)?)
            }
            Variant::Betaflight => {
                tu::bf_profiles(&self.msp_ask(b, dc::cmd::STATUS_EX, &[], false)?)
            }
        };
        parsed.ok_or_else(|| Error::Rejected("short status reply".into()))
    }

    fn tuning_read(&self, b: &Board, names: &[String]) -> Result<tu::Tuning, Error> {
        let before = self.profiles(b)?;
        let settings = self.settings_read(b, names)?;
        // Settings read across a profile switch would mix two profiles.
        if self.profiles(b)? != before {
            return Err(Error::Rejected(
                "the board switched profile while reading: read again".into(),
            ));
        }
        Ok(tu::Tuning {
            profiles: before,
            settings,
        })
    }
}

impl Gcs {
    /// The board's motor outputs now, for the motors it drives.
    pub fn msp_motors(&self) -> Result<mo::Motors, Error> {
        let b = self.msp_board()?;
        let v = self.motor_outputs(&b)?;
        Ok(mo::Motors {
            outputs: mo::present(&v),
        })
    }

    /// Spin motors for a test: `percent` (0-100) per motor of the way from
    /// its `stop` value (the output [`Gcs::msp_motors`] showed while idle)
    /// to full. Disarmed only. Runs about a second unless sent again; the
    /// bridge then stops the motors itself (see [`crate::msp::motors`]).
    pub fn msp_motor_test(&self, stop: Vec<u16>, percent: Vec<f32>) -> Result<(), Error> {
        let b = self.msp_board()?;
        let stop = motor_stop(&stop)?;
        let v = mo::test_values(&stop, &percent);
        self.msp_write(&b, mo::cmd::SET_MOTOR, &mo::payload(&v))?;
        Ok(())
    }

    /// End a motor test: send the stop values and check the outputs.
    pub fn msp_motor_stop(&self, stop: Vec<u16>) -> Result<mo::Motors, Error> {
        let b = self.msp_board()?;
        let stop = motor_stop(&stop)?;
        self.msp_write(&b, mo::cmd::SET_MOTOR, &mo::payload(&stop))?;
        let v = self.motor_outputs(&b)?;
        if v != stop {
            return Err(Error::Rejected("the motors didn't go back to stop".into()));
        }
        Ok(mo::Motors {
            outputs: mo::present(&v),
        })
    }

    fn motor_outputs(&self, b: &Board) -> Result<[u16; 8], Error> {
        mo::parse(&self.msp_ask(b, mo::cmd::MOTOR, &[], false)?)
            .ok_or_else(|| Error::Rejected("invalid answer from the board".into()))
    }
}

/// Stop values as the page read them: up to eight, none above the middle
/// of the range (where 3D mode stops), so a bad value can't spin a motor.
fn motor_stop(stop: &[u16]) -> Result<[u16; 8], Error> {
    if stop.len() > 8 || stop.iter().any(|&s| s > 1500) {
        return Err(Error::Rejected("invalid motor stop values".into()));
    }
    let mut out = [0u16; 8];
    out[..stop.len()].copy_from_slice(stop);
    Ok(out)
}

impl Gcs {
    /// Stop a motor test on every MSP link now, waiting (bounded) for each
    /// board to take its stop values. Called as the app quits.
    pub fn msp_shutdown(&self) {
        let stop = |l: &super::ActiveLink| {
            if let Some(LinkGuard::Msp(g)) = &l._guard {
                g.stop_motors();
            }
        };
        if let Some(l) = self.inner.link.lock().unwrap().as_ref() {
            stop(l);
        }
        for l in self.inner.extra_links.lock().unwrap().iter() {
            stop(l);
        }
    }
}

impl Gcs {
    /// The Frame page: the settings named and the mixer.
    pub fn msp_mixer(&self, names: Vec<String>) -> Result<mx::MixerSetup, Error> {
        let b = self.msp_board()?;
        self.mixer_read(&b, &names)
    }

    /// Write Frame changes, save and read the page back, on one board. The
    /// board builds its mixer when it starts: changes take effect after a
    /// restart.
    pub fn msp_apply_mixer(
        &self,
        change: mx::MixerChange,
        names: Vec<String>,
    ) -> Result<mx::MixerSetup, Error> {
        let b = self.msp_board()?;
        // Everything checked before anything is written.
        match b.variant {
            Variant::Inav => {
                if change.mixer_profile.is_none() {
                    return Err(Error::Rejected(
                        "invalid change: no mixer profile given".into(),
                    ));
                }
                self.mixer_profile_is(&b, change.mixer_profile)?;
                if change.bf_mode.is_some() {
                    return Err(Error::Rejected(
                        "INAV has no mixer type: set its rules".into(),
                    ));
                }
                if let Some(rules) = &change.rules {
                    let max = self.inav_max_motors(&b)?;
                    if rules.len() > max as usize {
                        return Err(Error::Rejected(format!(
                            "invalid mixer: at most {max} motors"
                        )));
                    }
                    if !rules.iter().all(mx::rule_ok) {
                        return Err(Error::Rejected("invalid mixer weight: -2 to 2".into()));
                    }
                    // The board counts motors up to the first rule without
                    // throttle (computeMotorCount): a gap would drop the rest.
                    if !rules.iter().all(mx::has_throttle) {
                        return Err(Error::Rejected(
                            "invalid mixer: every motor needs a throttle weight".into(),
                        ));
                    }
                }
            }
            Variant::Betaflight => {
                if change.rules.is_some() {
                    return Err(Error::Rejected(
                        "can't edit Betaflight's rules here: pick a mixer type".into(),
                    ));
                }
                if change.bf_mode.is_some_and(|m| !mx::bf_mode_known(m)) {
                    return Err(Error::Rejected("invalid mixer type".into()));
                }
            }
        }
        // The mixer settings and rules belong to iNav's mixer profile:
        // checked again before every write and the save.
        let inav = b.variant == Variant::Inav;
        let still = |g: &Self| {
            if inav {
                g.mixer_profile_is(&b, change.mixer_profile)
            } else {
                Ok(())
            }
        };
        for (n, v) in &change.settings {
            still(self)?;
            self.setting_set(&b, n, v)?;
        }
        if let Some(rules) = &change.rules {
            let max = self.inav_max_motors(&b)?;
            for i in 0..max {
                still(self)?;
                let p = mx::inav_set_rule(i, rules.get(i as usize))
                    .ok_or_else(|| Error::Rejected("invalid mixer weight: -2 to 2".into()))?;
                self.msp_write(&b, mx::cmd::SET_MOTOR_MIXER, &p)?;
            }
        }
        if let Some(m) = change.bf_mode {
            // The type alone: the reversed flag stays a setting by name.
            self.msp_write(&b, mx::cmd::BF_SET_MIXER_CONFIG, &[m])?;
        }
        still(self)?;
        self.msp_write(&b, su::cmd::EEPROM_WRITE, &[])?;
        let back = self.mixer_read(&b, &names)?;
        if inav && back.mixer_profile != change.mixer_profile {
            return Err(Error::Rejected(
                "can't confirm the save: the board switched mixer profile".into(),
            ));
        }
        if let Some(rules) = &change.rules {
            if !mx::same_rules(rules, &back.rules) {
                return Err(Error::Rejected(
                    "can't confirm the save: the board's rules differ".into(),
                ));
            }
        }
        if change.bf_mode.is_some() && back.bf_mode != change.bf_mode {
            // Boards built for quads only ignore the type.
            return Err(Error::Rejected(
                "the board didn't take the mixer type (this build may be quad only)".into(),
            ));
        }
        Ok(back)
    }

    fn inav_mixer_profile(&self, b: &Board) -> Result<u8, Error> {
        mx::inav_mixer_profile(&self.msp_ask(b, dc::cmd::INAV_STATUS, &[], false)?)
            .ok_or_else(|| Error::Rejected("short status reply".into()))
    }

    /// Refused unless the board is still on the mixer profile the page read.
    fn mixer_profile_is(&self, b: &Board, want: Option<u8>) -> Result<(), Error> {
        if Some(self.inav_mixer_profile(b)?) != want {
            return Err(Error::Rejected(
                "can't write: the board is on another mixer profile than the page read".into(),
            ));
        }
        Ok(())
    }

    fn inav_max_motors(&self, b: &Board) -> Result<u8, Error> {
        mx::inav_max_motors(&self.msp_ask(b, mx::cmd::INAV_MIXER, &[], false)?)
            .ok_or_else(|| Error::Rejected("invalid answer from the board".into()))
    }

    fn mixer_read(&self, b: &Board, names: &[String]) -> Result<mx::MixerSetup, Error> {
        let profile = match b.variant {
            Variant::Inav => Some(self.inav_mixer_profile(b)?),
            Variant::Betaflight => None,
        };
        let settings = self.settings_read(b, names)?;
        Ok(match b.variant {
            Variant::Inav => {
                let max = self.inav_max_motors(b)?;
                let p = self.msp_ask(b, mx::cmd::MOTOR_MIXER, &[], false)?;
                // Settings and rules read across a switch would mix two
                // mixer profiles.
                if self.inav_mixer_profile(b)? != profile.unwrap_or_default() {
                    return Err(Error::Rejected(
                        "the board switched mixer profile while reading: read again".into(),
                    ));
                }
                mx::MixerSetup {
                    settings,
                    rules: mx::inav_rules(&p, max),
                    max_motors: Some(max),
                    mixer_profile: profile,
                    bf_mode: None,
                    layouts: mx::inav_layouts(),
                }
            }
            Variant::Betaflight => {
                let p = self.msp_ask(b, mx::cmd::BF_MIXER_CONFIG, &[], false)?;
                let mode = *p
                    .first()
                    .ok_or_else(|| Error::Rejected("invalid answer from the board".into()))?;
                mx::MixerSetup {
                    settings,
                    rules: mx::bf_rules(mode),
                    max_motors: None,
                    mixer_profile: None,
                    bf_mode: Some(mode),
                    layouts: mx::bf_layouts(),
                }
            }
        })
    }
}

impl Gcs {
    /// The Servos page (INAV): every servo's setting and the servo mixer
    /// rules of the current mixer profile.
    pub fn msp_servos(&self) -> Result<sv::Servos, Error> {
        let b = self.msp_board()?;
        self.servos_read(&b)
    }

    /// The servo outputs now (INAV).
    pub fn msp_servo_outputs(&self) -> Result<Vec<i16>, Error> {
        let b = self.msp_board()?;
        Ok(sv::parse_outputs(&self.msp_ask(
            &b,
            sv::cmd::SERVO,
            &[],
            false,
        )?))
    }

    /// Write servo settings and/or the whole rule table, save and read
    /// back, on one board. Both take effect at once, but the board picks
    /// the servo outputs it drives when it starts (`computeServoCount`:
    /// the first to the last servo its rules name), so a first rule or one
    /// for a servo outside that range needs a restart.
    pub fn msp_apply_servos(&self, change: sv::ServoChange) -> Result<sv::Servos, Error> {
        let b = self.msp_board()?;
        if b.variant != Variant::Inav {
            return Err(Error::Rejected(
                "can't set up servos on Betaflight here".into(),
            ));
        }
        let now = self.servos_read(&b)?;
        let servos = now.configs.len();
        // Everything checked before anything is written.
        if change.mixer_profile.is_none() {
            return Err(Error::Rejected(
                "invalid change: no mixer profile given".into(),
            ));
        }
        self.mixer_profile_is(&b, change.mixer_profile)?;
        for (i, c) in &change.configs {
            if *i as usize >= servos || !sv::config_ok(c) {
                return Err(Error::Rejected(format!(
                    "invalid servo {}: range {}-{} µs, centre inside it, rate -{} to {} %",
                    *i as usize + 1,
                    sv::OUTPUT_MIN,
                    sv::OUTPUT_MAX,
                    sv::RATE_MAX,
                    sv::RATE_MAX
                )));
            }
        }
        if let Some(rules) = &change.rules {
            if rules.len() > now.max_rules {
                return Err(Error::Rejected(format!(
                    "invalid servo mixer: at most {} rules",
                    now.max_rules
                )));
            }
            if let Some(n) = rules.iter().position(|r| !sv::rule_ok(r, servos)) {
                return Err(Error::Rejected(format!(
                    "invalid servo rule {}: rate -{m} to {m} % and not 0",
                    n + 1,
                    m = sv::RULE_RATE_MAX
                )));
            }
        }
        // Servo settings are global; the rules belong to the mixer
        // profile, checked again before every write and the save.
        for (i, c) in &change.configs {
            self.msp_write(&b, sv::cmd::INAV_SET_SERVO_CONFIG, &sv::set_config(*i, c))?;
        }
        if let Some(rules) = &change.rules {
            for i in 0..now.max_rules {
                self.mixer_profile_is(&b, change.mixer_profile)?;
                let p = sv::set_rule(i as u8, rules.get(i));
                self.msp_write(&b, sv::cmd::INAV_SET_SERVO_MIXER, &p)?;
            }
        }
        self.mixer_profile_is(&b, change.mixer_profile)?;
        self.msp_write(&b, su::cmd::EEPROM_WRITE, &[])?;
        let back = self.servos_read(&b)?;
        if Some(back.mixer_profile) != change.mixer_profile {
            return Err(Error::Rejected(
                "can't confirm the save: the board switched mixer profile".into(),
            ));
        }
        let configs_kept = change
            .configs
            .iter()
            .all(|(i, c)| back.configs.get(*i as usize) == Some(c));
        let rules_kept = change.rules.as_ref().is_none_or(|r| *r == back.rules);
        if !configs_kept || !rules_kept {
            return Err(Error::Rejected(
                "can't confirm the save: the board's servo setup differs".into(),
            ));
        }
        Ok(back)
    }

    fn servos_read(&self, b: &Board) -> Result<sv::Servos, Error> {
        if b.variant != Variant::Inav {
            return Err(Error::Rejected(
                "can't set up servos on Betaflight here".into(),
            ));
        }
        let profile = self.inav_mixer_profile(b)?;
        let configs =
            sv::parse_configs(&self.msp_ask(b, sv::cmd::INAV_SERVO_CONFIG, &[], false)?);
        if configs.is_empty() {
            return Err(Error::Rejected("invalid answer from the board".into()));
        }
        // iNav: MAX_SERVO_RULES is twice MAX_SUPPORTED_SERVOS (servos.h).
        let max_rules = configs.len() * 2;
        let p = self.msp_ask(b, sv::cmd::INAV_SERVO_MIXER, &[], false)?;
        if self.inav_mixer_profile(b)? != profile {
            return Err(Error::Rejected(
                "the board switched mixer profile while reading: read again".into(),
            ));
        }
        Ok(sv::Servos {
            rules: sv::parse_rules(&p, max_rules),
            configs,
            max_rules,
            mixer_profile: profile,
        })
    }
}

impl Gcs {
    /// The OSD page (INAV): one layout's item positions and the settings
    /// named.
    pub fn msp_osd(&self, layout: u8, names: Vec<String>) -> Result<od::OsdSetup, Error> {
        let b = self.msp_board()?;
        self.osd_read(&b, layout, &names)
    }

    /// Move, show or hide items in one layout and set OSD settings, then
    /// save and read back, on one board.
    pub fn msp_apply_osd(
        &self,
        change: od::OsdChange,
        names: Vec<String>,
    ) -> Result<od::OsdSetup, Error> {
        let b = self.msp_board()?;
        let (layouts, items) = self.osd_counts(&b)?;
        // Everything checked before anything is written: the firmware
        // stores into item_pos[layout][item] without checking either.
        if change.layout >= layouts {
            return Err(Error::Rejected(format!(
                "invalid OSD layout: the board has {layouts}"
            )));
        }
        if let Some((i, p)) = change
            .items
            .iter()
            .find(|(i, p)| *i >= items || !od::pos_ok(*p))
        {
            return Err(Error::Rejected(format!(
                "invalid OSD item {i} or position {p:#06x}"
            )));
        }
        for (n, v) in &change.settings {
            self.setting_set(&b, n, v)?;
        }
        for (i, p) in &change.items {
            self.msp_write(
                &b,
                od::cmd::INAV_OSD_SET_LAYOUT_ITEM,
                &od::set_item(change.layout, *i, *p),
            )?;
        }
        self.msp_write(&b, su::cmd::EEPROM_WRITE, &[])?;
        let back = self.osd_read(&b, change.layout, &names)?;
        if change
            .items
            .iter()
            .any(|(i, p)| back.positions.get(*i as usize) != Some(p))
        {
            return Err(Error::Rejected(
                "can't confirm the save: the board's OSD layout differs".into(),
            ));
        }
        Ok(back)
    }

    fn osd_counts(&self, b: &Board) -> Result<(u8, u8), Error> {
        if b.variant != Variant::Inav {
            return Err(Error::Rejected(
                "can't set up the OSD on Betaflight here".into(),
            ));
        }
        od::parse_counts(&self.msp_ask(b, od::cmd::INAV_OSD_LAYOUTS, &[], false)?)
            .ok_or_else(|| Error::Rejected("invalid answer from the board".into()))
    }

    fn osd_read(&self, b: &Board, layout: u8, names: &[String]) -> Result<od::OsdSetup, Error> {
        let (layouts, items) = self.osd_counts(b)?;
        if layout >= layouts {
            return Err(Error::Rejected(format!(
                "invalid OSD layout: the board has {layouts}"
            )));
        }
        let positions =
            od::parse_positions(&self.msp_ask(b, od::cmd::INAV_OSD_LAYOUTS, &[layout], false)?);
        if positions.len() != items as usize {
            return Err(Error::Rejected("invalid answer from the board".into()));
        }
        Ok(od::OsdSetup {
            layouts,
            layout,
            names: od::names(items),
            positions,
            settings: self.settings_read(b, names)?,
        })
    }
}

impl Gcs {
    /// The Accelerometer and Compass pages: sensors, results and whether a
    /// calibration runs.
    pub fn msp_calibration(&self) -> Result<ca::Calibration, Error> {
        let b = self.msp_board()?;
        self.calibration_read(&b)
    }

    /// Take an accelerometer reading or start the compass calibration.
    ///
    /// iNav accelerometer: one of the six positions, whichever side is down;
    /// returns once the board has taken it (its position flags change) or
    /// refuses after 4 s. Betaflight accelerometer: the level reading;
    /// returns once it has finished. Compass: returns once started; the
    /// page counts `mag_seconds` and reads the result.
    pub fn msp_calibrate(&self, sensor: ca::Sensor) -> Result<ca::Calibration, Error> {
        let b = self.msp_board()?;
        let before = self.calibration_read(&b)?;
        let (have, what) = match sensor {
            ca::Sensor::Acc => (before.acc, "accelerometer"),
            ca::Sensor::Mag => (before.mag, "compass"),
        };
        if !have {
            return Err(Error::Rejected(format!(
                "can't calibrate: the board reports no {what}"
            )));
        }
        if before.busy && b.variant == Variant::Betaflight {
            return Err(Error::Rejected(
                "can't start: the board is still calibrating".into(),
            ));
        }
        let cmd = match sensor {
            ca::Sensor::Acc => ca::cmd::ACC_CALIBRATION,
            ca::Sensor::Mag => ca::cmd::MAG_CALIBRATION,
        };
        let flags = match b.variant {
            Variant::Inav => Some(self.inav_cal_data(&b)?.flags),
            Variant::Betaflight => None,
        };
        self.msp_write(&b, cmd, &[])?;
        if sensor == ca::Sensor::Mag {
            return self.calibration_read(&b);
        }
        let until = std::time::Instant::now() + std::time::Duration::from_secs(4);
        match flags {
            Some(before) => {
                // iNav collects 0.5 s of still readings (CALIBRATING_ACC_TIME_MS),
                // then marks the position; the sixth also solves and saves.
                let mut watch = ca::InavReading::new(before);
                while std::time::Instant::now() < until {
                    std::thread::sleep(std::time::Duration::from_millis(150));
                    if watch.push(self.inav_cal_data(&b)?.flags).is_some() {
                        return self.calibration_read(&b);
                    }
                }
                Err(Error::Rejected(watch.why_not().into()))
            }
            None => {
                // Betaflight averages 400 readings and saves, flagging
                // CALIBRATING meanwhile.
                std::thread::sleep(std::time::Duration::from_millis(200));
                loop {
                    let now = self.calibration_read(&b)?;
                    if !now.busy {
                        return Ok(now);
                    }
                    if std::time::Instant::now() >= until {
                        return Err(Error::Rejected(
                            "can't confirm the calibration: the board is still calibrating".into(),
                        ));
                    }
                    std::thread::sleep(std::time::Duration::from_millis(150));
                }
            }
        }
    }

    fn inav_cal_data(&self, b: &Board) -> Result<ca::InavCalData, Error> {
        ca::parse_inav(&self.msp_ask(b, ca::cmd::CALIBRATION_DATA, &[], false)?)
            .ok_or_else(|| Error::Rejected("invalid answer from the board".into()))
    }

    fn calibration_read(&self, b: &Board) -> Result<ca::Calibration, Error> {
        let status = match b.variant {
            Variant::Inav => dc::inav_status(&self.msp_ask(b, dc::cmd::INAV_STATUS, &[], false)?),
            Variant::Betaflight => {
                dc::bf_status_ex(&self.msp_ask(b, dc::cmd::STATUS_EX, &[], false)?)
            }
        }
        .ok_or_else(|| Error::Rejected("short status reply".into()))?;
        let acc = status.sensors & ca::SENSOR_ACC != 0;
        let mag = status.sensors & ca::SENSOR_MAG != 0;
        let f = status.arming_flags;
        match b.variant {
            Variant::Inav => {
                let d = self.inav_cal_data(b)?;
                let seconds = self
                    .setting_read(b, "mag_calibration_time")?
                    .value
                    .and_then(|v| v.parse().ok())
                    .unwrap_or(0);
                Ok(ca::Calibration {
                    acc,
                    mag,
                    positions: Some(ca::inav_positions(d.flags)),
                    acc_zero: Some(d.acc_zero),
                    acc_gain: Some(d.acc_gain),
                    mag_zero: mag.then_some(d.mag_zero),
                    mag_gain: if mag { d.mag_gain } else { None },
                    acc_needed: f & ca::inav_flag::ACCELEROMETER_NOT_CALIBRATED != 0,
                    mag_needed: f & ca::inav_flag::COMPASS_NOT_CALIBRATED != 0,
                    busy: f & ca::inav_flag::SENSORS_CALIBRATING != 0,
                    mag_seconds: seconds,
                })
            }
            Variant::Betaflight => {
                let triplet = |name: &str| -> Result<Option<[i16; 3]>, Error> {
                    Ok(self
                        .setting_read(b, name)?
                        .value
                        .as_deref()
                        .and_then(ca::parse_triplet))
                };
                Ok(ca::Calibration {
                    acc,
                    mag,
                    positions: None,
                    acc_zero: triplet("acc_calibration")?,
                    acc_gain: None,
                    mag_zero: if mag {
                        triplet("mag_calibration")?
                    } else {
                        None
                    },
                    mag_gain: None,
                    acc_needed: f & ca::bf_flag::ACC_CALIBRATION != 0,
                    mag_needed: false,
                    busy: f & ca::bf_flag::CALIBRATING != 0,
                    mag_seconds: ca::BF_MAG_TIME_S,
                })
            }
        }
    }
}

impl Gcs {
    /// What the board runs: firmware, version and build target.
    pub fn msp_board_info(&self) -> Result<fw::MspBoard, Error> {
        let b = self.msp_board()?;
        let version =
            dc::fc_version(&self.msp_ask(&b, dc::cmd::FC_VERSION, &[], false)?).unwrap_or_default();
        let info = dc::board_info(&self.msp_ask(&b, dc::cmd::BOARD_INFO, &[], false)?)
            .ok_or_else(|| Error::Rejected("invalid answer from the board".into()))?;
        Ok(fw::MspBoard {
            firmware: match b.variant {
                Variant::Inav => "inav",
                Variant::Betaflight => "betaflight",
            },
            version,
            target: info.target,
            board_id: info.board_id,
        })
    }

    /// Restart the board's firmware (MSP_REBOOT without a payload: a normal
    /// restart on every INAV and Betaflight version). Refused while armed.
    pub(super) fn msp_reboot(&self) -> Result<(), Error> {
        let b = self.msp_board()?;
        self.msp_write(&b, fw::REBOOT, &[]).map(drop)
    }

    /// Restart the board into its chip's ROM bootloader (DFU mode), where
    /// the firmware page writes new firmware. Refused while armed. The
    /// link to the board ends here.
    pub fn msp_reboot_dfu(&self) -> Result<(), Error> {
        let b = self.msp_board()?;
        if b.variant == Variant::Inav {
            // Older INAV ignores the flag and restarts normally, answering
            // the same: refuse before sending.
            let v = dc::fc_version(&self.msp_ask(&b, dc::cmd::FC_VERSION, &[], false)?)
                .unwrap_or_default();
            if !fw::inav_reboots_to_dfu(&v) {
                return Err(Error::Rejected(format!(
                    "can't restart INAV {v} into DFU over its link (INAV 9 and later can): hold BOOT while plugging it in"
                )));
            }
        }
        let answer = self.msp_write(&b, fw::REBOOT, &[fw::REBOOT_DFU])?;
        if b.variant == Variant::Betaflight && !fw::bf_took_dfu(&answer) {
            return Err(Error::Rejected(
                "can't confirm the DFU restart: the board didn't say it took it; hold BOOT while plugging it in".into(),
            ));
        }
        Ok(())
    }
}
