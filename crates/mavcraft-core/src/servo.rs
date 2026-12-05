//! Direct output control from the Fly view, like Mission Planner's Servo/Relay
//! and Aux Function tabs: set a servo output's PWM, switch a relay, and trigger
//! an RC aux function at a switch position.

use mavlink::dialects::ardupilotmega::*;

use crate::gcs::Gcs;
use crate::Error;

/// How a balloon or rocket payload is cut down or its parachute released.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Release {
    /// MAV_CMD_DO_PARACHUTE release (ArduPilot CHUTE_*, or a tracker that takes it).
    Parachute,
    /// A servo output to a PWM (a cutter or release servo).
    Servo { channel: u8, pwm: u16 },
    /// A relay switched on (a hot-wire cutter).
    Relay { instance: u8 },
}

/// Highest servo output a vehicle reports (SERVO_OUTPUT_RAW carries 16).
pub const SERVO_COUNT: u8 = 16;
/// Relays a vehicle can have (RELAY_STATUS is a 16-bit mask).
pub const RELAY_COUNT: u8 = 16;

impl Gcs {
    /// Set servo output `channel` (1-based) to `pwm` µs (MAV_CMD_DO_SET_SERVO).
    pub fn set_servo(&self, channel: u8, pwm: u16) -> Result<(), Error> {
        if channel == 0 || channel > SERVO_COUNT || !(500..=2500).contains(&pwm) {
            return Err(Error::Rejected("out of range".into()));
        }
        self.command_long(
            MavCmd::MAV_CMD_DO_SET_SERVO,
            [channel as f32, pwm as f32, 0.0, 0.0, 0.0, 0.0, 0.0],
        )
    }

    /// Switch relay `instance` (0-based, as ArduPilot numbers them) on or off
    /// (MAV_CMD_DO_SET_RELAY).
    pub fn set_relay(&self, instance: u8, on: bool) -> Result<(), Error> {
        if instance >= RELAY_COUNT {
            return Err(Error::Rejected("out of range".into()));
        }
        self.command_long(
            MavCmd::MAV_CMD_DO_SET_RELAY,
            [instance as f32, on as u8 as f32, 0.0, 0.0, 0.0, 0.0, 0.0],
        )
    }

    /// Cut down or release the payload, the way the user set it up. The UI
    /// asks for a slide to confirm first: there is no undo.
    pub fn release(&self, r: Release) -> Result<(), Error> {
        // Balloons and rockets often fly a generic tracker that
        // takes no other command, but their cutdown must still go out.
        let high_alt = crate::flight::FlightKind::from_mav_type(self.telemetry().mav_type)
            != crate::flight::FlightKind::Other;
        let (cmd, p) = match r {
            Release::Parachute => (
                MavCmd::MAV_CMD_DO_PARACHUTE,
                [
                    ParachuteAction::PARACHUTE_RELEASE as u32 as f32,
                    0.0,
                    0.0,
                    0.0,
                    0.0,
                    0.0,
                    0.0,
                ],
            ),
            Release::Servo { channel, pwm } => {
                if channel == 0 || channel > SERVO_COUNT || !(500..=2500).contains(&pwm) {
                    return Err(Error::Rejected("out of range".into()));
                }
                (
                    MavCmd::MAV_CMD_DO_SET_SERVO,
                    [channel as f32, pwm as f32, 0.0, 0.0, 0.0, 0.0, 0.0],
                )
            }
            Release::Relay { instance } => {
                if instance >= RELAY_COUNT {
                    return Err(Error::Rejected("out of range".into()));
                }
                (
                    MavCmd::MAV_CMD_DO_SET_RELAY,
                    [instance as f32, 1.0, 0.0, 0.0, 0.0, 0.0, 0.0],
                )
            }
        };
        self.command_long_logged(None, cmd, p, high_alt)
    }

    /// Run RC aux function `function` (an RCn_OPTION value) as if its switch
    /// were at `position`: 0 low, 1 middle, 2 high (MAV_CMD_DO_AUX_FUNCTION).
    pub fn aux_function(&self, function: u16, position: u8) -> Result<(), Error> {
        if position > 2 {
            return Err(Error::Rejected("out of range".into()));
        }
        // Aux functions are ArduPilot's, and each exists only on some vehicles.
        let kind = self.require_kind()?;
        if !crate::aux_functions::aux_allowed(kind.firmware, kind.class, function) {
            return Err(Error::NotForVehicle(format!("aux function {function}")));
        }
        self.command_long(
            MavCmd::MAV_CMD_DO_AUX_FUNCTION,
            [function as f32, position as f32, 0.0, 0.0, 0.0, 0.0, 0.0],
        )
    }
}
