//! QGroundControl `.plan` files: mission, geofence and rally points in one JSON
//! document. Read and written clean-room from the published file layout. Also
//! Mission Planner's `.mission` files, which have the same layout; only read.
//!
//! The UI keeps home in mission slot 0 (ArduPilot's layout); a `.plan` keeps it
//! in `plannedHomePosition`, so it moves between the two on the way in and out.
//! Complex items (survey, corridor scan) are flattened into the simple items QGC
//! stored with them, landing patterns into the ones QGC writes to the vehicle for
//! them (it stores none), and `DO_JUMP` targets are remapped from QGC's
//! `doJumpId` to the flattened sequence numbers.

use std::collections::HashMap;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::mission::{
    cmd, has_yaw, px4_yaw, renumber, xy_from_file, MissionItem, FRAME_GLOBAL,
    FRAME_GLOBAL_RELATIVE_ALT, FRAME_MISSION, YAW_NORTH,
};
use crate::Error;

const DO_JUMP: u16 = 177;
// In a landing pattern.
const NAV_LOITER_TO_ALT: u16 = 31;
const NAV_VTOL_LAND: u16 = 85;
const DO_SET_CAM_TRIGG_DIST: u16 = 206;
const IMAGE_STOP_CAPTURE: u16 = 2001;
const VIDEO_STOP_CAPTURE: u16 = 2501;
/// MAV_AUTOPILOT_PX4, a plan's `firmwareType`.
const PX4: u8 = 12;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq)]
pub struct LatLon {
    pub lat: f64,
    pub lon: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct FencePolygon {
    pub inclusion: bool,
    pub points: Vec<LatLon>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct FenceCircle {
    pub inclusion: bool,
    pub lat: f64,
    pub lon: f64,
    /// metres
    pub radius: f64,
    /// Around home, wherever that is (ArduPilot 4.8); the position is where
    /// home was, or 0, 0 when that wasn't known. Ours: other apps read a
    /// circle at that position.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub home: bool,
}

/// Where a plane goes when it breaks the fence, instead of home.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq)]
pub struct FenceReturn {
    pub lat: f64,
    pub lon: f64,
    /// metres above home. ArduPilot doesn't use it: only kept for the file.
    #[serde(default)]
    pub alt: f64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct PlanFence {
    pub polygons: Vec<FencePolygon>,
    pub circles: Vec<FenceCircle>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ret: Option<FenceReturn>,
}

impl PlanFence {
    pub fn is_empty(&self) -> bool {
        self.polygons.is_empty() && self.circles.is_empty() && self.ret.is_none()
    }
}

/// Whether a plan saved at `path` is a `.plan`; else it is a `.waypoints` file.
pub fn is_plan(path: &std::path::Path) -> bool {
    path.extension()
        .is_none_or(|e| e.eq_ignore_ascii_case("plan"))
}

/// Whether a plan saved at `path` loses its fence or rally points: a `.waypoints` file holds the mission only.
pub fn leaves_out(path: &std::path::Path, fence: &PlanFence, rally: &[RallyPoint]) -> bool {
    !is_plan(path) && !(fence.is_empty() && rally.is_empty())
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq)]
pub struct RallyPoint {
    pub lat: f64,
    pub lon: f64,
    /// metres, in `frame`
    pub alt: f64,
    /// What `alt` is measured from, as a MAV_FRAME: 0 sea level, 10 the
    /// ground. None: home.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub frame: Option<u8>,
    /// Height of the ground there above sea level, when known: only for
    /// saving a point measured from the ground.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ground: Option<f64>,
}

/// Everything a `.plan` holds that MavCraft uses.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct PlanFile {
    /// Home in slot 0, then the mission.
    pub mission: Vec<MissionItem>,
    pub fence: PlanFence,
    pub rally: Vec<RallyPoint>,
    /// Complex items that had no stored simple items and were left out.
    pub skipped: u32,
    /// A `.plan`: having no fence or rally points means that there are none.
    /// Other mission files can't say.
    #[serde(default)]
    pub whole: bool,
}

/// What the vehicle is, for the file's `firmwareType` / `vehicleType` (MAV_AUTOPILOT / MAV_TYPE).
#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize)]
pub struct PlanVehicle {
    pub autopilot: u8,
    pub mav_type: u8,
}

/// In `geoFence`: the return point of the fence, as [lat, lon, alt].
const BREACH_RETURN: &str = "breachReturn";
/// Ours, in `geoFence`: circles around a home that wasn't known when saving.
/// Not among `circles`, where other apps would put them at 0, 0.
const HOME_CIRCLES: &str = "homeCircles";

/// Ours, on a circle: it is around home. Other apps read a plain circle there.
const OUR_HOME: &str = "home";

/// QGroundControl's word for the same, on a circle of version 2. Only read: up
/// to 5.1 it refuses a whole plan with such a circle in it.
const QGC_HOME: &str = "homeCentered";

/// Ours, in `rallyPoints`: for each point null, or its altitude when that isn't
/// above home, the only one `points` can say.
const RALLY_ALTITUDES: &str = "altitudes";

/// A rally altitude above home, for `points`. Without knowing home, or the
/// ground for a point measured from it, the number stays.
fn above_home(r: &RallyPoint, home: Option<&MissionItem>) -> f64 {
    let above_sea = match r.frame {
        None => return r.alt,
        Some(FRAME_GLOBAL) => Some(r.alt),
        Some(_) => r.ground.map(|g| g + r.alt),
    };
    match (above_sea, home) {
        (Some(z), Some(h)) if h.x != 0.0 || h.y != 0.0 => z - f64::from(h.z),
        _ => r.alt,
    }
}

fn unplaced(c: &FenceCircle) -> bool {
    c.home && c.lat == 0.0 && c.lon == 0.0
}

fn num(v: &Value) -> Option<f64> {
    v.as_f64()
}

fn param(v: Option<&Value>) -> f32 {
    v.and_then(num).map_or(f32::NAN, |f| f as f32)
}

fn simple(
    v: &Value,
    out: &mut Vec<MissionItem>,
    jumps: &mut HashMap<i64, usize>,
) -> Result<(), Error> {
    let command = v["command"]
        .as_u64()
        .ok_or_else(|| Error::BadFile("mission item without a command".into()))?
        as u16;
    let p = v["params"].as_array().map(Vec::as_slice).unwrap_or(&[]);
    let pos = |i: usize| p.get(i).and_then(num).unwrap_or(0.0);
    let it = MissionItem {
        seq: 0,
        frame: v["frame"].as_u64().unwrap_or(3) as u8,
        command,
        current: false,
        autocontinue: v["autoContinue"].as_bool().unwrap_or(true),
        param1: param(p.first()),
        param2: param(p.get(1)),
        param3: param(p.get(2)),
        param4: param(p.get(3)),
        x: xy_from_file(command, pos(4)),
        y: xy_from_file(command, pos(5)),
        z: pos(6) as f32,
    };
    // +1: slot 0 is home.
    if let Some(id) = v["doJumpId"].as_i64() {
        jumps.insert(id, out.len() + 1);
    }
    out.push(it);
    Ok(())
}

/// The rows of a landing pattern, as QGC writes them to the vehicle. Its start
/// also has a place here, the approach, as in our own patterns: ArduPilot goes
/// to the landing whose start is nearest. None for other complex items.
fn landing(v: &Value) -> Option<Vec<MissionItem>> {
    let vtol = match v["complexItemType"].as_str()? {
        "fwLandingPattern" => false,
        "vtolLandingPattern" => true,
        _ => return None,
    };
    let place = |key: &str| {
        let c = &v[key];
        Some((num(&c[0])?, num(&c[1])?, num(&c[2])? as f32))
    };
    let on = |key: &str, default: bool| v[key].as_bool().unwrap_or(default);
    // Version 1 called the approach the loiter, and had a frame for each end.
    let approach = place("landingApproachCoordinate").or_else(|| place("loiterCoordinate"))?;
    let land = place("landCoordinate")?;
    let relative = v["altitudesAreRelative"]
        .as_bool()
        .unwrap_or_else(|| on("loiterAltitudeRelative", true) || on("landAltitudeRelative", true));
    let row = |command: u16, params: [f32; 4], at: Option<(f64, f64, f32)>| {
        let (x, y, z) = at.unwrap_or_default();
        MissionItem {
            command,
            frame: match (at, relative) {
                (None, _) => FRAME_MISSION,
                (_, true) => FRAME_GLOBAL_RELATIVE_ALT,
                (_, false) => FRAME_GLOBAL,
            },
            param1: params[0],
            param2: params[1],
            param3: params[2],
            param4: params[3],
            ..MissionItem::waypoint(0, x, y, z)
        }
    };
    let start = Some((approach.0, approach.1, 0.0));
    let mut out = vec![row(cmd::DO_LAND_START, [0.0; 4], start)];
    if on("useDoChangeSpeed", false) {
        let speed = num(&v["finalApproachSpeed"])? as f32;
        out.push(row(cmd::DO_CHANGE_SPEED, [0.0, speed, -1.0, 0.0], None));
    }
    if on("stopTakingPhotos", false) {
        out.push(row(DO_SET_CAM_TRIGG_DIST, [0.0; 4], None));
        out.push(row(IMAGE_STOP_CAPTURE, [0.0; 4], None));
    }
    // QGC's own spelling of the key.
    if on("stopVideoPhotos", false) {
        out.push(row(VIDEO_STOP_CAPTURE, [0.0; 4], None));
    }
    out.push(if on("useLoiterToAlt", true) {
        let radius = num(&v["loiterRadius"])? as f32;
        let radius = if on("loiterClockwise", true) {
            radius
        } else {
            -radius
        };
        // Leave towards the landing, on the circle's tangent.
        let params = [1.0, radius, 0.0, 1.0];
        row(NAV_LOITER_TO_ALT, params, Some(approach))
    } else {
        row(cmd::NAV_WAYPOINT, [0.0, 0.0, 0.0, f32::NAN], Some(approach))
    });
    out.push(if vtol {
        let params = [0.0, 0.0, 0.0, f32::NAN];
        row(NAV_VTOL_LAND, params, Some(land))
    } else {
        row(cmd::NAV_LAND, [0.0; 4], Some(land))
    });
    Some(out)
}

/// Read a `.plan` document. A yaw of 0 in another app's plan for PX4 is north.
/// MavCraft's own files have 0 where no yaw was chosen, and so do plans for
/// ArduPilot, which has no yaw there.
///
/// Mission Planner's "Mission JSON" fills in only the mission: no `fileType`,
/// no fence or rally points, and on every item `autoContinue` false and
/// `doJumpId` 0, whatever the plan says. Its jumps go to rows, like ours.
pub fn from_plan_file(text: &str) -> Result<PlanFile, Error> {
    let doc: Value =
        serde_json::from_str(text).map_err(|e| Error::BadFile(format!("not JSON: {e}")))?;
    let m = &doc["mission"];
    let is_plan = doc["fileType"].as_str() == Some("Plan");
    let mission_planner =
        !is_plan && doc["groundStation"].as_str() == Some("MissionPlanner") && m.is_object();
    if !is_plan && !mission_planner {
        return Err(Error::BadFile(
            "not a QGroundControl plan (fileType is not \"Plan\") or Mission Planner mission"
                .into(),
        ));
    }
    let mut items = Vec::new();
    let mut jumps = HashMap::new();
    let mut skipped = 0;
    for v in m["items"].as_array().map(Vec::as_slice).unwrap_or(&[]) {
        match v["type"].as_str() {
            Some("ComplexItem") => {
                let inner = v["TransectStyleComplexItem"]["Items"]
                    .as_array()
                    .or_else(|| v["Items"].as_array());
                match inner {
                    Some(list) if !list.is_empty() => {
                        for s in list {
                            simple(s, &mut items, &mut jumps)?;
                        }
                    }
                    _ => match landing(v) {
                        Some(rows) => items.extend(rows),
                        None => skipped += 1,
                    },
                }
            }
            _ => simple(v, &mut items, &mut jumps)?,
        }
    }
    if mission_planner {
        jumps.clear();
        for it in &mut items {
            it.autocontinue = true;
        }
    }
    let north = doc["groundStation"].as_str() != Some("MavCraft")
        && doc["mission"]["firmwareType"].as_u64() == Some(u64::from(PX4));
    for it in &mut items {
        if north && has_yaw(it.command) && it.param4 == 0.0 {
            it.param4 = YAW_NORTH;
        }
        if it.command == DO_JUMP {
            if let Some(&seq) = jumps.get(&(it.param1 as i64)) {
                it.param1 = seq as f32;
            }
        }
    }
    let h = m["plannedHomePosition"].as_array();
    let hp = |i: usize| h.and_then(|a| a.get(i)).and_then(num).unwrap_or(0.0);
    let mut mission = Vec::with_capacity(items.len() + 1);
    mission.push(MissionItem {
        frame: FRAME_GLOBAL,
        param4: 0.0,
        ..MissionItem::waypoint(0, hp(0), hp(1), hp(2) as f32)
    });
    mission.extend(items);
    renumber(&mut mission);

    let gf = &doc["geoFence"];
    let latlon = |p: &Value| -> Option<LatLon> {
        Some(LatLon {
            lat: p.get(0)?.as_f64()?,
            lon: p.get(1)?.as_f64()?,
        })
    };
    let mut fence = PlanFence::default();
    for p in gf["polygons"].as_array().map(Vec::as_slice).unwrap_or(&[]) {
        let points: Vec<LatLon> = p["polygon"]
            .as_array()
            .map(Vec::as_slice)
            .unwrap_or(&[])
            .iter()
            .filter_map(latlon)
            .collect();
        if points.len() >= 3 {
            fence.polygons.push(FencePolygon {
                inclusion: p["inclusion"].as_bool().unwrap_or(true),
                points,
            });
        }
    }
    for c in gf["circles"].as_array().map(Vec::as_slice).unwrap_or(&[]) {
        let (Some(ctr), Some(r)) = (
            latlon(&c["circle"]["center"]),
            c["circle"]["radius"].as_f64(),
        ) else {
            continue;
        };
        fence.circles.push(FenceCircle {
            inclusion: c["inclusion"].as_bool().unwrap_or(true),
            lat: ctr.lat,
            lon: ctr.lon,
            radius: r,
            home: [OUR_HOME, QGC_HOME].iter().any(|k| c[*k] == json!(true)),
        });
    }
    for c in gf[HOME_CIRCLES]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or(&[])
    {
        if let Some(radius) = c["radius"].as_f64() {
            fence.circles.push(FenceCircle {
                inclusion: true,
                lat: 0.0,
                lon: 0.0,
                radius,
                home: true,
            });
        }
    }
    let back = &gf[BREACH_RETURN];
    fence.ret = latlon(back).map(|LatLon { lat, lon }| FenceReturn {
        lat,
        lon,
        alt: back[2].as_f64().unwrap_or(0.0),
    });
    let altitudes = &doc["rallyPoints"][RALLY_ALTITUDES];
    let rally = doc["rallyPoints"]["points"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or(&[])
        .iter()
        .enumerate()
        .filter_map(|(i, p)| {
            let own = &altitudes[i];
            let frame = own["frame"].as_u64().map(|f| f as u8);
            let alt = if frame.is_some() { &own["alt"] } else { &p[2] };
            Some(RallyPoint {
                lat: p.get(0)?.as_f64()?,
                lon: p.get(1)?.as_f64()?,
                alt: alt.as_f64().unwrap_or(0.0),
                frame,
                ground: None,
            })
        })
        .collect();
    Ok(PlanFile {
        mission,
        fence,
        rally,
        skipped,
        whole: is_plan,
    })
}

fn nan_null(v: f32) -> Value {
    if v.is_finite() {
        json!(v as f64)
    } else {
        Value::Null
    }
}

/// Write a `.plan` document. `items` has home in slot 0, as in the UI.
pub fn to_plan_file(
    items: &[MissionItem],
    fence: &PlanFence,
    rally: &[RallyPoint],
    vehicle: PlanVehicle,
) -> String {
    let has_home = items
        .first()
        .is_some_and(|h| h.command == cmd::NAV_WAYPOINT && h.frame == FRAME_GLOBAL);
    let home = if has_home { items.first() } else { None };
    let body = if has_home { &items[1..] } else { items };
    let px4 = vehicle.autopilot == PX4;
    let list: Vec<Value> = body
        .iter()
        .enumerate()
        .map(|(i, it)| {
            // A yaw that wasn't chosen: null, or other apps turn to north.
            let yaw_here = if px4 { px4_yaw } else { has_yaw };
            let unset = yaw_here(it.command) && it.param4 == 0.0;
            let yaw = if unset { f32::NAN } else { it.param4 };
            json!({
                "type": "SimpleItem",
                "autoContinue": it.autocontinue,
                "command": it.command,
                "doJumpId": i + 1,
                "frame": it.frame,
                "params": [nan_null(it.param1), nan_null(it.param2), nan_null(it.param3), nan_null(yaw), it.x, it.y, it.z as f64],
            })
        })
        .collect();
    let mut doc = json!({
        "fileType": "Plan",
        "version": 1,
        "groundStation": "MavCraft",
        "mission": {
            "version": 2,
            "firmwareType": if vehicle.autopilot == 0 { 3 } else { vehicle.autopilot },
            "vehicleType": if vehicle.mav_type == 0 { 2 } else { vehicle.mav_type },
            "cruiseSpeed": 15,
            "hoverSpeed": 5,
            "plannedHomePosition": home.map_or(json!([0.0, 0.0, 0.0]), |h| json!([h.x, h.y, h.z as f64])),
            "items": list,
        },
        "geoFence": {
            "version": 2,
            "polygons": fence.polygons.iter().map(|p| json!({
                "version": 1,
                "inclusion": p.inclusion,
                "polygon": p.points.iter().map(|q| json!([q.lat, q.lon])).collect::<Vec<_>>(),
            })).collect::<Vec<_>>(),
            HOME_CIRCLES: fence.circles.iter().filter(|c| unplaced(c)).map(|c| json!({
                "radius": c.radius,
            })).collect::<Vec<_>>(),
            "circles": fence.circles.iter().filter(|c| !unplaced(c)).map(|c| {
                let mut out = json!({
                    "version": 1,
                    "inclusion": c.inclusion,
                    "circle": { "center": [c.lat, c.lon], "radius": c.radius },
                });
                if c.home {
                    out[OUR_HOME] = json!(true);
                }
                out
            }).collect::<Vec<_>>(),
        },
        "rallyPoints": {
            "version": 2,
            "points": rally.iter().map(|r| json!([r.lat, r.lon, above_home(r, home)])).collect::<Vec<_>>(),
            RALLY_ALTITUDES: rally.iter().map(|r| r.frame.map(|f| json!({ "frame": f, "alt": r.alt }))).collect::<Vec<_>>(),
        },
    });
    if let Some(r) = fence.ret {
        doc["geoFence"][BREACH_RETURN] = json!([r.lat, r.lon, r.alt]);
    }
    serde_json::to_string_pretty(&doc).unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_waypoints_file_leaves_out_fence_and_rally_points() {
        let path = std::path::Path::new;
        let none = PlanFence::default();
        // A fence can be nothing but its return point.
        let ret = PlanFence {
            ret: Some(FenceReturn {
                lat: 47.26,
                lon: 11.34,
                alt: 0.0,
            }),
            ..Default::default()
        };
        let rally = [RallyPoint {
            lat: 47.26,
            lon: 11.34,
            alt: 90.0,
            frame: None,
            ground: None,
        }];
        for name in ["a.waypoints", "a.txt"] {
            assert!(leaves_out(path(name), &ret, &[]));
            assert!(leaves_out(path(name), &none, &rally));
            assert!(!leaves_out(path(name), &none, &[]));
        }
        assert!(!leaves_out(path("a.plan"), &ret, &rally));
        assert!(!leaves_out(path("a.PLAN"), &ret, &rally));
    }

    #[test]
    fn keeps_the_fence_return_point() {
        let text = r#"{"fileType":"Plan","version":1,"mission":{"items":[]},"geoFence":{"version":2,"polygons":[],
            "circles":[{"version":1,"inclusion":true,"circle":{"center":[47.26,11.34],"radius":500}}],
            "breachReturn":[47.261,11.342,50]}}"#;
        let fence = from_plan_file(text).unwrap().fence;
        let at = FenceReturn {
            lat: 47.261,
            lon: 11.342,
            alt: 50.0,
        };
        assert_eq!(fence.ret, Some(at));
        let out = to_plan_file(&[], &fence, &[], PlanVehicle::default());
        let doc: Value = serde_json::from_str(&out).unwrap();
        assert_eq!(
            doc["geoFence"]["breachReturn"],
            json!([47.261, 11.342, 50.0])
        );
        assert_eq!(from_plan_file(&out).unwrap().fence, fence);
        // None: no key, which QGC would refuse to read as a place.
        let none = to_plan_file(&[], &PlanFence::default(), &[], PlanVehicle::default());
        let doc: Value = serde_json::from_str(&none).unwrap();
        assert!(doc["geoFence"].get("breachReturn").is_none());
        assert_eq!(from_plan_file(&none).unwrap().fence.ret, None);
    }

    const QGC: &str = include_str!("../tests/fixtures/qgc-survey.plan");

    #[test]
    fn reads_qgc_plan() {
        let p = from_plan_file(QGC).unwrap();
        // home + takeoff + 4 survey items + jump + rtl
        assert_eq!(p.mission.len(), 8);
        assert!(p.whole);
        assert_eq!(p.mission[0].frame, FRAME_GLOBAL);
        assert!((p.mission[0].x - 47.3977).abs() < 1e-6);
        assert_eq!(p.mission[1].command, cmd::NAV_TAKEOFF);
        assert_eq!(p.mission[2].command, cmd::NAV_WAYPOINT);
        assert!(p.mission[1].param4.is_nan(), "null params stay NaN");
        // DO_JUMP to doJumpId 2 (the first survey item) lands on seq 2.
        let jump = &p.mission[6];
        assert_eq!(jump.command, DO_JUMP);
        assert_eq!(jump.param1, 2.0);
        assert_eq!(p.mission[7].command, cmd::NAV_RETURN_TO_LAUNCH);
        assert_eq!(p.skipped, 1);
        assert_eq!(p.fence.polygons.len(), 1);
        assert!(!p.fence.polygons[0].inclusion);
        assert_eq!(p.fence.circles.len(), 1);
        assert_eq!(p.fence.circles[0].radius, 300.0);
        assert_eq!(p.rally.len(), 2);
        assert_eq!(p.rally[1].alt, 40.0);
    }

    /// A plan with one landing pattern, `with` its own fields.
    fn landing_plan(kind: &str, with: Value) -> PlanFile {
        let mut item = json!({
            "type": "ComplexItem", "complexItemType": kind, "version": 2,
            "altitudesAreRelative": true,
            "landCoordinate": [-35.3632, 149.1652, 2.0],
            "landingApproachCoordinate": [-35.3670, 149.1600, 40.0],
            "loiterClockwise": false, "loiterRadius": 75, "useLoiterToAlt": true,
            "stopTakingPhotos": false, "stopVideoPhotos": false,
        });
        for (k, v) in with.as_object().unwrap() {
            item[k] = v.clone();
        }
        let wp = |id: i64, command: u16, p1: f64| {
            json!({ "type": "SimpleItem", "command": command, "doJumpId": id, "frame": 3,
                "autoContinue": true, "params": [p1, 1, 0, 0, -35.36, 149.16, 50] })
        };
        let plan = json!({
            "fileType": "Plan", "groundStation": "QGroundControl", "version": 1,
            "mission": {
                "firmwareType": 3, "plannedHomePosition": [-35.3632, 149.1652, 584],
                "items": [wp(1, 22, 15.0), item, wp(9, 16, 0.0), wp(10, 177, 9.0)],
            },
        });
        from_plan_file(&plan.to_string()).unwrap()
    }

    #[test]
    fn reads_qgc_landing_patterns() {
        let p = landing_plan("fwLandingPattern", json!({}));
        assert_eq!(p.skipped, 0);
        let commands: Vec<u16> = p.mission.iter().map(|i| i.command).collect();
        assert_eq!(commands, [16, 22, 189, 31, 21, 16, 177]);
        let (start, loiter, land) = (&p.mission[2], &p.mission[3], &p.mission[4]);
        assert_eq!((start.x, start.y), (-35.3670, 149.1600));
        assert_eq!(
            (loiter.param1, loiter.param2, loiter.param3, loiter.param4),
            (1.0, -75.0, 0.0, 1.0)
        );
        assert_eq!((loiter.x, loiter.z, loiter.frame), (-35.3670, 40.0, 3));
        assert_eq!((land.x, land.y, land.z), (-35.3632, 149.1652, 2.0));
        // The jump still goes to the waypoint after the landing.
        assert_eq!(p.mission[6].param1, 5.0);

        // For a VTOL, straight in, above sea level, stopping the camera first.
        let p = landing_plan(
            "vtolLandingPattern",
            json!({ "useLoiterToAlt": false, "altitudesAreRelative": false,
                "stopTakingPhotos": true, "stopVideoPhotos": true,
                "useDoChangeSpeed": true, "finalApproachSpeed": 14.0 }),
        );
        let commands: Vec<u16> = p.mission.iter().map(|i| i.command).collect();
        assert_eq!(
            commands,
            [16, 22, 189, 178, 206, 2001, 2501, 16, 85, 16, 177]
        );
        assert_eq!((p.mission[3].param1, p.mission[3].param2), (0.0, 14.0));
        assert_eq!(p.mission[4].frame, FRAME_MISSION);
        assert_eq!((p.mission[7].frame, p.mission[7].z), (FRAME_GLOBAL, 40.0));
        assert!(p.mission[8].param4.is_nan());
    }

    #[test]
    fn reads_the_first_version_of_a_landing_pattern() {
        let v1 = json!({ "version": 1, "altitudesAreRelative": null, "useLoiterToAlt": null,
            "landingApproachCoordinate": null, "loiterCoordinate": [-35.37, 149.15, 60],
            "loiterAltitudeRelative": false, "landAltitudeRelative": false });
        let p = landing_plan("fwLandingPattern", v1);
        assert_eq!(p.skipped, 0);
        let loiter = &p.mission[3];
        assert_eq!((loiter.command, loiter.frame), (31, FRAME_GLOBAL));
        assert_eq!((loiter.x, loiter.z), (-35.37, 60.0));
    }

    /// Written by Mission Planner's own code.
    #[test]
    fn reads_mission_planner_json() {
        let text = include_str!("../tests/fixtures/mission-planner.mission");
        let p = from_plan_file(text).unwrap();
        let commands: Vec<u16> = p.mission.iter().map(|i| i.command).collect();
        assert_eq!(commands, [16, 22, 16, 178, 203, 16, 177, 20]);
        assert_eq!((p.mission[0].frame, p.mission[0].z), (FRAME_GLOBAL, 584.0));
        assert_eq!((p.mission[2].x, p.mission[2].y), (-35.3625, 149.1655));
        assert_eq!((p.mission[2].param1, p.mission[2].z), (2.5, 30.0));
        assert_eq!(p.mission[4].x, 1.0, "the shutter, not a place");
        assert_eq!((p.mission[6].param1, p.mission[6].param2), (2.0, 3.0));
        assert!(p.mission.iter().all(|i| i.autocontinue));
        assert!(p.fence.polygons.is_empty() && p.rally.is_empty());
        assert!(!p.whole, "says nothing about them");
        // A jump to home stays one: every doJumpId is 0.
        let mut doc: Value = serde_json::from_str(text).unwrap();
        doc["mission"]["items"][5]["params"][0] = json!(0.0);
        let p = from_plan_file(&doc.to_string()).unwrap();
        assert_eq!(p.mission[6].param1, 0.0);
        // Not just any JSON.
        assert!(from_plan_file(r#"{"groundStation":"MissionPlanner"}"#).is_err());
        assert!(from_plan_file(r#"{"mission":{"items":[]}}"#).is_err());
    }

    #[test]
    fn roundtrip() {
        let mut p = from_plan_file(QGC).unwrap();
        assert!(!p.fence.circles[0].home);
        // A circle around home stays one.
        p.fence.circles.push(FenceCircle {
            inclusion: true,
            lat: 47.0,
            lon: 8.0,
            radius: 250.0,
            home: true,
        });
        // Home not known: kept, and no circle at 0, 0 for other apps.
        p.fence.circles.push(FenceCircle {
            inclusion: true,
            lat: 0.0,
            lon: 0.0,
            radius: 90.0,
            home: true,
        });
        let text = to_plan_file(&p.mission, &p.fence, &p.rally, PlanVehicle::default());
        let doc: Value = serde_json::from_str(&text).unwrap();
        assert_eq!(doc["geoFence"]["circles"].as_array().unwrap().len(), 2);
        let back = from_plan_file(&text).unwrap();
        assert_eq!(back.mission.len(), p.mission.len());
        for (a, b) in back.mission.iter().zip(&p.mission) {
            assert_eq!(a.command, b.command);
            assert_eq!(a.frame, b.frame);
            assert!((a.x - b.x).abs() < 1e-9 && (a.z - b.z).abs() < 1e-3);
            assert_eq!(a.param4.is_nan(), b.param4.is_nan());
        }
        assert_eq!(back.mission[6].param1, 2.0, "jump target kept");
        assert_eq!(back.fence, p.fence);
        assert_eq!(back.rally, p.rally);
    }

    #[test]
    fn reads_qgcs_circle_around_home() {
        let circle = |more: &str| {
            let text = format!(
                r#"{{"fileType":"Plan","version":1,"mission":{{"items":[]}},"geoFence":{{"version":2,"polygons":[],
                "circles":[{{"inclusion":true,"circle":{{"center":[47.1,8.1],"radius":250}},{more}}}]}}}}"#
            );
            from_plan_file(&text).unwrap().fence
        };
        let fence = circle(r#""version":2,"homeCentered":true"#);
        assert!(fence.circles[0].home);
        assert!(!circle(r#""version":1"#).circles[0].home);
        // Written the way every QGroundControl opens.
        let text = to_plan_file(&[], &fence, &[], PlanVehicle::default());
        let doc: Value = serde_json::from_str(&text).unwrap();
        assert_eq!(doc["geoFence"]["circles"][0]["version"], 1);
        assert!(doc["geoFence"]["circles"][0].get(QGC_HOME).is_none());
        assert_eq!(from_plan_file(&text).unwrap().fence, fence);
    }

    #[test]
    fn rally_altitudes_keep_their_frame() {
        let home = MissionItem {
            frame: FRAME_GLOBAL,
            ..MissionItem::waypoint(0, 47.0, 8.0, 500.0)
        };
        let at = |alt, frame| RallyPoint {
            lat: 47.1,
            lon: 8.1,
            alt,
            frame,
            ground: None,
        };
        let rally = [at(40.0, None), at(620.0, Some(0)), at(30.0, Some(10))];
        let fence = PlanFence::default();
        let text = to_plan_file(
            std::slice::from_ref(&home),
            &fence,
            &rally,
            PlanVehicle::default(),
        );
        let doc: Value = serde_json::from_str(&text).unwrap();
        // Other apps read every point as above home.
        let z = |i: usize| doc["rallyPoints"]["points"][i][2].as_f64().unwrap();
        assert_eq!((z(0), z(1), z(2)), (40.0, 120.0, 30.0));
        assert_eq!(from_plan_file(&text).unwrap().rally, rally);
        // 30 m over ground at 600 m is 130 m above home.
        let on_ground = RallyPoint {
            ground: Some(600.0),
            ..rally[2]
        };
        assert_eq!(above_home(&on_ground, Some(&home)), 130.0);
        // Home not known: the number stays what it is.
        let text = to_plan_file(&[], &fence, &rally, PlanVehicle::default());
        assert_eq!(from_plan_file(&text).unwrap().rally, rally);
    }

    #[test]
    fn yaw_not_chosen_is_null_and_north_is_kept() {
        // Home, no yaw chosen, north, east.
        let mut plan: Vec<_> = [0.0, 0.0, YAW_NORTH, 90.0]
            .into_iter()
            .map(|param4| MissionItem {
                param4,
                ..MissionItem::waypoint(0, 47.0, 8.0, 20.0)
            })
            .collect();
        plan[0].frame = FRAME_GLOBAL;
        let text = to_plan_file(&plan, &PlanFence::default(), &[], PlanVehicle::default());
        let mut doc: Value = serde_json::from_str(&text).unwrap();
        let yaw = |doc: &Value, i: usize| doc["mission"]["items"][i]["params"][3].clone();
        assert!(yaw(&doc, 0).is_null());
        assert_eq!((yaw(&doc, 1), yaw(&doc, 2)), (json!(360.0), json!(90.0)));

        // A timed loiter has a yaw there on PX4, a way out on ArduPilot.
        plan[1].command = cmd::NAV_LOITER_TIME;
        for (autopilot, want) in [(PX4, Value::Null), (3, json!(0.0))] {
            let vehicle = PlanVehicle {
                autopilot,
                mav_type: 2,
            };
            let text = to_plan_file(&plan, &PlanFence::default(), &[], vehicle);
            assert_eq!(yaw(&serde_json::from_str(&text).unwrap(), 0), want);
        }

        // A 0 is north in another app's plan for PX4 only.
        doc["mission"]["items"][0]["params"][3] = json!(0);
        for (station, firmware, want) in [
            ("MavCraft", 12, 0.0),
            ("QGroundControl", 12, YAW_NORTH),
            ("QGroundControl", 3, 0.0),
        ] {
            doc["groundStation"] = json!(station);
            doc["mission"]["firmwareType"] = json!(firmware);
            let p = from_plan_file(&doc.to_string()).unwrap();
            assert_eq!(p.mission[1].param4, want, "{station} {firmware}");
        }
    }

    #[test]
    fn rejects_other_json() {
        assert!(from_plan_file("{}").is_err());
        assert!(from_plan_file("nope").is_err());
    }
}
