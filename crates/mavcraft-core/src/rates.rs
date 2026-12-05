//! Telemetry stream rates for the active vehicle, like Mission Planner's
//! "Telemetry rates" (ArduPilot SRx groups). `Auto` is our tuned default;
//! `Custom` sets each group in Hz; `Vehicle` asks for nothing and leaves the
//! rates to the vehicle's own SRx_/MAV_x parameters (for links shared with
//! another GCS, or slow radios configured on the vehicle).

use std::sync::Mutex;

use mavlink::dialects::ardupilotmega::MavDataStream;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum RateMode {
    #[default]
    Auto,
    Custom,
    Vehicle,
}

/// Rates per group, in Hz. 0 turns a group off.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamRates {
    pub mode: RateMode,
    /// ATTITUDE (HUD horizon). Legacy group EXTRA1.
    pub attitude: f32,
    /// VFR_HUD (speeds, altitude, heading). Legacy group EXTRA2.
    pub hud: f32,
    /// GLOBAL_POSITION_INT. Legacy group POSITION.
    pub position: f32,
    /// SYS_STATUS, GPS_RAW_INT, battery, mission progress, navigation. Legacy EXTENDED_STATUS.
    pub status: f32,
    /// RC_CHANNELS and SERVO_OUTPUT_RAW. Legacy RC_CHANNELS.
    pub rc: f32,
    /// RAW_IMU and SCALED_PRESSURE. Legacy RAW_SENSORS.
    pub sensors: f32,
    /// Vibration, EKF, wind and the rest. Legacy EXTRA3.
    pub extra: f32,
}

impl Default for StreamRates {
    fn default() -> Self {
        Self {
            mode: RateMode::Auto,
            attitude: 30.0,
            hud: 20.0,
            position: 20.0,
            status: 2.0,
            rc: 5.0,
            sensors: 2.0,
            extra: 2.0,
        }
    }
}

static RATES: Mutex<Option<StreamRates>> = Mutex::new(None);

/// The rates in use now (process-wide, like the GCS identity).
pub fn current() -> StreamRates {
    RATES.lock().unwrap().unwrap_or_default()
}

pub(crate) fn set(r: StreamRates) {
    let clamp = |hz: f32| {
        if hz.is_finite() {
            hz.clamp(0.0, 50.0)
        } else {
            0.0
        }
    };
    *RATES.lock().unwrap() = Some(StreamRates {
        mode: r.mode,
        attitude: clamp(r.attitude),
        hud: clamp(r.hud),
        position: clamp(r.position),
        status: clamp(r.status),
        rc: clamp(r.rc),
        sensors: clamp(r.sensors),
        extra: clamp(r.extra),
    });
}

/// What to ask for: per-message intervals (message id, Hz; -1 = off) and
/// legacy stream rates. Empty for `Vehicle` mode on the active vehicle.
pub struct Plan {
    pub intervals: Vec<(u32, f32)>,
    pub legacy: Vec<(MavDataStream, u16)>,
}

/// The request for the active vehicle (`full`) or a background fleet vehicle.
pub fn plan(full: bool, r: &StreamRates) -> Plan {
    use MavDataStream::*;
    if !full {
        // The rest of the fleet: position a few times a second, status once a
        // second, RC off. Keeps 4G links and the UI light.
        return Plan {
            intervals: vec![
                (30, 2.0),  // ATTITUDE
                (74, 2.0),  // VFR_HUD
                (33, 4.0),  // GLOBAL_POSITION_INT
                (1, 1.0),   // SYS_STATUS
                (24, 1.0),  // GPS_RAW_INT
                (147, 1.0), // BATTERY_STATUS
                (42, 1.0),  // MISSION_CURRENT
                (62, 1.0),  // NAV_CONTROLLER_OUTPUT
                (36, -1.0), // SERVO_OUTPUT_RAW off
                (65, -1.0), // RC_CHANNELS off
            ],
            legacy: vec![
                (MAV_DATA_STREAM_RAW_SENSORS, 0),
                (MAV_DATA_STREAM_EXTENDED_STATUS, 1),
                (MAV_DATA_STREAM_RC_CHANNELS, 0),
                (MAV_DATA_STREAM_POSITION, 4),
                (MAV_DATA_STREAM_EXTRA1, 2),
                (MAV_DATA_STREAM_EXTRA2, 2),
                (MAV_DATA_STREAM_EXTRA3, 1),
            ],
        };
    }
    match r.mode {
        RateMode::Vehicle => Plan {
            intervals: vec![],
            legacy: vec![],
        },
        // Our tuned default.
        RateMode::Auto => Plan {
            intervals: vec![
                (30, 30.0), // ATTITUDE
                (74, 20.0), // VFR_HUD
                (33, 20.0), // GLOBAL_POSITION_INT
                (1, 2.0),   // SYS_STATUS
                (24, 2.0),  // GPS_RAW_INT
                (147, 1.0), // BATTERY_STATUS
                (42, 1.0),  // MISSION_CURRENT
                (62, 5.0),  // NAV_CONTROLLER_OUTPUT
                (36, 5.0),  // SERVO_OUTPUT_RAW
                (65, 5.0),  // RC_CHANNELS
            ],
            legacy: vec![
                (MAV_DATA_STREAM_RAW_SENSORS, 2),
                (MAV_DATA_STREAM_EXTENDED_STATUS, 2),
                (MAV_DATA_STREAM_RC_CHANNELS, 2),
                (MAV_DATA_STREAM_POSITION, 10),
                (MAV_DATA_STREAM_EXTRA1, 30),
                (MAV_DATA_STREAM_EXTRA2, 20),
                (MAV_DATA_STREAM_EXTRA3, 2),
            ],
        },
        RateMode::Custom => custom(r),
    }
}

fn custom(r: &StreamRates) -> Plan {
    use MavDataStream::*;
    // -1 asks the vehicle to stop sending a message.
    let hz = |v: f32| if v > 0.0 { v } else { -1.0 };
    let intervals = vec![
        (30, hz(r.attitude)),          // ATTITUDE
        (74, hz(r.hud)),               // VFR_HUD
        (33, hz(r.position)),          // GLOBAL_POSITION_INT
        (1, hz(r.status)),             // SYS_STATUS
        (24, hz(r.status)),            // GPS_RAW_INT
        (147, hz(r.status.min(1.0))),  // BATTERY_STATUS: once a second is plenty
        (42, hz(r.status.min(1.0))),   // MISSION_CURRENT
        (62, hz(r.position.min(5.0))), // NAV_CONTROLLER_OUTPUT follows position, up to 5 Hz
        (36, hz(r.rc)),                // SERVO_OUTPUT_RAW
        (65, hz(r.rc)),                // RC_CHANNELS
        (27, hz(r.sensors)),           // RAW_IMU
        (29, hz(r.sensors)),           // SCALED_PRESSURE
        (241, hz(r.extra)),            // VIBRATION
        (193, hz(r.extra)),            // EKF_STATUS_REPORT
    ];
    let legacy_hz = |v: f32| v.round().clamp(0.0, 50.0) as u16;
    let legacy = vec![
        (MAV_DATA_STREAM_RAW_SENSORS, legacy_hz(r.sensors)),
        (MAV_DATA_STREAM_EXTENDED_STATUS, legacy_hz(r.status)),
        (MAV_DATA_STREAM_RC_CHANNELS, legacy_hz(r.rc)),
        (MAV_DATA_STREAM_POSITION, legacy_hz(r.position)),
        (MAV_DATA_STREAM_EXTRA1, legacy_hz(r.attitude)),
        (MAV_DATA_STREAM_EXTRA2, legacy_hz(r.hud)),
        (MAV_DATA_STREAM_EXTRA3, legacy_hz(r.extra)),
    ];
    Plan { intervals, legacy }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn auto_is_the_tuned_default() {
        let p = plan(true, &StreamRates::default());
        assert!(p.intervals.contains(&(30, 30.0)));
        assert_eq!(p.legacy.len(), 7);
    }

    #[test]
    fn vehicle_mode_asks_for_nothing_but_the_fleet_still_gets_low_rates() {
        let r = StreamRates {
            mode: RateMode::Vehicle,
            ..Default::default()
        };
        let p = plan(true, &r);
        assert!(p.intervals.is_empty() && p.legacy.is_empty());
        assert!(!plan(false, &r).intervals.is_empty());
    }

    #[test]
    fn custom_rates_map_to_groups_and_zero_turns_off() {
        let r = StreamRates {
            mode: RateMode::Custom,
            attitude: 10.0,
            hud: 4.0,
            position: 3.0,
            status: 0.0,
            rc: 0.0,
            sensors: 1.0,
            extra: 1.0,
        };
        let p = plan(true, &r);
        assert!(p.intervals.contains(&(30, 10.0)));
        assert!(p.intervals.contains(&(62, 3.0)));
        assert!(p.intervals.contains(&(1, -1.0)));
        assert!(p.intervals.contains(&(65, -1.0)));
        assert!(p
            .legacy
            .contains(&(MavDataStream::MAV_DATA_STREAM_EXTRA1, 10)));
        assert!(p
            .legacy
            .contains(&(MavDataStream::MAV_DATA_STREAM_RC_CHANNELS, 0)));
    }

    #[test]
    fn set_clamps() {
        set(StreamRates {
            mode: RateMode::Custom,
            attitude: 500.0,
            hud: f32::NAN,
            ..Default::default()
        });
        let c = current();
        assert_eq!(c.attitude, 50.0);
        assert_eq!(c.hud, 0.0);
        set(StreamRates::default());
    }
}
