//! Write settings to the ground and air radios without losing the link.
//!
//! A SiK radio only runs on new settings after a reboot, so everything is
//! written and read back on both radios before either reboots. Until then a
//! failure is undone by writing the old values back, and nothing changed.
//!
//! 1. Air radio: `RTSn=v` for each change, `RT&W`, read back with `RTI5`.
//! 2. Ground radio: `ATSn=v`, `AT&W`, read back with `ATI5`.
//! 3. `RTZ`, then `ATZ`: both reboot onto the new settings.
//! 4. Wait for the air radio to answer again.
//!
//! If it doesn't, the air radio may not have switched (a lost `RTZ`): the
//! ground radio goes back to its old settings, and if the air radio answers
//! there, its saved settings are put back too, so both are as before. If it
//! answers on neither, the ground radio is left on the new settings, the
//! same as the air radio was given.

use std::collections::BTreeMap;
use std::time::Duration;

use serde::{Deserialize, Serialize};

use super::at::Session;
use super::sim::serial_speed_baud;
use super::{apply, check_value, mismatches, Port, RadioInfo, Register, Result, Side, SikError};

/// What to change, by register name.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Changes {
    #[serde(default)]
    pub local: BTreeMap<String, i64>,
    #[serde(default)]
    pub remote: BTreeMap<String, i64>,
    /// The user confirmed writing settings the two radios won't share.
    #[serde(default)]
    pub allow_mismatch: bool,
    /// New AES key (32 hex digits) for both radios (RFD firmware). Never logged.
    #[serde(default)]
    pub key: Option<String>,
}

/// Progress, for the UI.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Step {
    WriteAir,
    WriteGround,
    Reboot,
    WaitLink,
    Restore,
}

/// How a write ended when the radios came back.
#[derive(Debug, Clone, Serialize)]
pub struct Outcome {
    pub local: RadioInfo,
    pub remote: Option<RadioInfo>,
}

/// Why the link was lost, for [`SikError::LinkLost`].
pub const RESTORED: &str = "restored";
pub const STRANDED: &str = "stranded";

/// How long to wait for the air radio after a reboot.
const LINK_WAIT: Duration = Duration::from_secs(25);

fn by_name<'a>(regs: &'a [Register], name: &str) -> Option<&'a Register> {
    regs.iter().find(|r| r.name == name)
}

fn values(regs: &[Register]) -> BTreeMap<String, i64> {
    regs.iter().map(|r| (r.name.clone(), r.value)).collect()
}

/// Only the changes that differ from what the radio has now.
fn effective(regs: &[Register], wanted: &BTreeMap<String, i64>) -> Vec<(Register, i64)> {
    wanted
        .iter()
        .filter_map(|(n, v)| {
            let r = by_name(regs, n)?;
            (r.value != *v).then(|| (r.clone(), *v))
        })
        .collect()
}

/// Check the changes before touching anything.
pub fn validate(local: &RadioInfo, remote: Option<&RadioInfo>, ch: &Changes) -> Result<()> {
    for (side, info, wanted) in [
        (Side::Local, Some(local), &ch.local),
        (Side::Remote, remote, &ch.remote),
    ] {
        if wanted.is_empty() {
            continue;
        }
        let Some(info) = info else {
            return Err(SikError::NoRemote);
        };
        for (n, v) in wanted {
            if info.register(n).is_none() {
                return Err(SikError::Invalid(format!("{side:?} radio has no {n}")));
            }
            if let Some(why) = check_value(info, n, *v) {
                return Err(SikError::Invalid(why));
            }
        }
    }
    if let Some(remote) = remote {
        let after_l = apply(local, &ch.local);
        let after_r = apply(remote, &ch.remote);
        let bad = mismatches(&after_l, &after_r);
        if !bad.is_empty() && !ch.allow_mismatch {
            return Err(SikError::Mismatch(bad.join(", ")));
        }
        let min = after_l.get("MIN_FREQ").copied().unwrap_or(0);
        let max = after_l.get("MAX_FREQ").copied().unwrap_or(i64::MAX);
        if min >= max {
            return Err(SikError::Invalid("MIN_FREQ must be below MAX_FREQ".into()));
        }
    }
    Ok(())
}

impl<P: Port> Session<P> {
    /// Set registers, save, and read back. On any failure the old values
    /// are written back and saved (best effort) before returning the error.
    fn write_side(
        &mut self,
        side: Side,
        todo: &[(Register, i64)],
        key: Option<(&str, &str)>,
    ) -> Result<()> {
        let attempt = (|| -> Result<()> {
            for (reg, v) in todo {
                self.check_cancel()?;
                self.set(side, reg, *v)?;
            }
            if let Some((new, _)) = key {
                self.check_cancel()?;
                self.set_key(side, new)?;
            }
            self.save(side)?;
            if let Some((new, _)) = key {
                if self.key(side)?.as_deref() != Some(new) {
                    return Err(SikError::Verify("key".into()));
                }
            }
            let back = self.registers(side)?;
            for (reg, v) in todo {
                if by_name(&back, &reg.name).map(|r| r.value) != Some(*v) {
                    return Err(SikError::Verify(reg.name.clone()));
                }
            }
            Ok(())
        })();
        if attempt.is_err() {
            self.restore(side, todo, key.map(|(_, old)| old));
        }
        attempt
    }

    /// Put back the values `todo` was going to replace, and save.
    fn restore(&mut self, side: Side, todo: &[(Register, i64)], old_key: Option<&str>) {
        // A cancel stops new changes, never the undoing of them.
        let flag = self.cancel_flag();
        let was = flag.swap(false, std::sync::atomic::Ordering::SeqCst);
        for (reg, _) in todo {
            let _ = self.set(side, reg, reg.value);
        }
        if let Some(k) = old_key {
            let _ = self.set_key(side, k);
        }
        let _ = self.save(side);
        flag.store(was, std::sync::atomic::Ordering::SeqCst);
    }

    /// Wait until the air radio answers, entering command mode as needed.
    fn wait_link(&mut self, wait: Duration) -> bool {
        let start = self.port().now_ms();
        while self.port().now_ms() < start + wait.as_millis() as u64 {
            if (self.in_command_mode() || self.enter().is_ok()) && self.remote_present() {
                return true;
            }
            self.port().sleep(Duration::from_millis(1000));
        }
        false
    }

    /// Reboot the ground radio and follow its serial speed.
    fn reboot_local(&mut self, regs_after: &BTreeMap<String, i64>) -> Result<()> {
        self.reboot(Side::Local)?;
        if let Some(code) = regs_after.get("SERIAL_SPEED") {
            let baud = serial_speed_baud(*code);
            if baud != self.port().baud() {
                self.port().set_baud(baud)?;
            }
        }
        // The radio takes a moment to boot before it hears `+++`.
        self.port().sleep(Duration::from_millis(1500));
        Ok(())
    }

    /// Write `ch` to the radios; see the module docs. `progress` hears each step.
    pub fn write(&mut self, ch: &Changes, mut progress: impl FnMut(Step)) -> Result<Outcome> {
        // Work from what the radios have now, not from an older read.
        let local = self.info(Side::Local)?;
        let has_remote = self.remote_present();
        let remote = if has_remote {
            Some(self.info(Side::Remote)?)
        } else {
            None
        };
        validate(&local, remote.as_ref(), ch)?;

        // A new key goes to both radios, so both must have one now.
        let key = ch.key.as_deref().map(str::to_ascii_uppercase);
        let (mut key_l, mut key_r) = (None, None);
        if let Some(k) = &key {
            if k.len() != 32 || !k.chars().all(|c| c.is_ascii_hexdigit()) {
                return Err(SikError::Invalid("the key is 32 hex digits".into()));
            }
            if remote.is_none() && !ch.allow_mismatch {
                return Err(SikError::Mismatch("key".into()));
            }
            let old_l = self
                .key(Side::Local)?
                .ok_or_else(|| SikError::Invalid("this radio has no encryption key".into()))?;
            if &old_l != k {
                key_l = Some(old_l);
            }
            if remote.is_some() {
                let old_r = self.key(Side::Remote)?.ok_or_else(|| {
                    SikError::Invalid("the air radio has no encryption key".into())
                })?;
                if &old_r != k {
                    key_r = Some(old_r);
                }
            }
        }
        let k_l = key_l.as_deref().zip(key.as_deref()).map(|(o, n)| (n, o));
        let k_r = key_r.as_deref().zip(key.as_deref()).map(|(o, n)| (n, o));

        let todo_r = remote
            .as_ref()
            .map(|r| effective(&r.registers, &ch.remote))
            .unwrap_or_default();
        let todo_l = effective(&local.registers, &ch.local);
        let air_changes = !todo_r.is_empty() || k_r.is_some();
        let ground_changes = !todo_l.is_empty() || k_l.is_some();
        if !air_changes && !ground_changes {
            return Ok(Outcome { local, remote });
        }

        if air_changes {
            progress(Step::WriteAir);
            self.write_side(Side::Remote, &todo_r, k_r)?;
        }
        if ground_changes {
            progress(Step::WriteGround);
            if let Err(e) = self.write_side(Side::Local, &todo_l, k_l) {
                if air_changes {
                    progress(Step::Restore);
                    self.restore(Side::Remote, &todo_r, k_r.map(|(_, o)| o));
                }
                return Err(e);
            }
        }

        // Past this point there is no cancelling: the radios must be left linked.
        progress(Step::Reboot);
        let new_l = apply(&local, &ch.local);
        let old_l = values(&local.registers);
        if air_changes {
            self.reboot(Side::Remote)?;
        }
        if ground_changes {
            self.reboot_local(&new_l)?;
        }

        if remote.is_none() {
            if !self.in_command_mode() {
                self.enter()?;
            }
            return Ok(Outcome {
                local: self.info(Side::Local)?,
                remote: None,
            });
        }

        progress(Step::WaitLink);
        if self.wait_link(LINK_WAIT) {
            return Ok(Outcome {
                local: self.info(Side::Local)?,
                remote: Some(self.info(Side::Remote)?),
            });
        }

        // The link didn't come back. Try the ground radio on its old settings.
        progress(Step::Restore);
        if !self.in_command_mode() {
            self.enter()?;
        }
        if ground_changes {
            let current = self.registers(Side::Local)?;
            let back: Vec<(Register, i64)> = todo_l
                .iter()
                .filter_map(|(r, _)| by_name(&current, &r.name).map(|c| (c.clone(), r.value)))
                .collect();
            let k_back = k_l.map(|(n, o)| (o, n));
            self.write_side(Side::Local, &back, k_back)?;
            self.reboot_local(&old_l)?;
            if self.wait_link(LINK_WAIT) {
                // The air radio still runs its old settings: put its saved ones back too.
                self.restore(Side::Remote, &todo_r, k_r.map(|(_, o)| o));
                return Err(SikError::LinkLost(RESTORED.into()));
            }
            // Not there either: most likely it did switch. Follow it.
            if !self.in_command_mode() {
                self.enter()?;
            }
            let current = self.registers(Side::Local)?;
            let again: Vec<(Register, i64)> = todo_l
                .iter()
                .filter_map(|(r, v)| by_name(&current, &r.name).map(|c| (c.clone(), *v)))
                .collect();
            self.write_side(Side::Local, &again, k_l)?;
            self.reboot_local(&new_l)?;
            if self.wait_link(LINK_WAIT) {
                return Ok(Outcome {
                    local: self.info(Side::Local)?,
                    remote: Some(self.info(Side::Remote)?),
                });
            }
            if !self.in_command_mode() {
                let _ = self.enter();
            }
        }
        Err(SikError::LinkLost(STRANDED.into()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sik::sim::SimPair;

    fn session(pair: &SimPair) -> Session<crate::sik::sim::SimPort> {
        let mut s = Session::new(pair.port(57600));
        s.enter().unwrap();
        s
    }

    fn both(name: &str, v: i64) -> Changes {
        Changes {
            local: BTreeMap::from([(name.into(), v)]),
            remote: BTreeMap::from([(name.into(), v)]),
            allow_mismatch: false,
            key: None,
        }
    }

    #[test]
    fn link_settings_go_to_both_and_the_link_comes_back() {
        let pair = SimPair::new();
        let mut s = session(&pair);
        let mut steps = Vec::new();
        let mut ch = both("NETID", 42);
        ch.local.insert("AIR_SPEED".into(), 128);
        ch.remote.insert("AIR_SPEED".into(), 128);
        let out = s.write(&ch, |st| steps.push(st)).unwrap();
        assert_eq!(out.local.get("NETID"), Some(42));
        assert_eq!(out.remote.unwrap().get("AIR_SPEED"), Some(128));
        assert_eq!(
            steps,
            [
                Step::WriteAir,
                Step::WriteGround,
                Step::Reboot,
                Step::WaitLink
            ]
        );
        pair.with(|p| {
            assert!(p.link_up());
            assert_eq!(
                p.air
                    .active
                    .iter()
                    .find(|r| r.name == "NETID")
                    .unwrap()
                    .value,
                42
            );
            assert_eq!(p.ground.reboots, 1);
            assert_eq!(p.air.reboots, 1);
        });
    }

    #[test]
    fn one_sided_link_setting_needs_confirmation() {
        let pair = SimPair::new();
        let mut s = session(&pair);
        let ch = Changes {
            local: BTreeMap::from([("NETID".into(), 42)]),
            ..Default::default()
        };
        assert_eq!(
            s.write(&ch, |_| {}).unwrap_err(),
            SikError::Mismatch("NETID".into())
        );
        // Nothing was touched.
        pair.with(|p| assert_eq!(p.ground.reboots + p.air.reboots, 0));
    }

    #[test]
    fn per_radio_settings_may_differ() {
        let pair = SimPair::new();
        let mut s = session(&pair);
        let ch = Changes {
            remote: BTreeMap::from([("TXPOWER".into(), 11)]),
            ..Default::default()
        };
        let out = s.write(&ch, |_| {}).unwrap();
        assert_eq!(out.remote.unwrap().get("TXPOWER"), Some(11));
        assert_eq!(out.local.get("TXPOWER"), Some(20));
        // Only the air radio rebooted.
        pair.with(|p| assert_eq!((p.ground.reboots, p.air.reboots), (0, 1)));
    }

    #[test]
    fn bad_values_are_refused_before_writing() {
        let pair = SimPair::new();
        let mut s = session(&pair);
        assert!(matches!(
            s.write(&both("NUM_CHANNELS", 80), |_| {}),
            Err(SikError::Invalid(_))
        ));
        assert!(matches!(
            s.write(&both("MIN_FREQ", 930_000), |_| {}),
            Err(SikError::Invalid(_))
        ));
        let ch = Changes {
            local: BTreeMap::from([("TXPOWER".into(), 30)]),
            ..Default::default()
        };
        assert!(matches!(s.write(&ch, |_| {}), Err(SikError::Invalid(_))));
    }

    #[test]
    fn lost_air_save_is_caught_by_the_read_back() {
        let pair = SimPair::new();
        let mut s = session(&pair);
        // The air radio says OK to RT&W but keeps its old EEPROM; its RAM
        // has the new value, so the read back passes, but after RTZ it
        // boots on the old settings and the link is restored by rollback.
        pair.with(|p| p.air_drops_save = true);
        let err = s.write(&both("NETID", 42), |_| {}).unwrap_err();
        assert_eq!(err, SikError::LinkLost(RESTORED.into()));
        pair.with(|p| {
            assert!(p.link_up());
            assert_eq!(p.ground.get("NETID"), Some(25));
            assert_eq!(p.air.get("NETID"), Some(25));
        });
    }

    #[test]
    fn lost_reboot_rolls_both_back() {
        let pair = SimPair::new();
        let mut s = session(&pair);
        pair.with(|p| p.air_ignores_reboot = true);
        let err = s.write(&both("NETID", 42), |_| {}).unwrap_err();
        assert_eq!(err, SikError::LinkLost(RESTORED.into()));
        pair.with(|p| {
            assert!(p.link_up());
            // The air radio's saved settings are its old ones again, so a
            // later power cycle doesn't break the link.
            assert_eq!(
                p.air
                    .eeprom
                    .iter()
                    .find(|r| r.name == "NETID")
                    .unwrap()
                    .value,
                25
            );
            assert_eq!(
                p.ground
                    .eeprom
                    .iter()
                    .find(|r| r.name == "NETID")
                    .unwrap()
                    .value,
                25
            );
        });
    }

    #[test]
    fn out_of_range_after_reboot_leaves_ground_matching_air() {
        let pair = SimPair::new();
        let mut s = session(&pair);
        // Goes out of range right after both radios rebooted.
        let mut armed = false;
        let p2 = pair.clone();
        let err = s
            .write(&both("NETID", 42), |st| {
                if st == Step::WaitLink && !armed {
                    armed = true;
                    p2.with(|p| p.out_of_range = true);
                }
            })
            .unwrap_err();
        assert_eq!(err, SikError::LinkLost(STRANDED.into()));
        pair.with(|p| {
            p.out_of_range = false;
            assert_eq!(p.ground.get("NETID"), Some(42));
            assert_eq!(p.air.get("NETID"), Some(42));
            assert!(p.link_up());
        });
    }

    #[test]
    fn ground_serial_speed_change_follows_the_port() {
        let pair = SimPair::new();
        let mut s = session(&pair);
        let ch = Changes {
            local: BTreeMap::from([("SERIAL_SPEED".into(), 115)]),
            ..Default::default()
        };
        let out = s.write(&ch, |_| {}).unwrap();
        assert_eq!(out.local.get("SERIAL_SPEED"), Some(115));
        assert_eq!(s.port().baud(), 115200);
    }

    #[test]
    fn no_air_radio_writes_ground_only() {
        let pair = SimPair::new();
        pair.with(|p| p.air_powered = false);
        let mut s = session(&pair);
        let ch = Changes {
            local: BTreeMap::from([("NETID".into(), 7)]),
            ..Default::default()
        };
        let out = s.write(&ch, |_| {}).unwrap();
        assert_eq!(out.local.get("NETID"), Some(7));
        assert!(out.remote.is_none());
        let ch = Changes {
            remote: BTreeMap::from([("NETID".into(), 7)]),
            ..Default::default()
        };
        assert_eq!(s.write(&ch, |_| {}).unwrap_err(), SikError::NoRemote);
    }

    #[test]
    fn cancel_before_reboot_changes_nothing() {
        let pair = SimPair::new();
        let mut s = session(&pair);
        let flag = s.cancel_flag();
        let err = s
            .write(&both("NETID", 42), |st| {
                if st == Step::WriteGround {
                    flag.store(true, std::sync::atomic::Ordering::SeqCst);
                }
            })
            .unwrap_err();
        assert_eq!(err, SikError::Cancelled);
        pair.with(|p| {
            assert_eq!(p.ground.reboots + p.air.reboots, 0);
            assert_eq!(
                p.ground
                    .eeprom
                    .iter()
                    .find(|r| r.name == "NETID")
                    .unwrap()
                    .value,
                25
            );
            assert_eq!(
                p.air
                    .eeprom
                    .iter()
                    .find(|r| r.name == "NETID")
                    .unwrap()
                    .value,
                25
            );
        });
    }

    #[test]
    fn encryption_key_goes_to_both() {
        let pair = SimPair::new();
        pair.with(|p| {
            for r in [&mut p.ground, &mut p.air] {
                let reg = Register {
                    bank: 'S',
                    index: 16,
                    name: "ENCRYPTION_LEVEL".into(),
                    value: 1,
                };
                r.regs.push(reg.clone());
                r.eeprom.push(reg.clone());
                r.active.push(reg);
            }
        });
        let mut s = session(&pair);
        let key = "00112233445566778899AABBCCDDEEFF";
        let ch = Changes {
            key: Some(key.into()),
            ..Default::default()
        };
        s.write(&ch, |_| {}).unwrap();
        pair.with(|p| {
            assert_eq!(p.ground.key, key);
            assert_eq!(p.air.key, key);
            assert!(p.link_up());
        });
        let bad = Changes {
            key: Some("xyz".into()),
            ..Default::default()
        };
        assert!(matches!(s.write(&bad, |_| {}), Err(SikError::Invalid(_))));
    }
}
