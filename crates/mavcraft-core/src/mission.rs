//! Mission items and the QGC `.plan` / Mission Planner `.waypoints` file formats.

use serde::{Deserialize, Serialize};

use crate::autopilot::{Kind, VehicleClass, Vtol};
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
    pub const NAV_VTOL_TAKEOFF: u16 = 84;
    pub const DO_JUMP: u16 = 177;
    pub const DO_CHANGE_SPEED: u16 = 178;
    pub const DO_SET_HOME: u16 = 179;
    pub const DO_LAND_START: u16 = 189;
    pub const DO_MOUNT_CONTROL: u16 = 205;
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
        // The map can be dragged past the date line, where a longitude goes on
        // over 180. Vehicles refuse those, so it is sent as the same place within ±180.
        let v = if v.abs() > 180.0 {
            (v + 180.0).rem_euclid(360.0) - 180.0
        } else {
            v
        };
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

/// MAV_MOUNT_MODE_MAVLINK_TARGETING, parameter 7 of DO_MOUNT_CONTROL.
const MOUNT_MODE_MAVLINK_TARGETING: f32 = 2.0;

/// A vehicle further than this from the first waypoint isn't at the launch.
const LAUNCH_AREA_M: f64 = 2000.0;

/// Where a PX4 vehicle starts its mission.
#[derive(Debug, Clone, Copy, Default)]
pub struct Px4Start {
    /// Latitude and longitude of the vehicle, when known.
    pub here: Option<(f64, f64)>,
    /// Its home, when known. On the ground it is only set again when it arms.
    pub home: Option<(f64, f64)>,
    /// It takes off like a plane, towards its takeoff item.
    pub plane: bool,
    /// It is flying, or about to.
    pub armed: bool,
}

impl Px4Start {
    pub(crate) fn of(t: &crate::state::Telemetry, kind: Kind) -> Self {
        Self {
            here: t.has_position.then_some((t.lat, t.lon)),
            home: t.has_home.then_some((t.home_lat, t.home_lon)),
            armed: t.armed,
            plane: kind.class == VehicleClass::Plane && kind.vtol != Vtol::Yes,
        }
    }
}

/// An item to fly to at 0°, 0° means "where it is by then" in a plan: a
/// takeoff straight up, a landing on the spot. ArduPilot reads it so. PX4
/// takes it for a place, and after the takeoff climb flies off towards the
/// Gulf of Guinea. Write the place it means instead: the one before it, first
/// where the vehicle is now. A plane's and a VTOL's takeoff is flown towards
/// its place, so it gets the next one. So does a copter's when the vehicle is
/// far from there: the plan was written at home for a flight elsewhere.
fn give_places(items: &mut [MissionItem], from: &Px4Start) {
    let flown_to = |c: u16| has_place(c) && matches!(c, 16..=79 | 81..=91 | 93..=95);
    let next: Vec<_> = (0..items.len())
        .map(|i| {
            let mut later = items[i..].iter();
            later
                .find(|it| flown_to(it.command) && it.has_position())
                .map(|it| (it.x, it.y))
        })
        .collect();
    let mut at = from.here.or(from.home);
    for (it, next) in items.iter_mut().zip(next) {
        if it.command == cmd::NAV_RETURN_TO_LAUNCH {
            at = from.home.or(from.here);
        } else if flown_to(it.command) {
            if it.x == 0.0 && it.y == 0.0 {
                let ahead = it.command == cmd::NAV_VTOL_TAKEOFF
                    || (from.plane && it.command == cmd::NAV_TAKEOFF);
                let far = it.command == cmd::NAV_TAKEOFF
                    && at.zip(next).is_some_and(|(a, n)| {
                        crate::geo::distance(a.0, a.1, n.0, n.1) > LAUNCH_AREA_M
                    });
                let place = if ahead || far {
                    next.or(at)
                } else {
                    at.or(next)
                };
                if let Some((lat, lon)) = place {
                    (it.x, it.y) = (lat, lon);
                }
            }
            if it.has_position() {
                at = Some((it.x, it.y));
            }
        }
    }
}

/// PX4 keeps home outside the mission: item 0 is the first real item. The UI
/// always works with home in slot 0 (ArduPilot's layout), so drop it on the
/// way to a PX4 vehicle, and count the rows a DO_JUMP goes to from the first
/// real item too. A yaw that isn't set is NaN there, not 0, and items without
/// a place get one (`give_places`)...
pub fn px4_outgoing(items: &[MissionItem], from: &Px4Start) -> Vec<MissionItem> {
    let skip = usize::from(
        items
            .first()
            .is_some_and(|h| h.command == cmd::NAV_WAYPOINT && h.frame == FRAME_GLOBAL),
    );
    let mut out = items[skip..].to_vec();
    let row = items[..skip].first().filter(|h| h.has_position());
    let from = Px4Start {
        home: from.home.or(row.map(|h| (h.x, h.y))),
        ..*from
    };
    give_places(&mut out, &from);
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
    // PX4 takes a command without a place only in the MISSION frame and
    // refuses the whole plan otherwise. The start of a landing is one there;
    // ArduPilot has a place in it (the landing nearest to the plane). Home set
    // to where the vehicle is may still have the place of the row it was made
    // from. A home set to a place stays as it is: PX4 can't, and says so.
    for it in &mut out {
        let here = it.command == cmd::DO_SET_HOME && it.param1 == 1.0;
        if it.command == cmd::DO_LAND_START || here {
            (it.x, it.y, it.z) = (0.0, 0.0, 0.0);
            it.frame = FRAME_MISSION;
        } else if !has_place(it.command) {
            it.frame = FRAME_MISSION;
        }
    }
    renumber(&mut out);
    // Pitch, roll and yaw count for PX4 only in this mode; 0 is "retract",
    // which levels the camera. ArduPilot has no mode in a plan. Without an
    // angle it stays "retract", as another program may have written it.
    for it in out.iter_mut() {
        let angle = [it.param1, it.param2, it.param3].iter().any(|a| *a != 0.0);
        if it.command == cmd::DO_MOUNT_CONTROL && it.z == 0.0 && angle {
            it.z = MOUNT_MODE_MAVLINK_TARGETING;
        }
    }
    // PX4 goes on at the number it was at in the old plan, unless an item is
    // marked: a new plan starts at its first one. In the air it goes on.
    for (i, it) in out.iter_mut().enumerate() {
        it.current = i == 0 && !from.armed;
    }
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
        // PX4 never gives back a timed loiter's yaw: 0 isn't north there.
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

/// Reads what Mission Planner and ArduPilot's own tools read: fields apart by
/// tabs, spaces or commas, `#` comment lines, and a list without its home row
/// (the first number isn't 0), which gets an empty one, so that its first
/// waypoint is not taken for home.
pub fn from_waypoints_file(text: &str) -> Result<Vec<MissionItem>, Error> {
    let mut lines = text.lines();
    let header = lines.next().unwrap_or("");
    if !header.contains("QGC WPL") {
        return Err(Error::BadFile("missing QGC WPL header".into()));
    }
    let mut out: Vec<MissionItem> = Vec::new();
    for (n, line) in lines.enumerate() {
        let line = line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let f: Vec<&str> = line
            .split(|c: char| c.is_whitespace() || c == ',')
            .filter(|s| !s.is_empty())
            .collect();
        // The last one, autocontinue, may be missing, but not when an empty
        // one says the values have moved over.
        let gap = line.split(['\t', ',']).any(|s| s.trim().is_empty());
        if f.len() < 11 || (f.len() < 12 && gap) {
            return Err(Error::BadFile(format!(
                "line {} has {} fields",
                n + 2,
                f.len()
            )));
        }
        let num = |i: usize| -> Result<f64, Error> {
            f[i].parse::<f64>()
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
            autocontinue: f.len() < 12 || num(11)? != 0.0,
        });
    }
    // Fence and rally lists have no home of their own.
    let listed = |c| {
        (cmd::NAV_FENCE_RETURN_POINT..=cmd::NAV_FENCE_HOME_CIRCLE_INCLUSION).contains(&c)
            || c == cmd::NAV_RALLY_POINT
    };
    if let Some(first) = out.first_mut().filter(|it| !listed(it.command)) {
        if first.seq != 0 {
            out.insert(
                0,
                MissionItem {
                    frame: FRAME_GLOBAL,
                    param4: 0.0,
                    ..MissionItem::waypoint(0, 0.0, 0.0, 0.0)
                },
            );
            // A jump goes to a row by the number it has in the file.
            let was: Vec<u16> = out.iter().map(|it| it.seq).collect();
            for it in out.iter_mut().filter(|it| it.command == 177) {
                let to = |n: &u16| f32::from(*n) == it.param1;
                if let Some(row) = was.iter().skip(1).position(to) {
                    it.param1 = (row + 1) as f32;
                }
            }
            renumber(&mut out);
        } else if first.command == cmd::NAV_WAYPOINT {
            // Row 0 is home whatever frame it was saved with.
            first.frame = FRAME_GLOBAL;
        }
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
    fn longitude_past_the_date_line_is_sent_as_the_same_place() {
        assert_eq!(xy_to_wire(cmd::NAV_WAYPOINT, 180.178_25), -1_798_217_500);
        assert_eq!(xy_to_wire(cmd::NAV_WAYPOINT, -426.093_75), -660_937_500);
        for v in [-180.0, -17.1, 179.968_4, 180.0] {
            assert_eq!(xy_to_wire(cmd::NAV_WAYPOINT, v), (v * 1e7).round() as i32);
        }
        // A plain parameter stays the number it is.
        assert_eq!(xy_to_wire(203, 200.0), 200);
    }

    #[test]
    fn px4_home_slot() {
        let home = px4_incoming(vec![], (59.9, 10.7, 30.0));
        assert_eq!(home.len(), 1);
        let mut wp = home[0].clone();
        wp.frame = FRAME_GLOBAL_RELATIVE_ALT;
        wp.z = 20.0;
        let ui = vec![home[0].clone(), wp.clone(), wp];
        let out = px4_outgoing(&ui, &Px4Start::default());
        assert_eq!(out.len(), 2);
        assert_eq!(out[0].seq, 0);
        let back = px4_incoming(out, (59.9, 10.7, 30.0));
        assert_eq!(back.len(), 3);
        assert_eq!(back[2].seq, 2);
        // A mission without a home slot goes out unchanged.
        assert_eq!(px4_outgoing(&ui[1..], &Px4Start::default()).len(), 2);
    }

    /// PX4 flies to 0°, 0° when an item says so: a takeoff, or a landing "on
    /// the spot", gets the place it means.
    #[test]
    fn px4_gets_a_place_for_every_item() {
        let home = px4_incoming(vec![], (59.9, 10.7, 30.0)).remove(0);
        let item = |command, x, y| MissionItem {
            command,
            x,
            y,
            ..MissionItem::waypoint(1, 0.0, 0.0, 20.0)
        };
        let places = |items: &[MissionItem], from: Px4Start| -> Vec<(f64, f64)> {
            let out = px4_outgoing(items, &from);
            out.iter().map(|i| (i.x, i.y)).collect()
        };
        let (here, there) = ((59.91, 10.71), (59.89, 10.69));
        let copter = Px4Start {
            here: Some(here),
            home: Some(there),
            ..Px4Start::default()
        };
        let plan = [
            home.clone(),
            item(cmd::NAV_TAKEOFF, 0.0, 0.0),
            item(201, 0.0, 0.0), // DO_SET_ROI: not flown to
            item(cmd::NAV_WAYPOINT, 59.912, 10.712),
            item(cmd::NAV_LOITER_TIME, 0.0, 0.0),
            item(cmd::DO_CHANGE_SPEED, 0.0, 0.0),
            item(cmd::NAV_LAND, 0.0, 0.0),
            item(cmd::NAV_RETURN_TO_LAUNCH, 0.0, 0.0),
            item(cmd::NAV_LAND, 0.0, 0.0),
        ];
        let (none, wp) = ((0.0, 0.0), (59.912, 10.712));
        let rest = [none, wp, wp, none, wp, none];
        let with = |first, last| [&[first][..], &rest[..], &[last][..]].concat();
        assert_eq!(places(&plan, copter), with(here, there));
        // No telemetry yet: the plan's home, and without one the first waypoint.
        let unknown = Px4Start::default();
        assert_eq!(places(&plan, unknown), with((59.9, 10.7), (59.9, 10.7)));
        assert_eq!(places(&plan[1..4], unknown), [wp, none, wp]);
        // Written at home for a flight elsewhere: not back home after the climb.
        let away = Px4Start {
            here: Some((60.9, 10.7)),
            ..copter
        };
        assert_eq!(places(&plan[..4], away), [wp, none, wp]);
        // PX4 steers a plane from the launch towards its takeoff item; the
        // launch itself would give it any direction.
        let plane = Px4Start {
            plane: true,
            ..copter
        };
        assert_eq!(places(&plan[..4], plane), [wp, none, wp]);
        let vtol = [
            home,
            item(cmd::NAV_VTOL_TAKEOFF, 0.0, 0.0),
            item(cmd::NAV_WAYPOINT, 59.912, 10.712),
        ];
        assert_eq!(places(&vtol, copter), [wp, wp]);
        // A place that is set stays.
        let set = [item(cmd::NAV_TAKEOFF, 59.95, 10.75)];
        assert_eq!(places(&set, copter), [(59.95, 10.75)]);
    }

    /// PX4 keeps its place in the old plan unless told where to start.
    #[test]
    fn px4_starts_a_new_plan_at_its_first_item() {
        let mut ui = px4_incoming(vec![], (59.9, 10.7, 30.0));
        ui.extend((1..4).map(|i| MissionItem::waypoint(i, 59.9, 10.7, 20.0)));
        // As read back during a flight.
        ui[3].current = true;
        let marked = |armed| -> Vec<bool> {
            let from = Px4Start {
                armed,
                ..Px4Start::default()
            };
            let out = px4_outgoing(&ui, &from);
            out.iter().map(|i| i.current).collect()
        };
        assert_eq!(marked(false), [true, false, false]);
        assert_eq!(marked(true), [false; 3]);
    }

    /// PX4 refuses a plan with a command that has no place in a frame with
    /// one: the landing tool's first row, and every such row of a Mission
    /// Planner file.
    #[test]
    fn px4_gets_commands_without_a_place_in_the_mission_frame() {
        let row = |command| MissionItem {
            command,
            ..MissionItem::waypoint(0, 59.9, 10.7, 40.0)
        };
        let mut ui = px4_incoming(vec![], (59.9, 10.7, 30.0));
        ui.extend([row(16), row(cmd::DO_CHANGE_SPEED), row(195)]);
        ui.extend([row(cmd::DO_LAND_START), row(31), row(21)]);
        let out = px4_outgoing(&ui, &Px4Start::default());
        let frames: Vec<u8> = out.iter().map(|i| i.frame).collect();
        assert_eq!(frames, [3, FRAME_MISSION, 3, FRAME_MISSION, 3, 3]);
        assert_eq!((out[3].x, out[3].y, out[3].z), (0.0, 0.0, 0.0));

        // Home where the vehicle is, and at a place.
        let mut here = row(cmd::DO_SET_HOME);
        here.param1 = 1.0;
        let out = px4_outgoing(&[here, row(cmd::DO_SET_HOME)], &Px4Start::default());
        assert_eq!(
            (out[0].frame, out[0].x, out[0].z),
            (FRAME_MISSION, 0.0, 0.0)
        );
        assert_eq!((out[1].frame, out[1].x), (3, 59.9));
    }

    /// Mode 0 levels the camera instead of aiming it; a mode that is set stays.
    #[test]
    fn px4_aims_the_camera_of_a_mount_item() {
        let mount = |pitch, z| MissionItem {
            command: cmd::DO_MOUNT_CONTROL,
            frame: FRAME_MISSION,
            param1: pitch,
            ..MissionItem::waypoint(0, 0.0, 0.0, z)
        };
        let plan = [mount(-90.0, 0.0), mount(-90.0, 4.0), mount(0.0, 0.0)];
        let out = px4_outgoing(&plan, &Px4Start::default());
        assert_eq!((out[0].param1, out[0].z), (-90.0, 2.0));
        assert_eq!(out[1].z, 4.0);
        // Retract, nothing to aim at.
        assert_eq!(out[2].z, 0.0);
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
        let out = px4_outgoing(&ui, &Px4Start::default());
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
        let out = px4_outgoing(&ui, &Px4Start::default());
        assert_eq!((out[2].param1, out[2].param2), (1.0, 1.0));
        assert_eq!(out[1].x, 59.92);
        let back = px4_incoming(out, (59.9, 10.7, 30.0));
        assert_eq!(back[3].param1, 2.0);
        // Without a home row the plan is counted as PX4 does.
        assert_eq!(px4_outgoing(&ui[1..], &Px4Start::default())[2].param1, 2.0);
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
        let short = "QGC WPL 110\n0\t1\t0\t16\t0\t0\t0\t0\t59.9\t10.7\n";
        assert!(from_waypoints_file(short).is_err());
        let no_altitude = "QGC WPL 110\n1\t0\t3\t16\t0\t0\t0\t0\t59.9\t10.7\t\t1\n";
        assert!(from_waypoints_file(no_altitude).is_err());
        let word = "QGC WPL 110\n0 1 0 16 0 0 0 0 59.9 east 0 1\n";
        assert!(from_waypoints_file(word).is_err());
    }

    #[test]
    fn reads_the_files_mission_planner_reads() {
        // Spaces, comments and a home saved in the relative frame, as in
        // ArduPilot's own test missions.
        let file = "\u{feff}QGC WPL 110\r\n#s c f cmd p1\r\n\
            0 1 3 16 0.0 0 0 0 -35.36 149.16 584 1\r\n\
            # over the trees\r\n\
            1\t0\t3\t22\t0\t0\t0\t0\t0\t0\t20\t1\r\n\
            2,0,3,16,0,0,0,0,-35.37,149.17,30\r\n";
        let m = from_waypoints_file(file).unwrap();
        assert_eq!(m.len(), 3);
        assert_eq!((m[0].frame, m[0].x, m[0].z), (FRAME_GLOBAL, -35.36, 584.0));
        assert_eq!((m[1].command, m[1].frame, m[1].z), (22, 3, 20.0));
        assert_eq!((m[2].x, m[2].y, m[2].autocontinue), (-35.37, 149.17, true));
    }

    #[test]
    fn a_file_without_home_keeps_its_first_waypoint() {
        let file = "QGC WPL 110\n\
            1\t0\t3\t22\t0\t0\t0\t0\t0\t0\t20\t1\n\
            2\t0\t3\t16\t0\t0\t0\t0\t59.9\t10.7\t30\t1\n\
            3\t0\t2\t177\t2\t1\t0\t0\t0\t0\t0\t1\n";
        let m = from_waypoints_file(file).unwrap();
        assert_eq!(m.len(), 4);
        assert_eq!((m[0].command, m[0].frame, m[0].x), (16, FRAME_GLOBAL, 0.0));
        assert_eq!(m[1].command, cmd::NAV_TAKEOFF);
        // The jump still goes to the same waypoint.
        assert_eq!((m[2].seq, m[2].x, m[3].param1), (2, 59.9, 2.0));
        // Also when the file's numbers start further on.
        let part = "QGC WPL 110\n\
            7 0 3 16 0 0 0 0 59.9 10.7 30 1\n\
            8 0 2 177 7 1 0 0 0 0 0 1\n";
        let m = from_waypoints_file(part).unwrap();
        assert_eq!((m[1].x, m[2].seq, m[2].param1), (59.9, 2, 1.0));
        // High command numbers that are no fence (a winch).
        let winch = "QGC WPL 110\n1 0 2 42600 1 0 0 0 0 0 0 1\n";
        assert_eq!(from_waypoints_file(winch).unwrap().len(), 2);
        // A fence or rally list has none to miss.
        let fence = "QGC WPL 110\n1 0 3 5001 3 0 0 0 59.9 10.7 0 1\n";
        assert_eq!(from_waypoints_file(fence).unwrap().len(), 1);
    }
}
