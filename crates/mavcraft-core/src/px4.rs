//! PX4 setup: the calibration protocol, airframe selection and actuator test.
//!
//! PX4 runs every sensor calibration on the vehicle and narrates it with
//! STATUSTEXT messages that start with `[cal] `. The text format is a stable
//! protocol (PX4's `calibration_messages.h`, version 2): it announces the
//! sensor, the sides still pending, the side it detected, overall progress,
//! and the end. This module turns those texts into typed events and sends the
//! commands that start, cancel and complete each flow.

use std::time::Duration;

use mavlink::dialects::ardupilotmega::*;
use serde::Serialize;

use crate::autopilot::Firmware;
use crate::gcs::{CoreEvent, Gcs};
use crate::Error;

/// The six sides PX4 asks for, in its own order and naming:
/// `down` is right side up, `up` is upside down, `front` is nose down and
/// `back` is tail down.
pub const SIDES: [&str; 6] = ["down", "up", "left", "right", "front", "back"];

/// One step of a PX4 calibration, parsed from a `[cal]` status text.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum CalStep {
    /// The calibration of `sensor` began (`accel`, `mag`, `gyro`, `level`, `esc`, `airspeed`...).
    Started {
        sensor: String,
    },
    /// The sides still to do, in PX4 naming (see [`SIDES`]).
    Pending {
        sides: Vec<String>,
    },
    /// The vehicle is resting on `side` and measuring it.
    Detected {
        side: String,
    },
    /// Progress within the current side (mag rotation), 0..100.
    SideProgress {
        side: String,
        pct: u8,
    },
    /// `side` is finished.
    SideDone {
        side: String,
    },
    /// A side the user already did.
    SideAlready {
        side: String,
    },
    /// Overall progress, 0..100.
    Progress {
        pct: u8,
    },
    /// The vehicle wants the user to keep it still (motion detected).
    HoldStill,
    /// ESC calibration: connect the battery now.
    ConnectBattery,
    /// ESC calibration: battery seen, ESCs are being calibrated.
    BatteryConnected,
    Done {
        sensor: String,
    },
    Failed {
        reason: String,
    },
    Cancelled,
    /// Any other `[cal]` line, shown as a hint (e.g. airspeed instructions).
    Info {
        text: String,
    },
}

fn side_of(word: &str) -> Option<String> {
    let w = word.trim().to_ascii_lowercase();
    SIDES.contains(&w.as_str()).then_some(w)
}

fn pct_in(s: &str) -> Option<u8> {
    let a = s.find('<')?;
    let b = s[a..].find('>')? + a;
    s[a + 1..b]
        .trim()
        .parse::<u32>()
        .ok()
        .map(|v| v.min(100) as u8)
}

/// Parse one status text. `None` when it isn't part of the calibration protocol.
pub fn parse_cal(text: &str) -> Option<CalStep> {
    let t = text.trim_end_matches('\0').trim();
    let rest = t.strip_prefix("[cal]")?.trim();
    let lower = rest.to_ascii_lowercase();
    if let Some(s) = lower.strip_prefix("calibration started:") {
        // "2 accel": protocol version, then the sensor
        let mut it = s.split_whitespace();
        let first = it.next().unwrap_or("");
        let sensor = if first.chars().all(|c| c.is_ascii_digit()) {
            it.next().unwrap_or("")
        } else {
            first
        };
        return Some(CalStep::Started {
            sensor: sensor.to_string(),
        });
    }
    if let Some(s) = lower.strip_prefix("calibration done:") {
        return Some(CalStep::Done {
            sensor: s.trim().to_string(),
        });
    }
    if lower.starts_with("calibration failed") {
        let reason = rest
            .split_once(':')
            .map(|(_, r)| r.trim().to_string())
            .unwrap_or_default();
        return Some(CalStep::Failed { reason });
    }
    if lower.starts_with("calibration cancelled") {
        return Some(CalStep::Cancelled);
    }
    if let Some(s) = lower.strip_prefix("pending:") {
        return Some(CalStep::Pending {
            sides: s.split_whitespace().filter_map(side_of).collect(),
        });
    }
    if lower.starts_with("progress") {
        return pct_in(&lower).map(|pct| CalStep::Progress { pct });
    }
    if let Some(side) = lower.strip_suffix("orientation detected").and_then(side_of) {
        return Some(CalStep::Detected { side });
    }
    if let Some((head, _)) = lower.split_once(" side done") {
        if let Some(side) = side_of(head) {
            return Some(CalStep::SideDone { side });
        }
    }
    if let Some((head, _)) = lower.split_once(" side already completed") {
        if let Some(side) = side_of(head) {
            return Some(CalStep::SideAlready { side });
        }
    }
    if let Some((head, tail)) = lower.split_once(" side calibration: progress") {
        if let (Some(side), Some(pct)) = (side_of(head), pct_in(tail)) {
            return Some(CalStep::SideProgress { side, pct });
        }
    }
    if let Some(s) = lower.strip_prefix("hold still, measuring") {
        if let Some(side) = s.trim().strip_suffix("side").and_then(side_of) {
            return Some(CalStep::Detected { side });
        }
    }
    if lower.contains("detected motion") || lower.starts_with("hold vehicle still") {
        return Some(CalStep::HoldStill);
    }
    if lower.starts_with("connect battery") {
        return Some(CalStep::ConnectBattery);
    }
    if lower.starts_with("battery connected") {
        return Some(CalStep::BatteryConnected);
    }
    Some(CalStep::Info {
        text: rest.to_string(),
    })
}

/// Which PX4 calibration to run (MAV_CMD_PREFLIGHT_CALIBRATION parameters).
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Px4Cal {
    Gyro,
    /// Compass: six sides, rotating the vehicle on each.
    Mag,
    /// Barometer.
    Baro,
    /// Accelerometer: six sides, held still on each.
    Accel,
    /// Level horizon: board rotation trim with the vehicle sitting level.
    Level,
    /// Accelerometer quick (one position).
    AccelQuick,
    /// Airspeed sensor offset.
    Airspeed,
    /// ESCs: battery disconnected first, then connected when asked.
    Esc,
}

impl Px4Cal {
    /// param1..param7 for MAV_CMD_PREFLIGHT_CALIBRATION.
    pub fn params(self) -> [f32; 7] {
        let mut p = [0.0f32; 7];
        match self {
            Px4Cal::Gyro => p[0] = 1.0,
            Px4Cal::Mag => p[1] = 1.0,
            Px4Cal::Baro => p[2] = 1.0,
            Px4Cal::Accel => p[4] = 1.0,
            Px4Cal::Level => p[4] = 2.0,
            Px4Cal::AccelQuick => p[4] = 4.0,
            Px4Cal::Airspeed => p[5] = 2.0,
            Px4Cal::Esc => p[6] = 1.0,
        }
        p
    }
}

/// PX4 output function numbers for MAV_CMD_ACTUATOR_TEST (MAVLink
/// ACTUATOR_OUTPUT_FUNCTION): motors start at 1, servos at 33.
pub const ACTUATOR_MOTOR1: u8 = 1;
pub const ACTUATOR_SERVO1: u8 = 33;

impl Gcs {
    /// Turn `[cal]` status texts from a PX4 vehicle into `Px4Cal` events.
    pub(crate) fn px4_cal_event(&self, msg: &MavMessage) {
        let MavMessage::STATUSTEXT(st) = msg else {
            return;
        };
        if self.firmware() != Firmware::Px4 {
            return;
        }
        let text = st.text.to_str().unwrap_or("");
        if let Some(step) = parse_cal(text) {
            self.emit(CoreEvent::Px4Cal(step));
        }
    }

    /// Start a PX4 calibration. The vehicle ACKs at once and narrates the rest
    /// as `Px4Cal` events.
    pub fn px4_cal_start(&self, kind: Px4Cal) -> Result<(), Error> {
        if self.telemetry().armed {
            return Err(Error::Armed);
        }
        self.command_once(
            MavCmd::MAV_CMD_PREFLIGHT_CALIBRATION,
            kind.params(),
            Duration::from_secs(3),
        )
    }

    /// Cancel the running PX4 calibration (PREFLIGHT_CALIBRATION with every
    /// parameter zero).
    pub fn px4_cal_cancel(&self) -> Result<(), Error> {
        self.command_once(
            MavCmd::MAV_CMD_PREFLIGHT_CALIBRATION,
            [0.0; 7],
            Duration::from_secs(3),
        )
    }

    /// Select a PX4 airframe: writes `SYS_AUTOSTART`, asks PX4 to load that
    /// airframe's defaults on the next boot (`SYS_AUTOCONFIG = 1`), and
    /// reboots when `reboot` is set.
    pub fn px4_set_airframe(&self, id: u32, reboot: bool) -> Result<(), Error> {
        if self.telemetry().armed {
            return Err(Error::Armed);
        }
        self.set_param("SYS_AUTOSTART", id as f64)?;
        self.set_param("SYS_AUTOCONFIG", 1.0)?;
        if reboot {
            self.reboot()?;
        }
        Ok(())
    }

    /// Drive one actuator through PX4's actuator test. `function` is a MAVLink
    /// ACTUATOR_OUTPUT_FUNCTION (motor n = n, servo n = 32 + n). `value` is
    /// 0..1 for motors and -1..1 for servos; PX4 stops it after `seconds`
    /// (at most 3). A NaN value releases the output.
    pub fn actuator_test(&self, function: u8, value: f32, seconds: f32) -> Result<(), Error> {
        if self.telemetry().armed {
            return Err(Error::Armed);
        }
        if !value.is_nan() && !(-1.0..=1.0).contains(&value) {
            return Err(Error::Rejected("out of range".into()));
        }
        self.command_once(
            MavCmd::MAV_CMD_ACTUATOR_TEST,
            [
                value,
                seconds.clamp(0.0, 3.0),
                0.0,
                0.0,
                function as f32,
                0.0,
                0.0,
            ],
            Duration::from_secs(2),
        )
    }

    /// Stop the actuator test on `count` motors at once.
    pub fn actuator_test_stop(&self, count: u8) -> Result<(), Error> {
        let motors: Vec<u8> = (0..count.max(1)).map(|n| ACTUATOR_MOTOR1 + n).collect();
        self.actuator_test_release(&motors)
    }

    /// Hand these output functions (motors from 1, servos from 33) back to
    /// the autopilot at once: a test value of NaN ends their test. NaN
    /// doesn't survive the UI's JSON, so it is made here.
    pub fn actuator_test_release(&self, functions: &[u8]) -> Result<(), Error> {
        let mut res = Ok(());
        for &f in functions {
            let r = self.command_once(
                MavCmd::MAV_CMD_ACTUATOR_TEST,
                [f32::NAN, 0.0, 0.0, 0.0, f as f32, 0.0, 0.0],
                Duration::from_millis(800),
            );
            if res.is_ok() {
                res = r;
            }
        }
        res
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn side(s: &str) -> String {
        s.to_string()
    }

    #[test]
    fn parses_the_protocol() {
        assert_eq!(
            parse_cal("[cal] calibration started: 2 accel"),
            Some(CalStep::Started {
                sensor: "accel".into()
            })
        );
        assert_eq!(
            parse_cal("[cal] pending: back front left right up down"),
            Some(CalStep::Pending {
                sides: ["back", "front", "left", "right", "up", "down"]
                    .map(side)
                    .to_vec()
            })
        );
        assert_eq!(
            parse_cal("[cal] down orientation detected"),
            Some(CalStep::Detected {
                side: "down".into()
            })
        );
        assert_eq!(
            parse_cal("[cal] Hold still, measuring left side"),
            Some(CalStep::Detected {
                side: "left".into()
            })
        );
        assert_eq!(
            parse_cal("[cal] up side done, rotate to a different side"),
            Some(CalStep::SideDone { side: "up".into() })
        );
        assert_eq!(
            parse_cal("[cal] front side calibration: progress <42>"),
            Some(CalStep::SideProgress {
                side: "front".into(),
                pct: 42
            })
        );
        assert_eq!(
            parse_cal("[cal] progress <17>"),
            Some(CalStep::Progress { pct: 17 })
        );
        assert_eq!(
            parse_cal("[cal] calibration done: mag"),
            Some(CalStep::Done {
                sensor: "mag".into()
            })
        );
        assert_eq!(
            parse_cal("[cal] calibration failed: reading sensor"),
            Some(CalStep::Failed {
                reason: "reading sensor".into()
            })
        );
        assert_eq!(
            parse_cal("[cal] calibration cancelled"),
            Some(CalStep::Cancelled)
        );
        assert_eq!(
            parse_cal("[cal] detected motion, hold still..."),
            Some(CalStep::HoldStill)
        );
        assert_eq!(
            parse_cal("[cal] Connect battery now"),
            Some(CalStep::ConnectBattery)
        );
        assert_eq!(
            parse_cal("[cal] Blow into front of pitot without touching"),
            Some(CalStep::Info {
                text: "Blow into front of pitot without touching".into()
            })
        );
        assert_eq!(parse_cal("Takeoff detected"), None);
    }

    #[test]
    fn command_params() {
        assert_eq!(Px4Cal::Mag.params()[1], 1.0);
        assert_eq!(Px4Cal::Level.params()[4], 2.0);
        assert_eq!(Px4Cal::Esc.params()[6], 1.0);
        assert_eq!(Px4Cal::Gyro.params(), [1.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0]);
    }
}
