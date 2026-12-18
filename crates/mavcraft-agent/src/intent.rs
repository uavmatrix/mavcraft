//! The only things an agent can ask a vehicle to do. There is no "send this
//! MAVLink command" and no "set this mode": which mode or command an intent
//! becomes is decided by the vehicle's fingerprint, never by the agent.

use serde::{Deserialize, Serialize};

/// One thing to do. JSON: `{"intent": "takeoff", "alt_m": 10}`. Unknown
/// intents and unknown or misspelt fields are refused.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "intent", rename_all = "snake_case", from = "Wire")]
pub enum Intent {
    /// Arm if needed and climb to `alt_m` metres above home.
    Takeoff { alt_m: f32 },
    /// Land (a copter where it is; a plane by its landing sequence).
    Land,
    /// Return home (RTL).
    ReturnHome,
    /// Stop and hold position (brake/loiter, a plane circles, a rover stops).
    Hold,
    /// Fly to a point and hold there. `alt_m` is metres above home.
    Goto { lat: f64, lon: f64, alt_m: f32 },
    /// Climb or descend to `alt_m` metres above home where it is.
    ChangeAlt { alt_m: f32 },
    /// Circle a point.
    Orbit {
        lat: f64,
        lon: f64,
        radius_m: f32,
        #[serde(default)]
        clockwise: bool,
        /// Metres above home; none keeps the current altitude.
        #[serde(default)]
        alt_m: Option<f32>,
    },
    /// Fly the mission already on the vehicle (the operator uploads missions).
    StartMission,
    /// Pause the mission in place.
    Pause,
    /// Continue a paused mission.
    Resume,
    /// Change the cruise speed, m/s.
    ChangeSpeed { m_s: f32 },
    /// Disarm. Only on the ground.
    Disarm,
}

/// What is parsed. serde's `deny_unknown_fields` does not reach unit
/// variants of an internally tagged enum (`{"intent":"hold","mode":"GUIDED"}`
/// would pass), so every variant here is a struct variant, even the empty
/// ones, and [`Intent`] is built from it.
#[derive(Deserialize)]
#[serde(tag = "intent", rename_all = "snake_case", deny_unknown_fields)]
enum Wire {
    Takeoff {
        alt_m: f32,
    },
    Land {},
    ReturnHome {},
    Hold {},
    Goto {
        lat: f64,
        lon: f64,
        alt_m: f32,
    },
    ChangeAlt {
        alt_m: f32,
    },
    Orbit {
        lat: f64,
        lon: f64,
        radius_m: f32,
        #[serde(default)]
        clockwise: bool,
        #[serde(default)]
        alt_m: Option<f32>,
    },
    StartMission {},
    Pause {},
    Resume {},
    ChangeSpeed {
        m_s: f32,
    },
    Disarm {},
}

impl From<Wire> for Intent {
    fn from(w: Wire) -> Intent {
        match w {
            Wire::Takeoff { alt_m } => Intent::Takeoff { alt_m },
            Wire::Land {} => Intent::Land,
            Wire::ReturnHome {} => Intent::ReturnHome,
            Wire::Hold {} => Intent::Hold,
            Wire::Goto { lat, lon, alt_m } => Intent::Goto { lat, lon, alt_m },
            Wire::ChangeAlt { alt_m } => Intent::ChangeAlt { alt_m },
            Wire::Orbit {
                lat,
                lon,
                radius_m,
                clockwise,
                alt_m,
            } => Intent::Orbit {
                lat,
                lon,
                radius_m,
                clockwise,
                alt_m,
            },
            Wire::StartMission {} => Intent::StartMission,
            Wire::Pause {} => Intent::Pause,
            Wire::Resume {} => Intent::Resume,
            Wire::ChangeSpeed { m_s } => Intent::ChangeSpeed { m_s },
            Wire::Disarm {} => Intent::Disarm,
        }
    }
}

/// An intent without its arguments.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum IntentKind {
    Takeoff,
    Land,
    ReturnHome,
    Hold,
    Goto,
    ChangeAlt,
    Orbit,
    StartMission,
    Pause,
    Resume,
    ChangeSpeed,
    Disarm,
}

impl IntentKind {
    pub const ALL: [IntentKind; 12] = [
        IntentKind::Takeoff,
        IntentKind::Land,
        IntentKind::ReturnHome,
        IntentKind::Hold,
        IntentKind::Goto,
        IntentKind::ChangeAlt,
        IntentKind::Orbit,
        IntentKind::StartMission,
        IntentKind::Pause,
        IntentKind::Resume,
        IntentKind::ChangeSpeed,
        IntentKind::Disarm,
    ];

    /// Makes the vehicle safer (stops, returns, lands, disarms on the
    /// ground): never waits for the operator's approval and needs no proven
    /// recipe, only that the vehicle can do it.
    pub fn deescalates(self) -> bool {
        matches!(
            self,
            IntentKind::Hold
                | IntentKind::Land
                | IntentKind::ReturnHome
                | IntentKind::Pause
                | IntentKind::Disarm
        )
    }

    /// Moves the vehicle to a new place or height: needs a fresh position.
    pub fn moves(self) -> bool {
        matches!(
            self,
            IntentKind::Takeoff
                | IntentKind::Goto
                | IntentKind::ChangeAlt
                | IntentKind::Orbit
                | IntentKind::StartMission
                | IntentKind::Resume
        )
    }

    /// Has a target point: in this version only for one vehicle at a time
    /// (fleet moves get their separation check in a later version).
    pub fn has_point(self) -> bool {
        matches!(self, IntentKind::Goto | IntentKind::Orbit)
    }

    pub fn name(self) -> &'static str {
        match self {
            IntentKind::Takeoff => "takeoff",
            IntentKind::Land => "land",
            IntentKind::ReturnHome => "return_home",
            IntentKind::Hold => "hold",
            IntentKind::Goto => "goto",
            IntentKind::ChangeAlt => "change_alt",
            IntentKind::Orbit => "orbit",
            IntentKind::StartMission => "start_mission",
            IntentKind::Pause => "pause",
            IntentKind::Resume => "resume",
            IntentKind::ChangeSpeed => "change_speed",
            IntentKind::Disarm => "disarm",
        }
    }
}

impl Intent {
    pub fn kind(&self) -> IntentKind {
        match self {
            Intent::Takeoff { .. } => IntentKind::Takeoff,
            Intent::Land => IntentKind::Land,
            Intent::ReturnHome => IntentKind::ReturnHome,
            Intent::Hold => IntentKind::Hold,
            Intent::Goto { .. } => IntentKind::Goto,
            Intent::ChangeAlt { .. } => IntentKind::ChangeAlt,
            Intent::Orbit { .. } => IntentKind::Orbit,
            Intent::StartMission => IntentKind::StartMission,
            Intent::Pause => IntentKind::Pause,
            Intent::Resume => IntentKind::Resume,
            Intent::ChangeSpeed { .. } => IntentKind::ChangeSpeed,
            Intent::Disarm => IntentKind::Disarm,
        }
    }

    /// Short text for logs and the job card ("takeoff 10 m").
    pub fn summary(&self) -> String {
        match self {
            Intent::Takeoff { alt_m } => format!("takeoff {alt_m} m"),
            Intent::Goto { lat, lon, alt_m } => format!("goto {lat:.6},{lon:.6} at {alt_m} m"),
            Intent::ChangeAlt { alt_m } => format!("change altitude to {alt_m} m"),
            Intent::Orbit {
                radius_m,
                clockwise,
                ..
            } => format!(
                "orbit {radius_m} m {}",
                if *clockwise {
                    "clockwise"
                } else {
                    "counter-clockwise"
                }
            ),
            Intent::ChangeSpeed { m_s } => format!("change speed to {m_s} m/s"),
            other => other.kind().name().replace('_', " "),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_known_intents_and_refuses_unknown_fields() {
        let i: Intent = serde_json::from_str(r#"{"intent":"takeoff","alt_m":10}"#).unwrap();
        assert_eq!(i, Intent::Takeoff { alt_m: 10.0 });
        let i: Intent = serde_json::from_str(r#"{"intent":"hold"}"#).unwrap();
        assert_eq!(i, Intent::Hold);
        assert!(serde_json::from_str::<Intent>(r#"{"intent":"takeoff","alt":10}"#).is_err());
        assert!(
            serde_json::from_str::<Intent>(r#"{"intent":"takeoff","alt_m":10,"force":true}"#)
                .is_err()
        );
        assert!(serde_json::from_str::<Intent>(r#"{"intent":"hold","mode":"GUIDED"}"#).is_err());
        assert!(
            serde_json::from_str::<Intent>(r#"{"intent":"set_mode","mode":"GUIDED"}"#).is_err()
        );
        assert!(serde_json::from_str::<Intent>(r#"{"intent":"arm"}"#).is_err());
        assert!(
            serde_json::from_str::<Intent>(r#"{"intent":"command_long","command":400}"#).is_err()
        );
    }

    #[test]
    fn every_kind_has_a_unique_name() {
        let mut names: Vec<_> = IntentKind::ALL.iter().map(|k| k.name()).collect();
        names.sort();
        names.dedup();
        assert_eq!(names.len(), IntentKind::ALL.len());
    }
}
