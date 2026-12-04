//! The PX4 personality of the simulator: PX4's packed custom modes, its
//! parameter set (from the bundled PX4 metadata) with bytewise integer
//! encoding, and the `[cal]` status text calibration protocol.

use std::time::Instant;

use mavlink::dialects::ardupilotmega::MavParamType;

use super::{ALT_HOLD, AUTO, GUIDED, LAND, LOITER, POSHOLD, RTL, STABILIZE};

/// PX4's metadata, generated from its sources (see scripts/px4-metadata.py).
const PARAMS_JSON: &str = include_str!("../../../app/src/lib/px4/params.json");

const fn px4(main: u32, sub: u32) -> u32 {
    (main << 16) | (sub << 24)
}

pub const MANUAL: u32 = px4(1, 0);
pub const ALTCTL: u32 = px4(2, 0);
pub const POSCTL: u32 = px4(3, 0);
pub const ORBIT: u32 = px4(3, 1);
pub const POSCTL_SLOW: u32 = px4(3, 2);
pub const READY: u32 = px4(4, 1);
pub const TAKEOFF: u32 = px4(4, 2);
pub const HOLD: u32 = px4(4, 3);
pub const MISSION: u32 = px4(4, 4);
pub const RETURN: u32 = px4(4, 5);
pub const LAND_MODE: u32 = px4(4, 6);
pub const FOLLOW: u32 = px4(4, 8);
pub const PRECLAND: u32 = px4(4, 9);
pub const ACRO: u32 = px4(5, 0);
pub const OFFBOARD: u32 = px4(6, 0);
pub const STABILIZED: u32 = px4(7, 0);
pub const ALTITUDE_CRUISE: u32 = px4(11, 0);

/// The simulator's internal (ArduCopter-like) behaviour for a PX4 mode.
/// `None` when the mode can't be entered.
pub fn behaviour(custom_mode: u32) -> Option<u32> {
    Some(match custom_mode {
        MANUAL | STABILIZED | ACRO => STABILIZE,
        ALTCTL | ALTITUDE_CRUISE => ALT_HOLD,
        POSCTL | POSCTL_SLOW | ORBIT => POSHOLD,
        HOLD | READY | FOLLOW => LOITER,
        TAKEOFF | OFFBOARD => GUIDED,
        MISSION => AUTO,
        RETURN => RTL,
        LAND_MODE | PRECLAND => LAND,
        _ => return None,
    })
}

/// The PX4 mode the vehicle reports when the simulator switched behaviour on
/// its own (mission end, failsafe, landing).
pub fn reported(behaviour: u32) -> u32 {
    match behaviour {
        STABILIZE => STABILIZED,
        ALT_HOLD => ALTCTL,
        POSHOLD => POSCTL,
        AUTO => MISSION,
        RTL => RETURN,
        LAND => LAND_MODE,
        _ => HOLD,
    }
}

/// Values a freshly set up PX4 quad (airframe 4001) has, over the defaults.
const QUAD: &[(&str, f32)] = &[
    ("SYS_AUTOSTART", 4001.0),
    ("MAV_TYPE", 2.0),
    ("CA_AIRFRAME", 0.0),
    ("CA_ROTOR_COUNT", 4.0),
    ("CA_ROTOR0_PX", 0.15),
    ("CA_ROTOR0_PY", 0.15),
    ("CA_ROTOR1_PX", -0.15),
    ("CA_ROTOR1_PY", -0.15),
    ("CA_ROTOR2_PX", 0.15),
    ("CA_ROTOR2_PY", -0.15),
    ("CA_ROTOR2_KM", -0.05),
    ("CA_ROTOR3_PX", -0.15),
    ("CA_ROTOR3_PY", 0.15),
    ("CA_ROTOR3_KM", -0.05),
    ("PWM_MAIN_FUNC1", 101.0),
    ("PWM_MAIN_FUNC2", 102.0),
    ("PWM_MAIN_FUNC3", 103.0),
    ("PWM_MAIN_FUNC4", 104.0),
    ("PWM_MAIN_TIM0", 400.0),
    ("RC_MAP_ROLL", 1.0),
    ("RC_MAP_PITCH", 2.0),
    ("RC_MAP_THROTTLE", 3.0),
    ("RC_MAP_YAW", 4.0),
    ("RC_MAP_FLTMODE", 5.0),
    ("RC_MAP_KILL_SW", 7.0),
    ("COM_FLTMODE1", 2.0),
    ("COM_FLTMODE2", 1.0),
    ("COM_FLTMODE3", 0.0),
    ("COM_FLTMODE4", 3.0),
    ("COM_FLTMODE5", 5.0),
    ("COM_FLTMODE6", 11.0),
    ("CAL_ACC0_ID", 1_310_988.0),
    ("CAL_ACC0_PRIO", 50.0),
    ("CAL_GYRO0_ID", 1_310_988.0),
    ("CAL_GYRO0_PRIO", 50.0),
    ("CAL_MAG0_ID", 197_388.0),
    ("CAL_MAG0_PRIO", 75.0),
    ("CAL_BARO0_ID", 6_620_172.0),
    ("BAT1_N_CELLS", 4.0),
    ("BAT1_V_CHARGED", 4.2),
    ("BAT1_V_EMPTY", 3.5),
    ("BAT1_CAPACITY", 5200.0),
    ("BAT1_SOURCE", 0.0),
];

/// Parameter name, value and wire type for the PX4 vehicle. Floats travel as
/// REAL32 and everything else as INT32, as PX4 does.
pub fn params() -> Vec<(String, f32, MavParamType)> {
    let doc: serde_json::Value = serde_json::from_str(PARAMS_JSON).expect("bundled PX4 metadata");
    let mut out: Vec<(String, f32, MavParamType)> = doc["params"]
        .as_object()
        .map(|m| {
            m.iter()
                .filter(|(name, _)| name.len() <= 16)
                .map(|(name, p)| {
                    let float = p["t"] == "f";
                    let d = p["d"].as_f64().unwrap_or(0.0) as f32;
                    let t = if float {
                        MavParamType::MAV_PARAM_TYPE_REAL32
                    } else {
                        MavParamType::MAV_PARAM_TYPE_INT32
                    };
                    (name.clone(), d, t)
                })
                .collect()
        })
        .unwrap_or_default();
    for (name, v) in QUAD {
        if let Some(p) = out.iter_mut().find(|p| p.0 == *name) {
            p.1 = *v;
        }
    }
    out.sort_by(|a, b| a.0.cmp(&b.0));
    out
}

/// PX4 sends integers as their raw bytes inside the float.
pub fn encode(t: MavParamType, v: f32) -> f32 {
    match t {
        MavParamType::MAV_PARAM_TYPE_REAL32 => v,
        _ => f32::from_le_bytes((v as i32).to_le_bytes()),
    }
}

pub fn decode(t: MavParamType, raw: f32) -> f32 {
    match t {
        MavParamType::MAV_PARAM_TYPE_REAL32 => raw,
        _ => i32::from_le_bytes(raw.to_le_bytes()) as f32,
    }
}

/// A running calibration: a script of status texts on a clock, and the
/// parameters to write when it finishes.
pub struct CalRun {
    pub t0: Instant,
    script: Vec<(f32, String)>,
    next: usize,
    pub effects: Vec<(&'static str, f32)>,
}

impl CalRun {
    /// Texts whose time has come. Returns true once the script is finished.
    pub fn due(&mut self, out: &mut Vec<String>) -> bool {
        let secs = self.t0.elapsed().as_secs_f32();
        while self.next < self.script.len() && self.script[self.next].0 <= secs {
            out.push(self.script[self.next].1.clone());
            self.next += 1;
        }
        self.next >= self.script.len()
    }
}

/// Build the script for MAV_CMD_PREFLIGHT_CALIBRATION with these parameters.
/// `None` when the command isn't a calibration PX4 knows.
/// A calibration narration being written: texts on a running clock.
#[derive(Default)]
struct Script {
    t: f32,
    lines: Vec<(f32, String)>,
}

impl Script {
    fn at(&mut self, dt: f32, text: String) {
        self.t += dt;
        self.lines.push((self.t, format!("[cal] {text}")));
    }

    /// Start, four progress steps, done: gyro, level, baro, quick accel.
    fn simple(&mut self, sensor: &str) {
        self.at(0.1, format!("calibration started: 2 {sensor}"));
        for pct in [20, 45, 70, 95] {
            self.at(0.5, format!("progress <{pct}>"));
        }
        self.at(0.4, format!("calibration done: {sensor}"));
    }
}

pub fn calibration(p: [f32; 7]) -> Option<CalRun> {
    let mut sc = Script::default();
    let i = |v: f32| v.round() as i32;
    let effects: Vec<(&'static str, f32)>;
    if i(p[0]) == 1 {
        sc.simple("gyro");
        effects = vec![
            ("CAL_GYRO0_XOFF", 0.0021),
            ("CAL_GYRO0_YOFF", -0.0013),
            ("CAL_GYRO0_ZOFF", 0.0007),
        ];
    } else if i(p[1]) == 1 || i(p[4]) == 1 {
        let mag = i(p[1]) == 1;
        let sensor = if mag { "mag" } else { "accel" };
        sc.at(0.1, format!("calibration started: 2 {sensor}"));
        let order = ["down", "up", "left", "right", "front", "back"];
        sc.at(0.3, "pending: back front left right up down".into());
        sc.at(0.1, "hold vehicle still on a pending side".into());
        for (k, side) in order.iter().enumerate() {
            sc.at(1.4, format!("{side} orientation detected"));
            if mag {
                sc.at(0.2, "Rotate vehicle".into());
                for pct in [25, 50, 75, 100] {
                    sc.at(0.5, format!("{side} side calibration: progress <{pct}>"));
                }
            } else {
                sc.at(0.2, format!("Hold still, measuring {side} side"));
                sc.at(1.0, format!("{side} side result: [0.012 -0.034 9.806]"));
            }
            sc.at(0.1, format!("progress <{}>", (k + 1) * 100 / 6));
            sc.at(0.1, format!("{side} side done, rotate to a different side"));
            let left: Vec<&str> = ["back", "front", "left", "right", "up", "down"]
                .into_iter()
                .filter(|o| !order[..=k].contains(o))
                .collect();
            if !left.is_empty() {
                sc.at(0.1, format!("pending: {}", left.join(" ")));
            }
        }
        sc.at(0.6, format!("calibration done: {sensor}"));
        effects = if mag {
            vec![
                ("CAL_MAG0_XOFF", 0.082),
                ("CAL_MAG0_YOFF", -0.031),
                ("CAL_MAG0_ZOFF", 0.144),
                ("CAL_MAG0_XSCALE", 1.02),
            ]
        } else {
            vec![
                ("CAL_ACC0_XOFF", 0.041),
                ("CAL_ACC0_YOFF", -0.027),
                ("CAL_ACC0_ZOFF", 0.118),
                ("CAL_ACC0_XSCALE", 1.003),
            ]
        };
    } else if i(p[2]) == 1 {
        sc.simple("baro");
        effects = vec![];
    } else if i(p[4]) == 2 {
        sc.simple("level");
        effects = vec![("SENS_BOARD_X_OFF", 0.4), ("SENS_BOARD_Y_OFF", -0.7)];
    } else if i(p[4]) == 4 {
        sc.simple("accel");
        effects = vec![("CAL_ACC0_XOFF", 0.039), ("CAL_ACC0_YOFF", -0.022)];
    } else if i(p[5]) == 1 || i(p[5]) == 2 {
        sc.at(0.1, "calibration started: 2 airspeed".into());
        sc.at(0.3, "Ensure sensor is not measuring wind".into());
        sc.at(1.5, "Offset of 12 Pascal".into());
        sc.at(0.3, "Blow into front of pitot without touching".into());
        sc.at(2.5, "Positive pressure: OK (68 Pa)".into());
        sc.at(0.3, "calibration done: airspeed".into());
        effects = vec![];
    } else if i(p[6]) == 1 {
        sc.at(0.1, "calibration started: 2 esc".into());
        sc.at(0.3, "Connect battery now".into());
        sc.at(3.0, "Battery connected".into());
        sc.at(2.5, "calibration done: esc".into());
        effects = vec![];
    } else {
        return None;
    }
    Some(CalRun {
        t0: Instant::now(),
        script: sc.lines,
        next: 0,
        effects,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn modes_map_both_ways() {
        for m in [MANUAL, POSCTL, HOLD, MISSION, RETURN, LAND_MODE, ALTCTL] {
            assert_eq!(
                reported(behaviour(m).unwrap()),
                if m == MANUAL { STABILIZED } else { m }
            );
        }
        assert_eq!(behaviour(px4(10, 0)), None); // termination
    }

    #[test]
    fn param_set_and_encoding() {
        let p = params();
        assert!(p.len() > 1500);
        let auto = p.iter().find(|p| p.0 == "SYS_AUTOSTART").unwrap();
        assert_eq!(auto.1, 4001.0);
        assert_eq!(auto.2, MavParamType::MAV_PARAM_TYPE_INT32);
        assert_eq!(decode(auto.2, encode(auto.2, -7.0)), -7.0);
        assert!(p.iter().all(|p| p.0.len() <= 16));
    }

    #[test]
    fn accel_script_covers_six_sides() {
        let mut run = calibration([0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0]).unwrap();
        run.t0 -= std::time::Duration::from_secs(60);
        let mut out = Vec::new();
        assert!(run.due(&mut out));
        assert_eq!(out.iter().filter(|t| t.contains("side done")).count(), 6);
        assert_eq!(out.last().unwrap(), "[cal] calibration done: accel");
        assert!(calibration([0.0; 7]).is_none());
    }
}
