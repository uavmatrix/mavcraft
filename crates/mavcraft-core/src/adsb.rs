//! ADS-B traffic: aircraft heard by the vehicle (MAVLink `ADSB_VEHICLE`) or by
//! a receiver on the network (an SBS-1 / BaseStation feed, e.g. dump1090 on TCP
//! 30003), merged into one table, with a proximity check against our vehicle.
//!
//! Everything here is cheap per target, so a busy feed with hundreds of
//! aircraft costs microseconds per snapshot.

use std::collections::HashMap;
use std::io::{BufRead, BufReader, ErrorKind};
use std::net::{TcpStream, ToSocketAddrs};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use mavlink::dialects::ardupilotmega::{
    AdsbAltitudeType, AdsbFlags, ADSB_VEHICLE_DATA, COLLISION_DATA,
};
use serde::{Deserialize, Serialize};

/// Targets not heard from for this long are dropped.
pub const DROP_AFTER: Duration = Duration::from_secs(60);
/// Targets older than this never raise a proximity alert (the UI fades them).
pub const STALE_AFTER: Duration = Duration::from_secs(20);
/// A vehicle's COLLISION report holds for this long after the last one.
const COLLISION_HOLD: Duration = Duration::from_secs(5);
/// Most targets kept; beyond it the oldest are dropped first.
const MAX_TARGETS: usize = 2000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Source {
    /// The SBS server.
    Sbs,
    /// The vehicle (`ADSB_VEHICLE`).
    Vehicle,
    /// Made-up traffic from "Show demo" ([`DemoFeed`]); never real.
    Demo,
    /// An internet aggregator ([`crate::adsb_net`]): delayed, for awareness only.
    Internet,
    /// The Open Glider Network ([`crate::ogn`]): FLARM and other glider
    /// trackers, delayed, for awareness only.
    Ogn,
}

/// Threat level, lowest first.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub enum Threat {
    #[default]
    None,
    /// Inside the advisory volume.
    Advisory,
    /// Inside the warning volume, or predicted to enter it within the look-ahead.
    Warning,
}

/// Proximity volumes. Altitudes are compared above mean sea level.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct Proximity {
    /// Warning: horizontal distance, m.
    pub warn_dist: f32,
    /// Warning: vertical separation, m.
    pub warn_alt: f32,
    /// Advisory: horizontal distance, m.
    pub adv_dist: f32,
    /// Advisory: vertical separation, m.
    pub adv_alt: f32,
    /// Warn early when the closest point of approach is inside the warning
    /// volume within this many seconds (0 = only warn on current distance).
    pub lookahead_s: f32,
}

impl Default for Proximity {
    fn default() -> Self {
        Self {
            warn_dist: 1000.0,
            warn_alt: 150.0,
            adv_dist: 3000.0,
            adv_alt: 300.0,
            lookahead_s: 30.0,
        }
    }
}

/// One aircraft as merged from every message about it.
#[derive(Debug, Clone)]
struct Target {
    icao: u32,
    callsign: String,
    lat: f64,
    lon: f64,
    has_pos: bool,
    /// m above mean sea level.
    alt: Option<f32>,
    /// Pressure altitude (m) from the same report as `alt`, when it has one.
    alt_baro: Option<f32>,
    /// Track over ground, degrees.
    track: Option<f32>,
    /// Ground speed, m/s.
    speed: Option<f32>,
    /// Vertical speed, m/s, positive up.
    climb: Option<f32>,
    squawk: Option<u16>,
    on_ground: bool,
    emitter: u8,
    source: Source,
    seen: Instant,
    /// The vehicle's own COLLISION verdict for this target.
    collision: Option<(Threat, Instant)>,
}

impl Target {
    fn new(icao: u32, source: Source, now: Instant) -> Self {
        Self {
            icao,
            callsign: String::new(),
            lat: 0.0,
            lon: 0.0,
            has_pos: false,
            alt: None,
            alt_baro: None,
            track: None,
            speed: None,
            climb: None,
            squawk: None,
            on_ground: false,
            emitter: 0,
            source,
            seen: now,
            collision: None,
        }
    }
}

/// Our vehicle, for the proximity check.
#[derive(Debug, Clone, Copy)]
pub struct Own {
    pub lat: f64,
    pub lon: f64,
    /// m above mean sea level.
    pub alt: f32,
    /// Velocity north and east, m/s.
    pub vn: f32,
    pub ve: f32,
}

/// One target as the UI shows it.
#[derive(Debug, Clone, Serialize)]
pub struct TargetView {
    /// ICAO address as 6 hex digits.
    pub icao: String,
    /// Empty when unknown.
    pub callsign: String,
    pub lat: f64,
    pub lon: f64,
    /// m MSL.
    pub alt: Option<f32>,
    /// Pressure altitude, m: what air traffic control and flight trackers show.
    /// Equal to `alt` when it is all there is. Only for show; distances and
    /// threats use `alt`.
    pub alt_baro: Option<f32>,
    /// Degrees.
    pub track: Option<f32>,
    /// m/s.
    pub speed: Option<f32>,
    /// m/s, positive up.
    pub climb: Option<f32>,
    pub squawk: Option<u16>,
    pub on_ground: bool,
    /// ADSB_EMITTER_TYPE (0 unknown, 1-6 fixed wing by size, 7 rotorcraft...).
    pub emitter: u8,
    pub source: Source,
    /// ms since the target was last heard.
    pub age_ms: u32,
    /// Horizontal distance from our vehicle, m (null without a vehicle position).
    pub dist: Option<f32>,
    /// Target altitude minus ours, m.
    pub dalt: Option<f32>,
    /// Bearing from our vehicle, degrees.
    pub bearing: Option<f32>,
    /// Seconds to the closest point of approach, when closing.
    pub tcpa: Option<f32>,
    pub threat: Threat,
}

/// A target whose threat level went up (emitted once per rise).
#[derive(Debug, Clone, Serialize)]
pub struct TrafficAlert {
    pub icao: String,
    pub callsign: String,
    pub threat: Threat,
    pub dist: Option<f32>,
    pub dalt: Option<f32>,
    /// A demo aircraft, not real traffic.
    pub demo: bool,
    /// From an internet source: delayed, for awareness only.
    pub internet: bool,
}

/// The merged traffic table.
#[derive(Default)]
pub struct Traffic {
    targets: HashMap<u32, Target>,
    pub proximity: Proximity,
    /// Last reported threat per target, for alerting on rises only.
    alerted: HashMap<u32, Threat>,
    /// While the demo runs without a vehicle position: the point demo
    /// traffic is checked against, so its proximity warning can be seen.
    demo_own: Option<Own>,
}

impl Traffic {
    pub fn len(&self) -> usize {
        self.targets.len()
    }

    pub fn is_empty(&self) -> bool {
        self.targets.is_empty()
    }

    pub fn clear(&mut self) {
        self.targets.clear();
        self.alerted.clear();
    }

    fn entry(&mut self, icao: u32, source: Source, now: Instant) -> &mut Target {
        if self.targets.len() >= MAX_TARGETS && !self.targets.contains_key(&icao) {
            if let Some(oldest) = self.targets.values().min_by_key(|t| t.seen).map(|t| t.icao) {
                self.targets.remove(&oldest);
            }
        }
        let t = self
            .targets
            .entry(icao)
            .or_insert_with(|| Target::new(icao, source, now));
        t.seen = now;
        t
    }

    /// Remove every target from one source.
    pub fn clear_source(&mut self, source: Source) {
        self.targets.retain(|_, t| t.source != source);
        let targets = &self.targets;
        self.alerted.retain(|k, _| targets.contains_key(k));
    }

    /// A target exists and was heard at or after `at`.
    pub(crate) fn heard_since(&self, icao: u32, at: Instant) -> bool {
        self.targets.get(&icao).is_some_and(|t| t.seen >= at)
    }

    /// Merge one aircraft from an internet source, heard at `heard`.
    pub(crate) fn merge_net(&mut self, a: &crate::adsb_net::NetAc, heard: Instant) {
        let t = self.entry(a.icao, Source::Internet, heard);
        t.source = Source::Internet;
        t.lat = a.lat;
        t.lon = a.lon;
        t.has_pos = true;
        if !a.callsign.is_empty() {
            t.callsign = a.callsign.clone();
        }
        if a.alt.is_some() {
            t.alt = a.alt;
            t.alt_baro = a.alt_baro;
        }
        t.track = a.track.or(t.track);
        t.speed = a.speed.or(t.speed);
        t.climb = a.climb.or(t.climb);
        t.squawk = a.squawk.or(t.squawk);
        t.on_ground = a.on_ground;
        if a.emitter != 0 {
            t.emitter = a.emitter;
        }
    }

    /// Merge one OGN fix heard at `heard`, shown as `name` (may be empty).
    /// A fresher position from another source (an ICAO aircraft also heard
    /// over ADS-B) is kept.
    pub(crate) fn merge_ogn(&mut self, f: &crate::ogn::Fix, name: &str, heard: Instant) {
        let key = f.key();
        if self
            .targets
            .get(&key)
            // Other sources win ties; several OGN receivers can deliver the
            // same beacon late or out of order, so an older OGN fix never wins.
            .is_some_and(|t| t.seen > heard || (t.source != Source::Ogn && t.seen >= heard))
        {
            return;
        }
        let t = self.entry(key, Source::Ogn, heard);
        t.source = Source::Ogn;
        t.lat = f.lat;
        t.lon = f.lon;
        t.has_pos = true;
        // Empty when the owner chose no ident or names are off: drop any
        // name another source gave this address too.
        t.callsign = name.to_string();
        if f.alt.is_some() {
            t.alt = f.alt;
            t.alt_baro = None;
        }
        t.track = f.track.or(t.track);
        t.speed = f.speed.or(t.speed);
        t.climb = f.climb.or(t.climb);
        t.on_ground = false;
        let e = crate::ogn::emitter(f.aircraft);
        if e != 0 {
            t.emitter = e;
        }
    }

    /// Drop OGN targets that `keep` rejects (by traffic key); targets other
    /// sources own are left alone.
    pub(crate) fn retain_ogn(&mut self, mut keep: impl FnMut(u32) -> bool) {
        self.targets
            .retain(|k, t| t.source != Source::Ogn || keep(*k));
        let targets = &self.targets;
        self.alerted.retain(|k, _| targets.contains_key(k));
    }

    /// Merge one `ADSB_VEHICLE` from the vehicle.
    pub fn apply_mavlink(&mut self, m: &ADSB_VEHICLE_DATA, now: Instant) {
        if m.ICAO_address == 0 {
            return;
        }
        // tslc: how old the data already was when the vehicle sent it.
        let heard = now
            .checked_sub(Duration::from_secs(m.tslc as u64))
            .unwrap_or(now);
        let t = self.entry(m.ICAO_address, Source::Vehicle, heard);
        // The SBS feed is usually closer to real time; keep it as the source
        // once it knows the aircraft, but take any field it lacks.
        let f = m.flags;
        if f.contains(AdsbFlags::ADSB_FLAGS_VALID_COORDS) && (m.lat != 0 || m.lon != 0) {
            t.lat = m.lat as f64 / 1e7;
            t.lon = m.lon as f64 / 1e7;
            t.has_pos = true;
        }
        if f.contains(AdsbFlags::ADSB_FLAGS_VALID_ALTITUDE) {
            t.alt = Some(m.altitude as f32 / 1000.0);
            t.alt_baro = (m.altitude_type == AdsbAltitudeType::ADSB_ALTITUDE_TYPE_PRESSURE_QNH)
                .then_some(m.altitude as f32 / 1000.0);
        }
        if f.contains(AdsbFlags::ADSB_FLAGS_VALID_HEADING) {
            t.track = Some(m.heading as f32 / 100.0);
        }
        if f.contains(AdsbFlags::ADSB_FLAGS_VALID_VELOCITY) {
            t.speed = Some(m.hor_velocity as f32 / 100.0);
        }
        if f.contains(AdsbFlags::ADSB_FLAGS_VERTICAL_VELOCITY_VALID)
            || f.contains(AdsbFlags::ADSB_FLAGS_VALID_VELOCITY)
        {
            t.climb = Some(m.ver_velocity as f32 / 100.0);
        }
        if f.contains(AdsbFlags::ADSB_FLAGS_VALID_CALLSIGN) {
            let cs = String::from_utf8_lossy(m.callsign.as_ref())
                .trim_end_matches('\0')
                .trim()
                .to_string();
            if !cs.is_empty() {
                t.callsign = cs;
            }
        }
        if f.contains(AdsbFlags::ADSB_FLAGS_VALID_SQUAWK) {
            t.squawk = Some(m.squawk);
        }
        t.emitter = m.emitter_type as u8;
        // Emitter type 1-19 are airborne-capable; ArduPilot has no on-ground flag here.
        t.on_ground = false;
    }

    /// The vehicle's own collision assessment (ArduPilot AP_Avoidance).
    pub fn apply_collision(&mut self, c: &COLLISION_DATA, now: Instant) {
        use mavlink::dialects::ardupilotmega::MavCollisionThreatLevel as L;
        let level = match c.threat_level {
            L::MAV_COLLISION_THREAT_LEVEL_NONE => Threat::None,
            L::MAV_COLLISION_THREAT_LEVEL_LOW => Threat::Advisory,
            L::MAV_COLLISION_THREAT_LEVEL_HIGH => Threat::Warning,
        };
        if let Some(t) = self.targets.get_mut(&c.id) {
            t.collision = Some((level, now));
        }
    }

    /// Merge one SBS-1 (BaseStation) line. Returns false when it isn't a
    /// usable `MSG` line.
    pub fn apply_sbs(&mut self, line: &str, now: Instant) -> bool {
        let Some(m) = parse_sbs(line) else {
            return false;
        };
        let t = self.entry(m.icao, Source::Sbs, now);
        t.source = Source::Sbs;
        if let Some(cs) = m.callsign {
            t.callsign = cs;
        }
        if let Some(a) = m.alt {
            t.alt = Some(a);
            t.alt_baro = Some(a);
        }
        if let Some(v) = m.speed {
            t.speed = Some(v);
        }
        if let Some(v) = m.track {
            t.track = Some(v);
        }
        if let Some((lat, lon)) = m.pos {
            t.lat = lat;
            t.lon = lon;
            t.has_pos = true;
        }
        if let Some(v) = m.climb {
            t.climb = Some(v);
        }
        if let Some(v) = m.squawk {
            t.squawk = Some(v);
        }
        if let Some(g) = m.on_ground {
            t.on_ground = g;
        }
        true
    }

    /// Drop old targets.
    pub fn prune(&mut self, now: Instant) {
        self.targets
            .retain(|_, t| now.saturating_duration_since(t.seen) < DROP_AFTER);
        let targets = &self.targets;
        self.alerted.retain(|k, _| targets.contains_key(k));
    }

    /// Every target with a position, with distance and threat against `own`,
    /// plus the targets whose threat went up since the last call.
    pub fn snapshot(
        &mut self,
        own: Option<Own>,
        now: Instant,
    ) -> (Vec<TargetView>, Vec<TrafficAlert>) {
        self.prune(now);
        let cfg = self.proximity;
        let demo_own = self.demo_own;
        let mut out = Vec::with_capacity(self.targets.len());
        let mut alerts = Vec::new();
        for t in self.targets.values() {
            if !t.has_pos {
                continue;
            }
            let age = now.saturating_duration_since(t.seen);
            let mut v = TargetView {
                icao: if let Some(n) = crate::ogn::key_name(t.icao) {
                    n
                } else if t.icao & crate::adsb_net::NON_ICAO_BIT != 0 {
                    format!("~{:06X}", t.icao & 0xFF_FFFF)
                } else {
                    format!("{:06X}", t.icao)
                },
                callsign: t.callsign.clone(),
                lat: t.lat,
                lon: t.lon,
                alt: t.alt,
                alt_baro: t.alt_baro,
                track: t.track,
                speed: t.speed,
                climb: t.climb,
                squawk: t.squawk,
                on_ground: t.on_ground,
                emitter: t.emitter,
                source: t.source,
                age_ms: age.as_millis().min(u32::MAX as u128) as u32,
                dist: None,
                dalt: None,
                bearing: None,
                tcpa: None,
                threat: Threat::None,
            };
            // Demo aircraft fall back to the demo's centre when there is no vehicle position.
            let o = own.or(if t.source == Source::Demo {
                demo_own
            } else {
                None
            });
            if let Some(o) = o {
                assess(&mut v, &o, &cfg);
            }
            if age > STALE_AFTER || t.on_ground {
                v.threat = Threat::None;
            }
            if let Some((level, at)) = t.collision {
                if now.saturating_duration_since(at) < COLLISION_HOLD {
                    v.threat = v.threat.max(level);
                }
            }
            let before = self.alerted.get(&t.icao).copied().unwrap_or_default();
            if v.threat > before {
                alerts.push(TrafficAlert {
                    icao: v.icao.clone(),
                    callsign: v.callsign.clone(),
                    threat: v.threat,
                    dist: v.dist,
                    dalt: v.dalt,
                    demo: t.source == Source::Demo,
                    internet: matches!(t.source, Source::Internet | Source::Ogn),
                });
            }
            // Remember the level, so only a rise alerts again.
            if v.threat == Threat::None {
                self.alerted.remove(&t.icao);
            } else {
                self.alerted.insert(t.icao, v.threat);
            }
            out.push(v);
        }
        // Threats last so the UI draws them on top.
        out.sort_unstable_by(|a, b| {
            a.threat.cmp(&b.threat).then(
                b.dist
                    .unwrap_or(f32::MAX)
                    .total_cmp(&a.dist.unwrap_or(f32::MAX)),
            )
        });
        (out, alerts)
    }
}

/// Fill distance, relative altitude, bearing, closest approach and threat.
fn assess(v: &mut TargetView, o: &Own, cfg: &Proximity) {
    // Local flat-earth frame around our vehicle: fine for the tens of km that matter.
    const R: f64 = 6_371_000.0;
    let n = ((v.lat - o.lat).to_radians() * R) as f32;
    let e = ((v.lon - o.lon).to_radians() * R * o.lat.to_radians().cos()) as f32;
    let dist = (n * n + e * e).sqrt();
    v.dist = Some(dist);
    v.bearing = Some((e.atan2(n).to_degrees() + 360.0) % 360.0);
    v.dalt = v.alt.map(|a| a - o.alt);
    let Some(dalt) = v.dalt else {
        // Unknown altitude: only horizontal distance can warn.
        v.threat = if dist < cfg.warn_dist {
            Threat::Warning
        } else if dist < cfg.adv_dist {
            Threat::Advisory
        } else {
            Threat::None
        };
        return;
    };
    let mut threat = if dist < cfg.warn_dist && dalt.abs() < cfg.warn_alt {
        Threat::Warning
    } else if dist < cfg.adv_dist && dalt.abs() < cfg.adv_alt {
        Threat::Advisory
    } else {
        Threat::None
    };
    // Closest point of approach, both flying straight.
    if let (Some(trk), Some(spd)) = (v.track, v.speed) {
        let (s, c) = trk.to_radians().sin_cos();
        let rvn = spd * c - o.vn;
        let rve = spd * s - o.ve;
        let vv = rvn * rvn + rve * rve;
        if vv > 0.01 {
            let t = -(n * rvn + e * rve) / vv;
            if t > 0.0 {
                v.tcpa = Some(t);
                if cfg.lookahead_s > 0.0 && t <= cfg.lookahead_s && threat < Threat::Warning {
                    let cn = n + rvn * t;
                    let ce = e + rve * t;
                    let cpa = (cn * cn + ce * ce).sqrt();
                    let calt = dalt + v.climb.unwrap_or(0.0) * t;
                    if cpa < cfg.warn_dist && calt.abs() < cfg.warn_alt {
                        threat = Threat::Warning;
                    }
                }
            }
        }
    }
    v.threat = threat;
}

/// The useful fields of one SBS `MSG` line, in SI units.
#[derive(Debug, Default, PartialEq)]
pub struct SbsMsg {
    pub icao: u32,
    pub callsign: Option<String>,
    pub alt: Option<f32>,
    pub speed: Option<f32>,
    pub track: Option<f32>,
    pub pos: Option<(f64, f64)>,
    pub climb: Option<f32>,
    pub squawk: Option<u16>,
    pub on_ground: Option<bool>,
}

const FT: f32 = 0.3048;
const KT: f32 = 0.514_444;

/// Parse `MSG,3,1,1,4CA2D6,1,2026/12/04,19:00:00.000,2026/12/04,19:00:00.000,,35000,,,59.9,10.7,,,0,0,0,0`.
/// Field 4 is the ICAO hex address; 10 callsign, 11 altitude (ft), 12 ground
/// speed (kt), 13 track, 14/15 lat/lon, 16 vertical rate (ft/min), 17 squawk,
/// 21 on ground.
pub fn parse_sbs(line: &str) -> Option<SbsMsg> {
    let line = line.trim_end_matches(['\r', '\n']);
    let mut f = line.split(',');
    if f.next()? != "MSG" {
        return None;
    }
    let mut fields: [&str; 22] = [""; 22];
    fields[0] = "MSG";
    for (i, v) in f.enumerate().take(21) {
        fields[i + 1] = v.trim();
    }
    let icao = u32::from_str_radix(fields[4], 16)
        .ok()
        .filter(|&v| v != 0)?;
    let num = |i: usize| fields[i].parse::<f32>().ok().filter(|v| v.is_finite());
    let lat = fields[14].parse::<f64>().ok();
    let lon = fields[15].parse::<f64>().ok();
    let pos = match (lat, lon) {
        (Some(la), Some(lo))
            if (-90.0..=90.0).contains(&la)
                && (-180.0..=180.0).contains(&lo)
                && (la != 0.0 || lo != 0.0) =>
        {
            Some((la, lo))
        }
        _ => None,
    };
    // Flags are 0/-1 (some feeders write 1).
    let flag = |i: usize| match fields[i] {
        "" => None,
        "0" => Some(false),
        _ => Some(true),
    };
    Some(SbsMsg {
        icao,
        callsign: Some(fields[10].to_string()).filter(|s| !s.is_empty()),
        alt: num(11).map(|v| v * FT),
        speed: num(12).map(|v| v * KT),
        track: num(13),
        pos,
        climb: num(16).map(|v| v * FT / 60.0),
        squawk: fields[17].parse().ok(),
        on_ground: flag(21),
    })
}

// ------------------------------------------------------------------ SBS client

/// Where the SBS client is.
#[derive(Debug, Clone, Serialize, Default, PartialEq)]
#[serde(rename_all = "camelCase", tag = "state")]
pub enum SbsState {
    #[default]
    Off,
    Connecting {
        endpoint: String,
    },
    Connected {
        endpoint: String,
    },
    /// Lost or refused; retrying in `retry_s`.
    Error {
        endpoint: String,
        error: String,
        retry_s: u32,
    },
}

#[derive(Debug, Clone, Serialize, Default)]
pub struct SbsStatus {
    #[serde(flatten)]
    pub state: SbsState,
    /// Lines parsed since the client started.
    pub messages: u64,
}

/// A running SBS client. Dropping it stops the thread (within half a second).
pub struct SbsClient {
    stop: Arc<AtomicBool>,
    thread: Option<JoinHandle<()>>,
}

impl Drop for SbsClient {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
    }
}

impl SbsClient {
    /// Connect to `host:port` and keep reconnecting (1 s doubling to 30 s)
    /// until dropped. Lines go into `traffic`; progress into `status`.
    pub fn start(
        host: String,
        port: u16,
        traffic: Arc<Mutex<Traffic>>,
        status: Arc<Mutex<SbsStatus>>,
    ) -> Self {
        let stop = Arc::new(AtomicBool::new(false));
        let thread = {
            let stop = stop.clone();
            thread::Builder::new()
                .name("adsb-sbs".into())
                .spawn(move || run_sbs(&host, port, &traffic, &status, &stop))
                .ok()
        };
        Self { stop, thread }
    }
}

fn run_sbs(
    host: &str,
    port: u16,
    traffic: &Mutex<Traffic>,
    status: &Mutex<SbsStatus>,
    stop: &AtomicBool,
) {
    let endpoint = if host.contains(':') {
        format!("[{host}]:{port}")
    } else {
        format!("{host}:{port}")
    };
    let set = |s: SbsState| status.lock().unwrap().state = s;
    let mut backoff = Duration::from_secs(1);
    while !stop.load(Ordering::SeqCst) {
        set(SbsState::Connecting {
            endpoint: endpoint.clone(),
        });
        let err = match connect(host, port) {
            Ok(stream) => {
                log::info!("ADS-B: connected to SBS server {endpoint}");
                set(SbsState::Connected {
                    endpoint: endpoint.clone(),
                });
                backoff = Duration::from_secs(1);
                read_sbs(stream, traffic, status, stop)
            }
            Err(e) => e,
        };
        if stop.load(Ordering::SeqCst) {
            break;
        }
        log::info!("ADS-B: SBS server {endpoint}: {err}; retrying in {backoff:?}");
        set(SbsState::Error {
            endpoint: endpoint.clone(),
            error: err,
            retry_s: backoff.as_secs() as u32,
        });
        let until = Instant::now() + backoff;
        while Instant::now() < until && !stop.load(Ordering::SeqCst) {
            thread::sleep(Duration::from_millis(100));
        }
        backoff = (backoff * 2).min(Duration::from_secs(30));
    }
    set(SbsState::Off);
}

fn connect(host: &str, port: u16) -> Result<TcpStream, String> {
    let addrs: Vec<_> = (host, port)
        .to_socket_addrs()
        .map_err(|e| e.to_string())?
        .collect();
    let mut last = "no address".to_string();
    for a in addrs {
        match TcpStream::connect_timeout(&a, Duration::from_secs(3)) {
            Ok(s) => {
                s.set_read_timeout(Some(Duration::from_millis(500)))
                    .map_err(|e| e.to_string())?;
                let _ = s.set_nodelay(true);
                return Ok(s);
            }
            Err(e) => last = e.to_string(),
        }
    }
    Err(last)
}

/// Read lines until the server goes away or we're stopped; returns why it ended.
fn read_sbs(
    stream: TcpStream,
    traffic: &Mutex<Traffic>,
    status: &Mutex<SbsStatus>,
    stop: &AtomicBool,
) -> String {
    let mut r = BufReader::with_capacity(64 * 1024, stream);
    let mut line = Vec::with_capacity(256);
    // Parse whatever a read brought in under one lock, not one lock per line.
    let mut batch: Vec<String> = Vec::with_capacity(64);
    loop {
        if stop.load(Ordering::SeqCst) {
            return "stopped".into();
        }
        match r.read_until(b'\n', &mut line) {
            Ok(0) => return "server closed the connection".into(),
            Ok(_) => {
                if line.ends_with(b"\n") {
                    batch.push(String::from_utf8_lossy(&line).into_owned());
                    line.clear();
                } else if line.len() > 4096 {
                    line.clear(); // not SBS
                }
                // More complete lines already buffered: keep reading without the lock.
                if r.buffer().contains(&b'\n') && batch.len() < 512 {
                    continue;
                }
            }
            Err(e)
                if matches!(
                    e.kind(),
                    ErrorKind::WouldBlock | ErrorKind::TimedOut | ErrorKind::Interrupted
                ) =>
            {
                // A partial line stays in `line` until the rest arrives.
            }
            Err(e) => return e.to_string(),
        }
        if !batch.is_empty() {
            let now = Instant::now();
            let mut n = 0u64;
            {
                let mut t = traffic.lock().unwrap();
                for l in batch.drain(..) {
                    n += t.apply_sbs(&l, now) as u64;
                }
            }
            status.lock().unwrap().messages += n;
        }
    }
}

// ------------------------------------------------------------------ demo

/// Demo aircraft use ICAO addresses from this block (reserved, never assigned
/// to real aircraft) so they can't merge with a real target.
pub const DEMO_ICAO_BASE: u32 = 0xF0_0000;

#[derive(Debug, Clone)]
struct DemoAc {
    icao: u32,
    callsign: String,
    emitter: u8,
    lat: f64,
    lon: f64,
    alt: f32,
    speed: f32,
    track: f32,
    climb: f32,
    /// Orbit around (lat, lon) with this radius instead of flying straight.
    orbit: Option<(f64, f64, f32, f32)>,
}

/// Made-up traffic around a point, for showing what ADS-B looks like without
/// a receiver: about 45 aircraft of every kind within 60 km, and a helicopter
/// that crosses close to the centre at low level (a proximity warning within
/// half a minute of starting, then about every four minutes).
pub struct DemoTraffic {
    centre: (f64, f64, f32),
    ac: Vec<DemoAc>,
    seed: u64,
}

impl DemoTraffic {
    /// `centre`: lat, lon and altitude (m MSL) of the vehicle or the map.
    pub fn new(lat: f64, lon: f64, alt: f32) -> Self {
        let mut d = Self {
            centre: (lat, lon, alt),
            ac: Vec::new(),
            seed: 0x9E37_79B9_7F4A_7C15,
        };
        let cos = lat.to_radians().cos().max(0.2);
        let mut n = 0u32;
        let mut add = |d: &mut Self,
                       cs: &str,
                       emitter: u8,
                       dn: f64,
                       de: f64,
                       alt: f32,
                       speed: f32,
                       track: f32,
                       orbit: Option<f32>| {
            n += 1;
            let (la, lo) = (lat + dn / 111_320.0, lon + de / (111_320.0 * cos));
            d.ac.push(DemoAc {
                icao: DEMO_ICAO_BASE + n,
                callsign: cs.into(),
                emitter,
                lat: la,
                lon: lo,
                alt,
                speed,
                track,
                climb: 0.0,
                orbit: orbit.map(|r| (la, lo, r, 0.0)),
            });
        };
        // Airliners: small, large and heavy, at cruise and in climb or descent.
        for i in 0..32 {
            let (dn, de) = (d.rnd(-60_000.0, 60_000.0), d.rnd(-60_000.0, 60_000.0));
            let emitter = [2u8, 3, 3, 3, 5][i % 5];
            let alt = d.rnd(2_500.0, 11_800.0) as f32;
            let speed = d.rnd(150.0, 250.0) as f32;
            let track = d.rnd(0.0, 360.0) as f32;
            add(
                &mut d,
                &format!("DEMO{:02}", i + 1),
                emitter,
                dn,
                de,
                alt,
                speed,
                track,
                None,
            );
            if i % 4 == 1 {
                let c = d.rnd(-12.0, 12.0) as f32;
                d.ac.last_mut().unwrap().climb = c;
            }
        }
        // Light aircraft circling, two gliders in thermals, a drone, a balloon.
        for i in 0..6 {
            let (dn, de) = (d.rnd(-20_000.0, 20_000.0), d.rnd(-20_000.0, 20_000.0));
            let a = alt + d.rnd(300.0, 1_500.0) as f32;
            let r = d.rnd(800.0, 2_500.0) as f32;
            add(
                &mut d,
                &format!("DEMO-L{}", i + 1),
                1,
                dn,
                de,
                a,
                50.0,
                0.0,
                Some(r),
            );
        }
        add(
            &mut d,
            "DEMO-G1",
            9,
            -6_000.0,
            4_000.0,
            alt + 1_200.0,
            25.0,
            0.0,
            Some(350.0),
        );
        add(
            &mut d,
            "DEMO-G2",
            9,
            -5_200.0,
            5_100.0,
            alt + 1_050.0,
            24.0,
            0.0,
            Some(300.0),
        );
        add(
            &mut d,
            "DEMO-UAV",
            14,
            3_000.0,
            -2_500.0,
            alt + 90.0,
            12.0,
            0.0,
            Some(600.0),
        );
        add(
            &mut d,
            "DEMO-BLN",
            10,
            9_000.0,
            6_000.0,
            alt + 700.0,
            4.0,
            70.0,
            None,
        );
        // The near miss: 1.5 km south of the centre, heading north, passing 250 m east.
        add(
            &mut d,
            "DEMO-HELI",
            7,
            -1_500.0,
            250.0,
            alt + 70.0,
            55.0,
            0.0,
            None,
        );
        d
    }

    fn rnd(&mut self, lo: f64, hi: f64) -> f64 {
        self.seed = self
            .seed
            .wrapping_mul(6_364_136_223_846_793_005)
            .wrapping_add(1_442_695_040_888_963_407);
        lo + (self.seed >> 11) as f64 / (1u64 << 53) as f64 * (hi - lo)
    }

    /// Move every aircraft `dt` seconds on and put them in `traffic`.
    pub fn step(&mut self, dt: f32, traffic: &mut Traffic, now: Instant) {
        let (clat, clon, calt) = self.centre;
        let cos = clat.to_radians().cos().max(0.2);
        for a in &mut self.ac {
            if let Some((olat, olon, r, ang)) = &mut a.orbit {
                *ang += a.speed * dt / *r;
                let (s, c) = ang.sin_cos();
                a.lat = *olat + (*r * c) as f64 / 111_320.0;
                a.lon = *olon + (*r * s) as f64 / (111_320.0 * cos);
                a.track = (ang.to_degrees() + 90.0).rem_euclid(360.0);
            } else {
                let (s, c) = a.track.to_radians().sin_cos();
                let d = (a.speed * dt) as f64;
                a.lat += d * c as f64 / 111_320.0;
                a.lon += d * s as f64 / (111_320.0 * cos);
                a.alt = (a.alt + a.climb * dt).clamp(calt + 300.0, 12_500.0);
                if a.alt <= calt + 300.0 || a.alt >= 12_500.0 {
                    a.climb = -a.climb;
                }
                // Turn back at the edge of the area (the helicopter at 6 km).
                let edge = if a.emitter == 7 { 6_000.0 } else { 65_000.0 };
                let dn = (a.lat - clat) * 111_320.0;
                let de = (a.lon - clon) * 111_320.0 * cos;
                if a.emitter == 7 {
                    a.alt = calt + 70.0;
                }
                if (dn.abs() > edge && (dn > 0.0) == (c > 0.0))
                    || (de.abs() > edge && (de > 0.0) == (s > 0.0))
                {
                    a.track = (a.track + 180.0).rem_euclid(360.0);
                }
            }
            let t = traffic.entry(a.icao, Source::Demo, now);
            t.source = Source::Demo;
            t.callsign.clone_from(&a.callsign);
            t.lat = a.lat;
            t.lon = a.lon;
            t.has_pos = true;
            t.alt = Some(a.alt);
            t.track = Some(a.track);
            t.speed = Some(a.speed);
            t.climb = Some(a.climb);
            t.squawk = Some(7000);
            t.emitter = a.emitter;
            t.on_ground = false;
        }
    }
}

impl Traffic {
    /// Drop every demo aircraft at once (the demo stopped).
    pub fn clear_demo(&mut self) {
        self.targets.retain(|_, t| t.source != Source::Demo);
        self.demo_own = None;
    }

    /// While the demo runs: the point to check demo aircraft against when the
    /// vehicle has no position.
    pub fn set_demo_own(&mut self, own: Option<Own>) {
        self.demo_own = own;
    }
}

/// A running demo feed (1 Hz). Dropping it stops the thread and removes the
/// demo aircraft.
pub struct DemoFeed {
    stop: Arc<AtomicBool>,
    thread: Option<JoinHandle<()>>,
    traffic: Arc<Mutex<Traffic>>,
}

impl DemoFeed {
    pub fn start(lat: f64, lon: f64, alt: f32, traffic: Arc<Mutex<Traffic>>) -> Self {
        let stop = Arc::new(AtomicBool::new(false));
        let thread = {
            let (stop, traffic) = (stop.clone(), traffic.clone());
            thread::Builder::new()
                .name("adsb-demo".into())
                .spawn(move || {
                    let mut demo = DemoTraffic::new(lat, lon, alt);
                    traffic.lock().unwrap().set_demo_own(Some(Own {
                        lat,
                        lon,
                        alt,
                        vn: 0.0,
                        ve: 0.0,
                    }));
                    let mut dt = 0.0;
                    while !stop.load(Ordering::SeqCst) {
                        demo.step(dt, &mut traffic.lock().unwrap(), Instant::now());
                        dt = 1.0;
                        for _ in 0..10 {
                            if stop.load(Ordering::SeqCst) {
                                break;
                            }
                            thread::sleep(Duration::from_millis(100));
                        }
                    }
                })
                .ok()
        };
        Self {
            stop,
            thread,
            traffic,
        }
    }
}

impl Drop for DemoFeed {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
        self.traffic.lock().unwrap().clear_demo();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use mavlink::dialects::ardupilotmega::*;

    const OSLO: (f64, f64) = (59.9118, 10.7509);

    fn own() -> Own {
        Own {
            lat: OSLO.0,
            lon: OSLO.1,
            alt: 100.0,
            vn: 0.0,
            ve: 0.0,
        }
    }

    #[test]
    fn parses_sbs_position_and_velocity() {
        let p = parse_sbs("MSG,3,1,1,4CA2D6,1,2026/12/04,19:00:00.000,2026/12/04,19:00:00.000,,35000,,,59.91180,10.75090,,,0,0,0,0\r\n").unwrap();
        assert_eq!(p.icao, 0x4CA2D6);
        assert!((p.alt.unwrap() - 10668.0).abs() < 0.5);
        assert_eq!(p.pos, Some((59.9118, 10.7509)));
        assert_eq!(p.on_ground, Some(false));
        let v = parse_sbs("MSG,4,1,1,4CA2D6,1,,,,,,,450,270.5,,,-1024,,,,,").unwrap();
        assert!((v.speed.unwrap() - 231.5).abs() < 0.1);
        assert_eq!(v.track, Some(270.5));
        assert!((v.climb.unwrap() + 5.2).abs() < 0.01);
        let id = parse_sbs("MSG,1,1,1,4CA2D6,1,,,,,SAS1234 ,,,,,,,,,,,").unwrap();
        assert_eq!(id.callsign.as_deref(), Some("SAS1234"));
        assert!(parse_sbs("STA,,5,179,400AE7,10103,,,,,,,,,,,,,,,,").is_none());
        assert!(parse_sbs("MSG,3,1,1,,1").is_none());
        assert!(parse_sbs("garbage").is_none());
    }

    #[test]
    fn merges_sbs_lines_into_one_target() {
        let mut t = Traffic::default();
        let now = Instant::now();
        t.apply_sbs("MSG,1,1,1,ABCDEF,1,,,,,NOZ123,,,,,,,,,,,0", now);
        t.apply_sbs("MSG,3,1,1,ABCDEF,1,,,,,,1000,,,59.92,10.76,,,,,,0", now);
        t.apply_sbs("MSG,4,1,1,ABCDEF,1,,,,,,,100,90,,,0,,,,,0", now);
        let (v, _) = t.snapshot(None, now);
        assert_eq!(v.len(), 1);
        assert_eq!(v[0].callsign, "NOZ123");
        assert_eq!(v[0].icao, "ABCDEF");
        assert_eq!(v[0].track, Some(90.0));
        assert!(v[0].alt.is_some() && v[0].speed.is_some());
    }

    #[test]
    fn pressure_altitude_is_for_show_only() {
        // FL410 by the aircraft's altimeter, 13 100 m by GPS.
        let body =
            br#"{"ac":[{"hex":"899102","lat":59.9,"lon":10.7,"alt_baro":41000,"alt_geom":42979}]}"#;
        let a = &crate::adsb_net::parse_response(body).unwrap()[0];
        let mut t = Traffic::default();
        let now = Instant::now();
        t.merge_net(a, now);
        let own = Own {
            lat: 59.9,
            lon: 10.7,
            alt: 13_000.0,
            vn: 0.0,
            ve: 0.0,
        };
        let v = &t.snapshot(Some(own), now).0[0];
        assert!((v.alt.unwrap() - 13_100.0).abs() < 1.0);
        assert!((v.alt_baro.unwrap() - 12_496.8).abs() < 1.0);
        assert!((v.dalt.unwrap() - 100.0).abs() < 1.0);
        // A report without it leaves no old value behind.
        let body = br#"{"ac":[{"hex":"899102","lat":59.9,"lon":10.7,"alt_geom":42000}]}"#;
        t.merge_net(&crate::adsb_net::parse_response(body).unwrap()[0], now);
        assert_eq!(t.snapshot(None, now).0[0].alt_baro, None);
        // SBS altitudes are pressure altitudes.
        t.apply_sbs("MSG,3,1,1,000002,1,,,,,,1000,,,59.9,10.7,,,,,,", now);
        let (v, _) = t.snapshot(None, now);
        let v = v.iter().find(|v| v.icao == "000002").unwrap();
        assert_eq!(v.alt_baro, v.alt);
    }

    #[test]
    fn targets_without_position_are_hidden_and_old_ones_dropped() {
        let mut t = Traffic::default();
        let then = Instant::now();
        t.apply_sbs("MSG,1,1,1,000001,1,,,,,ONLYID,,,,,,,,,,,", then);
        t.apply_sbs("MSG,3,1,1,000002,1,,,,,,1000,,,59.9,10.7,,,,,,", then);
        assert_eq!(t.snapshot(None, then).0.len(), 1);
        let later = then + DROP_AFTER + Duration::from_secs(1);
        assert_eq!(t.snapshot(None, later).0.len(), 0);
        assert!(t.is_empty());
    }

    #[test]
    fn mavlink_adsb_vehicle_is_ingested() {
        let mut t = Traffic::default();
        let now = Instant::now();
        let mut cs = [0u8; 9];
        cs[..6].copy_from_slice(b"LN-OSL");
        t.apply_mavlink(
            &ADSB_VEHICLE_DATA {
                ICAO_address: 0x478123,
                lat: (OSLO.0 * 1e7) as i32 + 5000,
                lon: (OSLO.1 * 1e7) as i32,
                altitude: 150_000,
                heading: 18000,
                hor_velocity: 3000,
                ver_velocity: -100,
                flags: AdsbFlags::ADSB_FLAGS_VALID_COORDS
                    | AdsbFlags::ADSB_FLAGS_VALID_ALTITUDE
                    | AdsbFlags::ADSB_FLAGS_VALID_HEADING
                    | AdsbFlags::ADSB_FLAGS_VALID_VELOCITY
                    | AdsbFlags::ADSB_FLAGS_VALID_CALLSIGN,
                squawk: 7000,
                altitude_type: AdsbAltitudeType::ADSB_ALTITUDE_TYPE_GEOMETRIC,
                callsign: cs.into(),
                emitter_type: AdsbEmitterType::ADSB_EMITTER_TYPE_ROTOCRAFT,
                tslc: 1,
            },
            now,
        );
        let (v, alerts) = t.snapshot(Some(own()), now);
        assert_eq!(v[0].callsign, "LN-OSL");
        assert_eq!(v[0].source, Source::Vehicle);
        assert_eq!(v[0].alt, Some(150.0));
        assert_eq!(v[0].alt_baro, None, "reported as GPS height");
        assert_eq!(v[0].speed, Some(30.0));
        assert_eq!(v[0].squawk, None); // squawk flag not set
        assert_eq!(v[0].emitter, 7);
        // ~55 m north, 50 m above: warning.
        assert!((v[0].dist.unwrap() - 55.6).abs() < 1.0);
        assert_eq!(v[0].threat, Threat::Warning);
        assert_eq!(alerts.len(), 1);
        // No new alert while it stays at the same level.
        assert!(t.snapshot(Some(own()), now).1.is_empty());
    }

    #[test]
    fn proximity_levels() {
        let mut t = Traffic::default();
        let now = Instant::now();
        // 0.02° north ≈ 2.2 km, 100 m above: advisory.
        t.apply_sbs("MSG,3,1,1,00000A,1,,,,,,656,,,59.9318,10.7509,,,,,,0", now);
        // 2.2 km, 3000 ft above: nothing.
        t.apply_sbs("MSG,3,1,1,00000B,1,,,,,,3300,,,59.9318,10.7509,,,,,,0", now);
        // 5 km north, heading straight at us at 150 kt, same altitude: warning by CPA.
        t.apply_sbs("MSG,3,1,1,00000C,1,,,,,,328,,,59.9568,10.7509,,,,,,0", now);
        t.apply_sbs("MSG,4,1,1,00000C,1,,,,,,,400,180,,,0,,,,,0", now);
        // Close but on the ground: nothing.
        t.apply_sbs("MSG,3,1,1,00000D,1,,,,,,328,,,59.9120,10.7509,,,,,,-1", now);
        let (v, alerts) = t.snapshot(Some(own()), now);
        let by = |id: &str| v.iter().find(|x| x.icao == id).unwrap();
        assert_eq!(by("00000A").threat, Threat::Advisory);
        assert_eq!(by("00000B").threat, Threat::None);
        assert_eq!(by("00000C").threat, Threat::Warning);
        assert!((by("00000C").tcpa.unwrap() - 24.3).abs() < 1.0);
        assert_eq!(by("00000D").threat, Threat::None);
        assert_eq!(alerts.len(), 2);
        // Threats sort last so they draw on top.
        assert_eq!(v.last().unwrap().threat, Threat::Warning);
    }

    #[test]
    fn demo_traffic_warns_and_clears() {
        let traffic = Arc::new(Mutex::new(Traffic::default()));
        // A real target first: the demo must not touch it.
        traffic.lock().unwrap().apply_sbs(
            "MSG,3,1,1,ABCDEF,1,,,,,,30000,,,60.5,11.5,,,,,,0",
            Instant::now(),
        );
        let mut demo = DemoTraffic::new(OSLO.0, OSLO.1, 100.0);
        let mut alerts = 0;
        let mut heli_seen = false;
        {
            let mut t = traffic.lock().unwrap();
            t.set_demo_own(Some(own()));
            for i in 0..30 {
                let now = Instant::now() + Duration::from_secs(i);
                demo.step(if i == 0 { 0.0 } else { 1.0 }, &mut t, now);
                let (v, a) = t.snapshot(None, now);
                assert!(v.len() > 40);
                alerts += a
                    .iter()
                    .filter(|a| a.demo && a.threat == Threat::Warning)
                    .count();
                if let Some(h) = v.iter().find(|x| x.callsign == "DEMO-HELI") {
                    heli_seen = true;
                    assert_eq!(h.source, Source::Demo);
                }
                // The real target is never assessed against the demo centre.
                assert!(v
                    .iter()
                    .find(|x| x.icao == "ABCDEF")
                    .unwrap()
                    .dist
                    .is_none());
            }
        }
        assert!(heli_seen);
        assert_eq!(alerts, 1, "the helicopter warns once");
        traffic.lock().unwrap().clear_demo();
        let (v, _) = traffic.lock().unwrap().snapshot(None, Instant::now());
        assert_eq!(v.len(), 1);
        assert_eq!(v[0].icao, "ABCDEF");
    }

    #[test]
    fn stale_targets_do_not_alert() {
        let mut t = Traffic::default();
        let then = Instant::now();
        t.apply_sbs("MSG,3,1,1,00000E,1,,,,,,328,,,59.9125,10.7509,,,,,,0", then);
        let (v, _) = t.snapshot(Some(own()), then + STALE_AFTER + Duration::from_secs(1));
        assert_eq!(v[0].threat, Threat::None);
    }

    #[test]
    fn hundreds_of_targets_are_cheap() {
        let mut t = Traffic::default();
        let now = Instant::now();
        for i in 0..1000u32 {
            let lat = OSLO.0 + (i as f64 % 40.0) * 0.02 - 0.4;
            let lon = OSLO.1 + (i as f64 / 40.0) * 0.03 - 0.4;
            t.apply_sbs(
                &format!("MSG,1,1,1,{:06X},1,,,,,CS{i},,,,,,,,,,,0", i + 1),
                now,
            );
            t.apply_sbs(
                &format!(
                    "MSG,3,1,1,{:06X},1,,,,,,{},,,{lat},{lon},,,,,,0",
                    i + 1,
                    1000 + i * 30
                ),
                now,
            );
            t.apply_sbs(
                &format!(
                    "MSG,4,1,1,{:06X},1,,,,,,,{},{},,,0,,,,,0",
                    i + 1,
                    120 + i % 300,
                    i % 360
                ),
                now,
            );
        }
        let start = Instant::now();
        for _ in 0..10 {
            let (v, _) = t.snapshot(Some(own()), now);
            assert_eq!(v.len(), 1000);
        }
        // Generous bound for debug builds on slow CI.
        assert!(
            start.elapsed() < Duration::from_millis(500),
            "{:?}",
            start.elapsed()
        );
    }

    #[test]
    fn sbs_client_reads_and_reconnects() {
        use std::io::Write;
        use std::net::TcpListener;
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = l.local_addr().unwrap().port();
        let traffic = Arc::new(Mutex::new(Traffic::default()));
        let status = Arc::new(Mutex::new(SbsStatus::default()));
        let client = SbsClient::start("127.0.0.1".into(), port, traffic.clone(), status.clone());
        // First connection: two lines, the second split across writes, then hang up.
        let (mut s, _) = l.accept().unwrap();
        s.write_all(b"MSG,3,1,1,AAAAAA,1,,,,,,1000,,,59.9,10.7,,,,,,0\r\nMSG,3,1,1,BBBB")
            .unwrap();
        s.flush().unwrap();
        thread::sleep(Duration::from_millis(50));
        s.write_all(b"BB,1,,,,,,1000,,,59.8,10.6,,,,,,0\r\n")
            .unwrap();
        thread::sleep(Duration::from_millis(200));
        drop(s);
        // The client comes back after its 1 s backoff.
        let (mut s, _) = l.accept().unwrap();
        s.write_all(b"MSG,3,1,1,CCCCCC,1,,,,,,1000,,,59.7,10.5,,,,,,0\n")
            .unwrap();
        let deadline = Instant::now() + Duration::from_secs(3);
        while traffic.lock().unwrap().len() < 3 && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(20));
        }
        assert_eq!(traffic.lock().unwrap().len(), 3);
        assert_eq!(status.lock().unwrap().messages, 3);
        assert!(matches!(
            status.lock().unwrap().state,
            SbsState::Connected { .. }
        ));
        drop(client);
        assert_eq!(status.lock().unwrap().state, SbsState::Off);
    }
}
