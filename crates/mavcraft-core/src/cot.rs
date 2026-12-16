//! Cursor-on-Target (CoT) output: every vehicle in the fleet as a CoT event
//! over UDP, so TAK clients (ATAK, WinTAK, iTAK) and other situational
//! awareness tools show the drones on their maps.
//!
//! One `<event>` per vehicle per second, as plain XML in a UDP datagram (the
//! TAK "mesh" protocol). The default target is the TAK situational awareness
//! multicast group 239.2.3.1:6969; a unicast address (a TAK client or a
//! relay) works too. TAK servers that want TCP/TLS take it from such a relay.
//!
//! A vehicle without a position is not sent. Events go stale after a few
//! seconds, so a vehicle that stops reporting fades out on the TAK map.

use std::fmt::Write as _;
use std::net::{SocketAddr, ToSocketAddrs, UdpSocket};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

use crate::autopilot::{VehicleClass, Vtol};
use crate::fleet::{FleetVehicle, LinkHealth};
use crate::gcs::Gcs;
use crate::logging::iso8601;
use crate::Error;

/// The TAK situational awareness multicast group.
pub const DEFAULT_TARGET: &str = "239.2.3.1:6969";
/// How often each vehicle is sent.
const PERIOD: Duration = Duration::from_secs(1);
/// How long a TAK client keeps a vehicle after its last event.
const STALE_S: u64 = 10;
/// CoT's "unknown" error for ce/le.
const UNKNOWN_ERR: f64 = 9_999_999.0;

/// What to send and where.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CotConfig {
    /// `host:port`; a multicast group or a unicast address.
    pub target: String,
    /// Prefix of each vehicle's callsign and uid: "UAV" gives "UAV-1" for sysid 1.
    pub callsign: String,
    /// Affiliation letter: f friendly, n neutral, u unknown, h hostile.
    pub affiliation: char,
}

impl Default for CotConfig {
    fn default() -> Self {
        Self {
            target: DEFAULT_TARGET.into(),
            callsign: "UAV".into(),
            affiliation: 'f',
        }
    }
}

/// The CoT type (MIL-STD-2525 path) for a vehicle: air rotary or fixed-wing
/// UAV, ground vehicle, surface vessel or subsurface.
pub fn cot_type(class: VehicleClass, vtol: Vtol, affiliation: char) -> String {
    let a = match affiliation {
        'f' | 'n' | 'u' | 'h' => affiliation,
        _ => 'f',
    };
    let rest = match class {
        VehicleClass::Copter => "A-M-H-Q",
        VehicleClass::Plane if vtol == Vtol::Yes => "A-M-H-Q",
        VehicleClass::Plane => "A-M-F-Q",
        VehicleClass::Rover => "G-E-V",
        VehicleClass::Boat => "S",
        VehicleClass::Sub => "U",
        VehicleClass::Other => "A",
    };
    format!("a-{a}-{rest}")
}

/// Characters XML attributes can't carry as they are.
fn escape(s: &str) -> String {
    let mut o = String::with_capacity(s.len());
    for c in s.chars() {
        match c {
            '&' => o.push_str("&amp;"),
            '<' => o.push_str("&lt;"),
            '>' => o.push_str("&gt;"),
            '"' => o.push_str("&quot;"),
            '\'' => o.push_str("&apos;"),
            c if c.is_control() => {}
            c => o.push(c),
        }
    }
    o
}

/// A callsign prefix safe for uids: letters, digits, '-' and '_', at most 24.
fn clean_prefix(p: &str) -> String {
    let s: String = p
        .trim()
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .take(24)
        .collect();
    if s.is_empty() {
        "UAV".into()
    } else {
        s
    }
}

/// What a CoT event says about a vehicle.
#[derive(Debug, Clone, PartialEq)]
pub struct Track {
    pub sysid: u8,
    pub class: VehicleClass,
    pub vtol: Vtol,
    pub has_position: bool,
    pub lat: f64,
    pub lon: f64,
    pub alt_msl: f32,
    pub alt_rel: f32,
    pub heading: f32,
    /// Course over ground (GPS), used for the track when known.
    pub cog: f32,
    pub has_cog: bool,
    pub groundspeed: f32,
    pub gps_fix: u8,
    /// No telemetry for a while: no event, so TAK lets the last one go stale.
    pub lost: bool,
    pub mode: String,
    pub armed: bool,
    pub battery_remaining: i8,
}

impl From<&FleetVehicle> for Track {
    fn from(v: &FleetVehicle) -> Self {
        Self {
            sysid: v.sysid,
            class: v.class,
            vtol: v.vtol,
            has_position: v.has_position,
            lat: v.lat,
            lon: v.lon,
            alt_msl: v.alt_msl,
            alt_rel: v.alt_rel,
            heading: v.heading,
            cog: v.cog,
            has_cog: v.has_cog,
            groundspeed: v.groundspeed,
            gps_fix: v.gps_fix,
            lost: v.health == LinkHealth::Lost,
            mode: v.mode.clone(),
            armed: v.armed,
            battery_remaining: v.battery_remaining,
        }
    }
}

/// One vehicle's CoT event at `now_us` (µs since 1970), or None without a
/// position or once the vehicle is lost.
pub fn event(v: &Track, cfg: &CotConfig, now_us: u64) -> Option<String> {
    if v.lost || !v.has_position || !v.lat.is_finite() || !v.lon.is_finite() {
        return None;
    }
    let prefix = clean_prefix(&cfg.callsign);
    let callsign = format!("{prefix}-{}", v.sysid);
    let uid = format!("{prefix}-{}-uav", v.sysid);
    let time = iso8601(now_us);
    let stale = iso8601(now_us + STALE_S * 1_000_000);
    // CoT wants height above the ellipsoid, and the vehicle reports height
    // above sea level; the two differ by tens of metres depending on where
    // you are. Rather than send a wrong height, say it is unknown and put the
    // sea-level height in the remarks.
    let hae = UNKNOWN_ERR;
    let ce = if v.gps_fix >= 3 { 5.0 } else { UNKNOWN_ERR };
    // The direction of travel: the GPS ground course, not where the nose
    // points (a copter flying sideways, a plane crabbing into wind).
    let dir = if v.has_cog { v.cog } else { v.heading };
    let course = if dir.is_finite() {
        dir.rem_euclid(360.0) as f64
    } else {
        0.0
    };
    let speed = if v.groundspeed.is_finite() {
        v.groundspeed.max(0.0) as f64
    } else {
        0.0
    };
    let mut remarks = format!("{} {}", v.mode, if v.armed { "armed" } else { "disarmed" });
    if v.battery_remaining >= 0 {
        let _ = write!(remarks, ", battery {}%", v.battery_remaining);
    }
    if v.alt_rel.is_finite() {
        let _ = write!(remarks, ", {:.0} m above home", v.alt_rel);
    }
    if v.alt_msl.is_finite() {
        let _ = write!(remarks, ", {:.0} m above sea level", v.alt_msl);
    }
    Some(format!(
        concat!(
            r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>"#,
            r#"<event version="2.0" uid="{uid}" type="{ty}" how="m-g" time="{time}" start="{time}" stale="{stale}">"#,
            r#"<point lat="{lat:.7}" lon="{lon:.7}" hae="{hae:.1}" ce="{ce:.1}" le="{le:.1}"/>"#,
            r#"<detail><contact callsign="{cs}"/><track course="{course:.1}" speed="{speed:.2}"/>"#,
            r#"<remarks>{remarks}</remarks></detail></event>"#
        ),
        uid = escape(&uid),
        ty = cot_type(v.class, v.vtol, cfg.affiliation),
        time = time,
        stale = stale,
        lat = v.lat,
        lon = v.lon,
        hae = hae,
        ce = ce,
        le = UNKNOWN_ERR,
        cs = escape(&callsign),
        course = course,
        speed = speed,
        remarks = escape(&remarks),
    ))
}

fn now_us() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_micros() as u64)
        .unwrap_or(0)
}

/// Where the events go, resolved once.
fn resolve(target: &str) -> Result<SocketAddr, Error> {
    target
        .trim()
        .to_socket_addrs()
        .map_err(|e| Error::BadAddress(format!("{target}: {e}")))?
        .find(|a| a.is_ipv4())
        .ok_or_else(|| Error::BadAddress(target.to_string()))
}

/// What the sender has done, for the settings row.
#[derive(Debug, Clone, Default, Serialize)]
pub struct CotStatus {
    pub running: bool,
    pub target: String,
    /// Events sent since it started.
    pub sent: u64,
    /// Vehicles in the last round.
    pub vehicles: usize,
    pub error: Option<String>,
}

/// The running sender. Dropping it (or `stop`) ends the thread.
pub struct CotOut {
    stop: Arc<AtomicBool>,
    status: Arc<Mutex<CotStatus>>,
    thread: Option<JoinHandle<()>>,
}

impl CotOut {
    /// Start sending every vehicle the core knows to `cfg.target` once a second.
    pub fn start(gcs: Gcs, cfg: CotConfig) -> Result<Self, Error> {
        let to = resolve(&cfg.target)?;
        let sock = UdpSocket::bind("0.0.0.0:0").map_err(|e| Error::Io(e.to_string()))?;
        if to.ip().is_multicast() {
            // Stay on the local network; TAK clients listen with TTL 1 too.
            let _ = sock.set_multicast_ttl_v4(1);
        }
        let stop = Arc::new(AtomicBool::new(false));
        let status = Arc::new(Mutex::new(CotStatus {
            running: true,
            target: to.to_string(),
            ..Default::default()
        }));
        let (st, sp) = (status.clone(), stop.clone());
        let thread = thread::Builder::new()
            .name("cot-out".into())
            .spawn(move || {
                while !sp.load(Ordering::Relaxed) {
                    let now = now_us();
                    let mut sent = 0usize;
                    let mut err = None;
                    for v in gcs.fleet() {
                        let Some(xml) = event(&Track::from(&v), &cfg, now) else {
                            continue;
                        };
                        match sock.send_to(xml.as_bytes(), to) {
                            Ok(_) => sent += 1,
                            Err(e) => err = Some(e.to_string()),
                        }
                    }
                    {
                        let mut s = st.lock().unwrap();
                        s.sent += sent as u64;
                        s.vehicles = sent;
                        s.error = err;
                    }
                    // Sleep in short steps so stop is quick.
                    let mut left = PERIOD;
                    while !left.is_zero() && !sp.load(Ordering::Relaxed) {
                        let step = left.min(Duration::from_millis(100));
                        thread::sleep(step);
                        left -= step;
                    }
                }
                st.lock().unwrap().running = false;
            })
            .map_err(|e| Error::Io(e.to_string()))?;
        Ok(Self {
            stop,
            status,
            thread: Some(thread),
        })
    }

    pub fn status(&self) -> CotStatus {
        self.status.lock().unwrap().clone()
    }

    pub fn stop(mut self) {
        self.halt();
    }

    fn halt(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
    }
}

impl Drop for CotOut {
    fn drop(&mut self) {
        self.halt();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn vehicle() -> Track {
        Track {
            sysid: 3,
            class: VehicleClass::Copter,
            vtol: Vtol::No,
            has_position: true,
            lat: 59.123_456_7,
            lon: 10.765_432_1,
            alt_msl: 152.4,
            alt_rel: 40.2,
            heading: 370.0,
            cog: 95.0,
            has_cog: true,
            groundspeed: 7.25,
            gps_fix: 3,
            lost: false,
            mode: "LOITER".into(),
            armed: true,
            battery_remaining: 76,
        }
    }

    #[test]
    fn types_follow_the_vehicle() {
        assert_eq!(cot_type(VehicleClass::Copter, Vtol::No, 'f'), "a-f-A-M-H-Q");
        assert_eq!(cot_type(VehicleClass::Plane, Vtol::No, 'f'), "a-f-A-M-F-Q");
        assert_eq!(cot_type(VehicleClass::Plane, Vtol::Yes, 'n'), "a-n-A-M-H-Q");
        assert_eq!(cot_type(VehicleClass::Rover, Vtol::No, 'f'), "a-f-G-E-V");
        assert_eq!(cot_type(VehicleClass::Boat, Vtol::No, 'f'), "a-f-S");
        assert_eq!(cot_type(VehicleClass::Sub, Vtol::No, 'x'), "a-f-U");
    }

    #[test]
    fn event_has_position_time_and_track() {
        // 2026-12-11T12:00:00Z
        let now = 1_796_990_400_000_000;
        let cfg = CotConfig {
            callsign: "Team <1>".into(),
            ..Default::default()
        };
        let x = event(&vehicle(), &cfg, now).unwrap();
        assert!(x.starts_with("<?xml"));
        assert!(x.contains(r#"uid="Team1-3-uav""#), "{x}");
        assert!(x.contains(r#"callsign="Team1-3""#));
        assert!(x.contains(r#"type="a-f-A-M-H-Q""#));
        assert!(x.contains(r#"time="2026-12-11T12:00:00.000Z""#), "{x}");
        assert!(x.contains(r#"stale="2026-12-11T12:00:10.000Z""#));
        assert!(x.contains(
            r#"lat="59.1234567" lon="10.7654321" hae="9999999.0" ce="5.0" le="9999999.0""#
        ));
        // Ground course, not heading.
        assert!(x.contains(r#"course="95.0" speed="7.25""#), "{x}");
        assert!(x.contains(
            "<remarks>LOITER armed, battery 76%, 40 m above home, 152 m above sea level</remarks>"
        ));
        // Without a ground course, the heading (wrapped).
        let mut v = vehicle();
        v.has_cog = false;
        assert!(event(&v, &cfg, now).unwrap().contains(r#"course="10.0""#));
        // A lost vehicle sends nothing, so TAK lets it go stale.
        v.lost = true;
        assert!(event(&v, &cfg, now).is_none());
    }

    #[test]
    fn no_position_no_event_and_no_fix_unknown_error() {
        let cfg = CotConfig::default();
        let mut v = vehicle();
        v.gps_fix = 1;
        assert!(event(&v, &cfg, 0).unwrap().contains(r#"ce="9999999.0""#));
        v.has_position = false;
        assert!(event(&v, &cfg, 0).is_none());
    }

    #[test]
    fn escapes_text() {
        let mut v = vehicle();
        v.mode = "A&B\"<x>".into();
        let x = event(&v, &CotConfig::default(), 0).unwrap();
        assert!(x.contains("A&amp;B&quot;&lt;x&gt;"));
    }

    #[test]
    fn bad_target_is_refused() {
        assert!(resolve("nohost:abc").is_err());
        assert!(resolve("127.0.0.1:6969").is_ok());
    }
}
