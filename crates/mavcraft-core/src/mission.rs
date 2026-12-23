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
    /// latitude in degrees, or parameter 5 of a command without a place (`has_place`)
    pub x: f64,
    /// longitude in degrees, or parameter 6 of a command without a place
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
        self.frame != FRAME_MISSION && has_place(self.command) && (self.x != 0.0 || self.y != 0.0)
    }
}

/// Commands whose x and y are a latitude and longitude, degrees × 1e7 on the
/// wire. For every other command they are its plain parameters 5 and 6 (the
/// shutter of DO_DIGICAM_CONTROL, the flags of a gimbal angle, the arguments
/// of a script), whatever the item's frame says: ArduPilot stores them so
/// (`AP_Mission::stored_in_location`), and so do MAVLink's own definitions
/// (`hasLocation`).
pub fn has_place(command: u16) -> bool {
    matches!(
        command,
        16..=19
            | 21..=24
            | 30..=31
            | 34..=36
            | 80..=82
            | 84..=85
            | 92
            | 94
            | 179
            | 188..=189
            | 191..=192
            | 195
            | 201
            | 611
            | 4001
            | 4501
            | 5000..=5005
            | 5100
            | 30001
            | 31000..=31009
            | 43003
    )
}

/// x or y of an item read from a file. Older versions saved a plain parameter
/// divided by 1e7; it can only be a whole number.
pub fn xy_from_file(command: u16, v: f64) -> f64 {
    if !has_place(command) && v != 0.0 && v.abs() < 0.01 {
        (v * 1e7).round()
    } else {
        v
    }
}

/// x or y of an item as sent in a MISSION_ITEM_INT.
pub fn xy_to_wire(command: u16, v: f64) -> i32 {
    if has_place(command) {
        (v * 1e7).round() as i32
    } else {
        xy_from_file(command, v).round() as i32
    }
}

/// x or y of a MISSION_ITEM_INT: degrees, or the plain parameter.
pub fn xy_from_wire(command: u16, v: i32) -> f64 {
    if has_place(command) {
        f64::from(v) / 1e7
    } else {
        f64::from(v)
    }
}

/// Renumber items so seq matches their index.
pub fn renumber(items: &mut [MissionItem]) {
    for (i, it) in items.iter_mut().enumerate() {
        it.seq = i as u16;
    }
}

/// PX4 keeps home outside the mission: item 0 is the first real item. The UI
/// always works with home in slot 0 (ArduPilot's layout), so drop it on the
/// way to a PX4 vehicle...
pub fn px4_outgoing(items: &[MissionItem]) -> Vec<MissionItem> {
    let skip = usize::from(
        items
            .first()
            .is_some_and(|h| h.command == cmd::NAV_WAYPOINT && h.frame == FRAME_GLOBAL),
    );
    let mut out = items[skip..].to_vec();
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
    out.extend(items);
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
        let command = num(3)? as u16;
        out.push(MissionItem {
            seq: num(0)? as u16,
            current: num(1)? != 0.0,
            frame: num(2)? as u8,
            command,
            param1: num(4)? as f32,
            param2: num(5)? as f32,
            param3: num(6)? as f32,
            param4: num(7)? as f32,
            x: xy_from_file(command, num(8)?),
            y: xy_from_file(command, num(9)?),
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
    fn plain_parameters_of_older_files() {
        // Shutter 1 and gimbal flags 16 as older versions saved them, the
        // shutter as it is saved now, and a waypoint close to 0, 0.
        let text = "QGC WPL 110\n\
            0\t0\t2\t203\t0\t0\t0\t0\t0.00000010\t0\t0\t1\n\
            1\t0\t2\t1000\t-30\t0\t0\t0\t0.00000160\t0\t0\t1\n\
            2\t0\t2\t203\t0\t0\t0\t0\t1\t0\t0\t1\n\
            3\t0\t3\t16\t0\t0\t0\t0\t0.001\t0.002\t10\t1\n";
        let x: Vec<f64> = from_waypoints_file(text)
            .unwrap()
            .iter()
            .map(|it| it.x)
            .collect();
        assert_eq!(x, [1.0, 16.0, 1.0, 0.001]);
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
