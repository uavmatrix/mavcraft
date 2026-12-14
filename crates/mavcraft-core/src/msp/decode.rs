//! MSP command ids and reply layouts, from the firmware sources:
//! iNav 9.1.0 `src/main/fc/fc_msp.c`, `msp/msp_protocol.h`,
//! `msp/msp_protocol_v2_inav.h`; Betaflight 2026.12.2 `src/main/msp/msp.c`,
//! `msp/msp_protocol.h`. Each parser names the handler it follows. Replies
//! grew fields over the years, so parsers read what is there and leave the
//! rest at its default instead of refusing a short reply.

use serde::Serialize;

/// Command ids (`msp_protocol.h`). The same numbers in iNav and Betaflight.
pub mod cmd {
    pub const API_VERSION: u16 = 1;
    pub const FC_VARIANT: u16 = 2;
    pub const FC_VERSION: u16 = 3;
    pub const BOARD_INFO: u16 = 4;
    pub const BUILD_INFO: u16 = 5;
    pub const NAME: u16 = 10;
    pub const MIXER_CONFIG: u16 = 42;
    pub const STATUS_EX: u16 = 150;
    pub const RC: u16 = 105;
    pub const RAW_GPS: u16 = 106;
    pub const COMP_GPS: u16 = 107;
    pub const ATTITUDE: u16 = 108;
    pub const ALTITUDE: u16 = 109;
    pub const ANALOG: u16 = 110;
    pub const BOXNAMES: u16 = 116;
    pub const WP: u16 = 118;
    pub const BOXIDS: u16 = 119;
    pub const NAV_STATUS: u16 = 121;
    pub const BATTERY_STATE: u16 = 130;
    pub const SENSOR_STATUS: u16 = 151;
    pub const UID: u16 = 160;
    // MSPv2 common (`msp_protocol_v2_common.h`).
    pub const COMMON_MOTOR_MIXER: u16 = 0x1005;
    // iNav MSPv2 (`msp_protocol_v2_inav.h`).
    pub const INAV_STATUS: u16 = 0x2000;
    pub const INAV_ANALOG: u16 = 0x2002;
    pub const INAV_AIR_SPEED: u16 = 0x2009;
    pub const INAV_MIXER: u16 = 0x2010;
    pub const INAV_MISC2: u16 = 0x203A;
}

/// Little-endian reader that yields `None` past the end of the payload.
pub(crate) struct Rd<'a> {
    b: &'a [u8],
    at: usize,
}

impl<'a> Rd<'a> {
    pub(crate) fn new(b: &'a [u8]) -> Self {
        Rd { b, at: 0 }
    }
    pub(crate) fn left(&self) -> usize {
        self.b.len().saturating_sub(self.at)
    }
    pub(crate) fn bytes(&mut self, n: usize) -> Option<&'a [u8]> {
        let s = self.b.get(self.at..self.at + n)?;
        self.at += n;
        Some(s)
    }
    pub(crate) fn u8(&mut self) -> Option<u8> {
        self.bytes(1).map(|b| b[0])
    }
    pub(crate) fn u16(&mut self) -> Option<u16> {
        self.bytes(2).map(|b| u16::from_le_bytes([b[0], b[1]]))
    }
    pub(crate) fn i16(&mut self) -> Option<i16> {
        self.u16().map(|v| v as i16)
    }
    pub(crate) fn u32(&mut self) -> Option<u32> {
        self.bytes(4)
            .map(|b| u32::from_le_bytes([b[0], b[1], b[2], b[3]]))
    }
    pub(crate) fn i32(&mut self) -> Option<i32> {
        self.u32().map(|v| v as i32)
    }
}

fn text(b: &[u8]) -> String {
    let end = b.iter().position(|&c| c == 0).unwrap_or(b.len());
    String::from_utf8_lossy(&b[..end]).trim().to_string()
}

/// The two firmwares MavCraft speaks MSP to, from MSP_FC_VARIANT.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Variant {
    Inav,
    Betaflight,
}

impl Variant {
    /// MSP_FC_VARIANT is four characters: "INAV" (iNav `build/version.c`),
    /// "BTFL" (Betaflight `build/version.c`).
    pub fn from_identifier(id: &[u8]) -> Option<Variant> {
        match id.get(..4)? {
            b"INAV" => Some(Variant::Inav),
            b"BTFL" => Some(Variant::Betaflight),
            _ => None,
        }
    }

    pub fn identifier(self) -> &'static [u8; 4] {
        match self {
            Variant::Inav => b"INAV",
            Variant::Betaflight => b"BTFL",
        }
    }

    pub fn name(self) -> &'static str {
        match self {
            Variant::Inav => "INAV",
            Variant::Betaflight => "Betaflight",
        }
    }
}

/// MSP_FC_VERSION. iNav: major, minor, patch. Betaflight 2025.12 and later
/// use calendar versions: year since 2000, month, patch, then the version
/// string (left out for HD VTX ports). Older Betaflight sent 4.x.y here.
pub fn fc_version(p: &[u8]) -> Option<String> {
    let mut r = Rd::new(p);
    let (a, b, c) = (r.u8()?, r.u8()?, r.u8()?);
    if let Some(n) = r.u8() {
        if let Some(s) = r.bytes(n as usize) {
            let s = text(s);
            if !s.is_empty() {
                return Some(s);
            }
        }
    }
    Some(format!("{a}.{b}.{c}"))
}

/// MSP_API_VERSION: protocol version, API major, API minor.
pub fn api_version(p: &[u8]) -> Option<(u8, u8)> {
    let mut r = Rd::new(p);
    r.u8()?;
    Some((r.u8()?, r.u8()?))
}

/// MSP_BOARD_INFO: 4-character board id, then (both firmwares) hardware
/// revision u16, OSD type u8, comm capabilities u8, target name length and
/// the target name. Betaflight adds board and manufacturer names after it.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct BoardInfo {
    pub board_id: String,
    pub target: String,
}

pub fn board_info(p: &[u8]) -> Option<BoardInfo> {
    let mut r = Rd::new(p);
    let board_id = text(r.bytes(4)?);
    let target = (|| {
        r.u16()?;
        r.u8()?;
        r.u8()?;
        let n = r.u8()?;
        Some(text(r.bytes(n as usize)?))
    })()
    .unwrap_or_default();
    Some(BoardInfo { board_id, target })
}

/// MSP_BUILD_INFO: date (11), time (8), short git revision (iNav 8,
/// Betaflight 8, then build options in newer Betaflight).
pub fn build_git(p: &[u8]) -> Option<String> {
    let s = text(p.get(19..27)?);
    (!s.is_empty()).then_some(s)
}

/// MSP_UID: three u32 words of the MCU unique id.
pub fn uid(p: &[u8]) -> Option<[u32; 3]> {
    let mut r = Rd::new(p);
    Some([r.u32()?, r.u32()?, r.u32()?])
}

/// MSP_ATTITUDE (both): roll and pitch in tenths of a degree, yaw in degrees.
/// Both firmwares count pitch positive nose down (`imuUpdateEulerAngles`:
/// pi/2 - acos(-rMat[up][x]); iNav's X-Plane SITL negates X-Plane's
/// nose-up theta), so it is flipped here to MAVLink's nose up.
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct Attitude {
    /// Positive right wing down.
    pub roll_deg: f32,
    /// Positive nose up (MAVLink), the opposite of the wire value.
    pub pitch_deg: f32,
    pub yaw_deg: f32,
}

pub fn attitude(p: &[u8]) -> Option<Attitude> {
    let mut r = Rd::new(p);
    Some(Attitude {
        roll_deg: r.i16()? as f32 / 10.0,
        pitch_deg: -(r.i16()? as f32) / 10.0,
        yaw_deg: r.i16()? as f32,
    })
}

/// MSP_ALTITUDE: estimated altitude (cm, i32) and vertical speed (cm/s,
/// i16, positive up). iNav's estimate is above its home/origin; Betaflight's
/// `getEstimatedAltitudeCm` is above where it armed (or powered up).
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct Altitude {
    pub alt_m: f32,
    pub climb_ms: f32,
}

pub fn altitude(p: &[u8]) -> Option<Altitude> {
    let mut r = Rd::new(p);
    Some(Altitude {
        alt_m: r.i32()? as f32 / 100.0,
        climb_ms: r.i16().unwrap_or(0) as f32 / 100.0,
    })
}

/// MSP_RAW_GPS.
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct Gps {
    /// 0 no fix, 2 2D, 3 3D (MAVLink GPS_FIX_TYPE numbers).
    pub fix: u8,
    pub sats: u8,
    pub lat: f64,
    pub lon: f64,
    /// Above mean sea level, m.
    pub alt_m: f32,
    pub speed_ms: f32,
    /// Course over ground, degrees.
    pub course_deg: f32,
    /// HDOP, or None when the firmware doesn't send it.
    pub hdop: Option<f32>,
}

/// iNav `MSP_RAW_GPS`: fixType (GPS_NO_FIX 0, GPS_FIX_2D 1, GPS_FIX_3D 2),
/// sats, lat, lon (1e-7 deg), altitude m (written as u16 of a signed value),
/// speed cm/s, course 0.1 deg, hdop x100.
///
/// Betaflight `MSP_RAW_GPS`: `STATE(GPS_FIX)` (0, or the flag's value 2; the
/// flag is set only for a 3D fix, see `gpsSetFixState` callers in `io/gps.c`),
/// sats, lat, lon, altitude m (clamped to 0..65535), speed cm/s, course
/// 0.1 deg, then pdop (API 1.44), hdop and vdop (API 1.49), all x100.
pub fn raw_gps(variant: Variant, p: &[u8]) -> Option<Gps> {
    let mut r = Rd::new(p);
    let fix_raw = r.u8()?;
    let sats = r.u8()?;
    let lat = r.i32()? as f64 / 1e7;
    let lon = r.i32()? as f64 / 1e7;
    let alt_raw = r.u16()?;
    let speed = r.u16()? as f32 / 100.0;
    let course = r.u16()? as f32 / 10.0;
    match variant {
        Variant::Inav => Some(Gps {
            fix: match fix_raw {
                1 => 2,
                2 => 3,
                _ => 0,
            },
            sats,
            lat,
            lon,
            alt_m: alt_raw as i16 as f32,
            speed_ms: speed,
            course_deg: course,
            hdop: r.u16().map(|h| h as f32 / 100.0),
        }),
        Variant::Betaflight => {
            let _pdop = r.u16();
            let hdop = r.u16().map(|h| h as f32 / 100.0);
            Some(Gps {
                fix: if fix_raw != 0 { 3 } else { 0 },
                sats,
                lat,
                lon,
                alt_m: alt_raw as f32,
                speed_ms: speed,
                course_deg: course,
                hdop,
            })
        }
    }
}

/// MSP_COMP_GPS: distance to home (m), direction to home (iNav: degrees;
/// Betaflight: degrees, it divides its 0.1-degree value by 10 here).
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct CompGps {
    pub dist_home_m: f32,
    pub dir_home_deg: f32,
}

pub fn comp_gps(p: &[u8]) -> Option<CompGps> {
    let mut r = Rd::new(p);
    Some(CompGps {
        dist_home_m: r.u16()? as f32,
        dir_home_deg: r.i16()? as f32,
    })
}

/// Battery and RSSI.
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct Power {
    pub voltage: f32,
    /// A; negative when charging.
    pub current: f32,
    pub mah_drawn: u32,
    /// 0..100, or -1 when the firmware doesn't know.
    pub remaining_pct: i8,
    pub cells: u8,
    /// RSSI 0..1023 as the firmware keeps it.
    pub rssi: u16,
}

/// iNav `MSP2_INAV_ANALOG`: flags (bit 0 full when plugged in, 1 capacity
/// thresholds used, 2-3 battery state, 4-7 cell count), voltage 0.01 V,
/// current 0.01 A, power, mAh drawn, mWh drawn, remaining capacity, percent,
/// RSSI 0..1023.
pub fn inav_analog(p: &[u8]) -> Option<Power> {
    let mut r = Rd::new(p);
    let flags = r.u8()?;
    let voltage = r.u16()? as f32 / 100.0;
    let current = r.i16()? as f32 / 100.0;
    r.u32()?; // power
    let mah = r.u32()?;
    r.u32()?; // mWh
    r.u32()?; // remaining capacity
    let pct = r.u8()?;
    let rssi = r.u16().unwrap_or(0);
    let cells = flags >> 4;
    // Battery state in bits 2-3 (`batteryState_e`: OK 0, WARNING 1,
    // CRITICAL 2, NOT_PRESENT 3); calculateBatteryPercentage() returns 0
    // when no battery is present, which isn't an empty battery.
    let present = (flags >> 2) & 0x3 != 3;
    Some(Power {
        voltage,
        current,
        mah_drawn: mah,
        remaining_pct: if present { pct.min(100) as i8 } else { -1 },
        cells,
        rssi,
    })
}

/// Betaflight `MSP_BATTERY_STATE`: cells (0 = no battery), capacity mAh,
/// voltage 0.1 V, mAh drawn, current 0.01 A, state, voltage 0.01 V.
/// Betaflight sends no percentage over MSP.
pub fn bf_battery_state(p: &[u8]) -> Option<Power> {
    let mut r = Rd::new(p);
    let cells = r.u8()?;
    r.u16()?; // capacity
    let legacy_v = r.u8()? as f32 / 10.0;
    let mah = r.u16()? as u32;
    let current = r.i16()? as f32 / 100.0;
    r.u8()?; // state
    let voltage = r.u16().map(|v| v as f32 / 100.0).unwrap_or(legacy_v);
    Some(Power {
        voltage,
        current,
        mah_drawn: mah,
        remaining_pct: -1,
        cells,
        rssi: 0,
    })
}

/// Betaflight `MSP_ANALOG`: legacy voltage 0.1 V, mAh u16, RSSI 0..1023,
/// current 0.01 A, voltage 0.01 V. Only RSSI is taken from it.
pub fn bf_analog_rssi(p: &[u8]) -> Option<u16> {
    let mut r = Rd::new(p);
    r.u8()?;
    r.u16()?;
    r.u16()
}

/// Flight controller status: armed, arming blockers and active boxes.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Status {
    /// Bit i is set when the i-th box of MSP_BOXIDS is on.
    pub boxes: Vec<u8>,
    /// iNav `armingFlags` (ARMED is bit 2) or Betaflight
    /// `armingDisableFlags` (Betaflight reports ARMED as the ARM box).
    pub arming_flags: u32,
    /// Sensors present (MSP sensor bits: acc, baro, mag, gps, rangefinder,
    /// gyro, opflow, pitot).
    pub sensors: u16,
    /// CPU load, percent.
    pub load_pct: f32,
}

impl Status {
    pub fn box_on(&self, index: usize) -> bool {
        self.boxes
            .get(index / 8)
            .is_some_and(|b| b & (1 << (index % 8)) != 0)
    }
}

/// iNav `MSP2_INAV_STATUS`: cycle time u16, i2c errors u16, sensors u16,
/// load u16 (percent), profiles u8, armingFlags u32, box mode bitmask
/// (`boxBitmask_t`, the rest but one byte), mixer profile u8.
pub fn inav_status(p: &[u8]) -> Option<Status> {
    let mut r = Rd::new(p);
    r.u16()?;
    r.u16()?;
    let sensors = r.u16()?;
    let load = r.u16()?;
    r.u8()?;
    let arming = r.u32()?;
    let n = r.left().checked_sub(1)?;
    let boxes = r.bytes(n)?.to_vec();
    Some(Status {
        boxes,
        arming_flags: arming,
        sensors,
        load_pct: load as f32,
    })
}

/// Betaflight `MSP_STATUS_EX`: task delta u16, i2c errors u16, sensors u16,
/// first 32 mode bits, PID profile u8, load u16 (percent, clamped to
/// `LOAD_PERCENTAGE_ONE` = 100), PID profile count
/// u8, rate profile u8, count of further mode bytes u8 and those bytes,
/// arming disable flag count u8, arming disable flags u32, then more.
pub fn bf_status_ex(p: &[u8]) -> Option<Status> {
    let mut r = Rd::new(p);
    r.u16()?;
    r.u16()?;
    let sensors = r.u16()?;
    let mut boxes = r.bytes(4)?.to_vec();
    r.u8()?;
    let load = r.u16()?;
    r.u8()?;
    r.u8()?;
    let more = r.u8()? as usize;
    boxes.extend_from_slice(r.bytes(more)?);
    let _count = r.u8()?;
    let arming = r.u32()?;
    Some(Status {
        boxes,
        arming_flags: arming,
        sensors,
        load_pct: load as f32,
    })
}

/// MSP_BOXIDS: one permanent id per active box (u8 each).
pub fn box_ids(p: &[u8]) -> Vec<u8> {
    p.to_vec()
}

/// MSP_BOXNAMES: names, each ended by ';'.
pub fn box_names(p: &[u8]) -> Vec<String> {
    String::from_utf8_lossy(p)
        .split(';')
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .collect()
}

/// MSP_RC: one u16 per channel, µs.
pub fn rc(p: &[u8]) -> Vec<u16> {
    p.chunks_exact(2)
        .map(|c| u16::from_le_bytes([c[0], c[1]]))
        .collect()
}

/// What kind of aircraft, for the HEARTBEAT type.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Platform {
    Multirotor,
    Tricopter,
    Hexarotor,
    Octorotor,
    Airplane,
    Helicopter,
    Rover,
    Boat,
    Other,
}

/// iNav `MSP2_INAV_MIXER`: motor direction, unused, motorstop, platform
/// type (`flight/mixer.h`: MULTIROTOR 0, AIRPLANE 1, HELICOPTER 2,
/// TRICOPTER 3, ROVER 4, BOAT 5), ...
pub fn inav_platform(p: &[u8]) -> Option<Platform> {
    Some(match *p.get(3)? {
        0 => Platform::Multirotor,
        1 => Platform::Airplane,
        2 => Platform::Helicopter,
        3 => Platform::Tricopter,
        4 => Platform::Rover,
        5 => Platform::Boat,
        _ => Platform::Other,
    })
}

/// Betaflight `MSP_MIXER_CONFIG`: mixer mode (`flight/mixer.h` mixerMode_e).
pub fn bf_platform(p: &[u8]) -> Option<Platform> {
    Some(match *p.first()? {
        1 | 25 => Platform::Tricopter,
        2 | 3 | 9 | 17 | 22 | 26 => Platform::Multirotor,
        6 | 7 | 10 | 18 => Platform::Hexarotor,
        11 | 12 | 13 | 27 => Platform::Octorotor,
        8 | 14 | 24 => Platform::Airplane,
        15 | 16 => Platform::Helicopter,
        _ => Platform::Other,
    })
}

/// iNav `MSP2_INAV_MIXER` byte 7: MAX_SUPPORTED_MOTORS of the target.
pub fn inav_max_motors(p: &[u8]) -> Option<u8> {
    p.get(7).copied()
}

/// Motors in iNav's primary motor mixer (`MSP2_COMMON_MOTOR_MIXER`: per
/// motor throttle, roll, pitch, yaw as u16 of (value + 2) * 1000). Like
/// `mixerUpdateStateFlags` counts them: used motors come first, the first
/// with throttle 0 ends the list.
pub fn inav_motor_count(p: &[u8], max: u8) -> u8 {
    p.chunks_exact(8)
        .take(max as usize)
        .take_while(|r| u16::from_le_bytes([r[0], r[1]]) != 2000)
        .count() as u8
}

/// iNav `MSP2_INAV_AIR_SPEED`: airspeed estimate, cm/s (0 without a pitot).
pub fn inav_airspeed(p: &[u8]) -> Option<f32> {
    Rd::new(p).u32().map(|v| v as f32 / 100.0)
}

/// iNav `MSP2_INAV_MISC2`: on time s, flight time s, throttle percent,
/// navigation controls throttle.
pub fn inav_throttle(p: &[u8]) -> Option<u8> {
    p.get(8).copied()
}

/// iNav `MSP_NAV_STATUS`: nav mode, nav state, active waypoint action,
/// active waypoint number, error, heading hold target.
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct NavStatus {
    pub active_wp: u8,
    pub error: u8,
}

pub fn inav_nav_status(p: &[u8]) -> Option<NavStatus> {
    Some(NavStatus {
        active_wp: *p.get(3)?,
        error: *p.get(4)?,
    })
}

/// iNav `MSP_WP` (`mspFcWaypointOutCommand`): number, action, lat, lon
/// (1e-7 deg), alt (cm), p1, p2, p3, flag.
#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize)]
pub struct Waypoint {
    pub number: u8,
    pub action: u8,
    pub lat: i32,
    pub lon: i32,
    pub alt_cm: i32,
    pub p1: i16,
    pub p2: i16,
    pub p3: u16,
    pub flag: u8,
}

pub fn waypoint(p: &[u8]) -> Option<Waypoint> {
    let mut r = Rd::new(p);
    Some(Waypoint {
        number: r.u8()?,
        action: r.u8()?,
        lat: r.i32()?,
        lon: r.i32()?,
        alt_cm: r.i32()?,
        p1: r.i16()?,
        p2: r.i16()?,
        p3: r.u16()?,
        flag: r.u8()?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hex(s: &str) -> Vec<u8> {
        (0..s.len())
            .step_by(2)
            .map(|i| u8::from_str_radix(&s[i..i + 2], 16).unwrap())
            .collect()
    }

    // Replies recorded from iNav 9.1.0 SITL and Betaflight 2026.12.2 SITL.

    #[test]
    fn identification_from_sitl() {
        assert_eq!(Variant::from_identifier(b"INAV"), Some(Variant::Inav));
        assert_eq!(
            Variant::from_identifier(&hex("4254464c")),
            Some(Variant::Betaflight)
        );
        assert_eq!(fc_version(&hex("090100")).as_deref(), Some("9.1.0"));
        assert_eq!(
            fc_version(&hex("1a0c0209323032362e31322e32")).as_deref(),
            Some("2026.12.2")
        );
        assert_eq!(api_version(&hex("000205")), Some((2, 5)));
        assert_eq!(api_version(&hex("000131")), Some((1, 49)));
        let b = board_info(&hex("5349544c00000200045349544c")).unwrap();
        assert_eq!((b.board_id.as_str(), b.target.as_str()), ("SITL", "SITL"));
        assert_eq!(
            build_git(&hex(
                "446563203134203230323631373a34383a30316535313962363962"
            ))
            .as_deref(),
            Some("e519b69b")
        );
    }

    #[test]
    fn inav_status_from_sitl() {
        let s = inav_status(&hex("07020000870006000000220400000000020000000000")).unwrap();
        // ARMING_DISABLED_SENSORS_CALIBRATING | ACCELEROMETER_NOT_CALIBRATED | RC_LINK
        assert_eq!(s.arming_flags, (1 << 9) | (1 << 13) | (1 << 18));
        assert_eq!(s.boxes.len(), 8);
        assert_eq!(s.load_pct, 6.0);
        assert!(!s.box_on(0));
    }

    #[test]
    fn bf_status_from_sitl() {
        let s = bf_status_ex(&hex(
            "500400002700000000000000000400001e04030000000000040300",
        ))
        .unwrap();
        // ARMING_DISABLED_RX_FAILSAFE | ANGLE | BOOT_GRACE_TIME
        assert_eq!(s.arming_flags, (1 << 2) | (1 << 8) | (1 << 9));
        assert_eq!(s.sensors, 0x27);
        assert_eq!(s.boxes, vec![0, 0, 0, 0]);
    }

    #[test]
    fn names_and_ids_from_sitl() {
        let names = box_names(b"ARM;ANGLE;HORIZON;MAG;");
        assert_eq!(names, vec!["ARM", "ANGLE", "HORIZON", "MAG"]);
        assert_eq!(box_ids(&hex("00010205")), vec![0, 1, 2, 5]);
    }

    #[test]
    fn gps_layouts() {
        // iNav: 3D fix (2), 12 sats, 59.9 N 10.75 E, 120 m, 5.5 m/s, 90.5 deg, hdop 0.9
        let mut p = vec![2u8, 12];
        p.extend_from_slice(&599_000_000i32.to_le_bytes());
        p.extend_from_slice(&107_500_000i32.to_le_bytes());
        p.extend_from_slice(&120u16.to_le_bytes());
        p.extend_from_slice(&550u16.to_le_bytes());
        p.extend_from_slice(&905u16.to_le_bytes());
        p.extend_from_slice(&90u16.to_le_bytes());
        let g = raw_gps(Variant::Inav, &p).unwrap();
        assert_eq!((g.fix, g.sats), (3, 12));
        assert!((g.lat - 59.9).abs() < 1e-9 && (g.lon - 10.75).abs() < 1e-9);
        assert_eq!((g.alt_m, g.speed_ms, g.course_deg), (120.0, 5.5, 90.5));
        assert_eq!(g.hdop, Some(0.9));
        // Negative altitude written as u16 by iNav.
        p[10..12].copy_from_slice(&(-5i16).to_le_bytes());
        assert_eq!(raw_gps(Variant::Inav, &p).unwrap().alt_m, -5.0);
        // Betaflight SITL without GPS: all zero, 23 bytes (API 1.49).
        let g = raw_gps(Variant::Betaflight, &[0; 23]).unwrap();
        assert_eq!((g.fix, g.hdop), (0, Some(0.0)));
        // Betaflight's fix byte is STATE(GPS_FIX) = 2 for a 3D fix.
        let mut b = vec![2u8, 9];
        b.extend_from_slice(&[0; 21]);
        assert_eq!(raw_gps(Variant::Betaflight, &b).unwrap().fix, 3);
    }

    #[test]
    fn power_layouts() {
        let mut p = vec![(4 << 4) | 1];
        p.extend_from_slice(&1650u16.to_le_bytes());
        p.extend_from_slice(&1234i16.to_le_bytes());
        p.extend_from_slice(&0u32.to_le_bytes());
        p.extend_from_slice(&850u32.to_le_bytes());
        p.extend_from_slice(&0u32.to_le_bytes());
        p.extend_from_slice(&0u32.to_le_bytes());
        p.push(76);
        p.extend_from_slice(&512u16.to_le_bytes());
        let a = inav_analog(&p).unwrap();
        assert_eq!(
            (
                a.voltage,
                a.current,
                a.mah_drawn,
                a.remaining_pct,
                a.cells,
                a.rssi
            ),
            (16.5, 12.34, 850, 76, 4, 512)
        );
        // iNav SITL with no battery: cell count 0, percent unknown.
        let a = inav_analog(&hex("0c0000000000000000000000000000000000000000000000")).unwrap();
        assert_eq!(a.remaining_pct, -1);
        let b = bf_battery_state(&hex("0000000000000000040000")).unwrap();
        assert_eq!((b.cells, b.voltage), (0, 0.0));
    }

    #[test]
    fn motor_count() {
        let rule = |t: f32| -> Vec<u8> {
            let mut r = (((t + 2.0) * 1000.0) as u16).to_le_bytes().to_vec();
            r.extend_from_slice(&[0xD0, 0x07, 0xD0, 0x07, 0xD0, 0x07]);
            r
        };
        let mut p: Vec<u8> = (0..4).flat_map(|_| rule(1.0)).collect();
        p.extend((0..8).flat_map(|_| rule(0.0)));
        assert_eq!(inav_motor_count(&p, 12), 4);
        assert_eq!(inav_motor_count(&p, 2), 2);
        assert_eq!(inav_max_motors(&hex("0000010000ffff0c12")), Some(12));
    }

    #[test]
    fn platforms() {
        assert_eq!(
            inav_platform(&hex("0000010000ffff0c12")),
            Some(Platform::Multirotor)
        );
        assert_eq!(bf_platform(&hex("0300")), Some(Platform::Multirotor));
        assert_eq!(bf_platform(&[8, 0]), Some(Platform::Airplane));
    }

    #[test]
    fn waypoint_layout_from_sitl() {
        // MSP_WP 0 (home) with no home set: RTH action, flag 0xA5 (last).
        let w = waypoint(&hex("0004000000000000000000000000000000000000a5")).unwrap();
        assert_eq!((w.number, w.action, w.flag), (0, 4, 0xA5));
    }

    #[test]
    fn attitude_pitch_is_nose_up() {
        // roll 12.5° right, wire pitch +10.0° (nose down), yaw 270°.
        let a = attitude(&[125, 0, 100, 0, 0x0E, 0x01]).unwrap();
        assert_eq!(a.roll_deg, 12.5);
        assert_eq!(a.pitch_deg, -10.0);
        assert_eq!(a.yaw_deg, 270.0);
    }
}
