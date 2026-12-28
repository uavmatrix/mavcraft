//! Package delivery on ArduPilot: the gripper (AP_Gripper, GRIP_*), the winch
//! (AP_Winch, WINCH_*, ArduCopter only) and what the vehicle says about them
//! and about a payload place (MAV_CMD_NAV_PAYLOAD_PLACE).
//!
//! What follows is read from ArduPilot's code (Copter 4.6):
//!
//! - MAV_CMD_DO_GRIPPER: param1 the gripper (ignored, there is one), param2
//!   0 release, 1 grab. FAILED when the gripper isn't enabled
//!   (`GCS_MAVLINK::handle_command_do_gripper`). A servo gripper says
//!   "Gripper load releasing" / "grabbing" when it starts and "Gripper load
//!   released" / "grabbed" once the servo has had time to move; asked again
//!   when already there it repeats the "...released"/"...grabbed" text.
//! - MAV_CMD_DO_WINCH: param1 the winch (ignored), param2 0 relax (output
//!   stops), 1 relative length (param3 m, positive lowers, negative winds in,
//!   flown at WINCH_RATE_MAX), 2 rate (param4 m/s, clamped to WINCH_RATE_MAX;
//!   0 holds the line). Any other action is FAILED, as is a command with the
//!   winch off (`GCS_MAVLINK_Copter::handle_MAV_CMD_DO_WINCH`).
//! - WINCH_STATUS (9005) comes in Copter's EXTRA3 stream: line length (a PWM
//!   winch estimates it from the rate it asked for), speed, and the status
//!   bits; a PWM winch sends NaN for tension, voltage and current.
//! - Payload place texts start "PayloadPlace:" (ArduCopter mode_auto.cpp).

use std::time::{Duration, Instant};

use mavlink::dialects::ardupilotmega::*;
use serde::{Deserialize, Serialize};

use crate::autopilot::{self, Firmware, VehicleClass};
use crate::gcs::Gcs;
use crate::Error;

/// What a servo gripper said last.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum GripperNews {
    Grabbing,
    Grabbed,
    Releasing,
    Released,
}

/// The gripper news in a STATUSTEXT, if it is one.
pub fn gripper_news(text: &str) -> Option<GripperNews> {
    let t = text.trim().to_ascii_lowercase();
    let rest = t.strip_prefix("gripper load")?.trim();
    Some(match rest {
        "grabbing" => GripperNews::Grabbing,
        "grabbed" => GripperNews::Grabbed,
        "releasing" => GripperNews::Releasing,
        "released" => GripperNews::Released,
        _ => return None,
    })
}

/// What ArduCopter's payload place said last.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PlaceNews {
    /// Touchdown detected (thrust or rangefinder): "PayloadPlace: landed".
    Landed,
    /// "PayloadPlace: Releasing the gripper".
    Releasing,
    /// "PayloadPlace: Reached maximum descent": climbing back without releasing.
    MaxDescent,
    /// "PayloadPlace: Abort: Gripper Open": the gripper was open before the descent.
    AbortGripperOpen,
    /// "PayloadPlace: Manual release": the gripper was opened during the descent.
    ManualRelease,
}

pub fn place_news(text: &str) -> Option<PlaceNews> {
    let t = text.trim().to_ascii_lowercase();
    let rest = t.strip_prefix("payloadplace:")?.trim();
    Some(if rest.starts_with("landed") {
        PlaceNews::Landed
    } else if rest.starts_with("releasing") {
        PlaceNews::Releasing
    } else if rest.starts_with("reached maximum descent") {
        PlaceNews::MaxDescent
    } else if rest.starts_with("abort") {
        PlaceNews::AbortGripperOpen
    } else if rest.starts_with("manual release") {
        PlaceNews::ManualRelease
    } else {
        return None;
    })
}

/// The latest WINCH_STATUS.
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct WinchTelemetry {
    /// Line paid out, m.
    pub line_m: f32,
    /// m/s, positive lowering, negative winding in.
    pub speed: f32,
    /// N, V, A (None when the winch doesn't measure them).
    pub tension: Option<f32>,
    pub voltage: Option<f32>,
    pub current: Option<f32>,
    /// °C (None when not measured).
    pub temp: Option<i16>,
    /// MAV_WINCH_STATUS_FLAG bits.
    pub flags: u32,
    pub healthy: bool,
    /// When it came, ms since the link opened, and how long ago.
    pub at_ms: u64,
    pub age_ms: u64,
}

/// The delivery part of [`crate::state::Telemetry`].
#[derive(Debug, Clone, Serialize, Default, PartialEq)]
pub struct DeliveryTelemetry {
    pub winch: Option<WinchTelemetry>,
    pub gripper: Option<GripperNews>,
    pub gripper_ms: u64,
    pub place: Option<PlaceNews>,
    pub place_ms: u64,
}

fn fin(x: f32) -> Option<f32> {
    x.is_finite().then_some(x)
}

impl DeliveryTelemetry {
    pub(crate) fn apply(&mut self, now_ms: u64, msg: &MavMessage) {
        match msg {
            MavMessage::STATUSTEXT(s) => {
                let text = crate::sub::name_of(s.text.as_ref());
                if let Some(n) = gripper_news(&text) {
                    self.gripper = Some(n);
                    self.gripper_ms = now_ms;
                } else if let Some(n) = place_news(&text) {
                    self.place = Some(n);
                    self.place_ms = now_ms;
                }
            }
            MavMessage::WINCH_STATUS(w) => {
                let flags = w.status.bits();
                self.winch = Some(WinchTelemetry {
                    line_m: w.line_length,
                    speed: w.speed,
                    tension: fin(w.tension),
                    voltage: fin(w.voltage),
                    current: fin(w.current),
                    temp: (w.temperature != i16::MAX).then_some(w.temperature),
                    flags,
                    healthy: w
                        .status
                        .contains(MavWinchStatusFlag::MAV_WINCH_STATUS_HEALTHY),
                    at_ms: now_ms,
                    age_ms: 0,
                });
            }
            _ => {}
        }
    }

    pub(crate) fn tick(&mut self, now_ms: u64) {
        if let Some(w) = &mut self.winch {
            w.age_ms = now_ms.saturating_sub(w.at_ms);
        }
    }
}

/// MAV_CMD_DO_GRIPPER actions.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum GripperAction {
    Release,
    Grab,
}

/// What to ask of the winch.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum WinchCmd {
    /// Stop driving the winch (no output).
    Relax,
    /// Hold the line where it is (rate 0).
    Stop,
    /// Pay out (positive) or wind in (negative) at `mps`, clamped to WINCH_RATE_MAX.
    Rate { mps: f32 },
    /// Pay out (positive) or wind in (negative) `m` more line.
    Length { m: f32 },
    /// Wind in all the line the winch reports out.
    WindIn,
}

/// What an abort did.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct AbortResult {
    /// The mode it switched to, to stop the mission (None: it wasn't flying one).
    pub mode: Option<String>,
    /// The winch is winding the line in.
    pub winding_in: bool,
}

/// How long Wind in waits for a moving winch to stop before reading its line.
const SETTLE_WAIT: Duration = Duration::from_secs(3);

/// Longest line a command may ask for, m (WINCH_RATE_MAX tops out at 10 m/s; real lines are tens of metres).
pub const MAX_LINE_M: f32 = 200.0;

impl Gcs {
    fn require_ardupilot(&self, what: &str) -> Result<autopilot::Kind, Error> {
        let kind = self.require_kind()?;
        if kind.firmware != Firmware::ArduPilot {
            return Err(Error::NotForVehicle(what.into()));
        }
        Ok(kind)
    }

    fn require_gripper(&self) -> Result<(), Error> {
        self.require_ardupilot("gripper")?;
        match self.param("GRIP_ENABLE") {
            None => Err(Error::NotForVehicle("gripper".into())),
            Some(v) if v != 1.0 => {
                Err(Error::Rejected("the gripper is off (GRIP_ENABLE 0)".into()))
            }
            // Every command is accepted then, and nothing moves (AP_Gripper::init).
            Some(_) if self.param("GRIP_TYPE") == Some(0.0) => Err(Error::Rejected(
                "the gripper has no type (GRIP_TYPE 0)".into(),
            )),
            Some(_) => Ok(()),
        }
    }

    fn require_winch(&self) -> Result<(), Error> {
        let kind = self.require_ardupilot("winch")?;
        if kind.class != VehicleClass::Copter {
            return Err(Error::NotForVehicle("winch".into()));
        }
        match self.param("WINCH_TYPE") {
            None => Err(Error::NotForVehicle("winch".into())),
            Some(v) if v <= 0.0 => Err(Error::Rejected("no winch is set up (WINCH_TYPE 0)".into())),
            Some(_) => Ok(()),
        }
    }

    /// The line out once the winch has stopped. Stop is always sent first
    /// (a report saying it stood still may be older than a press that started
    /// it since), then the length is read from a report that came after the
    /// stop was acknowledged and says it stands still. No such report within
    /// `SETTLE_WAIT` (telemetry lost): refused rather than guessed.
    fn settled_line(&self) -> Result<f32, Error> {
        let now = || self.telemetry().delivery.winch;
        if now().is_none() {
            return Err(Error::Rejected(
                "the winch hasn't reported its line yet".into(),
            ));
        }
        self.command_long(
            MavCmd::MAV_CMD_DO_WINCH,
            [
                1.0,
                WinchActions::WINCH_RATE_CONTROL as u32 as f32,
                0.0,
                0.0,
                0.0,
                0.0,
                0.0,
            ],
        )?;
        // Reports from here on were sent after the winch got the stop.
        let acked = now().map(|w| w.at_ms).unwrap_or(0);
        let until = Instant::now() + SETTLE_WAIT;
        loop {
            if let Some(x) = now() {
                if x.at_ms > acked && x.speed.abs() <= 0.01 {
                    return if x.line_m.is_finite() {
                        Ok(x.line_m)
                    } else {
                        Err(Error::Rejected("the winch reports no line length".into()))
                    };
                }
            }
            if Instant::now() > until {
                return Err(Error::Timeout("winch stop"));
            }
            std::thread::sleep(Duration::from_millis(50));
        }
    }

    /// Open or close the gripper. The UI asks for a hold first for a release.
    pub fn gripper(&self, action: GripperAction) -> Result<(), Error> {
        self.require_gripper()?;
        let a = match action {
            GripperAction::Release => GripperActions::GRIPPER_ACTION_RELEASE,
            GripperAction::Grab => GripperActions::GRIPPER_ACTION_GRAB,
        };
        self.command_long(
            MavCmd::MAV_CMD_DO_GRIPPER,
            [1.0, a as u32 as f32, 0.0, 0.0, 0.0, 0.0, 0.0],
        )
    }

    /// Drive the winch.
    pub fn winch(&self, cmd: WinchCmd) -> Result<(), Error> {
        self.require_winch()?;
        let (action, len, rate) = match cmd {
            WinchCmd::Relax => (WinchActions::WINCH_RELAXED, 0.0, 0.0),
            WinchCmd::Stop => (WinchActions::WINCH_RATE_CONTROL, 0.0, 0.0),
            WinchCmd::Rate { mps } => {
                if !mps.is_finite() {
                    return Err(Error::Rejected("bad winch rate".into()));
                }
                // ArduPilot clamps too; keep the request honest.
                let max = self.param("WINCH_RATE_MAX").unwrap_or(1.0).max(0.0) as f32;
                (WinchActions::WINCH_RATE_CONTROL, 0.0, mps.clamp(-max, max))
            }
            WinchCmd::Length { m } => {
                if !m.is_finite() || m.abs() > MAX_LINE_M {
                    return Err(Error::Rejected("bad winch length".into()));
                }
                (WinchActions::WINCH_RELATIVE_LENGTH_CONTROL, m, 0.0)
            }
            WinchCmd::WindIn => {
                let out = self.settled_line()?;
                (
                    WinchActions::WINCH_RELATIVE_LENGTH_CONTROL,
                    -out.max(0.0),
                    0.0,
                )
            }
        };
        self.command_long(
            MavCmd::MAV_CMD_DO_WINCH,
            [1.0, action as u32 as f32, len, rate, 0.0, 0.0, 0.0],
        )
    }

    /// Abort a drop: stop the mission by switching to the vehicle's hold mode
    /// (Brake on a copter) when it flies one, then wind the winch line in.
    /// The gripper is left as it is. Continue resumes the mission.
    pub fn abort_delivery(&self) -> Result<AbortResult, Error> {
        let kind = self.require_ardupilot("delivery")?;
        let t = self.telemetry();
        let mut mode = None;
        let auto = autopilot::auto_mode(kind.firmware, kind.class);
        if t.armed && auto.is_some_and(|m| m.eq_ignore_ascii_case(&t.mode)) {
            let hold = autopilot::hold_mode(kind.firmware, kind.class)
                .ok_or_else(|| Error::NotForVehicle("delivery".into()))?;
            self.set_mode(hold)?;
            self.mark_paused_by_mode(hold);
            mode = Some(hold.to_string());
        }
        let mut winding_in = false;
        if self.require_winch().is_ok() && t.delivery.winch.is_some() {
            let line = self.settled_line()?;
            if line > 0.05 {
                self.command_long(
                    MavCmd::MAV_CMD_DO_WINCH,
                    [
                        1.0,
                        WinchActions::WINCH_RELATIVE_LENGTH_CONTROL as u32 as f32,
                        -line,
                        0.0,
                        0.0,
                        0.0,
                        0.0,
                    ],
                )?;
                winding_in = true;
            }
        }
        Ok(AbortResult { mode, winding_in })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_gripper_texts() {
        assert_eq!(
            gripper_news("Gripper load releasing"),
            Some(GripperNews::Releasing)
        );
        assert_eq!(
            gripper_news("Gripper load released"),
            Some(GripperNews::Released)
        );
        assert_eq!(
            gripper_news("Gripper load grabbing"),
            Some(GripperNews::Grabbing)
        );
        assert_eq!(
            gripper_news("Gripper load grabbed"),
            Some(GripperNews::Grabbed)
        );
        assert_eq!(gripper_news("Gripper: something"), None);
    }

    #[test]
    fn reads_place_texts() {
        assert_eq!(place_news("PayloadPlace: landed"), Some(PlaceNews::Landed));
        assert_eq!(
            place_news("PayloadPlace: Releasing the gripper"),
            Some(PlaceNews::Releasing)
        );
        assert_eq!(
            place_news("PayloadPlace: Reached maximum descent"),
            Some(PlaceNews::MaxDescent)
        );
        assert_eq!(
            place_news("PayloadPlace: Abort: Gripper Open"),
            Some(PlaceNews::AbortGripperOpen)
        );
        assert_eq!(
            place_news("PayloadPlace: Manual release"),
            Some(PlaceNews::ManualRelease)
        );
        assert_eq!(
            place_news("PayloadPlace: payload release thrust threshold: 0.4"),
            None
        );
    }

    #[test]
    fn winch_status_fills_telemetry() {
        let mut d = DeliveryTelemetry::default();
        let msg = MavMessage::WINCH_STATUS(WINCH_STATUS_DATA {
            time_usec: 1,
            line_length: 2.5,
            speed: 1.0,
            tension: f32::NAN,
            voltage: f32::NAN,
            current: f32::NAN,
            temperature: i16::MAX,
            status: MavWinchStatusFlag::MAV_WINCH_STATUS_HEALTHY,
        });
        d.apply(1000, &msg);
        d.tick(1500);
        let w = d.winch.unwrap();
        assert_eq!(w.line_m, 2.5);
        assert!(w.healthy);
        assert_eq!(w.tension, None);
        assert_eq!(w.temp, None);
        assert_eq!(w.age_ms, 500);
    }
}
