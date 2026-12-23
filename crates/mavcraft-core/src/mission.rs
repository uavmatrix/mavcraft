//! Mission items and the QGC `.plan` / Mission Planner `.waypoints` file formats.

use serde::{Deserialize, Serialize};

use crate::Error;

/// MAV_FRAME values we use.
pub const FRAME_GLOBAL: u8 = 0;
pub const FRAME_GLOBAL_RELATIVE_ALT: u8 = 3;
pub const FRAME_MISSION: u8 = 2;

/// MAV_CMD values the MVP editor offers.
pub mod cmd {
    pub const NAV_WAYPOINT: u16 = 16;
    pub const NAV_LOITER_TIME: u16 = 19;
    pub const NAV_RETURN_TO_LAUNCH: u16 = 20;
    pub const NAV_LAND: u16 = 21;
    pub const NAV_TAKEOFF: u16 = 22;
    pub const DO_JUMP: u16 = 177;
    pub const DO_CHANGE_SPEED: u16 = 178;
    pub const NAV_FENCE_RETURN_POINT: u16 = 5000;
    pub const NAV_FENCE_POLYGON_VERTEX_INCLUSION: u16 = 5001;
    pub const NAV_FENCE_POLYGON_VERTEX_EXCLUSION: u16 = 5002;
    pub const NAV_FENCE_CIRCLE_INCLUSION: u16 = 5003;
    pub const NAV_FENCE_CIRCLE_EXCLUSION: u16 = 5004;
    /// A circle around home (ArduPilot 4.8): a radius, no location.
    pub const NAV_FENCE_HOME_CIRCLE_INCLUSION: u16 = 5005;
    pub const NAV_RALLY_POINT: u16 = 5100;
}

/// Which list a mission transfer is about: the flight plan, the geofence or
/// the rally points. All three use the same MISSION_* protocol.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MissionType {
    #[default]
    Mission,
    Fence,
    Rally,
}

impl MissionType {
    pub fn as_str(self) -> &'static str {
        match self {
            MissionType::Mission => "mission",
            MissionType::Fence => "fence",
            MissionType::Rally => "rally",
        }
    }
}

/// One mission item, mirroring MISSION_ITEM_INT but with degrees as floats.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct MissionItem {
    pub seq: u16,
    pub frame: u8,
    pub command: u16,
    #[serde(default)]
    pub current: bool,
    #[serde(default = "yes")]
    pub autocontinue: bool,
    #[serde(default, with = "nan_as_null")]
    pub param1: f32,
    #[serde(default, with = "nan_as_null")]
    pub param2: f32,
    #[serde(default, with = "nan_as_null")]
    pub param3: f32,
    #[serde(default, with = "nan_as_null")]
    pub param4: f32,
    /// latitude in degrees
    pub x: f64,
    /// longitude in degrees
    pub y: f64,
    /// altitude in metres (frame dependent)
    pub z: f32,
}

/// JSON has no NaN; MAVLink uses NaN for "default". Map NaN <-> null.
mod nan_as_null {
    use serde::{Deserialize, Deserializer, Serializer};

    pub fn serialize<S: Serializer>(v: &f32, s: S) -> Result<S::Ok, S::Error> {
        if v.is_finite() {
            s.serialize_f32(*v)
        } else {
            s.serialize_none()
        }
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<f32, D::Error> {
        Ok(Option::<f32>::deserialize(d)?.unwrap_or(f32::NAN))
    }
}

fn yes() -> bool {
    true
}

impl MissionItem {
    pub fn waypoint(seq: u16, lat: f64, lon: f64, alt: f32) -> Self {
        Self {
            seq,
            frame: FRAME_GLOBAL_RELATIVE_ALT,
            command: cmd::NAV_WAYPOINT,
            current: false,
            autocontinue: true,
            param1: 0.0,
            param2: 0.0,
            param3: 0.0,
            param4: f32::NAN,
            x: lat,
            y: lon,
            z: alt,
        }
    }

    /// True if this item has a position worth drawing on the map.
    pub fn has_position(&self) -> bool {
        self.frame != FRAME_MISSION && (self.x != 0.0 || self.y != 0.0)
    }
}

/// Renumber items so seq matches their index.
pub fn renumber(items: &mut [MissionItem]) {
    for (i, it) in items.iter_mut().enumerate() {
        it.seq = i as u16;
    }
}

/// The yaw (parameter 4) that means north. 0 is what a plan has where no yaw
/// was chosen: ArduPilot has none for a waypoint and gives 0 back for all.
pub const YAW_NORTH: f32 = 360.0;

/// Commands with a yaw in parameter 4. PX4 turns a multirotor to any number
/// there, 0 being north, and lets it look along the route on NaN.
pub fn has_yaw(command: u16) -> bool {
    matches!(command, 16 | 17 | 21 | 22 | 84 | 85)
}

/// The same on PX4, which also reads one from a timed loiter, where the plan
/// (and ArduPilot) has how to leave the circle.
pub(crate) fn px4_yaw(command: u16) -> bool {
    has_yaw(command) || command == cmd::NAV_LOITER_TIME
}

/// PX4 keeps home outside the mission: item 0 is the first real item. The UI
/// always works with home in slot 0 (ArduPilot's layout), so drop it on the
/// way to a PX4 vehicle, and count the rows a DO_JUMP goes to from the first
/// real item too. A yaw that isn't set is NaN there, not 0...
pub fn px4_outgoing(items: &[MissionItem]) -> Vec<MissionItem> {
    let skip = usize::from(
        items
            .first()
            .is_some_and(|h| h.command == cmd::NAV_WAYPOINT && h.frame == FRAME_GLOBAL),
    );
    let mut out = items[skip..].to_vec();
    for it in out.iter_mut().filter(|it| it.command == cmd::DO_JUMP) {
        it.param1 = (it.param1 - skip as f32).max(0.0);
    }
    for it in out.iter_mut().filter(|it| px4_yaw(it.command)) {
        if it.param4 == 0.0 {
            it.param4 = f32::NAN;
        } else if it.param4 == YAW_NORTH {
            it.param4 = 0.0;
        }
    }
    renumber(&mut out);
    out
}

/// ...and put it back on the way in.
pub fn px4_incoming(items: Vec<MissionItem>, home: (f64, f64, f64)) -> Vec<MissionItem> {
    let mut out = Vec::with_capacity(items.len() + 1);
    out.push(MissionItem {
        seq: 0,
        frame: FRAME_GLOBAL,
        command: cmd::NAV_WAYPOINT,
        current: false,
        autocontinue: true,
        param1: 0.0,
        param2: 0.0,
        param3: 0.0,
        param4: 0.0,
        x: home.0,
        y: home.1,
        z: home.2 as f32,
    });
    out.extend(items.into_iter().map(|mut it| {
        if it.command == cmd::DO_JUMP {
            it.param1 += 1.0;
        }
        if px4_yaw(it.command) && it.param4.is_nan() {
            it.param4 = 0.0;
        } else if has_yaw(it.command) && it.param4 == 0.0 {
            it.param4 = YAW_NORTH;
        }
        it
    }));
    renumber(&mut out);
    out
}

/// Mission Planner / QGC WPL 110 text format. ArduPilot stores home as item 0.
pub fn to_waypoints_file(items: &[MissionItem]) -> String {
    let mut s = String::from("QGC WPL 110\n");
    for it in items {
        let p4 = if it.param4.is_nan() { 0.0 } else { it.param4 };
        s.push_str(&format!(
            "{}\t{}\t{}\t{}\t{:.8}\t{:.8}\t{:.8}\t{:.8}\t{:.8}\t{:.8}\t{:.6}\t{}\n",
            it.seq,
            it.current as u8,
            it.frame,
            it.command,
            it.param1,
            it.param2,
            it.param3,
            p4,
            it.x,
            it.y,
            it.z,
            it.autocontinue as u8
        ));
    }
    s
}

pub fn from_waypoints_file(text: &str) -> Result<Vec<MissionItem>, Error> {
    let mut lines = text.lines();
    let header = lines.next().unwrap_or("");
    if !header.starts_with("QGC WPL") {
        return Err(Error::BadFile("missing QGC WPL header".into()));
    }
    let mut out = Vec::new();
    for (n, line) in lines.enumerate() {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        let f: Vec<&str> = line.split('\t').collect();
        if f.len() < 12 {
            return Err(Error::BadFile(format!(
                "line {} has {} fields",
                n + 2,
                f.len()
            )));
        }
        let num = |i: usize| -> Result<f64, Error> {
            f[i].trim()
                .parse::<f64>()
                .map_err(|_| Error::BadFile(format!("line {} field {}", n + 2, i + 1)))
        };
        out.push(MissionItem {
            seq: num(0)? as u16,
            current: num(1)? != 0.0,
            frame: num(2)? as u8,
            command: num(3)? as u16,
            param1: num(4)? as f32,
            param2: num(5)? as f32,
            param3: num(6)? as f32,
            param4: num(7)? as f32,
            x: num(8)?,
            y: num(9)?,
            z: num(10)? as f32,
            autocontinue: num(11)? != 0.0,
        });
    }
    Ok(out)
}

/// What a mission write left on the vehicle (`Gcs::mission_write`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
pub struct MissionWritten {
    /// Items written, home included.
    pub count: usize,
    /// The vehicle's id for the plan, 0 when it sends none.
    pub mission_id: u32,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn px4_home_slot() {
        let home = px4_incoming(vec![], (59.9, 10.7, 30.0));
        assert_eq!(home.len(), 1);
        let mut wp = home[0].clone();
        wp.frame = FRAME_GLOBAL_RELATIVE_ALT;
        wp.z = 20.0;
        let ui = vec![home[0].clone(), wp.clone(), wp];
        let out = px4_outgoing(&ui);
        assert_eq!(out.len(), 2);
        assert_eq!(out[0].seq, 0);
        let back = px4_incoming(out, (59.9, 10.7, 30.0));
        assert_eq!(back.len(), 3);
        assert_eq!(back[2].seq, 2);
        // A mission without a home slot goes out unchanged.
        assert_eq!(px4_outgoing(&ui[1..]).len(), 2);
    }

    #[test]
    fn px4_yaw_is_sent_only_when_chosen() {
        let home = px4_incoming(vec![], (59.9, 10.7, 30.0)).remove(0);
        let yaw = |command, param4| MissionItem {
            command,
            param4,
            ..MissionItem::waypoint(0, 59.91, 10.71, 20.0)
        };
        let ui = [
            home.clone(),
            yaw(cmd::NAV_WAYPOINT, 0.0),
            yaw(cmd::NAV_WAYPOINT, 90.0),
            yaw(cmd::NAV_LAND, YAW_NORTH),
            yaw(cmd::NAV_LOITER_TIME, 0.0),
            // No yaw there: a loiter's way out.
            yaw(31, 0.0),
        ];
        let out = px4_outgoing(&ui);
        assert!(out[0].param4.is_nan() && out[3].param4.is_nan());
        assert_eq!(
            (out[1].param4, out[2].param4, out[4].param4),
            (90.0, 0.0, 0.0)
        );
        let back = px4_incoming(out, (59.9, 10.7, 30.0));
        for (a, b) in back.iter().zip(&ui) {
            assert_eq!((a.command, a.param4), (b.command, b.param4));
        }
    }

    #[test]
    fn px4_jump_counts_without_home() {
        let home = px4_incoming(vec![], (59.9, 10.7, 30.0)).remove(0);
        let jump = MissionItem {
            command: cmd::DO_JUMP,
            frame: FRAME_MISSION,
            param1: 2.0,
            param2: 1.0,
            ..MissionItem::waypoint(0, 0.0, 0.0, 0.0)
        };
        let mut ui = vec![
            home,
            MissionItem::waypoint(0, 59.91, 10.71, 20.0),
            MissionItem::waypoint(0, 59.92, 10.72, 20.0),
            jump,
        ];
        renumber(&mut ui);
        // Row 2 of the plan is PX4's item 1.
        let out = px4_outgoing(&ui);
        assert_eq!((out[2].param1, out[2].param2), (1.0, 1.0));
        assert_eq!(out[1].x, 59.92);
        let back = px4_incoming(out, (59.9, 10.7, 30.0));
        assert_eq!(back[3].param1, 2.0);
        // Without a home row the plan is counted as PX4 does.
        assert_eq!(px4_outgoing(&ui[1..])[2].param1, 2.0);
    }

    #[test]
    fn waypoints_roundtrip() {
        let mut items = vec![
            MissionItem::waypoint(0, 59.9, 10.7, 0.0),
            MissionItem {
                command: cmd::NAV_TAKEOFF,
                ..MissionItem::waypoint(0, 0.0, 0.0, 20.0)
            },
            MissionItem::waypoint(0, 59.91, 10.71, 30.0),
        ];
        items[0].frame = FRAME_GLOBAL;
        renumber(&mut items);
        let text = to_waypoints_file(&items);
        let back = from_waypoints_file(&text).unwrap();
        assert_eq!(back.len(), 3);
        assert_eq!(back[1].command, cmd::NAV_TAKEOFF);
        assert!((back[2].x - 59.91).abs() < 1e-7);
        assert_eq!(back[2].seq, 2);
    }

    #[test]
    fn nan_json_roundtrip() {
        let it = MissionItem::waypoint(1, 1.0, 2.0, 3.0);
        let j = serde_json::to_string(&it).unwrap();
        assert!(j.contains("\"param4\":null"), "{j}");
        let back: MissionItem = serde_json::from_str(&j).unwrap();
        assert!(back.param4.is_nan());
    }

    #[test]
    fn rejects_garbage() {
        assert!(from_waypoints_file("hello").is_err());
    }
}
