//! Copy a log with its location hidden, for sharing on forums or with
//! support: every position moves by the same offset so the flight's first
//! position lands on a neutral spot (0° N 0° E by default). Shapes, distances,
//! headings, speeds, altitudes and times stay as they were, so the log is
//! still good for tuning and troubleshooting.
//!
//! `.tlog`: positions in every MAVLink message that carries one are moved
//! (vehicle, home, origin, mission items and commands, fences, rally points,
//! ADS-B and AIS traffic, camera, terrain, Remote ID operator). Frames this
//! dialect can't decode are dropped, since they might hold a position, and
//! so are RTK corrections (they carry the base station's position). The
//! frames are written unsigned.
//!
//! `.bin` (DataFlash): every latitude/longitude column pair is moved, found
//! by name from the log's own FMT messages and by the units its FMTU messages
//! give the columns. So are the positions of logged commands (MAVC) and of
//! guided targets (GUIP), which have plain X/Y columns. Raw GNSS messages
//! (GRAW, GRXH, GRXS: pseudoranges give the position away) are dropped.

use std::collections::HashMap;
use std::path::{Path, PathBuf};

use mavlink::dialects::ardupilotmega::*;
use mavlink::{MavHeader, MavlinkVersion};
use num_traits::FromPrimitive;
use serde::Serialize;

use super::tlog::{encode, Tlog};
use crate::Error;

const R: f64 = 6_371_000.0;
const E7: f64 = 1e7;

/// Moves positions by a fixed north/east offset in metres, measured from
/// `from` and applied at `to` (degrees). Keeps the local shape and size.
#[derive(Debug, Clone, Copy)]
pub struct Shift {
    from: (f64, f64),
    to: (f64, f64),
}

impl Shift {
    pub fn new(from: (f64, f64), to: (f64, f64)) -> Self {
        Self { from, to }
    }

    /// Degrees in, degrees out.
    pub fn deg(&self, lat: f64, lon: f64) -> (f64, f64) {
        let dn = (lat - self.from.0).to_radians() * R;
        let mut dlon = lon - self.from.1;
        if dlon > 180.0 {
            dlon -= 360.0;
        } else if dlon < -180.0 {
            dlon += 360.0;
        }
        let de = dlon.to_radians() * R * self.from.0.to_radians().cos();
        let lat2 = (self.to.0 + (dn / R).to_degrees()).clamp(-89.9, 89.9);
        let c = lat2.to_radians().cos().max(1e-6);
        let mut lon2 = self.to.1 + (de / (R * c)).to_degrees();
        if lon2 > 180.0 {
            lon2 -= 360.0;
        } else if lon2 < -180.0 {
            lon2 += 360.0;
        }
        (lat2, lon2)
    }

    /// Degrees × 1e7, as MAVLink and DataFlash keep them. 0,0 (no position)
    /// and out-of-range values (INT32_MAX for unknown) stay as they are.
    pub fn e7(&self, lat: i32, lon: i32) -> (i32, i32) {
        if (lat == 0 && lon == 0) || !valid_e7(lat, lon) {
            return (lat, lon);
        }
        let (a, b) = self.deg(lat as f64 / E7, lon as f64 / E7);
        ((a * E7).round() as i32, (b * E7).round() as i32)
    }

    pub fn f32(&self, lat: f32, lon: f32) -> (f32, f32) {
        if (lat == 0.0 && lon == 0.0)
            || !lat.is_finite()
            || !lon.is_finite()
            || lat.abs() > 90.0
            || lon.abs() > 180.0
        {
            return (lat, lon);
        }
        let (a, b) = self.deg(lat as f64, lon as f64);
        (a as f32, b as f32)
    }

    pub fn f64(&self, lat: f64, lon: f64) -> (f64, f64) {
        if (lat == 0.0 && lon == 0.0)
            || !lat.is_finite()
            || !lon.is_finite()
            || lat.abs() > 90.0
            || lon.abs() > 180.0
        {
            return (lat, lon);
        }
        self.deg(lat, lon)
    }

    /// Whether a point (degrees) is near where the log starts ([`NEAR_DEG`]).
    fn near(&self, lat: f64, lon: f64) -> bool {
        let dlon = (lon - self.from.1).abs();
        (lat - self.from.0).abs() <= NEAR_DEG && dlon.min(360.0 - dlon) <= NEAR_DEG
    }

    fn near_e7(&self, lat: i32, lon: i32) -> bool {
        self.near(lat as f64 / E7, lon as f64 / E7)
    }
}

fn valid_e7(lat: i32, lon: i32) -> bool {
    (-900_000_000..=900_000_000).contains(&lat) && (-1_800_000_000..=1_800_000_000).contains(&lon)
}

/// What a copy did.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct AnonReport {
    pub path: String,
    /// Positions moved.
    pub moved: u64,
    /// Messages left out (undecodable frames, RTK corrections, raw GNSS, the
    /// signing key).
    pub dropped: u64,
}

/// Where the first position goes: open sea off West Africa, plainly not a
/// real flying field. Not 0,0 itself, which logs and ground stations read as
/// "no position" and would drop the start of the track.
pub const NEUTRAL: (f64, f64) = (1.0, 1.0);

/// `<dir>/<stem>_anon.<ext>` next to `src`.
pub fn out_path(src: &Path) -> PathBuf {
    let stem = src
        .file_stem()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_default();
    let ext = src
        .extension()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_default();
    src.with_file_name(format!("{stem}_anon.{ext}"))
}

/// Write an anonymised copy of a .tlog or .bin next to it.
pub fn anonymize(src: &Path) -> Result<AnonReport, Error> {
    let ext = src
        .extension()
        .map(|e| e.to_string_lossy().to_ascii_lowercase())
        .unwrap_or_default();
    let dst = out_path(src);
    let data = std::fs::read(src).map_err(|e| Error::Io(format!("{}: {e}", src.display())))?;
    let (bytes, mut report) = match ext.as_str() {
        "tlog" => tlog_bytes(data)?,
        "bin" => bin_bytes(&data)?,
        _ => return Err(Error::BadFile("only .tlog and .bin logs".into())),
    };
    std::fs::write(&dst, bytes).map_err(|e| Error::Io(format!("{}: {e}", dst.display())))?;
    report.path = dst.to_string_lossy().into_owned();
    Ok(report)
}

// ------------------------------------------------------------------ tlog

/// Commands whose x/y (or param5/6) are a position.
fn positional(cmd: MavCmd) -> bool {
    use MavCmd::*;
    matches!(
        cmd,
        MAV_CMD_NAV_WAYPOINT
            | MAV_CMD_NAV_LOITER_UNLIM
            | MAV_CMD_NAV_LOITER_TURNS
            | MAV_CMD_NAV_LOITER_TIME
            | MAV_CMD_NAV_LAND
            | MAV_CMD_NAV_TAKEOFF
            | MAV_CMD_NAV_LOITER_TO_ALT
            | MAV_CMD_NAV_SPLINE_WAYPOINT
            | MAV_CMD_NAV_VTOL_TAKEOFF
            | MAV_CMD_NAV_VTOL_LAND
            | MAV_CMD_NAV_PAYLOAD_PLACE
            | MAV_CMD_NAV_ROI
            | MAV_CMD_NAV_FENCE_RETURN_POINT
            | MAV_CMD_NAV_FENCE_POLYGON_VERTEX_INCLUSION
            | MAV_CMD_NAV_FENCE_POLYGON_VERTEX_EXCLUSION
            | MAV_CMD_NAV_FENCE_CIRCLE_INCLUSION
            | MAV_CMD_NAV_FENCE_CIRCLE_EXCLUSION
            | MAV_CMD_NAV_RALLY_POINT
            | MAV_CMD_DO_SET_HOME
            | MAV_CMD_DO_SET_ROI
            | MAV_CMD_DO_SET_ROI_LOCATION
            | MAV_CMD_DO_REPOSITION
            | MAV_CMD_DO_ORBIT
            | MAV_CMD_DO_LAND_START
            | MAV_CMD_DO_RETURN_PATH_START
            | MAV_CMD_DO_FIGURE_EIGHT
            | MAV_CMD_NAV_ARC_WAYPOINT
            | MAV_CMD_CONDITION_GATE
    )
}

fn global_frame(f: MavFrame) -> bool {
    use MavFrame::*;
    matches!(
        f,
        MAV_FRAME_GLOBAL
            | MAV_FRAME_GLOBAL_RELATIVE_ALT
            | MAV_FRAME_GLOBAL_INT
            | MAV_FRAME_GLOBAL_RELATIVE_ALT_INT
            | MAV_FRAME_GLOBAL_TERRAIN_ALT
            | MAV_FRAME_GLOBAL_TERRAIN_ALT_INT
    )
}

/// A command known to have a position in x/y, in a frame where that is a
/// latitude and longitude.
fn at_place(cmd: MavCmd, frame: MavFrame) -> bool {
    positional(cmd) && global_frame(frame)
}

/// What to do with one message.
enum Act {
    /// No position in it: keep the frame as it is.
    Keep,
    /// Positions moved: write the message again.
    Moved(u64),
    /// Leave it out.
    Drop,
}

/// The first position in a message, in degrees, to measure the shift from.
fn first_position(m: &MavMessage) -> Option<(f64, f64)> {
    let p = |lat: i32, lon: i32| {
        ((lat != 0 || lon != 0) && valid_e7(lat, lon)).then_some((lat as f64 / E7, lon as f64 / E7))
    };
    match m {
        MavMessage::GLOBAL_POSITION_INT(d) => p(d.lat, d.lon),
        MavMessage::GPS_RAW_INT(d) if d.fix_type as u8 >= 2 => p(d.lat, d.lon),
        MavMessage::HOME_POSITION(d) => p(d.latitude, d.longitude),
        _ => None,
    }
}

/// A parameter holding a latitude or longitude (AHRS_ORIGIN_LAT, the
/// legacy ORIGIN_LON, SIM_OPOS_LNG, PX4's SIH_LOC_LAT0...): its value is the
/// site itself.
pub fn coord_param(name: &str) -> bool {
    let n = name.trim_end_matches('\0').trim().to_ascii_uppercase();
    let n = n.trim_end_matches(|c: char| c.is_ascii_digit());
    ["_LAT", "_LON", "_LNG"].iter().any(|s| n.ends_with(s))
        || n.contains("LATITUDE")
        || n.contains("LONGITUDE")
}

/// Text that spells out coordinates, like ArduPilot's "Origin ... 59.1234567
/// 10.7654321": two or more numbers with five or more decimals.
pub fn has_coords(text: &str) -> bool {
    let b = text.as_bytes();
    let mut found = 0;
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'.' && i > 0 && b[i - 1].is_ascii_digit() {
            let digits = b[i + 1..].iter().take_while(|c| c.is_ascii_digit()).count();
            if digits >= 5 {
                found += 1;
                if found >= 2 {
                    return true;
                }
            }
            i += 1 + digits;
        } else {
            i += 1;
        }
    }
    false
}

/// Move every position in `m`.
fn shift_message(m: &mut MavMessage, s: &Shift) -> Act {
    let mut n = 0u64;
    macro_rules! e7 {
        ($a:expr, $b:expr) => {{
            let (x, y) = s.e7($a, $b);
            if (x, y) != ($a, $b) {
                n += 1;
            }
            $a = x;
            $b = y;
        }};
    }
    macro_rules! fl {
        ($a:expr, $b:expr) => {{
            let (x, y) = s.f32($a, $b);
            if (x, y) != ($a, $b) {
                n += 1;
            }
            $a = x;
            $b = y;
        }};
    }
    use MavMessage as M;
    match m {
        // RTK corrections, and opaque transfers that can carry a whole
        // onboard log (log download, MAVFTP, serial passthrough).
        M::GPS_RTCM_DATA(_)
        | M::GPS_INJECT_DATA(_)
        | M::LOG_DATA(_)
        | M::FILE_TRANSFER_PROTOCOL(_)
        | M::ENCAPSULATED_DATA(_)
        | M::SERIAL_CONTROL(_) => return Act::Drop,
        // The signing key: our older logs can have it, and so can those of
        // other ground stations.
        M::SETUP_SIGNING(_) => return Act::Drop,
        M::STATUSTEXT(d) if has_coords(d.text.to_str().unwrap_or("")) => return Act::Drop,
        M::PARAM_EXT_VALUE(d) if coord_param(d.param_id.to_str().unwrap_or("")) => {
            return Act::Drop
        }
        M::PARAM_EXT_SET(d) if coord_param(d.param_id.to_str().unwrap_or("")) => return Act::Drop,
        // A saved origin is the site: clear it (0 = not set).
        M::PARAM_VALUE(d) if coord_param(d.param_id.to_str().unwrap_or("")) => {
            if d.param_value != 0.0 {
                d.param_value = 0.0;
                n += 1;
            }
        }
        M::PARAM_SET(d) if coord_param(d.param_id.to_str().unwrap_or("")) => {
            if d.param_value != 0.0 {
                d.param_value = 0.0;
                n += 1;
            }
        }
        M::ADSB_VEHICLE(d) => e7!(d.lat, d.lon),
        M::AHRS2(d) => e7!(d.lat, d.lng),
        M::AHRS3(d) => e7!(d.lat, d.lng),
        M::AIS_VESSEL(d) => e7!(d.lat, d.lon),
        M::CAMERA_FEEDBACK(d) => e7!(d.lat, d.lng),
        M::CAMERA_FOV_STATUS(d) => {
            e7!(d.lat_camera, d.lon_camera);
            e7!(d.lat_image, d.lon_image);
        }
        M::CAMERA_IMAGE_CAPTURED(d) => e7!(d.lat, d.lon),
        M::CAMERA_TRACKING_GEO_STATUS(d) => e7!(d.lat, d.lon),
        M::DEEPSTALL(d) => {
            e7!(d.landing_lat, d.landing_lon);
            e7!(d.path_lat, d.path_lon);
            e7!(d.arc_entry_lat, d.arc_entry_lon);
        }
        M::FENCE_POINT(d) => fl!(d.lat, d.lng),
        M::FOLLOW_TARGET(d) => e7!(d.lat, d.lon),
        M::GLOBAL_POSITION_INT(d) => e7!(d.lat, d.lon),
        M::GLOBAL_POSITION_INT_COV(d) => e7!(d.lat, d.lon),
        M::GLOBAL_POSITION_SENSOR(d) => e7!(d.lat, d.lon),
        M::GPS2_RAW(d) => e7!(d.lat, d.lon),
        M::GPS_GLOBAL_ORIGIN(d) => e7!(d.latitude, d.longitude),
        M::GPS_INPUT(d) => e7!(d.lat, d.lon),
        M::GPS_RAW_INT(d) => e7!(d.lat, d.lon),
        M::HIGH_LATENCY(d) => e7!(d.latitude, d.longitude),
        M::HIGH_LATENCY2(d) => e7!(d.latitude, d.longitude),
        M::HIL_GPS(d) => e7!(d.lat, d.lon),
        M::HIL_STATE(d) => e7!(d.lat, d.lon),
        M::HIL_STATE_QUATERNION(d) => e7!(d.lat, d.lon),
        M::HOME_POSITION(d) => e7!(d.latitude, d.longitude),
        M::OPEN_DRONE_ID_LOCATION(d) => e7!(d.latitude, d.longitude),
        M::OPEN_DRONE_ID_SYSTEM(d) => e7!(d.operator_latitude, d.operator_longitude),
        M::OPEN_DRONE_ID_SYSTEM_UPDATE(d) => e7!(d.operator_latitude, d.operator_longitude),
        M::POSITION_TARGET_GLOBAL_INT(d) => e7!(d.lat_int, d.lon_int),
        M::RALLY_POINT(d) => e7!(d.lat, d.lng),
        M::SET_GPS_GLOBAL_ORIGIN(d) => e7!(d.latitude, d.longitude),
        M::SET_HOME_POSITION(d) => e7!(d.latitude, d.longitude),
        M::SET_POSITION_TARGET_GLOBAL_INT(d) => e7!(d.lat_int, d.lon_int),
        M::SIMSTATE(d) => e7!(d.lat, d.lng),
        M::SIM_STATE(d) => {
            fl!(d.lat, d.lon);
            e7!(d.lat_int, d.lon_int);
        }
        M::TERRAIN_CHECK(d) => e7!(d.lat, d.lon),
        M::TERRAIN_DATA(d) => e7!(d.lat, d.lon),
        M::TERRAIN_REPORT(d) => e7!(d.lat, d.lon),
        M::TERRAIN_REQUEST(d) => e7!(d.lat, d.lon),
        M::UAVIONIX_ADSB_OUT_DYNAMIC(d) => e7!(d.gpsLat, d.gpsLon),
        M::UTM_GLOBAL_POSITION(d) => {
            e7!(d.lat, d.lon);
            e7!(d.next_lat, d.next_lon);
        }
        M::WATER_DEPTH(d) => e7!(d.lat, d.lng),
        // PX4's circle, twice a second or more. Its frame says whether x/y are
        // a position.
        M::ORBIT_EXECUTION_STATUS(d) if global_frame(d.frame) => e7!(d.x, d.y),
        // Commands: those known to take a position, and any whose x/y are at
        // the site, whatever the command and the frame.
        M::MISSION_ITEM_INT(d) if at_place(d.command, d.frame) || s.near_e7(d.x, d.y) => {
            e7!(d.x, d.y)
        }
        M::MISSION_ITEM(d) if at_place(d.command, d.frame) || s.near(d.x as f64, d.y as f64) => {
            fl!(d.x, d.y)
        }
        M::COMMAND_INT(d) if at_place(d.command, d.frame) || s.near_e7(d.x, d.y) => {
            e7!(d.x, d.y)
        }
        M::COMMAND_LONG(d) if positional(d.command) || s.near(d.param5 as f64, d.param6 as f64) => {
            fl!(d.param5, d.param6)
        }
        _ => return Act::Keep,
    }
    if n > 0 {
        Act::Moved(n)
    } else {
        Act::Keep
    }
}

pub(crate) fn tlog_bytes(data: Vec<u8>) -> Result<(Vec<u8>, AnonReport), Error> {
    let log = Tlog::from_bytes(data);
    if log.frames.is_empty() {
        return Err(Error::BadFile("no MAVLink frames".into()));
    }
    let from = log
        .frames
        .iter()
        .find_map(|f| log.decode(f).and_then(|(_, m)| first_position(&m)));
    let Some(from) = from else {
        return Err(Error::BadFile("no position in the log".into()));
    };
    let shift = Shift::new(from, NEUTRAL);
    let mut out = Vec::with_capacity(log.frames.len() * 40);
    let mut report = AnonReport::default();
    for f in &log.frames {
        let Some((h, mut m)) = log.decode(f) else {
            report.dropped += 1;
            continue;
        };
        let bytes = match shift_message(&mut m, &shift) {
            Act::Drop => {
                report.dropped += 1;
                continue;
            }
            Act::Keep => unsigned(log.raw(f), h, &m),
            Act::Moved(n) => {
                report.moved += n;
                reencode(log.raw(f), h, &m)
            }
        };
        out.extend_from_slice(&f.t_us.to_be_bytes());
        out.extend_from_slice(&bytes);
    }
    Ok((out, report))
}

/// The frame again in its own MAVLink version.
fn reencode(raw: &[u8], h: MavHeader, m: &MavMessage) -> Vec<u8> {
    if raw[0] == 0xFE {
        let mut buf = Vec::with_capacity(64);
        let _ = mavlink::write_versioned_msg(&mut buf, MavlinkVersion::V1, h, m);
        buf
    } else {
        encode(h, m)
    }
}

/// A frame without a position: as it was, except that a signature (which
/// could identify the link's key) is left off.
fn unsigned(raw: &[u8], h: MavHeader, m: &MavMessage) -> Vec<u8> {
    if raw[0] == 0xFD && raw[2] & 1 == 1 {
        encode(h, m)
    } else {
        raw.to_vec()
    }
}

// ------------------------------------------------------------- DataFlash

const HEAD: [u8; 2] = [0xA3, 0x95];
const FMT_TYPE: u8 = 128;
/// Raw GNSS observations: enough to compute where the receiver was.
const DROP_BIN: [&str; 3] = ["GRAW", "GRXH", "GRXS"];

fn size_of(c: u8) -> Option<usize> {
    Some(match c {
        b'b' | b'B' | b'M' => 1,
        b'h' | b'H' | b'c' | b'C' | b'g' => 2,
        b'i' | b'I' | b'e' | b'E' | b'L' | b'f' | b'n' => 4,
        b'd' | b'q' | b'Q' => 8,
        b'N' => 16,
        b'Z' | b'a' => 64,
        _ => return None,
    })
}

/// PARM's Name column (offset, length) and its value columns (offset, type).
type ParamCols = (usize, usize, Vec<(usize, u8)>);

/// How a column pair holds a position.
#[derive(Debug, Clone, Copy, PartialEq)]
enum PairKind {
    /// Latitude and longitude columns, by their names or their units.
    Named,
    /// MAVC's X and Y: a position for some commands. Holds the offsets of
    /// the Cmd and Fr (frame) columns.
    Command(usize, Option<usize>),
    /// GUIP's pX and pY. ArduPilot logs a guided target that came as a
    /// location as lat/lng × 1e7 in these floats, and every other target as
    /// centimetres from the EKF origin, with nothing to tell the two apart.
    Target,
}

/// A position column pair: (offset, type) of the latitude and of the
/// longitude, offsets within the whole message, header included.
#[derive(Debug, Clone, Copy)]
struct Pair {
    lat: (usize, u8),
    lon: (usize, u8),
    kind: PairKind,
}

/// A guided target or a command's X/Y this close (degrees, each way) to
/// where the log starts is a position. Centimetre offsets and plain numbers
/// only get there within two degrees of 0° N 0° E, which is open sea.
const NEAR_DEG: f64 = 2.0;

/// How a column holds its latitude or longitude.
#[derive(Debug, Clone, Copy, PartialEq)]
enum Scale {
    /// As its type says: degrees × 1e7 in integers, degrees in floats.
    Typed,
    /// Degrees × 1e7 in a float.
    FloatE7,
    /// Whole degrees in an integer.
    Whole,
}

/// The column types a latitude or longitude is logged in.
fn pos_type(t: u8) -> bool {
    matches!(t, b'L' | b'i' | b'I' | b'f' | b'd')
}

/// One message type: its length and its position column pairs.
#[derive(Debug, Clone, Default)]
struct BinType {
    len: usize,
    drop: bool,
    pairs: Vec<Pair>,
    /// (offset, type) of every column, to pair them by unit later.
    cols: Vec<(usize, u8)>,
    /// FMTU: the offsets of its FmtType and UnitIds columns.
    units: Option<(usize, usize)>,
    /// PARM: where its Name is, and its value columns (Value, Default), so
    /// a saved origin can be cleared.
    param: Option<ParamCols>,
    /// MSG and other text: (offset, length) of a text column.
    texts: Vec<(usize, usize)>,
}

fn text(p: &[u8]) -> String {
    let end = p.iter().position(|b| *b == 0).unwrap_or(p.len());
    String::from_utf8_lossy(&p[..end]).trim().to_string()
}

/// Parse an FMT message body (after the 3-byte header).
fn parse_fmt(p: &[u8]) -> Option<(u8, BinType)> {
    if p.len() < 86 {
        return None;
    }
    let typ = p[0];
    let len = p[1] as usize;
    let name = text(&p[2..6]);
    let format = text(&p[6..22]).into_bytes();
    let columns: Vec<String> = text(&p[22..86])
        .split(',')
        .map(|s| s.trim().to_string())
        .collect();
    if len < 3 || columns.len() != format.len() {
        return Some((
            typ,
            BinType {
                len,
                ..Default::default()
            },
        ));
    }
    let mut offsets = Vec::with_capacity(format.len());
    let mut o = 3;
    for &c in &format {
        offsets.push(o);
        o += size_of(c)?;
    }
    // By name, in any case: Lat/Lng, HLat/HLon, AIS's lon/lat.
    let lower: Vec<String> = columns.iter().map(|c| c.to_ascii_lowercase()).collect();
    let mut pairs = Vec::new();
    for (i, c) in lower.iter().enumerate() {
        if !c.contains("lat") {
            continue;
        }
        let other = [c.replace("lat", "lng"), c.replace("lat", "lon")];
        if let Some(j) = lower.iter().position(|x| other.contains(x)) {
            if pos_type(format[i]) && pos_type(format[j]) {
                pairs.push(Pair {
                    lat: (offsets[i], format[i]),
                    lon: (offsets[j], format[j]),
                    kind: PairKind::Named,
                });
            }
        }
    }
    let col = |n: &str| columns.iter().position(|c| c == n);
    let xy = |x: &str, y: &str, types: &[u8], kind: PairKind| {
        let (i, j) = (col(x)?, col(y)?);
        (types.contains(&format[i]) && types.contains(&format[j])).then_some(Pair {
            lat: (offsets[i], format[i]),
            lon: (offsets[j], format[j]),
            kind,
        })
    };
    match name.as_str() {
        "MAVC" => {
            let cmd = col("Cmd").filter(|&i| format[i] == b'H');
            let frame = col("Fr").filter(|&i| format[i] == b'B').map(|i| offsets[i]);
            pairs.extend(
                cmd.and_then(|i| xy("X", "Y", b"iL", PairKind::Command(offsets[i], frame))),
            );
        }
        "GUIP" => pairs.extend(xy("pX", "pY", b"f", PairKind::Target)),
        _ => {}
    }
    let units = (name == "FMTU")
        .then(|| {
            let (t, u) = (col("FmtType")?, col("UnitIds")?);
            (format[t] == b'B' && format[u] == b'N').then_some((offsets[t], offsets[u]))
        })
        .flatten();
    let param = (name == "PARM")
        .then(|| {
            let ni = col("Name")?;
            let size = size_of(format[ni])?;
            let vals = ["Value", "Default"]
                .iter()
                .filter_map(|v| col(v))
                .filter(|&j| matches!(format[j], b'f' | b'd'))
                .map(|j| (offsets[j], format[j]))
                .collect();
            Some((offsets[ni], size, vals))
        })
        .flatten();
    let texts = format
        .iter()
        .enumerate()
        .filter(|(_, c)| matches!(c, b'Z' | b'N'))
        .filter_map(|(i, c)| Some((offsets[i], size_of(*c)?)))
        .collect();
    Some((
        typ,
        BinType {
            len,
            drop: DROP_BIN.contains(&name.as_str()),
            pairs,
            cols: offsets.into_iter().zip(format).collect(),
            units,
            param,
            texts,
        },
    ))
}

/// Pair the columns an FMTU message marks as latitude (unit `D`) and
/// longitude (`U`), for the pairs their names didn't give away (OABR's
/// DLt/DLg and OLt/OLg).
fn unit_pairs(t: &mut BinType, units: &[u8]) {
    let of = |unit: u8| -> Vec<(usize, u8)> {
        units
            .iter()
            .zip(&t.cols)
            .filter(|(u, c)| **u == unit && pos_type(c.1))
            .map(|(_, c)| *c)
            .collect()
    };
    for (lat, lon) in of(b'D').into_iter().zip(of(b'U')) {
        let known = |p: &Pair| {
            [p.lat.0, p.lon.0]
                .iter()
                .any(|o| *o == lat.0 || *o == lon.0)
        };
        if !t.pairs.iter().any(known) {
            t.pairs.push(Pair {
                lat,
                lon,
                kind: PairKind::Named,
            });
        }
    }
}

/// A column's value in degrees.
fn read_pos(b: &[u8], (o, t): (usize, u8), scale: Scale) -> Option<f64> {
    let s = b.get(o..o + size_of(t)?)?;
    Some(match (t, scale) {
        (b'L' | b'i' | b'I', Scale::Whole) => i32::from_le_bytes(s.try_into().ok()?) as f64,
        (b'L' | b'i' | b'I', _) => i32::from_le_bytes(s.try_into().ok()?) as f64 / E7,
        (b'f', Scale::FloatE7) => f32::from_le_bytes(s.try_into().ok()?) as f64 / E7,
        (b'f', _) => f32::from_le_bytes(s.try_into().ok()?) as f64,
        (b'd', _) => f64::from_le_bytes(s.try_into().ok()?),
        _ => return None,
    })
}

fn write_pos(b: &mut [u8], (o, t): (usize, u8), scale: Scale, v: f64) {
    let Some(s) = size_of(t).and_then(|n| b.get_mut(o..o + n)) else {
        return;
    };
    match (t, scale) {
        (b'L' | b'i' | b'I', Scale::Whole) => s.copy_from_slice(&(v as i32).to_le_bytes()),
        (b'L' | b'i' | b'I', _) => s.copy_from_slice(&((v * E7).round() as i32).to_le_bytes()),
        (b'f', Scale::FloatE7) => s.copy_from_slice(&((v * E7) as f32).to_le_bytes()),
        (b'f', _) => s.copy_from_slice(&(v as f32).to_le_bytes()),
        (b'd', _) => s.copy_from_slice(&v.to_le_bytes()),
        _ => {}
    }
}

/// How the pair holds a position in this message, if it holds one. `shift.from`
/// is where the log starts.
fn scale_of(p: &Pair, m: &[u8], shift: &Shift) -> Option<Scale> {
    let near = |scale: Scale| {
        let (Some(a), Some(b)) = (read_pos(m, p.lat, scale), read_pos(m, p.lon, scale)) else {
            return false;
        };
        shift.near(a, b)
    };
    match p.kind {
        PairKind::Named => Some(Scale::Typed),
        PairKind::Target => near(Scale::FloatE7).then_some(Scale::FloatE7),
        PairKind::Command(cmd, frame) => {
            // At the site: a position, whatever the command.
            if near(Scale::Typed) {
                return Some(Scale::Typed);
            }
            let cmd = m.get(cmd..cmd + 2)?;
            if !MavCmd::from_u16(u16::from_le_bytes([cmd[0], cmd[1]])).is_some_and(positional) {
                return None;
            }
            // A target far from the flight. Only in a global frame, and not
            // the small numbers of whole degrees or of a command without a
            // position: moved as degrees × 1e7, those would point back at
            // the site.
            let global = frame
                .and_then(|o| m.get(o))
                .and_then(|f| MavFrame::from_u8(*f))
                .is_some_and(global_frame);
            let raw = |c| read_pos(m, c, Scale::Whole).unwrap_or(0.0).abs();
            if global && (raw(p.lat) > 1000.0 || raw(p.lon) > 1000.0) {
                return Some(Scale::Typed);
            }
            // ArduPilot logs a COMMAND_LONG it doesn't take a location from
            // (takeoff, land) with its latitude and longitude cut to whole
            // degrees.
            near(Scale::Whole).then_some(Scale::Whole)
        }
    }
}

/// Walk the messages of a DataFlash log: (offset, type, length).
fn bin_walk(
    data: &[u8],
    mut f: impl FnMut(usize, u8, usize, &mut HashMap<u8, BinType>) -> bool,
) -> HashMap<u8, BinType> {
    let mut types: HashMap<u8, BinType> = HashMap::new();
    let mut i = 0;
    while i + 3 <= data.len() {
        if data[i..i + 2] != HEAD {
            i += 1;
            continue;
        }
        let typ = data[i + 2];
        let len = if typ == FMT_TYPE {
            89
        } else {
            match types.get(&typ) {
                Some(t) => t.len,
                None => {
                    i += 1;
                    continue;
                }
            }
        };
        if len < 3 || i + len > data.len() {
            break;
        }
        if typ == FMT_TYPE {
            if let Some((t, bt)) = parse_fmt(&data[i + 3..i + len]) {
                types.insert(t, bt);
            }
        } else if let Some((to, uo)) = types.get(&typ).and_then(|t| t.units) {
            let m = &data[i..i + len];
            if let (Some(of), Some(units)) = (m.get(to), m.get(uo..uo + 16)) {
                if let Some(t) = types.get_mut(of) {
                    unit_pairs(t, units);
                }
            }
        }
        if !f(i, typ, len, &mut types) {
            break;
        }
        i += len;
    }
    types
}

pub(crate) fn bin_bytes(data: &[u8]) -> Result<(Vec<u8>, AnonReport), Error> {
    if data.len() < 3 || data[..2] != HEAD || data[2] != FMT_TYPE {
        return Err(Error::BadFile("not a DataFlash log".into()));
    }
    // The first position of any message type, to measure from.
    let mut from = None;
    bin_walk(data, |i, typ, len, types| {
        if let Some(t) = types.get(&typ) {
            for p in t.pairs.iter().filter(|p| p.kind == PairKind::Named) {
                let m = &data[i..i + len];
                let typed = Scale::Typed;
                if let (Some(a), Some(b)) = (read_pos(m, p.lat, typed), read_pos(m, p.lon, typed)) {
                    if (a != 0.0 || b != 0.0) && a.abs() <= 90.0 && b.abs() <= 180.0 {
                        from = Some((a, b));
                        return false;
                    }
                }
            }
        }
        true
    });
    let Some(from) = from else {
        return Err(Error::BadFile("no position in the log".into()));
    };
    let shift = Shift::new(from, NEUTRAL);
    let mut out = Vec::with_capacity(data.len());
    let mut report = AnonReport::default();
    bin_walk(data, |i, typ, len, types| {
        let mut m = data[i..i + len].to_vec();
        if let Some(t) = types.get(&typ) {
            if t.drop
                || typ != FMT_TYPE
                    && t.texts
                        .iter()
                        .any(|&(o, n)| m.get(o..o + n).is_some_and(|b| has_coords(&text(b))))
            {
                report.dropped += 1;
                return true;
            }
            if let Some((no, nn, vals)) = &t.param {
                if m.get(*no..no + nn).is_some_and(|b| coord_param(&text(b))) {
                    for &(o, ty) in vals {
                        let zero: &[u8] = if ty == b'f' { &[0; 4] } else { &[0; 8] };
                        if let Some(s) = m.get_mut(o..o + zero.len()) {
                            if s != zero {
                                s.copy_from_slice(zero);
                                report.moved += 1;
                            }
                        }
                    }
                }
            }
            for p in &t.pairs {
                let Some(scale) = scale_of(p, &m, &shift) else {
                    continue;
                };
                if let (Some(a), Some(b)) = (read_pos(&m, p.lat, scale), read_pos(&m, p.lon, scale))
                {
                    let (x, y) = shift.f64(a, b);
                    if (x, y) != (a, b) {
                        write_pos(&mut m, p.lat, scale, x);
                        write_pos(&mut m, p.lon, scale, y);
                        report.moved += 1;
                    }
                }
            }
        }
        out.extend_from_slice(&m);
        true
    });
    Ok((out, report))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shift_keeps_distances_and_bearing() {
        let s = Shift::new((59.9, 10.7), NEUTRAL);
        assert_eq!(s.deg(59.9, 10.7), NEUTRAL);
        // 100 m north and 100 m east of the start.
        let dn = 100.0 / R;
        let de = 100.0 / (R * 59.9f64.to_radians().cos());
        let (a, b) = s.deg(59.9 + dn.to_degrees(), 10.7 + de.to_degrees());
        assert!((((a - 1.0).to_radians() * R) - 100.0).abs() < 0.01);
        let east = (b - 1.0).to_radians() * R * a.to_radians().cos();
        assert!((east - 100.0).abs() < 0.01, "{east}");
        // No position and unknown stay as they are.
        assert_eq!(s.e7(0, 0), (0, 0));
        assert_eq!(s.e7(i32::MAX, i32::MAX), (i32::MAX, i32::MAX));
    }

    fn frame(t: u64, sys: u8, m: &MavMessage) -> Vec<u8> {
        let mut v = t.to_be_bytes().to_vec();
        v.extend(encode(
            MavHeader {
                system_id: sys as _,
                component_id: 1,
                sequence: 0,
            },
            m,
        ));
        v
    }

    #[test]
    fn tlog_positions_move_and_corrections_go() {
        let t0 = 1_796_990_400_000_000u64;
        let mut data = Vec::new();
        let pos = |lat: i32, lon: i32| {
            MavMessage::GLOBAL_POSITION_INT(GLOBAL_POSITION_INT_DATA {
                lat,
                lon,
                alt: 120_000,
                ..Default::default()
            })
        };
        data.extend(frame(t0, 1, &pos(599_000_000, 107_000_000)));
        data.extend(frame(t0 + 1000, 1, &pos(599_010_000, 107_000_000)));
        data.extend(frame(
            t0 + 2000,
            1,
            &MavMessage::MISSION_ITEM_INT(MISSION_ITEM_INT_DATA {
                x: 599_020_000,
                y: 107_010_000,
                frame: MavFrame::MAV_FRAME_GLOBAL_RELATIVE_ALT_INT,
                command: MavCmd::MAV_CMD_NAV_WAYPOINT,
                ..Default::default()
            }),
        ));
        data.extend(frame(
            t0 + 3000,
            1,
            &MavMessage::GPS_RTCM_DATA(GPS_RTCM_DATA_DATA {
                len: 3,
                ..Default::default()
            }),
        ));
        data.extend(frame(
            t0 + 4000,
            1,
            &MavMessage::HEARTBEAT(HEARTBEAT_DATA::default()),
        ));
        // A saved origin, the same in text, and a log download: all say where.
        data.extend(frame(
            t0 + 5000,
            1,
            &MavMessage::PARAM_VALUE(PARAM_VALUE_DATA {
                param_id: "AHRS_ORIGIN_LAT".into(),
                param_value: 59.9,
                ..Default::default()
            }),
        ));
        data.extend(frame(
            t0 + 6000,
            1,
            &MavMessage::STATUSTEXT(STATUSTEXT_DATA {
                text: "Origin 59.9000000 10.7000000 120.00".into(),
                ..Default::default()
            }),
        ));
        data.extend(frame(
            t0 + 7000,
            1,
            &MavMessage::LOG_DATA(LOG_DATA_DATA::default()),
        ));
        // The signing key, which is nobody else's business either.
        data.extend(frame(
            t0 + 7500,
            1,
            &MavMessage::SETUP_SIGNING(SETUP_SIGNING_DATA {
                secret_key: [0xAB; 32],
                ..Default::default()
            }),
        ));
        data.extend(frame(
            t0 + 8000,
            1,
            &MavMessage::STATUSTEXT(STATUSTEXT_DATA {
                text: "EKF3 IMU0 is using GPS".into(),
                ..Default::default()
            }),
        ));
        let (out, report) = tlog_bytes(data).unwrap();
        assert_eq!(report.moved, 4);
        assert_eq!(report.dropped, 4);
        let log = Tlog::from_bytes(out);
        assert_eq!(log.frames.len(), 6);
        let msgs: Vec<MavMessage> = log
            .frames
            .iter()
            .filter_map(|f| log.decode(f).map(|x| x.1))
            .collect();
        let MavMessage::GLOBAL_POSITION_INT(a) = &msgs[0] else {
            panic!()
        };
        assert_eq!((a.lat, a.lon, a.alt), (10_000_000, 10_000_000, 120_000));
        let MavMessage::GLOBAL_POSITION_INT(b) = &msgs[1] else {
            panic!()
        };
        // 0.001° north stays 0.001° north (111 m).
        assert!(
            (b.lat - 10_010_000).abs() <= 1 && b.lon == 10_000_000,
            "{b:?}"
        );
        let MavMessage::MISSION_ITEM_INT(w) = &msgs[2] else {
            panic!()
        };
        assert!((w.x - 10_020_000).abs() <= 1 && w.y > 10_000_000, "{w:?}");
        assert!(matches!(msgs[3], MavMessage::HEARTBEAT(_)));
        let MavMessage::PARAM_VALUE(pv) = &msgs[4] else {
            panic!("{:?}", msgs[4])
        };
        assert_eq!(pv.param_value, 0.0);
        assert!(matches!(msgs[5], MavMessage::STATUSTEXT(_)));
        // Times stay.
        assert_eq!(log.frames[1].t_us, t0 + 1000);
    }

    /// PX4's orbit status and a waypoint gate, as PX4 v1.18 SITL sends them,
    /// and commands the shift doesn't know.
    #[test]
    fn tlog_orbits_and_every_command_at_the_site_move() {
        let (lat, lon) = (596_123_507, 104_567_498);
        let orbit = |frame, x, y| {
            MavMessage::ORBIT_EXECUTION_STATUS(ORBIT_EXECUTION_STATUS_DATA {
                radius: 15.0,
                frame,
                x,
                y,
                ..Default::default()
            })
        };
        let item = |command, frame, x, y| {
            MavMessage::MISSION_ITEM_INT(MISSION_ITEM_INT_DATA {
                command,
                frame,
                x,
                y,
                ..Default::default()
            })
        };
        let user = |param5, param6| {
            MavMessage::COMMAND_LONG(COMMAND_LONG_DATA {
                command: MavCmd::MAV_CMD_USER_1,
                param5,
                param6,
                ..Default::default()
            })
        };
        use MavCmd::*;
        use MavFrame::*;
        let msgs = [
            MavMessage::GLOBAL_POSITION_INT(GLOBAL_POSITION_INT_DATA {
                lat,
                lon,
                ..Default::default()
            }),
            orbit(MAV_FRAME_GLOBAL, lat, lon),
            // In metres (× 1e4) from the origin: no position.
            orbit(MAV_FRAME_LOCAL_NED, 250_000, -120_000),
            item(
                MAV_CMD_CONDITION_GATE,
                MAV_FRAME_GLOBAL_RELATIVE_ALT_INT,
                lat,
                lon,
            ),
            // Known to have a position, far from the site.
            item(
                MAV_CMD_DO_RETURN_PATH_START,
                MAV_FRAME_GLOBAL,
                650_000_000,
                lon,
            ),
            item(MAV_CMD_SPATIAL_USER_1, MAV_FRAME_MISSION, lat, lon),
            item(MAV_CMD_DO_JUMP, MAV_FRAME_MISSION, 3, 2),
            user(59.612_35, 10.456_75),
            user(3.0, 2.0),
        ];
        let data = msgs
            .iter()
            .zip(1u64..)
            .flat_map(|(m, i)| frame(1_796_990_400_000_000 + i, 1, m));
        let (out, report) = tlog_bytes(data.collect()).unwrap();
        assert_eq!((report.moved, report.dropped), (6, 0));
        let log = Tlog::from_bytes(out);
        let xy: Vec<(f64, f64)> = log
            .frames
            .iter()
            .filter_map(|f| match log.decode(f)?.1 {
                MavMessage::ORBIT_EXECUTION_STATUS(d) => Some((d.x as f64, d.y as f64)),
                MavMessage::MISSION_ITEM_INT(d) => Some((d.x as f64, d.y as f64)),
                MavMessage::COMMAND_LONG(d) => Some((d.param5 as f64, d.param6 as f64)),
                _ => None,
            })
            .collect();
        let at = (1e7, 1e7);
        assert_eq!(xy[0], at);
        assert_eq!(xy[1], (250_000.0, -120_000.0));
        assert_eq!(xy[2], at);
        assert!((xy[3].0 - 6.387_649_3e7).abs() < 2.0, "{:?}", xy[3]);
        assert_eq!(xy[4], at);
        assert_eq!(xy[5], (3.0, 2.0));
        assert!((xy[6].0 - 1.0).abs() < 1e-4 && (xy[6].1 - 1.0).abs() < 1e-4);
        assert_eq!(xy[7], (3.0, 2.0));
    }

    fn fmt(typ: u8, name: &str, format: &str, cols: &str) -> Vec<u8> {
        let mut m = vec![0xA3, 0x95, FMT_TYPE, typ];
        let len = 3 + format.bytes().map(|c| size_of(c).unwrap()).sum::<usize>();
        m.push(len as u8);
        let pad = |s: &str, n: usize| {
            let mut v = s.as_bytes().to_vec();
            v.resize(n, 0);
            v
        };
        m.extend(pad(name, 4));
        m.extend(pad(format, 16));
        m.extend(pad(cols, 64));
        assert_eq!(m.len(), 89);
        m
    }

    #[test]
    fn bin_positions_move_and_raw_gnss_goes() {
        let mut data = fmt(FMT_TYPE, "FMT", "BBnNZ", "Type,Length,Name,Format,Columns");
        data.extend(fmt(130, "GPS", "QLLf", "TimeUS,Lat,Lng,Alt"));
        data.extend(fmt(131, "GRAW", "QI", "TimeUS,WkMS"));
        data.extend(fmt(132, "PARM", "QNff", "TimeUS,Name,Value,Default"));
        data.extend(fmt(133, "MSG", "QZ", "TimeUS,Message"));
        let parm = |name: &str, v: f32| {
            let mut m = vec![0xA3, 0x95, 132];
            m.extend(0u64.to_le_bytes());
            let mut n = name.as_bytes().to_vec();
            n.resize(16, 0);
            m.extend(n);
            m.extend(v.to_le_bytes());
            m.extend(v.to_le_bytes());
            m
        };
        let msg = |t: &str| {
            let mut m = vec![0xA3, 0x95, 133];
            m.extend(0u64.to_le_bytes());
            let mut n = t.as_bytes().to_vec();
            n.resize(64, 0);
            m.extend(n);
            m
        };
        let gps = |t: u64, lat: i32, lng: i32| {
            let mut m = vec![0xA3, 0x95, 130];
            m.extend(t.to_le_bytes());
            m.extend(lat.to_le_bytes());
            m.extend(lng.to_le_bytes());
            m.extend(55.5f32.to_le_bytes());
            m
        };
        data.extend(gps(1, 599_000_000, 107_000_000));
        data.extend([0xA3, 0x95, 131, 0, 0, 0, 0, 0, 0, 0, 0, 1, 2, 3, 4]);
        data.extend(gps(2, 599_010_000, 107_000_000));
        let origin = data.len();
        data.extend(parm("AHRS_ORIGIN_LON", 10.7));
        data.extend(parm("RTL_ALT", 1500.0));
        data.extend(msg("Origin 59.9000000 10.7000000"));
        data.extend(msg("ArduCopter V4.6.2"));
        data.extend(gps(3, 599_010_000, 107_000_000));
        let (out, report) = bin_bytes(&data).unwrap();
        // 3 positions + Value and Default of the origin; GRAW and the text.
        assert_eq!((report.moved, report.dropped), (5, 2));
        assert_eq!(out.len(), data.len() - 15 - 75);
        let o = origin - 15;
        assert_eq!(&out[o + 27..o + 35], &[0; 8], "origin cleared");
        assert_eq!(&out[o + 35..o + 70], &parm("RTL_ALT", 1500.0)[..]);
        assert!(out[o + 70..].windows(7).any(|w| w == b"ArduCop"));
        let tail = &out[out.len() - 23..];
        let lat = i32::from_le_bytes(tail[11..15].try_into().unwrap());
        let lng = i32::from_le_bytes(tail[15..19].try_into().unwrap());
        let alt = f32::from_le_bytes(tail[19..23].try_into().unwrap());
        assert!(
            (lat - 10_010_000).abs() <= 1 && lng == 10_000_000 && alt == 55.5,
            "{lat} {lng} {alt}"
        );
    }

    /// A message of type `typ` from its columns' bytes.
    fn row(typ: u8, cols: &[&[u8]]) -> Vec<u8> {
        let mut m = vec![0xA3, 0x95, typ];
        for c in cols {
            m.extend_from_slice(c);
        }
        m
    }

    fn i32_at(b: &[u8], o: usize) -> i32 {
        i32::from_le_bytes(b[o..o + 4].try_into().unwrap())
    }

    fn f32_at(b: &[u8], o: usize) -> f32 {
        f32::from_le_bytes(b[o..o + 4].try_into().unwrap())
    }

    /// What ArduCopter logs for a "fly here": the command with its target in
    /// X/Y, the guided target as lat/lng × 1e7 in floats, and, with replay
    /// logging on, home in unsigned columns. All of it is the flying site.
    #[test]
    fn bin_commands_targets_and_replay_home_move() {
        let (lat, lng) = (-353_632_610i32, 1_491_652_300i32);
        let (tlat, tlng) = (-353_625_000i32, 1_491_661_000i32);
        let t = 7u64.to_le_bytes();
        let mut data = fmt(FMT_TYPE, "FMT", "BBnNZ", "Type,Length,Name,Format,Columns");
        data.extend(fmt(130, "GPS", "QLLf", "TimeUS,Lat,Lng,Alt"));
        data.extend(fmt(131, "MAVC", "QBHiif", "TimeUS,Fr,Cmd,X,Y,Z"));
        data.extend(fmt(132, "GUIP", "QBfff", "TimeUS,Type,pX,pY,pZ"));
        data.extend(fmt(133, "RFRN", "IIIf", "HLat,HLon,HAlt,E2T"));
        data.extend(fmt(134, "AIS1", "QLLH", "US,lon,lat,cog"));
        data.extend(fmt(135, "OABR", "QLLi", "TimeUS,DLt,DLg,DAlt"));
        data.extend(fmt(136, "FMTU", "QBNN", "TimeUS,FmtType,UnitIds,MultIds"));
        let start = data.len();
        let pad = |s: &str| {
            let mut v = s.as_bytes().to_vec();
            v.resize(16, 0);
            v
        };
        let cmd = |frame: u8, id: u16, x: i32, y: i32| {
            let (id, x, y) = (id.to_le_bytes(), x.to_le_bytes(), y.to_le_bytes());
            row(131, &[&t, &[frame], &id, &x, &y, &[0; 4]])
        };
        let rows = [
            row(136, &[&t, &[135], &pad("sDUm"), &pad("FGGB")]),
            row(130, &[&t, &lat.to_le_bytes(), &lng.to_le_bytes(), &[0; 4]]),
            // DO_REPOSITION (192) to the target, in a global frame.
            cmd(6, 192, tlat, tlng),
            // SET_MESSAGE_INTERVAL (511): X and Y are plain numbers.
            cmd(0, 511, 33, 1_000_000),
            // EXTERNAL_POSITION_ESTIMATE (43003): not in the list, but at the site.
            cmd(6, 43003, tlat, tlng),
            row(
                132,
                &[
                    &t,
                    &[1],
                    &(tlat as f32).to_le_bytes(),
                    &(tlng as f32).to_le_bytes(),
                    &1200f32.to_le_bytes(),
                ],
            ),
            // A guided target as centimetres from the origin stays.
            row(
                132,
                &[
                    &t,
                    &[1],
                    &2500f32.to_le_bytes(),
                    &(-4000f32).to_le_bytes(),
                    &1200f32.to_le_bytes(),
                ],
            ),
            row(
                133,
                &[
                    &lat.to_le_bytes(),
                    &lng.to_le_bytes(),
                    &58_400u32.to_le_bytes(),
                    &[0; 4],
                ],
            ),
            row(
                134,
                &[&t, &tlng.to_le_bytes(), &tlat.to_le_bytes(), &[0; 2]],
            ),
            row(
                135,
                &[&t, &tlat.to_le_bytes(), &tlng.to_le_bytes(), &[0; 4]],
            ),
            // LAND (21) as a COMMAND_LONG: ArduPilot logs whole degrees.
            cmd(3, 21, -35, 149),
            // A waypoint in a local frame (1): metres, not a position.
            cmd(1, 16, 3000, -4000),
            // A region of interest 300 km away, in a global frame.
            cmd(6, 195, -330_000_000, 1_512_000_000),
            // SET_ROI (201) with small numbers in X and Y.
            cmd(6, 201, 0, 5),
        ];
        let mut at = vec![start];
        for r in &rows {
            data.extend(r);
            at.push(at[at.len() - 1] + r.len());
        }
        let (out, report) = bin_bytes(&data).unwrap();
        assert_eq!(out.len(), data.len());
        assert_eq!((report.moved, report.dropped), (9, 0));
        // The start lands on the neutral spot; the target keeps its place
        // beside it: 84.6 m north and 78.9 m east.
        let target = |la: i32, lo: i32, what: &str| {
            assert!(
                (la - 10_007_610).abs() <= 2 && (lo - 10_007_096).abs() <= 2,
                "{what}: {la} {lo}"
            );
        };
        let m = |n: usize| &out[at[n]..at[n + 1]];
        assert_eq!(
            (i32_at(m(1), 11), i32_at(m(1), 15)),
            (10_000_000, 10_000_000)
        );
        target(i32_at(m(2), 14), i32_at(m(2), 18), "MAVC");
        assert_eq!(m(3), &rows[3][..], "a command without a position");
        target(i32_at(m(4), 14), i32_at(m(4), 18), "MAVC near the site");
        // A float keeps a longitude × 1e7 to the nearest 128 (about a metre).
        let (px, py) = (f32_at(m(5), 12), f32_at(m(5), 16));
        assert!(
            (px - 10_007_610.0).abs() <= 16.0 && (py - 10_007_096.0).abs() <= 64.0,
            "GUIP {px} {py}"
        );
        assert_eq!(f32_at(m(5), 20), 1200.0);
        assert_eq!(m(6), &rows[6][..], "a target in centimetres");
        assert_eq!((i32_at(m(7), 3), i32_at(m(7), 7)), (10_000_000, 10_000_000));
        assert_eq!(i32_at(m(7), 11), 58_400);
        target(i32_at(m(8), 15), i32_at(m(8), 11), "AIS1");
        target(i32_at(m(9), 11), i32_at(m(9), 15), "OABR");
        // Whole degrees stay whole degrees, beside the neutral spot.
        assert_eq!((i32_at(m(10), 14), i32_at(m(10), 18)), (1, 0));
        assert_eq!(m(11), &rows[11][..], "metres in a local frame");
        let site = (lat as f64 / E7, lng as f64 / E7);
        let far = Shift::new(site, NEUTRAL).e7(-330_000_000, 1_512_000_000);
        assert_eq!((i32_at(m(12), 14), i32_at(m(12), 18)), far);
        assert_eq!(m(13), &rows[13][..], "small numbers are not a position");
        // Nothing of the real site is left in any column.
        for v in [lat, lng, tlat, tlng] {
            let b = v.to_le_bytes();
            assert!(!out[start..].windows(4).any(|w| w == b), "{v} left");
        }
    }
}
