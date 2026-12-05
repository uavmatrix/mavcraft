//! ADS-B transponder (ADS-B out) on the active vehicle: what the autopilot
//! reports about it, and the operator's controls (squawk, mode, IDENT,
//! emergency).
//!
//! ArduPilot only, because only ArduPilot passes these controls on:
//! * `ADSB_TYPE` says which transponder driver runs. Live control goes
//!   through `UAVIONIX_ADSB_OUT_CONTROL`, which the uAvionix UCP (3) and
//!   Sagetech MX (4) drivers act on. The uAvionix MAVLink driver (1) and the
//!   old Sagetech driver (2) take their squawk from `ADSB_SQUAWK` and have no
//!   mode, IDENT or emergency control, so for them control is refused.
//! * `UAVIONIX_ADSB_OUT_STATUS` is what the transponder last reported
//!   (UCP fills it in; for the MX only the fault bits mean something).
//! * `UAVIONIX_ADSB_TRANSCEIVER_HEALTH_REPORT` comes from a MAVLink
//!   transceiver (uAvionix ping) about every second.
//!
//! The control message replaces every control field at once, so each send
//! carries the whole state the operator sees: squawk, mode and emergency.
//! IDENT is a pulse: the transponder holds it for about 18 seconds itself.

use std::time::{Duration, Instant};

use mavlink::dialects::ardupilotmega::*;
use mavlink::MAVLinkMessageRaw;
use serde::{Deserialize, Serialize};

use crate::autopilot::Firmware;
use crate::gcs::Gcs;
use crate::Error;

pub const MSG_OUT_STATUS: u32 = 10008;
/// A status or health report older than this is shown as stale.
pub const STALE: Duration = Duration::from_secs(5);
/// How long an IDENT shows as active after the button, when the
/// transponder does not report it.
pub const IDENT_HOLD: Duration = Duration::from_secs(18);
/// Ask for the status stream again after this long without one.
const STATUS_ASK_EVERY: Duration = Duration::from_secs(10);

/// Which transponder driver the autopilot runs (`ADSB_TYPE`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum Kind {
    /// Not ArduPilot, or no `ADSB_TYPE` parameter.
    #[default]
    None,
    /// `ADSB_TYPE` 0.
    Off,
    UavionixMavlink,
    Sagetech,
    UavionixUcp,
    SagetechMxs,
    /// A value this build does not know.
    Unknown,
}

impl Kind {
    pub fn from_param(fw: Firmware, adsb_type: Option<f64>) -> Kind {
        if fw != Firmware::ArduPilot {
            return Kind::None;
        }
        match adsb_type.map(|v| v.round() as i64) {
            None => Kind::None,
            Some(0) => Kind::Off,
            Some(1) => Kind::UavionixMavlink,
            Some(2) => Kind::Sagetech,
            Some(3) => Kind::UavionixUcp,
            Some(4) => Kind::SagetechMxs,
            Some(_) => Kind::Unknown,
        }
    }

    /// The driver acts on `UAVIONIX_ADSB_OUT_CONTROL`.
    pub fn controllable(self) -> bool {
        matches!(self, Kind::UavionixUcp | Kind::SagetechMxs)
    }
}

/// Transponder mode, as on a cockpit control head.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Mode {
    /// Powered, not replying and not transmitting.
    Standby,
    /// Mode A and S replies and ADS-B out, no altitude (Mode C).
    On,
    /// Mode A, C and S replies and ADS-B out with altitude.
    Alt,
}

impl Mode {
    fn control_bits(self) -> UavionixAdsbOutControlState {
        use UavionixAdsbOutControlState as S;
        match self {
            Mode::Standby => S::empty(),
            Mode::On => {
                S::UAVIONIX_ADSB_OUT_CONTROL_STATE_MODE_A_ENABLED
                    | S::UAVIONIX_ADSB_OUT_CONTROL_STATE_MODE_S_ENABLED
                    | S::UAVIONIX_ADSB_OUT_CONTROL_STATE_1090ES_TX_ENABLED
            }
            Mode::Alt => {
                S::UAVIONIX_ADSB_OUT_CONTROL_STATE_MODE_A_ENABLED
                    | S::UAVIONIX_ADSB_OUT_CONTROL_STATE_MODE_C_ENABLED
                    | S::UAVIONIX_ADSB_OUT_CONTROL_STATE_MODE_S_ENABLED
                    | S::UAVIONIX_ADSB_OUT_CONTROL_STATE_1090ES_TX_ENABLED
            }
        }
    }

    /// The mode a status report's flags describe; `None` for a mix that is
    /// none of the three (the transponder set it some other way).
    pub fn from_status(state: u8) -> Option<Mode> {
        let a = state & 16 != 0;
        let c = state & 32 != 0;
        let s = state & 64 != 0;
        let es = state & 128 != 0;
        match (a, c, s, es) {
            (false, false, false, false) => Some(Mode::Standby),
            (true, false, true, true) => Some(Mode::On),
            (true, true, true, true) => Some(Mode::Alt),
            _ => None,
        }
    }
}

/// ADS-B emergency status (`UAVIONIX_ADSB_EMERGENCY_STATUS`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum Emergency {
    #[default]
    None,
    General,
    Lifeguard,
    MinimumFuel,
    NoComm,
    UnlawfulInterference,
    Downed,
}

impl Emergency {
    fn wire(self) -> UavionixAdsbEmergencyStatus {
        use UavionixAdsbEmergencyStatus as E;
        match self {
            Emergency::None => E::UAVIONIX_ADSB_OUT_NO_EMERGENCY,
            Emergency::General => E::UAVIONIX_ADSB_OUT_GENERAL_EMERGENCY,
            Emergency::Lifeguard => E::UAVIONIX_ADSB_OUT_LIFEGUARD_EMERGENCY,
            Emergency::MinimumFuel => E::UAVIONIX_ADSB_OUT_MINIMUM_FUEL_EMERGENCY,
            Emergency::NoComm => E::UAVIONIX_ADSB_OUT_NO_COMM_EMERGENCY,
            Emergency::UnlawfulInterference => E::UAVIONIX_ADSB_OUT_UNLAWFUL_INTERFERANCE_EMERGENCY,
            Emergency::Downed => E::UAVIONIX_ADSB_OUT_DOWNED_AIRCRAFT_EMERGENCY,
        }
    }
}

/// What the operator asks the transponder to do. Always the whole state.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct Control {
    /// Mode A code as its four octal digits read as a decimal number
    /// (7000 is code 7000), the way ArduPilot passes it on.
    pub squawk: u16,
    pub mode: Mode,
    #[serde(default)]
    pub emergency: Emergency,
    /// Press IDENT with this send.
    #[serde(default)]
    pub ident: bool,
}

/// A squawk is four digits 0 to 7.
pub fn valid_squawk(code: u16) -> bool {
    code <= 7777 && {
        let mut c = code;
        (0..4).all(|_| {
            let ok = c % 10 <= 7;
            c /= 10;
            ok
        })
    }
}

/// Callsign / flight id as the transponder takes it: A-Z, 0-9 and space,
/// up to 8 characters.
pub fn clean_callsign(s: &str) -> String {
    s.trim()
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == ' ')
        .map(|c| c.to_ascii_uppercase())
        .take(8)
        .collect()
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct StatusView {
    pub age_ms: u64,
    pub stale: bool,
    pub squawk: u16,
    /// `None`: the flags are none of standby/on/alt.
    pub mode: Option<Mode>,
    pub state: u8,
    pub ident: bool,
    pub on_ground: bool,
    pub interrogated: bool,
    /// Navigation integrity category, 0 to 11 (0: unknown).
    pub nic: u8,
    /// Navigation accuracy category for position, 0 to 11 (0: unknown).
    pub nacp: u8,
    pub temp_c: u8,
    pub fault: u8,
    pub flight_id: String,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct HealthView {
    pub age_ms: u64,
    pub stale: bool,
    pub ok: bool,
    pub tx_fail: bool,
    pub rx_fail: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct CommandedView {
    pub control: Control,
    pub age_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Default)]
pub struct TransponderView {
    pub sysid: u8,
    pub kind: Kind,
    /// Squawk, mode, IDENT and emergency can be set from here.
    pub controllable: bool,
    pub status: Option<StatusView>,
    pub health: Option<HealthView>,
    /// What this ground station last sent.
    pub commanded: Option<CommandedView>,
    /// IDENT is on: reported, or pressed less than 18 s ago.
    pub ident_active: bool,
}

#[derive(Debug, Clone)]
struct Status {
    at: Instant,
    squawk: u16,
    state: u8,
    nic_nacp: u8,
    temp: u8,
    fault: u8,
    flight_id: String,
}

#[derive(Default)]
pub(crate) struct Store {
    sysid: u8,
    status: Option<Status>,
    health: Option<(Instant, u8)>,
    commanded: Option<(Instant, Control)>,
    ident_at: Option<Instant>,
    last_ask: Option<Instant>,
}

impl Store {
    fn for_vehicle(&mut self, sysid: u8) {
        if self.sysid != sysid {
            *self = Store {
                sysid,
                ..Default::default()
            };
        }
    }

    fn view(&self, kind: Kind, now: Instant) -> TransponderView {
        let age = |t: Instant| now.saturating_duration_since(t);
        let status = self.status.as_ref().map(|s| {
            let a = age(s.at);
            StatusView {
                age_ms: a.as_millis() as u64,
                stale: a > STALE,
                squawk: s.squawk,
                mode: Mode::from_status(s.state),
                state: s.state,
                ident: s.state & 8 != 0,
                on_ground: s.state & 1 != 0,
                interrogated: s.state & 2 != 0,
                nic: s.nic_nacp & 0x0f,
                nacp: s.nic_nacp >> 4,
                temp_c: s.temp,
                fault: s.fault,
                flight_id: s.flight_id.clone(),
            }
        });
        let health = self.health.map(|(at, h)| HealthView {
            age_ms: age(at).as_millis() as u64,
            stale: age(at) > STALE,
            ok: h & 1 != 0,
            tx_fail: h & 2 != 0,
            rx_fail: h & 16 != 0,
        });
        let ident_active = status.as_ref().is_some_and(|s| s.ident && !s.stale)
            || self.ident_at.is_some_and(|t| age(t) < IDENT_HOLD);
        TransponderView {
            sysid: self.sysid,
            kind,
            controllable: kind.controllable(),
            status,
            health,
            commanded: self.commanded.map(|(at, control)| CommandedView {
                control,
                age_ms: age(at).as_millis() as u64,
            }),
            ident_active,
        }
    }
}

/// Decode `UAVIONIX_ADSB_OUT_STATUS` by hand: its `NIC_NACp` field packs two
/// numbers into one byte, which the generated enum rejects, so the parser
/// drops real reports. MAVLink 2 trims trailing zero bytes.
fn decode_status(payload: &[u8], at: Instant) -> Status {
    let mut b = [0u8; 14];
    let n = payload.len().min(14);
    b[..n].copy_from_slice(&payload[..n]);
    let id = &b[6..14];
    let end = id.iter().position(|&c| c == 0).unwrap_or(8);
    Status {
        at,
        squawk: u16::from_le_bytes([b[0], b[1]]),
        state: b[2],
        nic_nacp: b[3],
        temp: b[4],
        fault: b[5],
        flight_id: String::from_utf8_lossy(&id[..end]).trim_end().to_string(),
    }
}

impl Gcs {
    /// The transponder on the active vehicle. Asks for the status stream
    /// while a driver that sends one is set up.
    pub fn transponder(&self) -> TransponderView {
        let (sys, _) = self.target();
        if sys == 0 {
            return TransponderView::default();
        }
        let kind = Kind::from_param(self.firmware(), self.param("ADSB_TYPE"));
        let now = Instant::now();
        let ask = {
            let mut s = self.inner.transponder.lock().unwrap();
            s.for_vehicle(sys);
            let fresh = s
                .status
                .as_ref()
                .is_some_and(|st| now.duration_since(st.at) < STALE);
            let due = s
                .last_ask
                .is_none_or(|t| now.duration_since(t) > STATUS_ASK_EVERY);
            let ask = kind.controllable() && !fresh && due && !self.is_replaying();
            if ask {
                s.last_ask = Some(now);
            }
            ask
        };
        if ask {
            // 1 Hz. Answered or not, nothing waits on it.
            let _ = self.send(&MavMessage::COMMAND_LONG(COMMAND_LONG_DATA {
                param1: MSG_OUT_STATUS as f32,
                param2: 1_000_000.0,
                command: MavCmd::MAV_CMD_SET_MESSAGE_INTERVAL,
                target_system: sys,
                target_component: self.target().1,
                ..Default::default()
            }));
        }
        let s = self.inner.transponder.lock().unwrap();
        s.view(kind, now)
    }

    /// Set squawk, mode and emergency, and press IDENT if asked. Refused
    /// unless the vehicle runs a transponder driver that takes these.
    pub fn transponder_control(&self, c: Control) -> Result<(), Error> {
        let (sys, _) = self.require_vehicle()?;
        let kind = Kind::from_param(self.firmware(), self.param("ADSB_TYPE"));
        if !kind.controllable() {
            return Err(Error::NotForVehicle("transponder control".into()));
        }
        if !valid_squawk(c.squawk) {
            return Err(Error::Rejected(format!(
                "squawk {:04} is not four digits 0-7",
                c.squawk
            )));
        }
        let flight_id = {
            let mut s = self.inner.transponder.lock().unwrap();
            s.for_vehicle(sys);
            // Keep the flight id the transponder has: the control message
            // carries one, and an empty one would blank it on some drivers.
            s.status
                .as_ref()
                .map(|st| st.flight_id.clone())
                .unwrap_or_default()
        };
        let mut state = c.mode.control_bits();
        if c.ident {
            state |=
                UavionixAdsbOutControlState::UAVIONIX_ADSB_OUT_CONTROL_STATE_IDENT_BUTTON_ACTIVE;
        }
        let mut id = [0u8; 8];
        for (d, b) in id.iter_mut().zip(clean_callsign(&flight_id).bytes()) {
            *d = b;
        }
        self.send(&MavMessage::UAVIONIX_ADSB_OUT_CONTROL(
            UAVIONIX_ADSB_OUT_CONTROL_DATA {
                // Unknown: the autopilot's own barometer is used.
                baroAltMSL: i32::MAX,
                squawk: c.squawk,
                state,
                emergencyStatus: c.emergency.wire(),
                flight_id: id.into(),
                // Military only; the generated default would set it.
                x_bit: UavionixAdsbXbit::empty(),
            },
        ))?;
        let now = Instant::now();
        let mut s = self.inner.transponder.lock().unwrap();
        s.for_vehicle(sys);
        s.commanded = Some((now, Control { ident: false, ..c }));
        if c.ident {
            s.ident_at = Some(now);
        }
        Ok(())
    }

    /// Send the transponder's static setup with a callsign
    /// (`UAVIONIX_ADSB_OUT_CFG`), from the vehicle's `ADSB_*` parameters.
    /// ArduPilot keeps the callsign until it reboots (it has no parameter for
    /// it). Needs a fixed ICAO address: with `ADSB_ICAO_ID` 0 the autopilot
    /// makes one up, and this message would replace it with 0.
    pub fn transponder_callsign(&self, callsign: &str) -> Result<String, Error> {
        self.require_vehicle()?;
        let kind = Kind::from_param(self.firmware(), self.param("ADSB_TYPE"));
        if matches!(kind, Kind::None | Kind::Off) {
            return Err(Error::NotForVehicle("transponder setup".into()));
        }
        let icao = self.param("ADSB_ICAO_ID").unwrap_or(0.0);
        if !(1.0..16_777_215.0).contains(&icao) {
            return Err(Error::Rejected(
                "set a fixed ICAO address (ADSB_ICAO_ID) first".into(),
            ));
        }
        let cs = clean_callsign(callsign);
        if cs.is_empty() {
            return Err(Error::Rejected("the callsign is empty".into()));
        }
        let p = |n: &str, d: f64| self.param(n).unwrap_or(d).round().clamp(0.0, 255.0) as u8;
        let mut id = [0u8; 9];
        for (d, b) in id.iter_mut().zip(cs.bytes()) {
            *d = b;
        }
        self.send(&MavMessage::UAVIONIX_ADSB_OUT_CFG(UAVIONIX_ADSB_OUT_CFG_DATA {
            ICAO: icao as u32,
            callsign: id.into(),
            emitterType: num_traits::FromPrimitive::from_u8(p("ADSB_EMIT_TYPE", 14.0))
                .unwrap_or(AdsbEmitterType::ADSB_EMITTER_TYPE_UAV),
            aircraftSize: num_traits::FromPrimitive::from_u8(p("ADSB_LEN_WIDTH", 1.0))
                .unwrap_or(UavionixAdsbOutCfgAircraftSize::UAVIONIX_ADSB_OUT_CFG_AIRCRAFT_SIZE_L15M_W23M),
            gpsOffsetLat: num_traits::FromPrimitive::from_u8(p("ADSB_OFFSET_LAT", 4.0))
                .unwrap_or(UavionixAdsbOutCfgGpsOffsetLat::UAVIONIX_ADSB_OUT_CFG_GPS_OFFSET_LAT_RIGHT_0M),
            gpsOffsetLon: num_traits::FromPrimitive::from_u8(p("ADSB_OFFSET_LON", 1.0))
                .unwrap_or(UavionixAdsbOutCfgGpsOffsetLon::UAVIONIX_ADSB_OUT_CFG_GPS_OFFSET_LON_APPLIED_BY_SENSOR),
            stallSpeed: 0,
            rfSelect: UavionixAdsbOutRfSelect::from_bits_truncate(p("ADSB_RF_SELECT", 1.0)),
        }))?;
        Ok(cs)
    }

    /// A raw frame from a link: transponder reports from the active vehicle.
    pub(crate) fn transponder_on_raw(&self, raw: &MAVLinkMessageRaw) {
        let id = raw.message_id();
        if id != MSG_OUT_STATUS && id != 10003 {
            return;
        }
        let sys = raw.system_id() as u8;
        if sys == 0 || sys != self.target().0 {
            return;
        }
        let now = Instant::now();
        let mut s = self.inner.transponder.lock().unwrap();
        s.for_vehicle(sys);
        if id == MSG_OUT_STATUS {
            s.status = Some(decode_status(raw.payload(), now));
        } else {
            s.health = Some((now, raw.payload().first().copied().unwrap_or(0)));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use mavlink::Message;

    #[test]
    fn squawks() {
        for ok in [0, 1200, 7000, 7700, 7777, 17, 2000] {
            assert!(valid_squawk(ok), "{ok}");
        }
        for bad in [8, 1280, 7778, 8000, 9999, 1890] {
            assert!(!valid_squawk(bad), "{bad}");
        }
    }

    #[test]
    fn modes_round_trip() {
        for m in [Mode::Standby, Mode::On, Mode::Alt] {
            assert_eq!(Mode::from_status(m.control_bits().bits()), Some(m));
        }
        // Mode A only: none of the three.
        assert_eq!(Mode::from_status(16), None);
    }

    #[test]
    fn kinds() {
        assert_eq!(
            Kind::from_param(Firmware::ArduPilot, Some(3.0)),
            Kind::UavionixUcp
        );
        assert!(Kind::from_param(Firmware::ArduPilot, Some(4.0)).controllable());
        assert!(!Kind::from_param(Firmware::ArduPilot, Some(1.0)).controllable());
        assert_eq!(Kind::from_param(Firmware::Px4, Some(3.0)), Kind::None);
        assert_eq!(Kind::from_param(Firmware::ArduPilot, None), Kind::None);
        assert_eq!(
            Kind::from_param(Firmware::ArduPilot, Some(9.0)),
            Kind::Unknown
        );
    }

    #[test]
    fn status_decodes_packed_nic_nacp_and_trimmed_payload() {
        // squawk 7000, Alt + ident, NIC 8 / NACp 9, 41 C, no fault, "UAV1".
        let p = [
            0x58, 0x1b, 0xf8, 0x98, 41, 0, b'U', b'A', b'V', b'1', 0, 0, 0, 0,
        ];
        let now = Instant::now();
        let trimmed = &p[..10];
        let st = decode_status(trimmed, now);
        assert_eq!(st.squawk, 7000);
        let mut store = Store {
            sysid: 1,
            status: Some(st),
            ..Default::default()
        };
        let v = store.view(Kind::UavionixUcp, now);
        let s = v.status.unwrap();
        assert_eq!((s.nic, s.nacp, s.temp_c), (8, 9, 41));
        assert_eq!(s.mode, Some(Mode::Alt));
        assert!(s.ident && v.ident_active);
        assert_eq!(s.flight_id, "UAV1");
        // The generated parser drops this report.
        assert!(MavMessage::parse(mavlink::MavlinkVersion::V2, MSG_OUT_STATUS, &p).is_err());
        store.status = None;
        assert!(!store.view(Kind::UavionixUcp, now).ident_active);
    }

    #[test]
    fn callsigns() {
        assert_eq!(clean_callsign(" uav-12 x9z "), "UAV12 X9");
        assert_eq!(clean_callsign("ÆØÅ1"), "1");
    }
}
