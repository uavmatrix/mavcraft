//! Remote ID (Open Drone ID): what the ground station tells the vehicle's
//! Remote ID transmitter, and what the transmitter says back.
//!
//! The transmitter (a broadcast module on a serial port or the CAN bus)
//! takes the aircraft's position from the autopilot, but the rest comes
//! from the ground station:
//! * `OPEN_DRONE_ID_SYSTEM`: where the operator is, once a second. The
//!   rules want the live position of the pilot (FAA), or at least the
//!   takeoff point (EU), and ArduPilot refuses to arm without one.
//! * `OPEN_DRONE_ID_OPERATOR_ID`: the operator's registration number.
//! * `OPEN_DRONE_ID_SELF_ID`: a short free-text description of the flight.
//! * `OPEN_DRONE_ID_BASIC_ID`: the aircraft's own id (serial number or CAA
//!   registration) and type, unless the transmitter already has one.
//!
//! The transmitter answers with `OPEN_DRONE_ID_ARM_STATUS` (good to arm, or
//! why not), which the autopilot passes on to the ground station.
//!
//! ArduPilot (`DID_ENABLE`, `DID_MAVPORT`/`DID_CANDRIVER`, `DID_OPTIONS`
//! bit 0 to enforce it at arming) keeps what it was told until it reboots,
//! so the static messages are sent again every few seconds. Its arming
//! check fails when the transmitter's status or the operator location is
//! older than 3 seconds.

use std::collections::HashMap;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use mavlink::dialects::ardupilotmega::*;
use mavlink::{MAVLinkMessageRaw, Message};
use serde::{Deserialize, Serialize};

use crate::autopilot::Firmware;
use crate::gcs::Gcs;
use crate::nmea::FixQuality;

pub const MSG_ARM_STATUS: u32 = 12918;
const MSG_STATUSTEXT: u32 = 253;
/// The transmitter's arm status, or a position, older than this is stale.
/// ArduPilot's own limit is 3 s.
pub const STALE: Duration = Duration::from_secs(3);
/// How long a vehicle stays "with Remote ID" after its transmitter was last heard.
const FORGET: Duration = Duration::from_secs(30);
/// How long the vehicle's last Remote ID message is shown.
const SAID_FOR: Duration = Duration::from_secs(15);
/// The static messages (ids, description) are sent again this often.
const STATIC_EVERY: Duration = Duration::from_secs(3);
/// Seconds from 1970 to 2019-01-01, the Remote ID time base.
const EPOCH_2019: u64 = 1_546_300_800;
/// Remote ID's "unknown" altitude.
const ALT_UNKNOWN: f32 = -1000.0;

/// Which rules the operator flies under. Decides the operator id format and
/// where the operator location may come from.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum Region {
    /// United States (FAA Part 89): the operator location must be live.
    #[default]
    Faa,
    /// European Union (EASA): EU operator registration number with its
    /// checksum, and category/class may be broadcast.
    Eu,
    Other,
}

/// Where the operator location comes from.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum LocationSource {
    /// The ground station's own GPS (Fly > your position: NMEA or the
    /// computer's location).
    #[default]
    Live,
    /// The vehicle's home (takeoff) position.
    Takeoff,
    /// A point the operator entered.
    Fixed,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct FixedPoint {
    pub lat: f64,
    pub lon: f64,
    /// Metres above mean sea level, when known.
    #[serde(default)]
    pub alt: Option<f32>,
}

/// The aircraft's own id, for one vehicle.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BasicId {
    pub sysid: u8,
    /// `MAV_ODID_ID_TYPE`: 1 serial number, 2 CAA registration, 3 UTM
    /// assigned UUID, 4 specific session id.
    pub id_type: u8,
    /// `MAV_ODID_UA_TYPE`, 0 to 15.
    pub ua_type: u8,
    pub uas_id: String,
}

/// The operator's Remote ID setup. The app keeps it and hands it over at
/// start and on every change.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(default)]
pub struct Settings {
    /// Send operator location and ids to vehicles that have Remote ID.
    pub enabled: bool,
    pub region: Region,
    pub location: LocationSource,
    pub fixed: Option<FixedPoint>,
    /// As typed. For the EU, the full number with its 3 secret characters
    /// (`FIN87astrdge12k8-xyz`); only the public part is broadcast.
    pub operator_id: String,
    /// Free text, up to 23 characters ("Survey, field 4").
    pub self_id: String,
    /// EU only: `MAV_ODID_CATEGORY_EU` (0 undeclared, 1 open, 2 specific, 3 certified).
    pub eu_category: u8,
    /// EU only: `MAV_ODID_CLASS_EU` (0 undeclared, 1 = C0 ... 7 = C6).
    pub eu_class: u8,
    /// Aircraft ids, one per vehicle (by system id).
    pub basic_ids: Vec<BasicId>,
}

impl Settings {
    /// The FAA wants the live position of the operator; nothing else counts.
    pub fn effective_location(&self) -> LocationSource {
        if self.region == Region::Faa {
            LocationSource::Live
        } else {
            self.location
        }
    }
}

// ------------------------------------------------------------- validation

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum IdProblem {
    TooLong,
    /// Characters a Remote ID field can't carry (only printable ASCII).
    BadChars,
    /// Not in the format the id type or region needs.
    Format,
    /// The EU operator number's check character is wrong (a typo, or the
    /// secret part is missing or wrong).
    Checksum,
}

const BASE36: &[u8] = b"0123456789abcdefghijklmnopqrstuvwxyz";

/// Luhn mod 36 check character, as EU operator registration numbers use.
pub fn luhn36(s: &str) -> Option<char> {
    let mut factor = 2;
    let mut sum = 0u32;
    for c in s.chars().rev() {
        let v = BASE36.iter().position(|&b| b as char == c)? as u32 * factor;
        factor = if factor == 2 { 1 } else { 2 };
        sum += v / 36 + v % 36;
    }
    Some(BASE36[((36 - sum % 36) % 36) as usize] as char)
}

/// An EU-format operator number split up: the 16 public characters and the
/// 3 secret ones, in canonical case (country in capitals, the rest lower
/// case). EU and UK (`GBR`) numbers share this format: `CCC` (country) + 12
/// characters + check character, then the 3 secret characters, typed with a
/// `-`, a space or nothing in between. `None` when the text isn't shaped
/// like one.
fn eu_style_parts(s: &str) -> Option<(String, String)> {
    let c: Vec<char> = s.chars().collect();
    let (public, secret) = match c.len() {
        19 => (&c[..16], &c[16..]),
        20 if c[16] == '-' || c[16] == ' ' => (&c[..16], &c[17..]),
        _ => return None,
    };
    if !public[..3].iter().all(|c| c.is_ascii_alphabetic())
        || !public[3..]
            .iter()
            .chain(secret)
            .all(|c| c.is_ascii_alphanumeric())
    {
        return None;
    }
    let country = public[..3].iter().map(|c| c.to_ascii_uppercase());
    let rest = public[3..].iter().map(|c| c.to_ascii_lowercase());
    Some((
        country.chain(rest).collect(),
        secret.iter().map(|c| c.to_ascii_lowercase()).collect(),
    ))
}

/// Loosely shaped like an EU/UK number with (part of) its secret part:
/// country letters, about 13 characters, then a `-` or space and a few more
/// characters, or 3 letters and 14 to 17 letters/digits run together.
fn looks_eu_style(s: &str) -> bool {
    let c: Vec<char> = s.chars().collect();
    if c.len() < 4 || !c[..3].iter().all(|c| c.is_ascii_alphabetic()) {
        return false;
    }
    if let Some(i) = c.iter().position(|&c| c == '-' || c == ' ') {
        return (15..=17).contains(&i) && (1..=5).contains(&(c.len() - i - 1));
    }
    (17..=20).contains(&c.len()) && c.iter().all(|c| c.is_ascii_alphanumeric())
}

/// Check an operator id as typed and give the text to broadcast (`None`
/// when empty). An EU or UK number's 3 secret characters are never
/// broadcast, whatever region is picked and however it was typed: anything
/// shaped like one has its check character verified and only its first 16
/// characters go out.
pub fn operator_id_broadcast(region: Region, typed: &str) -> Result<Option<String>, IdProblem> {
    let s = typed.trim();
    if s.is_empty() {
        return Ok(None);
    }
    if let Some((public, secret)) = eu_style_parts(s) {
        let p: Vec<char> = public.chars().collect();
        let base: String = p[3..15].iter().collect();
        if luhn36(&format!("{base}{secret}")) != Some(p[15]) {
            return Err(IdProblem::Checksum);
        }
        return Ok(Some(public));
    }
    if looks_eu_style(s) {
        // Shaped like an EU/UK number but malformed (a wrong character, or
        // too few or too many secret characters): sending it as typed could
        // give away all or part of the secret.
        return Err(IdProblem::Format);
    }
    if !s.chars().all(|c| c.is_ascii_graphic()) {
        return Err(IdProblem::BadChars);
    }
    if region == Region::Eu {
        // Not an EU number with its secret part (missing, or wrong shape).
        return Err(IdProblem::Format);
    }
    if s.len() > 20 {
        Err(IdProblem::TooLong)
    } else {
        Ok(Some(s.to_string()))
    }
}

/// Characters a serial number may use (ANSI/CTA-2063-A: no O and no I).
fn serial_char(c: char) -> bool {
    c.is_ascii_digit() || (c.is_ascii_uppercase() && c != 'O' && c != 'I')
}

/// Check an aircraft id. A serial number (type 1) is the ANSI/CTA-2063-A
/// form: a 4-character manufacturer code, one length character (1-9, A-F
/// for 10-15), then the serial itself of that length.
pub fn check_uas_id(id_type: u8, id: &str) -> Result<(), IdProblem> {
    if id.is_empty() || !(1..=4).contains(&id_type) {
        return Err(IdProblem::Format);
    }
    if id.len() > 20 {
        return Err(IdProblem::TooLong);
    }
    if !id.chars().all(|c| c.is_ascii_graphic()) {
        return Err(IdProblem::BadChars);
    }
    if id_type == 1 {
        let c: Vec<char> = id.chars().collect();
        let len = c.get(4).and_then(|l| l.to_digit(16)).filter(|&n| n > 0);
        let ok = c.len() > 5
            && c.iter().all(|&ch| serial_char(ch))
            && len.is_some_and(|n| c.len() == 5 + n as usize);
        if !ok {
            return Err(IdProblem::Format);
        }
    }
    Ok(())
}

/// The self-id description as broadcast: printable ASCII, up to 23 characters.
pub fn clean_self_id(s: &str) -> String {
    s.trim()
        .chars()
        .filter(|c| c.is_ascii_graphic() || *c == ' ')
        .take(23)
        .collect()
}

/// A sensible aircraft type for a vehicle's HEARTBEAT type (`MAV_TYPE`).
pub fn ua_type_for(mav_type: u32) -> u8 {
    match mav_type {
        1 => 1,                         // fixed wing: aeroplane
        2..=4 | 13..=15 | 29 | 35 => 2, // multirotors and helicopters
        19..=25 => 4,                   // VTOL: hybrid lift
        7 => 10,                        // airship
        8 => 8,                         // free balloon
        9 => 12,                        // rocket
        16 => 5,                        // flapping wing: ornithopter
        17 => 7,                        // kite
        28 => 11,                       // parafoil: free fall / parachute
        _ => 15,
    }
}

// ------------------------------------------------------------------- views

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum Level {
    /// The vehicle has no Remote ID.
    #[default]
    Off,
    Ok,
    Warn,
    Error,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum LocationProblem {
    /// Live: no ground station position source runs, or it has no fix.
    NoFix,
    /// Live: the position stopped coming.
    Stale,
    /// Takeoff: the vehicle has no home position yet.
    NoHome,
    /// Fixed: no point entered.
    NotSet,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct LocationView {
    pub source: LocationSource,
    pub lat: Option<f64>,
    pub lon: Option<f64>,
    pub alt: Option<f32>,
    pub problem: Option<LocationProblem>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ArmStatusView {
    pub good: bool,
    /// The transmitter's reason when not good.
    pub error: String,
    pub age_ms: u64,
    pub stale: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct VehicleParams {
    /// ArduPilot `DID_ENABLE`.
    pub enable: Option<f64>,
    /// ArduPilot `DID_MAVPORT` (serial port of the transmitter, -1 none).
    pub mav_port: Option<f64>,
    /// ArduPilot `DID_CANDRIVER` (0 none).
    pub can_driver: Option<f64>,
    /// ArduPilot `DID_OPTIONS` bit 0: no arming without Remote ID.
    pub enforce: bool,
    /// PX4 `COM_ARM_ODID` (0 off, 1 warn, 2 enforce).
    pub px4_arm: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Default)]
pub struct RemoteIdView {
    pub sysid: u8,
    pub level: Level,
    /// The vehicle has Remote ID: it is turned on in its parameters, or a
    /// transmitter was heard.
    pub fitted: bool,
    pub enabled: bool,
    pub params: Option<VehicleParams>,
    pub arm_status: Option<ArmStatusView>,
    pub location: Option<LocationView>,
    /// What goes out as the operator id; `None` when empty or invalid.
    pub operator_id: Option<String>,
    pub operator_id_problem: Option<IdProblem>,
    pub basic_id: Option<BasicId>,
    pub basic_id_problem: Option<IdProblem>,
    pub self_id: String,
    /// ms since the operator location was last sent to this vehicle.
    pub sent_age_ms: Option<u64>,
    /// The vehicle's latest Remote ID message (pre-arm failure, lost
    /// transmitter...), for 15 s.
    pub vehicle_says: Option<String>,
    /// What the aircraft type would be from the vehicle's HEARTBEAT.
    pub suggested_ua_type: u8,
}

// ------------------------------------------------------------------- store

#[derive(Default)]
pub(crate) struct Store {
    settings: Settings,
    /// Per vehicle: the transmitter's last arm status (when, status, error).
    arm: HashMap<u8, (Instant, u8, String)>,
    /// Per vehicle: its last Remote ID text message.
    said: HashMap<u8, (Instant, String)>,
    /// Per vehicle: when the operator location / static messages last went out.
    sent: HashMap<u8, Instant>,
    static_sent: HashMap<u8, Instant>,
}

/// The operator location as it goes out (lat, lon, alt), or why not.
pub(crate) fn operator_location(
    settings: &Settings,
    ground: Option<(&crate::ground::Fix, Instant)>,
    home: Option<(f64, f64)>,
    now: Instant,
) -> LocationView {
    let source = settings.effective_location();
    let mut v = LocationView {
        source,
        lat: None,
        lon: None,
        alt: None,
        problem: None,
    };
    let mut set = |lat: f64, lon: f64, alt: Option<f32>| {
        v.lat = Some(lat);
        v.lon = Some(lon);
        v.alt = alt;
    };
    let problem = match source {
        LocationSource::Live => match ground {
            Some((f, _)) if f.quality == FixQuality::None => Some(LocationProblem::NoFix),
            Some((_, at)) if now.saturating_duration_since(at) > STALE => {
                Some(LocationProblem::Stale)
            }
            Some((f, _)) => {
                set(f.lat, f.lon, f.alt_msl);
                None
            }
            None => Some(LocationProblem::NoFix),
        },
        LocationSource::Takeoff => match home {
            Some((lat, lon)) => {
                set(lat, lon, None);
                None
            }
            None => Some(LocationProblem::NoHome),
        },
        LocationSource::Fixed => match settings.fixed {
            Some(p) => {
                set(p.lat, p.lon, p.alt);
                None
            }
            None => Some(LocationProblem::NotSet),
        },
    };
    v.problem = problem;
    v
}

fn location_type(s: LocationSource) -> MavOdidOperatorLocationType {
    match s {
        LocationSource::Live => {
            MavOdidOperatorLocationType::MAV_ODID_OPERATOR_LOCATION_TYPE_LIVE_GNSS
        }
        LocationSource::Takeoff => {
            MavOdidOperatorLocationType::MAV_ODID_OPERATOR_LOCATION_TYPE_TAKEOFF
        }
        LocationSource::Fixed => MavOdidOperatorLocationType::MAV_ODID_OPERATOR_LOCATION_TYPE_FIXED,
    }
}

fn fixed<const N: usize>(s: &str) -> [u8; N] {
    let mut b = [0u8; N];
    for (d, c) in b.iter_mut().zip(s.bytes()) {
        *d = c;
    }
    b
}

/// `OPEN_DRONE_ID_SYSTEM` for one vehicle.
pub(crate) fn system_message(
    settings: &Settings,
    loc: &LocationView,
    sysid: u8,
    unix_s: u64,
) -> Option<MavMessage> {
    let (lat, lon) = (loc.lat?, loc.lon?);
    let eu = settings.region == Region::Eu;
    Some(MavMessage::OPEN_DRONE_ID_SYSTEM(
        OPEN_DRONE_ID_SYSTEM_DATA {
            operator_latitude: (lat * 1e7).round() as i32,
            operator_longitude: (lon * 1e7).round() as i32,
            area_ceiling: ALT_UNKNOWN,
            area_floor: ALT_UNKNOWN,
            operator_altitude_geo: loc.alt.unwrap_or(ALT_UNKNOWN),
            timestamp: unix_s.saturating_sub(EPOCH_2019) as u32,
            area_count: 1,
            area_radius: 0,
            target_system: sysid,
            // All components: the autopilot keeps it and passes it on to its
            // transmitter; a transmitter on the same link takes it directly.
            target_component: 0,
            id_or_mac: [0; 20],
            operator_location_type: location_type(loc.source),
            classification_type: if eu {
                MavOdidClassificationType::MAV_ODID_CLASSIFICATION_TYPE_EU
            } else {
                MavOdidClassificationType::MAV_ODID_CLASSIFICATION_TYPE_UNDECLARED
            },
            category_eu: num_traits::FromPrimitive::from_u8(if eu {
                settings.eu_category
            } else {
                0
            })
            .unwrap_or(MavOdidCategoryEu::MAV_ODID_CATEGORY_EU_UNDECLARED),
            class_eu: num_traits::FromPrimitive::from_u8(if eu { settings.eu_class } else { 0 })
                .unwrap_or(MavOdidClassEu::MAV_ODID_CLASS_EU_UNDECLARED),
        },
    ))
}

/// The static messages for one vehicle: operator id, self id and its basic id.
pub(crate) fn static_messages(settings: &Settings, sysid: u8) -> Vec<MavMessage> {
    let mut out = Vec::new();
    if let Ok(Some(op)) = operator_id_broadcast(settings.region, &settings.operator_id) {
        out.push(MavMessage::OPEN_DRONE_ID_OPERATOR_ID(
            OPEN_DRONE_ID_OPERATOR_ID_DATA {
                target_system: sysid,
                target_component: 0,
                id_or_mac: [0; 20],
                operator_id_type: MavOdidOperatorIdType::MAV_ODID_OPERATOR_ID_TYPE_CAA,
                operator_id: fixed::<20>(&op).into(),
            },
        ));
    }
    let desc = clean_self_id(&settings.self_id);
    if !desc.is_empty() {
        out.push(MavMessage::OPEN_DRONE_ID_SELF_ID(
            OPEN_DRONE_ID_SELF_ID_DATA {
                target_system: sysid,
                target_component: 0,
                id_or_mac: [0; 20],
                description_type: MavOdidDescType::MAV_ODID_DESC_TYPE_TEXT,
                description: fixed::<23>(&desc).into(),
            },
        ));
    }
    if let Some(b) = settings.basic_ids.iter().find(|b| b.sysid == sysid) {
        if check_uas_id(b.id_type, &b.uas_id).is_ok() && b.ua_type <= 15 {
            out.push(MavMessage::OPEN_DRONE_ID_BASIC_ID(
                OPEN_DRONE_ID_BASIC_ID_DATA {
                    target_system: sysid,
                    target_component: 0,
                    id_or_mac: [0; 20],
                    id_type: num_traits::FromPrimitive::from_u8(b.id_type)
                        .unwrap_or(MavOdidIdType::MAV_ODID_ID_TYPE_NONE),
                    ua_type: num_traits::FromPrimitive::from_u8(b.ua_type)
                        .unwrap_or(MavOdidUaType::MAV_ODID_UA_TYPE_NONE),
                    uas_id: fixed::<20>(&b.uas_id),
                },
            ));
        }
    }
    out
}

fn unix_now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// A vehicle text that is about Remote ID.
fn is_rid_text(t: &str) -> bool {
    t.contains("OpenDroneID") || t.contains("ODID")
}

impl Gcs {
    /// Replace the Remote ID setup. Sending starts (or stops) at the next tick.
    pub fn remote_id_configure(&self, settings: Settings) {
        let mut s = self.inner.remote_id.lock().unwrap();
        if s.settings != settings {
            // New ids go out at once, not up to 3 s later.
            s.static_sent.clear();
            // What the vehicle said was about the old setup.
            s.said.clear();
        }
        s.settings = settings;
    }

    pub fn remote_id_settings(&self) -> Settings {
        self.inner.remote_id.lock().unwrap().settings.clone()
    }

    fn rid_ground(&self) -> Option<(crate::ground::Fix, Instant)> {
        self.inner
            .ground_live
            .lock()
            .unwrap()
            .last()
            .map(|p| (p.fix, p.at))
    }

    /// Remote ID on the active vehicle.
    pub fn remote_id(&self) -> RemoteIdView {
        let (sys, _) = self.target();
        if sys == 0 {
            return RemoteIdView::default();
        }
        let fw = self.firmware();
        let params = match fw {
            Firmware::ArduPilot => self.param("DID_ENABLE").map(|e| VehicleParams {
                enable: Some(e),
                mav_port: self.param("DID_MAVPORT"),
                can_driver: self.param("DID_CANDRIVER"),
                enforce: self.param("DID_OPTIONS").unwrap_or(0.0) as i64 & 1 != 0,
                px4_arm: None,
            }),
            Firmware::Px4 => self.param("COM_ARM_ODID").map(|a| VehicleParams {
                enable: None,
                mav_port: None,
                can_driver: None,
                enforce: a >= 2.0,
                px4_arm: Some(a),
            }),
            Firmware::Generic | Firmware::Inav | Firmware::Betaflight => None,
        };
        let (home, mav_type) = {
            let st = self.inner.state.lock().unwrap();
            let t = &st.telemetry;
            (t.has_home.then_some((t.home_lat, t.home_lon)), t.mav_type)
        };
        let ground = self.rid_ground();
        let now = Instant::now();
        let s = self.inner.remote_id.lock().unwrap();
        let arm_status = s.arm.get(&sys).map(|(at, st, err)| {
            let age = now.saturating_duration_since(*at);
            ArmStatusView {
                good: *st == 0,
                error: err.clone(),
                age_ms: age.as_millis() as u64,
                stale: age > STALE,
            }
        });
        let heard = s
            .arm
            .get(&sys)
            .is_some_and(|(at, _, _)| now.saturating_duration_since(*at) < FORGET);
        let turned_on = params
            .as_ref()
            .is_some_and(|p| p.enable.unwrap_or(0.0) >= 1.0 || p.px4_arm.unwrap_or(0.0) >= 1.0);
        let fitted = heard || turned_on;
        let location = operator_location(
            &s.settings,
            ground.as_ref().map(|(f, at)| (f, *at)),
            home,
            now,
        );
        let (operator_id, operator_id_problem) =
            match operator_id_broadcast(s.settings.region, &s.settings.operator_id) {
                Ok(v) => (v, None),
                Err(p) => (None, Some(p)),
            };
        let basic_id = s
            .settings
            .basic_ids
            .iter()
            .find(|b| b.sysid == sys)
            .cloned();
        let basic_id_problem = basic_id
            .as_ref()
            .and_then(|b| check_uas_id(b.id_type, &b.uas_id).err());
        let vehicle_says = s
            .said
            .get(&sys)
            .filter(|(at, _)| now.saturating_duration_since(*at) < SAID_FOR)
            .map(|(_, t)| t.clone());
        let sent_age = s.sent.get(&sys).map(|t| now.saturating_duration_since(*t));
        let mut v = RemoteIdView {
            sysid: sys,
            level: Level::Off,
            fitted,
            enabled: s.settings.enabled,
            params,
            arm_status,
            location: Some(location),
            operator_id,
            operator_id_problem,
            basic_id,
            basic_id_problem,
            self_id: clean_self_id(&s.settings.self_id),
            sent_age_ms: sent_age.map(|a| a.as_millis() as u64),
            vehicle_says,
            suggested_ua_type: ua_type_for(mav_type),
        };
        v.level = level(&v, sent_age);
        v
    }

    /// Once a second: operator location to every vehicle with Remote ID,
    /// and the ids every few seconds.
    pub(crate) fn remote_id_tick(&self) {
        if self.is_replaying() {
            return;
        }
        let settings = {
            let s = self.inner.remote_id.lock().unwrap();
            if !s.settings.enabled {
                return;
            }
            s.settings.clone()
        };
        let active = self.target().0;
        let active_on = active != 0
            && (self.param("DID_ENABLE").unwrap_or(0.0) >= 1.0
                || self.param("COM_ARM_ODID").unwrap_or(0.0) >= 1.0);
        let ground = self.rid_ground();
        let now = Instant::now();
        let unix = unix_now();
        let vehicles: Vec<(u8, Option<(f64, f64)>)> = {
            let s = self.inner.remote_id.lock().unwrap();
            self.fleet()
                .into_iter()
                .filter(|v| {
                    (v.sysid == active && active_on)
                        || s.arm
                            .get(&v.sysid)
                            .is_some_and(|(at, _, _)| now.saturating_duration_since(*at) < FORGET)
                })
                .map(|v| (v.sysid, v.has_home.then_some((v.home_lat, v.home_lon))))
                .collect()
        };
        for (sysid, home) in vehicles {
            let Some(conn) = self.inner.fleet.lock().unwrap().conn_of(sysid) else {
                continue;
            };
            let loc = operator_location(
                &settings,
                ground.as_ref().map(|(f, at)| (f, *at)),
                home,
                now,
            );
            if let Some(m) = system_message(&settings, &loc, sysid, unix) {
                if self.tx(&conn, &m).is_ok() {
                    self.inner.remote_id.lock().unwrap().sent.insert(sysid, now);
                }
            }
            let due = {
                let s = self.inner.remote_id.lock().unwrap();
                s.static_sent
                    .get(&sysid)
                    .is_none_or(|t| now.saturating_duration_since(*t) >= STATIC_EVERY)
            };
            if due {
                for m in static_messages(&settings, sysid) {
                    let _ = self.tx(&conn, &m);
                }
                self.inner
                    .remote_id
                    .lock()
                    .unwrap()
                    .static_sent
                    .insert(sysid, now);
            }
        }
    }

    /// A raw frame from a link: the transmitter's arm status, and the
    /// autopilot's Remote ID messages, from any vehicle.
    pub(crate) fn remote_id_on_raw(&self, raw: &MAVLinkMessageRaw) {
        let id = raw.message_id();
        if id != MSG_ARM_STATUS && id != MSG_STATUSTEXT {
            return;
        }
        let sys = raw.system_id() as u8;
        if sys == 0 {
            return;
        }
        let Ok(msg) = MavMessage::parse(mavlink::MavlinkVersion::V2, id, raw.payload()) else {
            return;
        };
        let now = Instant::now();
        match msg {
            MavMessage::OPEN_DRONE_ID_ARM_STATUS(a) => {
                let err = a.error.to_str().unwrap_or("").trim().to_string();
                self.inner
                    .remote_id
                    .lock()
                    .unwrap()
                    .arm
                    .insert(sys, (now, a.status as u8, err));
            }
            MavMessage::STATUSTEXT(t) => {
                let text = t.text.to_str().unwrap_or("").trim().to_string();
                if is_rid_text(&text) {
                    self.inner
                        .remote_id
                        .lock()
                        .unwrap()
                        .said
                        .insert(sys, (now, text));
                }
            }
            _ => {}
        }
    }
}

/// The top bar colour: red when the vehicle won't fly legally (or won't
/// arm), amber when something is missing that the transmitter may cover.
fn level(v: &RemoteIdView, sent_age: Option<Duration>) -> Level {
    if !v.fitted {
        return Level::Off;
    }
    let transmitter_ok = v.arm_status.as_ref().is_some_and(|a| a.good && !a.stale);
    let location_ok = v.location.as_ref().is_some_and(|l| l.problem.is_none());
    let sending = v.enabled && sent_age.is_some_and(|a| a <= STALE + Duration::from_secs(1));
    // The vehicle's own messages are shown, but don't set the colour: they
    // lag behind (a pre-arm failure stays on screen after it is fixed).
    if !transmitter_ok || !location_ok || !sending || v.operator_id_problem.is_some() {
        return Level::Error;
    }
    if v.operator_id.is_none() || v.basic_id.is_none() || v.basic_id_problem.is_some() {
        return Level::Warn;
    }
    Level::Ok
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ground::Fix;

    #[test]
    fn eu_operator_ids() {
        // The EASA example number.
        assert_eq!(
            operator_id_broadcast(Region::Eu, "FIN87astrdge12k8-xyz"),
            Ok(Some("FIN87astrdge12k8".into()))
        );
        assert_eq!(
            operator_id_broadcast(Region::Eu, "FIN87astrdge12k9-xyz"),
            Err(IdProblem::Checksum)
        );
        // Without the secret part it can't be checked.
        assert_eq!(
            operator_id_broadcast(Region::Eu, "FIN87astrdge12k8"),
            Err(IdProblem::Format)
        );
        // Case is forgiven and put back to the canonical form.
        assert_eq!(
            operator_id_broadcast(Region::Eu, "fin87ASTRDGE12K8-XYZ"),
            Ok(Some("FIN87astrdge12k8".into()))
        );
        assert_eq!(operator_id_broadcast(Region::Eu, "  "), Ok(None));
    }

    /// The 3 secret characters must never go out, whatever region is picked
    /// and however the number was typed (UK numbers use the same format).
    #[test]
    fn secret_part_never_broadcast() {
        let uk = format!("GBR87astrdge12k{}", luhn36("87astrdge12kabc").unwrap());
        for region in [Region::Eu, Region::Faa, Region::Other] {
            for typed in [
                "FIN87astrdge12k8-xyz",
                "FIN87astrdge12k8xyz",
                "FIN87astrdge12k8 xyz",
                " FIN87astrdge12k8-xyz ",
            ] {
                assert_eq!(
                    operator_id_broadcast(region, typed),
                    Ok(Some("FIN87astrdge12k8".into())),
                    "{region:?} {typed:?}"
                );
            }
            for typed in [format!("{uk}-abc"), format!("{uk}abc")] {
                assert_eq!(
                    operator_id_broadcast(region, &typed),
                    Ok(Some(uk.clone())),
                    "{region:?} {typed:?}"
                );
            }
            // A typo in the secret part: send nothing rather than the secret.
            assert_eq!(
                operator_id_broadcast(region, "FIN87astrdge12k8xya"),
                Err(IdProblem::Checksum),
                "{region:?}"
            );
            assert_eq!(
                operator_id_broadcast(region, "FIN87astrdge12k8-xya"),
                Err(IdProblem::Checksum),
                "{region:?}"
            );
        }
        // Malformed EU/UK-shaped numbers are refused rather than sent as
        // typed, which would leak (part of) the secret.
        for region in [Region::Eu, Region::Faa, Region::Other] {
            for typed in [
                "FIN87astrdge12k!-xyz",
                "FIN87astrdge12k8-xy",
                "FIN87astrdge12k8-xyzw",
                "FIN87astrdge12k8xy",
                "FIN87astrdge12k8x",
                "FIN87astrdge12k-xyz",
                "FIN87astrdge12k8 xy",
            ] {
                assert_eq!(
                    operator_id_broadcast(region, typed),
                    Err(IdProblem::Format),
                    "{region:?} {typed:?}"
                );
            }
        }
        // The public part alone is fine outside the EU setting.
        assert_eq!(
            operator_id_broadcast(Region::Other, "GBR87astrdge12k8"),
            Ok(Some("GBR87astrdge12k8".into()))
        );
    }

    #[test]
    fn faa_operator_ids() {
        assert_eq!(
            operator_id_broadcast(Region::Faa, " FA3XYZ1234 "),
            Ok(Some("FA3XYZ1234".into()))
        );
        assert_eq!(
            operator_id_broadcast(Region::Faa, "ABCDEFGHIJKLMNOPQRSTU"),
            Err(IdProblem::TooLong)
        );
        assert_eq!(
            operator_id_broadcast(Region::Other, "ÆØÅ"),
            Err(IdProblem::BadChars)
        );
    }

    #[test]
    fn luhn36_known() {
        assert_eq!(luhn36("87astrdge12kxyz"), Some('8'));
        assert_eq!(luhn36("A"), None);
    }

    #[test]
    fn serial_numbers() {
        // Manufacturer 1596, length F (15), 15 characters.
        assert_eq!(check_uas_id(1, "1596F3A9B2K7XYZ12345"), Ok(()));
        assert_eq!(check_uas_id(1, "15963ABC"), Ok(()));
        // Length character says 4, there are 3.
        assert_eq!(check_uas_id(1, "15964ABC"), Err(IdProblem::Format));
        // O and I are not allowed.
        assert_eq!(check_uas_id(1, "1596300O"), Err(IdProblem::Format));
        assert_eq!(check_uas_id(1, "1596"), Err(IdProblem::Format));
        assert_eq!(check_uas_id(2, "FIN-OP-1234"), Ok(()));
        assert_eq!(check_uas_id(2, ""), Err(IdProblem::Format));
        assert_eq!(check_uas_id(0, "X"), Err(IdProblem::Format));
        assert_eq!(
            check_uas_id(2, "ABCDEFGHIJKLMNOPQRSTU"),
            Err(IdProblem::TooLong)
        );
    }

    #[test]
    fn ua_types() {
        assert_eq!(ua_type_for(2), 2); // quad
        assert_eq!(ua_type_for(1), 1); // plane
        assert_eq!(ua_type_for(8), 8); // free balloon
        assert_eq!(ua_type_for(9), 12); // rocket
        assert_eq!(ua_type_for(22), 4); // VTOL
        assert_eq!(ua_type_for(10), 15); // rover: other
    }

    fn fix(q: FixQuality) -> Fix {
        Fix {
            lat: 60.1,
            lon: 10.2,
            alt_msl: Some(120.0),
            quality: q,
            sats: None,
            hdop: None,
            accuracy: None,
            speed: 0.0,
            course: None,
            age_ms: 0,
        }
    }

    #[test]
    fn location_sources() {
        let now = Instant::now();
        let mut s = Settings {
            enabled: true,
            region: Region::Faa,
            location: LocationSource::Fixed,
            ..Default::default()
        };
        let f = fix(FixQuality::Fix3d);
        // FAA: always live, whatever was chosen.
        let l = operator_location(&s, Some((&f, now)), Some((1.0, 2.0)), now);
        assert_eq!(l.source, LocationSource::Live);
        assert_eq!((l.lat, l.alt, l.problem), (Some(60.1), Some(120.0), None));
        let old = now - Duration::from_secs(5);
        let l = operator_location(&s, Some((&f, old)), None, now);
        assert_eq!(l.problem, Some(LocationProblem::Stale));
        assert!(system_message(&s, &l, 1, 0).is_none());
        let nf = fix(FixQuality::None);
        let l = operator_location(&s, Some((&nf, now)), None, now);
        assert_eq!(l.problem, Some(LocationProblem::NoFix));

        s.region = Region::Eu;
        let l = operator_location(&s, None, None, now);
        assert_eq!(l.problem, Some(LocationProblem::NotSet));
        s.fixed = Some(FixedPoint {
            lat: 59.0,
            lon: 11.0,
            alt: None,
        });
        let l = operator_location(&s, None, None, now);
        assert_eq!(l.lat, Some(59.0));
        s.location = LocationSource::Takeoff;
        let l = operator_location(&s, None, None, now);
        assert_eq!(l.problem, Some(LocationProblem::NoHome));
        let l = operator_location(&s, None, Some((58.5, 9.5)), now);
        assert_eq!((l.lat, l.lon), (Some(58.5), Some(9.5)));
    }

    #[test]
    fn system_message_fields() {
        let s = Settings {
            enabled: true,
            region: Region::Eu,
            location: LocationSource::Fixed,
            fixed: Some(FixedPoint {
                lat: 59.123_456_7,
                lon: -10.5,
                alt: Some(42.0),
            }),
            eu_category: 1,
            eu_class: 3,
            ..Default::default()
        };
        let l = operator_location(&s, None, None, Instant::now());
        let MavMessage::OPEN_DRONE_ID_SYSTEM(m) =
            system_message(&s, &l, 7, EPOCH_2019 + 100).unwrap()
        else {
            panic!()
        };
        assert_eq!(m.operator_latitude, 591_234_567);
        assert_eq!(m.operator_longitude, -105_000_000);
        assert_eq!(m.operator_altitude_geo, 42.0);
        assert_eq!(m.timestamp, 100);
        assert_eq!(m.target_system, 7);
        assert_eq!(
            m.operator_location_type,
            MavOdidOperatorLocationType::MAV_ODID_OPERATOR_LOCATION_TYPE_FIXED
        );
        assert_eq!(
            m.classification_type,
            MavOdidClassificationType::MAV_ODID_CLASSIFICATION_TYPE_EU
        );
        assert_eq!(m.category_eu, MavOdidCategoryEu::MAV_ODID_CATEGORY_EU_OPEN);
        assert_eq!(m.class_eu, MavOdidClassEu::MAV_ODID_CLASS_EU_CLASS_2);
        assert_eq!(m.area_count, 1);
    }

    #[test]
    fn static_messages_only_what_is_valid() {
        let mut s = Settings {
            region: Region::Eu,
            operator_id: "FIN87astrdge12k8-xyz".into(),
            self_id: "  Survey, field 4 — north  ".into(),
            basic_ids: vec![BasicId {
                sysid: 3,
                id_type: 1,
                ua_type: 2,
                uas_id: "15963ABC".into(),
            }],
            ..Default::default()
        };
        let m = static_messages(&s, 3);
        assert_eq!(m.len(), 3);
        let MavMessage::OPEN_DRONE_ID_OPERATOR_ID(op) = &m[0] else {
            panic!()
        };
        assert_eq!(op.operator_id.to_str().unwrap(), "FIN87astrdge12k8");
        let MavMessage::OPEN_DRONE_ID_SELF_ID(d) = &m[1] else {
            panic!()
        };
        assert_eq!(d.description.to_str().unwrap(), "Survey, field 4  north");
        let MavMessage::OPEN_DRONE_ID_BASIC_ID(b) = &m[2] else {
            panic!()
        };
        assert_eq!(&b.uas_id[..8], b"15963ABC");
        assert_eq!(
            b.ua_type,
            MavOdidUaType::MAV_ODID_UA_TYPE_HELICOPTER_OR_MULTIROTOR
        );
        // Another vehicle gets no basic id; a bad operator id is not sent.
        s.operator_id = "FIN87astrdge12k9-xyz".into();
        s.self_id.clear();
        assert!(static_messages(&s, 4).is_empty());
    }

    #[test]
    fn levels() {
        let good = RemoteIdView {
            sysid: 1,
            fitted: true,
            enabled: true,
            arm_status: Some(ArmStatusView {
                good: true,
                error: String::new(),
                age_ms: 500,
                stale: false,
            }),
            location: Some(LocationView {
                source: LocationSource::Live,
                lat: Some(1.0),
                lon: Some(1.0),
                alt: None,
                problem: None,
            }),
            operator_id: Some("X".into()),
            basic_id: Some(BasicId {
                sysid: 1,
                id_type: 2,
                ua_type: 2,
                uas_id: "X".into(),
            }),
            ..Default::default()
        };
        let sent = Some(Duration::from_millis(400));
        assert_eq!(level(&good, sent), Level::Ok);
        assert_eq!(level(&good, None), Level::Error);
        let mut v = good.clone();
        v.basic_id = None;
        assert_eq!(level(&v, sent), Level::Warn);
        let mut v = good.clone();
        v.arm_status.as_mut().unwrap().good = false;
        assert_eq!(level(&v, sent), Level::Error);
        let mut v = good.clone();
        v.operator_id_problem = Some(IdProblem::Checksum);
        assert_eq!(level(&v, sent), Level::Error);
        let mut v = good;
        v.fitted = false;
        assert_eq!(level(&v, sent), Level::Off);
    }
}
