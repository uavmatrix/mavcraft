//! Parachute (ArduPilot's AP_Parachute, the CHUTE_* parameters): switching it
//! on and off and releasing it with MAV_CMD_DO_PARACHUTE, a ground test of the
//! release output while disarmed, and what the vehicle says about its
//! parachute (from its STATUSTEXT).
//!
//! ArduPilot releases the parachute on a servo output whose SERVOn_FUNCTION is
//! 27 (CHUTE_TYPE 10), or on a relay: from 4.5 the relay whose RELAYn_FUNCTION
//! is 3, before that relay CHUTE_TYPE (0..=3). It first stops the motors
//! (unless CHUTE_OPTIONS bit 1), waits CHUTE_DELAY_MS, then holds the output at
//! CHUTE_SERVO_ON (or the relay on) for 2 s, or for good with CHUTE_OPTIONS bit 0.
//!
//! A release asked for from the ground station is a "manual" release: ArduCopter
//! refuses it while landed ("Parachute: Landed") and below CHUTE_ALT_MIN
//! ("Parachute: Too low"), and still answers the command ACCEPTED, so the
//! answer is read from its text. Because a copter on the ground refuses, the
//! ground test drives the output itself: it frees the output from the parachute
//! function for a moment, moves it to the release PWM (or switches the relay
//! on), back to rest, and gives the function back. If that last step fails,
//! ArduPilot's own arming check ("Chute has no channel") keeps the vehicle on
//! the ground.

use std::sync::mpsc::RecvTimeoutError;
use std::time::{Duration, Instant};

use mavlink::dialects::ardupilotmega::*;
use serde::{Deserialize, Serialize};

use crate::autopilot::{Firmware, VehicleClass};
use crate::gcs::Gcs;
use crate::Error;

/// SERVOn_FUNCTION of the parachute release output.
pub const SERVO_FUNCTION: f64 = 27.0;
/// RELAYn_FUNCTION of the parachute relay (ArduPilot 4.5 and later).
pub const RELAY_FUNCTION: f64 = 3.0;
/// RELAYn_FUNCTION of a relay switched by hand (MAV_CMD_DO_SET_RELAY).
pub const RELAY_FUNCTION_PLAIN: f64 = 1.0;
/// CHUTE_TYPE for a servo release; 0..=3 are relays.
pub const TYPE_SERVO: f64 = 10.0;

/// Longest the ground test holds the release position, ms.
pub const MAX_TEST_HOLD_MS: u32 = 5000;

/// After a "Parachute: ..." text arrives this long after a release command, it
/// is not taken as its answer.
const ANSWER_WAIT: Duration = Duration::from_millis(1500);

/// What ArduPilot said about its parachute.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ChuteNews {
    /// "Parachute: Released" (also "Released again" on a plane).
    Released,
    /// "Parachute: Landed": a manual release refused on the ground (copter).
    Landed,
    /// "Parachute: Too low": refused below CHUTE_ALT_MIN.
    TooLow,
}

/// The parachute news in a STATUSTEXT, if it is one.
pub fn news_of(text: &str) -> Option<ChuteNews> {
    let t = text.trim().to_ascii_lowercase();
    let rest = t.strip_prefix("parachute:")?.trim();
    if rest.starts_with("released") {
        Some(ChuteNews::Released)
    } else if rest.starts_with("landed") {
        Some(ChuteNews::Landed)
    } else if rest.starts_with("too low") {
        Some(ChuteNews::TooLow)
    } else {
        None
    }
}

/// The parachute part of [`crate::state::Telemetry`].
#[derive(Debug, Clone, Serialize, Default, PartialEq)]
pub struct ChuteTelemetry {
    /// The vehicle said it released its parachute, and hasn't been armed
    /// since (ArduPilot won't arm again until it reboots).
    pub released: bool,
    /// When it said so, ms since the link opened.
    pub released_ms: u64,
    /// How long ago, ms (refreshed in each snapshot).
    pub released_age_ms: u64,
    /// The last refusal and when it came (ms since the link opened).
    pub refused: Option<ChuteNews>,
    pub refused_ms: u64,
    #[serde(skip)]
    was_armed: bool,
}

impl ChuteTelemetry {
    pub(crate) fn apply(&mut self, now_ms: u64, msg: &MavMessage) {
        match msg {
            MavMessage::STATUSTEXT(s) => {
                let text = crate::sub::name_of(s.text.as_ref());
                match news_of(&text) {
                    Some(ChuteNews::Released) => {
                        if !self.released {
                            self.released_ms = now_ms;
                        }
                        self.released = true;
                    }
                    Some(n) => {
                        self.refused = Some(n);
                        self.refused_ms = now_ms;
                    }
                    None => {}
                }
            }
            MavMessage::HEARTBEAT(h) => {
                let armed = h
                    .base_mode
                    .contains(MavModeFlag::MAV_MODE_FLAG_SAFETY_ARMED);
                // Armed again: a new flight (after the reboot ArduPilot needs).
                if armed && !self.was_armed {
                    self.released = false;
                }
                self.was_armed = armed;
            }
            _ => {}
        }
    }

    pub(crate) fn tick(&mut self, now_ms: u64) {
        self.released_age_ms = if self.released {
            now_ms.saturating_sub(self.released_ms)
        } else {
            0
        };
    }
}

/// MAV_CMD_DO_PARACHUTE actions.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ChuteAction {
    Enable,
    Disable,
    Release,
}

impl ChuteAction {
    fn param(self) -> f32 {
        match self {
            ChuteAction::Disable => ParachuteAction::PARACHUTE_DISABLE as u32 as f32,
            ChuteAction::Enable => ParachuteAction::PARACHUTE_ENABLE as u32 as f32,
            ChuteAction::Release => ParachuteAction::PARACHUTE_RELEASE as u32 as f32,
        }
    }
}

/// Where the release goes out, as the ground test found it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum ChuteOutput {
    /// Servo output `channel` (1-based) between `off` and `on` µs.
    Servo { channel: u8, on: u16, off: u16 },
    /// Relay `instance` (0-based, as ArduPilot numbers them).
    Relay { instance: u8 },
}

type Params<'a> = &'a dyn Fn(&str) -> Option<f64>;

/// The output the parachute releases on, from the parameters, or why there is none.
pub fn release_output(p: Params) -> Result<ChuteOutput, Error> {
    let kind = p("CHUTE_TYPE").ok_or_else(|| Error::NotForVehicle("parachute".into()))?;
    if kind == TYPE_SERVO {
        let channel = (1..=32u8)
            .find(|n| p(&format!("SERVO{n}_FUNCTION")) == Some(SERVO_FUNCTION))
            .ok_or_else(|| {
                Error::Rejected("no output is set to Parachute (SERVOn_FUNCTION 27)".into())
            })?;
        let pwm = |name: &str, dflt: u16| p(name).map(|v| v.round() as u16).unwrap_or(dflt);
        return Ok(ChuteOutput::Servo {
            channel,
            on: pwm("CHUTE_SERVO_ON", 1300),
            off: pwm("CHUTE_SERVO_OFF", 1100),
        });
    }
    if !(0.0..=3.0).contains(&kind) {
        return Err(Error::Rejected(format!("unknown CHUTE_TYPE {kind}")));
    }
    if p("RELAY1_FUNCTION").is_some() {
        // 4.5 and later: the relay whose function is Parachute.
        let n = (1..=16u8)
            .find(|n| p(&format!("RELAY{n}_FUNCTION")) == Some(RELAY_FUNCTION))
            .ok_or_else(|| {
                Error::Rejected("no relay is set to Parachute (RELAYn_FUNCTION 3)".into())
            })?;
        Ok(ChuteOutput::Relay { instance: n - 1 })
    } else {
        Ok(ChuteOutput::Relay {
            instance: kind as u8,
        })
    }
}

impl Gcs {
    /// ArduPilot with the parachute library (Copter, Plane, QuadPlane).
    fn require_chute(&self) -> Result<(), Error> {
        let kind = self.require_kind()?;
        let ok = kind.firmware == Firmware::ArduPilot
            && matches!(kind.class, VehicleClass::Copter | VehicleClass::Plane)
            && self.param("CHUTE_ENABLED").is_some();
        if ok {
            Ok(())
        } else {
            Err(Error::NotForVehicle("parachute".into()))
        }
    }

    /// Switch the parachute on or off for now (not saved), or release it.
    /// A release is refused here when CHUTE_ENABLED is 0 (ArduPilot would
    /// ignore it without a word), and fails with the vehicle's reason when it
    /// says it is landed or too low. The UI asks for a slide first: there is
    /// no undo, and the motors stop. `sysid`: the vehicle the user confirmed
    /// for; refused if another one is active by the time this runs.
    pub fn parachute(&self, action: ChuteAction, sysid: Option<u8>) -> Result<(), Error> {
        self.require_chute()?;
        if let Some(want) = sysid {
            if self.target().0 != want {
                return Err(Error::VehicleChanged);
            }
        }
        if action == ChuteAction::Release {
            // ENABLE/DISABLE change CHUTE_ENABLED without telling anyone:
            // ask the vehicle, fall back to what we have.
            let on = self
                .read_params_now(&["CHUTE_ENABLED".to_string()])
                .get("CHUTE_ENABLED")
                .copied()
                .or_else(|| self.param("CHUTE_ENABLED"));
            if on != Some(1.0) {
                return Err(Error::Rejected(
                    "the parachute is off (CHUTE_ENABLED 0)".into(),
                ));
            }
        }
        let sub = self.subscribe();
        self.command_long(
            MavCmd::MAV_CMD_DO_PARACHUTE,
            [action.param(), 0.0, 0.0, 0.0, 0.0, 0.0, 0.0],
        )?;
        if action != ChuteAction::Release {
            // Bring our copy of CHUTE_ENABLED up to date.
            self.read_params_now(&["CHUTE_ENABLED".to_string()]);
            return Ok(());
        }
        // ArduPilot answers ACCEPTED either way; its text says what happened.
        let until = Instant::now() + ANSWER_WAIT;
        loop {
            let left = until.saturating_duration_since(Instant::now());
            match sub.0.recv_timeout(left) {
                Ok(MavMessage::STATUSTEXT(s)) => {
                    match news_of(&crate::sub::name_of(s.text.as_ref())) {
                        Some(ChuteNews::Released) => return Ok(()),
                        Some(ChuteNews::Landed) => {
                            return Err(Error::Rejected("Parachute: Landed".into()))
                        }
                        Some(ChuteNews::TooLow) => {
                            return Err(Error::Rejected("Parachute: Too low".into()))
                        }
                        None => {}
                    }
                }
                Ok(_) => {}
                Err(RecvTimeoutError::Timeout) => return Ok(()),
                Err(RecvTimeoutError::Disconnected) => return Err(Error::NotConnected),
            }
        }
    }

    /// Ground test: move the release output to its release position for
    /// `hold_ms` and back, without releasing through the autopilot (which a
    /// copter refuses on the ground, and after which a plane won't arm until
    /// it reboots). Disarmed only. Returns the output it moved.
    ///
    /// Every step goes to the vehicle that was active when the test began,
    /// even if the user picks another one meanwhile, and the function is
    /// given back whatever happened (only if it still holds our value).
    pub fn parachute_test(&self, hold_ms: u32) -> Result<ChuteOutput, Error> {
        self.require_chute()?;
        self.require_disarmed()?;
        let (sys, _) = self.require_vehicle()?;
        let v = self.fleet_target(sys)?;
        let hold = Duration::from_millis(hold_ms.clamp(200, MAX_TEST_HOLD_MS) as u64);
        let out = release_output(&|n| self.param(n))?;
        let (fn_param, own, free) = match out {
            ChuteOutput::Servo { channel, on, off } => {
                if channel == 0 || channel > crate::servo::SERVO_COUNT {
                    return Err(Error::Rejected(format!(
                        "output {channel} can't be moved from here"
                    )));
                }
                if ![on, off].iter().all(|p| (500..=2500).contains(p)) {
                    return Err(Error::Rejected("release PWM out of range".into()));
                }
                (format!("SERVO{channel}_FUNCTION"), SERVO_FUNCTION, 0.0)
            }
            ChuteOutput::Relay { instance } => {
                if instance >= crate::servo::RELAY_COUNT {
                    return Err(Error::Rejected("out of range".into()));
                }
                (
                    format!("RELAY{}_FUNCTION", instance + 1),
                    RELAY_FUNCTION,
                    RELAY_FUNCTION_PLAIN,
                )
            }
        };
        // Before 4.5 relays have no function: switched as they are.
        let swap = self.param(&fn_param).is_some();
        let send = |release: bool| match out {
            ChuteOutput::Servo { channel, on, off } => self.command_on(
                &v,
                MavCmd::MAV_CMD_DO_SET_SERVO,
                [
                    channel as f32,
                    if release { on } else { off } as f32,
                    0.0,
                    0.0,
                    0.0,
                    0.0,
                    0.0,
                ],
            ),
            ChuteOutput::Relay { instance } => self.command_on(
                &v,
                MavCmd::MAV_CMD_DO_SET_RELAY,
                [
                    instance as f32,
                    release as u8 as f32,
                    0.0,
                    0.0,
                    0.0,
                    0.0,
                    0.0,
                ],
            ),
        };
        let armed = || {
            self.fleet_tel(sys).map_or(Err(Error::NotConnected), |t| {
                if t.armed {
                    Err(Error::Armed)
                } else {
                    Ok(())
                }
            })
        };
        let moved = (|| {
            if swap {
                // Only if it is still ours; its echo may get lost even when
                // it took effect, which the restore below copes with.
                self.restore_param(&v, &fn_param, own, free)?;
            }
            // Arming takes a moment; look again right before the pulse.
            armed()?;
            send(true)?;
            let until = Instant::now() + hold;
            while Instant::now() < until {
                std::thread::sleep(Duration::from_millis(50));
                armed()?;
            }
            send(false)
        })();
        if moved.is_err() {
            // Put it back at rest whatever went wrong.
            let _ = send(false);
        }
        let restored = if swap {
            let mut r = self.restore_param(&v, &fn_param, free, own);
            for _ in 0..2 {
                if r.is_ok() {
                    break;
                }
                r = self.restore_param(&v, &fn_param, free, own);
            }
            r
        } else {
            Ok(())
        };
        if sys == self.target().0 {
            // Our copy of the function parameter.
            self.read_params_now(&[fn_param]);
        }
        moved?;
        restored?;
        Ok(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    fn params(list: &[(&str, f64)]) -> HashMap<String, f64> {
        list.iter().map(|(k, v)| (k.to_string(), *v)).collect()
    }

    #[test]
    fn reads_the_news() {
        assert_eq!(news_of("Parachute: Released"), Some(ChuteNews::Released));
        assert_eq!(
            news_of("Parachute: Released again"),
            Some(ChuteNews::Released)
        );
        assert_eq!(news_of("Parachute: Landed"), Some(ChuteNews::Landed));
        assert_eq!(news_of("Parachute: Too low"), Some(ChuteNews::TooLow));
        assert_eq!(news_of("PreArm: Chute has no channel"), None);
        assert_eq!(news_of("Parachute: something else"), None);
    }

    #[test]
    fn finds_the_servo_output() {
        let p = params(&[
            ("CHUTE_TYPE", 10.0),
            ("CHUTE_SERVO_ON", 1900.0),
            ("CHUTE_SERVO_OFF", 1000.0),
            ("SERVO8_FUNCTION", 0.0),
            ("SERVO9_FUNCTION", 27.0),
        ]);
        let out = release_output(&|n| p.get(n).copied()).unwrap();
        assert_eq!(
            out,
            ChuteOutput::Servo {
                channel: 9,
                on: 1900,
                off: 1000
            }
        );
    }

    #[test]
    fn servo_without_an_output_is_refused() {
        let p = params(&[("CHUTE_TYPE", 10.0), ("SERVO9_FUNCTION", 0.0)]);
        assert!(release_output(&|n| p.get(n).copied()).is_err());
    }

    #[test]
    fn finds_the_relay() {
        // 4.5+: by function.
        let p = params(&[
            ("CHUTE_TYPE", 0.0),
            ("RELAY1_FUNCTION", 1.0),
            ("RELAY3_FUNCTION", 3.0),
        ]);
        assert_eq!(
            release_output(&|n| p.get(n).copied()).unwrap(),
            ChuteOutput::Relay { instance: 2 }
        );
        // Older: CHUTE_TYPE is the relay.
        let p = params(&[("CHUTE_TYPE", 1.0)]);
        assert_eq!(
            release_output(&|n| p.get(n).copied()).unwrap(),
            ChuteOutput::Relay { instance: 1 }
        );
        // 4.5+ with no parachute relay.
        let p = params(&[("CHUTE_TYPE", 0.0), ("RELAY1_FUNCTION", 1.0)]);
        assert!(release_output(&|n| p.get(n).copied()).is_err());
    }

    #[test]
    fn released_until_armed_again() {
        let mut c = ChuteTelemetry::default();
        let text = |s: &str| {
            let mut d = STATUSTEXT_DATA::default();
            for (i, b) in s.bytes().enumerate() {
                d.text[i] = b;
            }
            MavMessage::STATUSTEXT(d)
        };
        let hb = |armed: bool| {
            MavMessage::HEARTBEAT(HEARTBEAT_DATA {
                base_mode: if armed {
                    MavModeFlag::MAV_MODE_FLAG_SAFETY_ARMED
                } else {
                    MavModeFlag::empty()
                },
                ..Default::default()
            })
        };
        c.apply(0, &hb(true));
        c.apply(1000, &text("Parachute: Released"));
        c.apply(1100, &hb(false));
        c.tick(4000);
        assert!(c.released);
        assert_eq!(c.released_age_ms, 3000);
        c.apply(5000, &text("Parachute: Landed"));
        assert_eq!(c.refused, Some(ChuteNews::Landed));
        c.apply(9000, &hb(true));
        assert!(!c.released);
    }
}
