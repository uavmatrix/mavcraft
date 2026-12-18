//! Gliders, paragliders, tow planes and other FLARM / OGN / FANET traffic from
//! the Open Glider Network's APRS servers, merged into the same [`Traffic`]
//! table as ADS-B.
//!
//! OGN data is ODbL. Re-distributing it means following the privacy choices
//! owners make in the OGN device database (DDB): aircraft marked "don't track"
//! are never shown, and those marked "don't identify" are shown without their
//! registration. Devices that send the stealth or no-tracking bit are dropped
//! too. Nothing older than a minute is kept (the rules allow 24 hours).
//!
//! Like internet ADS-B the data is seconds old and has gaps where no receiver
//! hears: it is for awareness, never for collision avoidance.

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

use crate::adsb::Traffic;

/// OGN's APRS server (round-robin), filtered port.
pub const SERVER: (&str, u16) = ("aprs.glidernet.org", 14580);
/// The OGN device database as JSON.
pub const DDB_URL: &str = "https://ddb.glidernet.org/download/?j=1&t=1";
/// Non-ICAO OGN targets are kept apart from ICAO ones with this bit; the
/// address type sits in the two bits above it.
pub const OGN_BIT: u32 = 0x200_0000;
/// The DDB is downloaded again after this long.
const DDB_MAX_AGE: Duration = Duration::from_secs(24 * 3600);
/// Positions older than this when they arrive are skipped.
const MAX_AGE_S: i64 = 45;
/// APRS-IS servers drop clients that are silent this long; we say something sooner.
const KEEPALIVE: Duration = Duration::from_secs(240);
pub const MAX_RADIUS_KM: f32 = 300.0;

const FT: f32 = 0.3048;
const KT: f32 = 0.514_444;

/// One position beacon.
#[derive(Debug, Clone, PartialEq)]
pub struct Fix {
    /// 0 random, 1 ICAO, 2 FLARM, 3 OGN tracker.
    pub addr_type: u8,
    pub id: u32,
    /// OGN aircraft type 0-15 (1 glider, 7 paraglider, 13 drone...).
    pub aircraft: u8,
    pub stealth: bool,
    pub no_track: bool,
    pub lat: f64,
    pub lon: f64,
    /// m MSL.
    pub alt: Option<f32>,
    pub track: Option<f32>,
    /// m/s.
    pub speed: Option<f32>,
    /// m/s, up positive.
    pub climb: Option<f32>,
    /// Seconds since midnight UTC of the fix.
    pub tod: Option<u32>,
}

impl Fix {
    /// The traffic table key.
    pub fn key(&self) -> u32 {
        if self.addr_type == 1 {
            self.id
        } else {
            OGN_BIT | ((self.addr_type as u32 & 3) << 26) | (self.id & 0xFF_FFFF)
        }
    }
}

/// "FLRDDA5BA" style name for a non-ICAO key (the OGN convention).
pub fn key_name(key: u32) -> Option<String> {
    if key & OGN_BIT == 0 {
        return None;
    }
    let pre = match (key >> 26) & 3 {
        2 => "FLR",
        3 => "OGN",
        _ => "RND",
    };
    Some(format!("{pre}{:06X}", key & 0xFF_FFFF))
}

/// OGN aircraft type → ADSB_EMITTER_TYPE.
pub fn emitter(aircraft: u8) -> u8 {
    match aircraft {
        1 => 9,
        2 | 8 => 1,
        3 => 7,
        4 => 11,
        5 => 2,
        6 | 7 => 12,
        9 => 3,
        11 | 12 => 10,
        13 => 14,
        14 => 18,
        15 => 19,
        _ => 0,
    }
}

fn coord(deg_min: &str, hem: char, extra_thousandths: u8, deg_digits: usize) -> Option<f64> {
    if deg_min.len() < deg_digits + 5 {
        return None;
    }
    let d: f64 = deg_min[..deg_digits].parse().ok()?;
    let m: f64 = deg_min[deg_digits..].parse().ok()?;
    if m >= 60.0 {
        return None;
    }
    let v = d + (m + extra_thousandths as f64 / 1000.0) / 60.0;
    Some(match hem {
        'S' | 'W' => -v,
        _ => v,
    })
}

/// Parse one APRS line from an OGN server. Receivers, status lines and
/// comments give `None`.
pub fn parse(line: &str) -> Option<Fix> {
    let line = line.trim_end();
    if line.starts_with('#') {
        return None;
    }
    let (_, body) = line.split_once(':')?;
    // Fixed byte offsets below: OGN beacons are ASCII, anything else is skipped.
    if !body.is_ascii() {
        return None;
    }
    let b = body.as_bytes();
    if b.len() < 27 || !(b[0] == b'/' || b[0] == b'@') {
        return None;
    }
    // "/HHMMSSh" then "DDMM.mmN" + table + "DDDMM.mmE" + symbol.
    let ts = &body[1..8];
    let tod = if ts.ends_with('h') {
        let h: u32 = ts[0..2].parse().ok()?;
        let m: u32 = ts[2..4].parse().ok()?;
        let s: u32 = ts[4..6].parse().ok()?;
        Some(h * 3600 + m * 60 + s)
    } else {
        None
    };
    let p = &body[8..];
    if !p.is_char_boundary(8) || !p.is_char_boundary(18) || p.len() < 19 {
        return None;
    }
    let lat_s = &p[0..7];
    let lat_h = p[7..8].chars().next()?;
    let lon_s = &p[9..17];
    let lon_h = p[17..18].chars().next()?;
    let rest = &p[19..];
    let mut fields = rest.split(' ');
    let first = fields.next().unwrap_or("");
    // "CCC/SSS/A=AAAAAA" or "/A=AAAAAA".
    let (mut track, mut speed, mut alt) = (None, None, None);
    let mut cs = first;
    if cs.len() >= 7 && cs.as_bytes()[3] == b'/' {
        if let (Ok(c), Ok(s)) = (cs[0..3].parse::<u16>(), cs[4..7].parse::<u16>()) {
            // 000 means unknown course; 360 is north.
            if c > 0 && c <= 360 {
                track = Some((c % 360) as f32);
            }
            speed = Some(s as f32 * KT);
        }
        cs = &cs[7..];
    }
    if let Some(a) = cs.strip_prefix("/A=") {
        alt = a
            .get(..6)
            .and_then(|x| x.parse::<f32>().ok())
            .map(|ft| ft * FT);
    }
    let (mut ex_lat, mut ex_lon) = (0u8, 0u8);
    let mut ident: Option<(u8, u32)> = None;
    let mut climb = None;
    for f in fields {
        let fb = f.as_bytes();
        if fb.len() == 5
            && fb[0] == b'!'
            && fb[1] == b'W'
            && fb[4] == b'!'
            && fb[2].is_ascii_digit()
            && fb[3].is_ascii_digit()
        {
            ex_lat = fb[2] - b'0';
            ex_lon = fb[3] - b'0';
        } else if let Some(h) = f.strip_prefix("id") {
            if h.len() == 8 {
                if let (Ok(flags), Ok(id)) = (
                    u8::from_str_radix(&h[0..2], 16),
                    u32::from_str_radix(&h[2..], 16),
                ) {
                    ident = Some((flags, id));
                }
            }
        } else if let Some(v) = f.strip_suffix("fpm") {
            climb = v.parse::<f32>().ok().map(|fpm| fpm * FT / 60.0);
        }
    }
    let (flags, id) = ident?;
    let lat = coord(lat_s, lat_h, ex_lat, 2)?;
    let lon = coord(lon_s, lon_h, ex_lon, 3)?;
    if lat.abs() > 90.0 || lon.abs() > 180.0 {
        return None;
    }
    Some(Fix {
        addr_type: flags & 3,
        id,
        aircraft: (flags >> 2) & 0xF,
        stealth: flags & 0x80 != 0,
        no_track: flags & 0x40 != 0,
        lat,
        lon,
        alt,
        track,
        speed,
        climb,
        tod,
    })
}

/// Seconds a fix stamped `tod` (seconds since midnight UTC) is old at `now_tod`,
/// across midnight. Fixes "from the future" by a few seconds (clock skew) are 0.
pub fn age_s(tod: u32, now_tod: u32) -> i64 {
    let d = now_tod as i64 - tod as i64;
    if d < -43_200 {
        d + 86_400
    } else if d > 43_200 {
        d - 86_400
    } else {
        d.max(0)
    }
}

// ------------------------------------------------------------------ DDB

/// An owner's entry in the OGN device database.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct DdbEntry {
    pub tracked: bool,
    pub identified: bool,
    pub registration: String,
    pub cn: String,
    pub model: String,
}

/// The device database, by device id.
#[derive(Debug, Clone, Default)]
pub struct Ddb {
    /// By (address type as in `Fix::addr_type`, address): FLARM, OGN and
    /// ICAO addresses are separate number spaces.
    pub devices: HashMap<(u8, u32), DdbEntry>,
}

#[derive(Deserialize)]
struct DdbDoc {
    devices: Vec<DdbDev>,
}
#[derive(Deserialize)]
struct DdbDev {
    #[serde(default)]
    device_type: String,
    device_id: String,
    #[serde(default)]
    aircraft_model: String,
    #[serde(default)]
    registration: String,
    #[serde(default)]
    cn: String,
    #[serde(default)]
    tracked: String,
    #[serde(default)]
    identified: String,
}

impl Ddb {
    pub fn parse(body: &[u8]) -> Result<Ddb, String> {
        let d: DdbDoc = serde_json::from_slice(body).map_err(|e| format!("OGN DDB: {e}"))?;
        let mut devices = HashMap::with_capacity(d.devices.len());
        for x in d.devices {
            let Ok(id) = u32::from_str_radix(&x.device_id, 16) else {
                continue;
            };
            let kind = match x.device_type.as_str() {
                "I" => 1,
                "F" => 2,
                "O" => 3,
                _ => continue,
            };
            devices.insert(
                (kind, id),
                DdbEntry {
                    // Only an explicit "N" opts out.
                    tracked: x.tracked != "N",
                    identified: x.identified != "N",
                    registration: x.registration.trim().to_string(),
                    cn: x.cn.trim().to_string(),
                    model: x.aircraft_model.trim().to_string(),
                },
            );
        }
        Ok(Ddb { devices })
    }

    /// Whether the owner of a traffic table key lets it be tracked.
    pub fn key_tracked(&self, key: u32) -> bool {
        let (kind, id) = if key & OGN_BIT != 0 {
            (((key >> 26) & 3) as u8, key & 0xFF_FFFF)
        } else {
            (1, key)
        };
        self.devices.get(&(kind, id)).is_none_or(|e| e.tracked)
    }

    /// Whether a fix may be shown, and the name it may be shown with.
    pub fn allow(&self, f: &Fix) -> Option<String> {
        if f.stealth || f.no_track {
            return None;
        }
        match self.devices.get(&(f.addr_type, f.id)) {
            Some(e) if !e.tracked => None,
            Some(e) if e.identified => Some(if !e.registration.is_empty() {
                if e.cn.is_empty() {
                    e.registration.clone()
                } else {
                    format!("{} {}", e.registration, e.cn)
                }
            } else {
                e.cn.clone()
            }),
            _ => Some(String::new()),
        }
    }
}

// ------------------------------------------------------------------ feed

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct Config {
    /// Around the vehicle (or map centre), km.
    pub radius_km: f32,
    /// Registrations and competition numbers where owners allow it.
    pub names: bool,
}

/// Where the OGN feed is.
#[derive(Debug, Clone, Serialize, Default, PartialEq)]
#[serde(rename_all = "camelCase", tag = "state")]
pub enum State {
    #[default]
    Off,
    /// No vehicle position or map centre yet.
    NoCentre,
    Connecting,
    Connected {
        /// Aircraft heard in the last minute.
        aircraft: u32,
        messages: u64,
    },
    Error {
        error: String,
        retry_s: u32,
    },
}

#[derive(Debug, Clone, Serialize, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    #[serde(flatten)]
    pub state: State,
    /// Devices in the privacy database (0 until it is loaded).
    pub ddb: u32,
    /// Aircraft hidden because their owner asked.
    pub hidden: u32,
}

pub type Centre = Arc<Mutex<Option<(f64, f64)>>>;

pub struct Feed {
    stop: Arc<AtomicBool>,
    thread: Option<JoinHandle<()>>,
}

impl Drop for Feed {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
    }
}

/// What the feed needs besides its settings.
pub struct FeedEnv {
    pub server: (String, u16),
    /// Where the DDB is kept between runs (None: always download).
    pub ddb_file: Option<PathBuf>,
    pub ddb_url: String,
    pub user_agent: String,
    /// Login name and version for the APRS server ("MavCraft 0.3.1").
    pub software: String,
}

impl Default for FeedEnv {
    fn default() -> Self {
        Self {
            server: (SERVER.0.to_string(), SERVER.1),
            ddb_file: None,
            ddb_url: DDB_URL.to_string(),
            user_agent: "app".into(),
            software: "app 0".into(),
        }
    }
}

impl Feed {
    pub fn start(
        cfg: Config,
        env: FeedEnv,
        centre: Centre,
        traffic: Arc<Mutex<Traffic>>,
        status: Arc<Mutex<Status>>,
    ) -> Self {
        let stop = Arc::new(AtomicBool::new(false));
        let thread = {
            let stop = stop.clone();
            thread::Builder::new()
                .name("ogn".into())
                .spawn(move || run(cfg, env, &centre, &traffic, &status, &stop))
                .ok()
        };
        Self { stop, thread }
    }
}

fn sleep_or_stop(d: Duration, stop: &AtomicBool) -> bool {
    let until = Instant::now() + d;
    while Instant::now() < until {
        if stop.load(Ordering::SeqCst) {
            return true;
        }
        thread::sleep(Duration::from_millis(100));
    }
    stop.load(Ordering::SeqCst)
}

fn unix_now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// The DDB from its file when fresh, else downloaded (and saved).
fn load_ddb(env: &FeedEnv) -> Result<Ddb, String> {
    if let Some(p) = &env.ddb_file {
        let fresh = std::fs::metadata(p)
            .and_then(|m| m.modified())
            .ok()
            .and_then(|m| m.elapsed().ok())
            .is_some_and(|a| a < DDB_MAX_AGE);
        if fresh {
            if let Ok(b) = std::fs::read(p) {
                if let Ok(d) = Ddb::parse(&b) {
                    return Ok(d);
                }
            }
        }
    }
    let agent: ureq::Agent = ureq::Agent::config_builder()
        .timeout_connect(Some(Duration::from_secs(8)))
        .timeout_global(Some(Duration::from_secs(60)))
        .user_agent(env.user_agent.as_str())
        .build()
        .into();
    let fetched = agent
        .get(&env.ddb_url)
        .call()
        .map_err(|e| e.to_string())
        .and_then(|mut r| {
            r.body_mut()
                .with_config()
                .limit(64 << 20)
                .read_to_vec()
                .map_err(|e| e.to_string())
        })
        .and_then(|b| Ddb::parse(&b).map(|d| (d, b)));
    match fetched {
        Ok((d, b)) => {
            if let Some(p) = &env.ddb_file {
                if let Some(dir) = p.parent() {
                    let _ = std::fs::create_dir_all(dir);
                }
                let _ = std::fs::write(p, b);
            }
            Ok(d)
        }
        // An old copy is better than nothing; with none, nothing is shown.
        Err(e) => env
            .ddb_file
            .as_ref()
            .and_then(|p| std::fs::read(p).ok())
            .and_then(|b| Ddb::parse(&b).ok())
            .ok_or(e),
    }
}

fn dist_km(a: (f64, f64), b: (f64, f64)) -> f64 {
    crate::geo::distance(a.0, a.1, b.0, b.1) / 1000.0
}

fn run(
    cfg: Config,
    env: FeedEnv,
    centre: &Mutex<Option<(f64, f64)>>,
    traffic: &Mutex<Traffic>,
    status: &Mutex<Status>,
    stop: &AtomicBool,
) {
    let set = |s: State| status.lock().unwrap().state = s;
    set(State::Connecting);
    // Without the privacy database nothing may be shown: keep trying.
    let mut backoff = Duration::from_secs(5);
    let ddb = loop {
        match load_ddb(&env) {
            Ok(d) => break d,
            Err(e) => {
                let retry = backoff.as_secs() as u32;
                set(State::Error {
                    error: format!("OGN database: {e}"),
                    retry_s: retry,
                });
                if sleep_or_stop(backoff, stop) {
                    return;
                }
                backoff = (backoff * 2).min(Duration::from_secs(300));
            }
        }
    };
    let mut ddb = ddb;
    let mut loaded = Instant::now();
    status.lock().unwrap().ddb = ddb.devices.len() as u32;
    let radius = cfg.radius_km.clamp(1.0, MAX_RADIUS_KM) as f64;
    let mut backoff = Duration::from_secs(5);
    while !stop.load(Ordering::SeqCst) {
        let Some(c) = *centre.lock().unwrap() else {
            set(State::NoCentre);
            if sleep_or_stop(Duration::from_secs(1), stop) {
                return;
            }
            continue;
        };
        // Owners change their privacy choices: a day-old database is renewed,
        // and targets it no longer allows go at once.
        if loaded.elapsed() > DDB_MAX_AGE {
            match load_ddb(&env) {
                Ok(d) => {
                    ddb = d;
                    loaded = Instant::now();
                    status.lock().unwrap().ddb = ddb.devices.len() as u32;
                    traffic.lock().unwrap().retain_ogn(|k| ddb.key_tracked(k));
                }
                // Try again in an hour with the copy we have.
                Err(e) => {
                    log::warn!("OGN database refresh: {e}");
                    loaded = Instant::now() - DDB_MAX_AGE + Duration::from_secs(3600);
                }
            }
        }
        set(State::Connecting);
        match session(
            &cfg, &env, &ddb, loaded, c, radius, centre, traffic, status, stop,
        ) {
            Ok(()) => backoff = Duration::from_secs(5),
            Err(e) => {
                let retry = backoff.as_secs() as u32;
                set(State::Error {
                    error: e,
                    retry_s: retry,
                });
                if sleep_or_stop(backoff, stop) {
                    return;
                }
                backoff = (backoff * 2).min(Duration::from_secs(120));
            }
        }
    }
}

/// One connection, until stopped, the centre moves too far, or an error.
#[allow(clippy::too_many_arguments)]
fn session(
    cfg: &Config,
    env: &FeedEnv,
    ddb: &Ddb,
    loaded: Instant,
    c: (f64, f64),
    radius: f64,
    centre: &Mutex<Option<(f64, f64)>>,
    traffic: &Mutex<Traffic>,
    status: &Mutex<Status>,
    stop: &AtomicBool,
) -> Result<(), String> {
    let addr = (env.server.0.as_str(), env.server.1)
        .to_socket_addrs()
        .map_err(|e| format!("{}: {e}", env.server.0))?
        .next()
        .ok_or_else(|| format!("{}: no address", env.server.0))?;
    let mut s = TcpStream::connect_timeout(&addr, Duration::from_secs(8))
        .map_err(|e| format!("{}: {e}", env.server.0))?;
    s.set_read_timeout(Some(Duration::from_secs(1))).ok();
    // A read-only login (passcode -1) with a range filter around the centre.
    let login = format!(
        "user {} pass -1 vers {} filter r/{:.3}/{:.3}/{:.0}\r\n",
        login_name(&env.software),
        env.software,
        c.0,
        c.1,
        radius
    );
    s.write_all(login.as_bytes()).map_err(|e| e.to_string())?;
    let mut w = s.try_clone().map_err(|e| e.to_string())?;
    let mut r = BufReader::new(s);
    let mut line = String::new();
    let mut messages = 0u64;
    let mut last_said = Instant::now();
    let mut last_heard = Instant::now();
    let mut seen: HashMap<u32, Instant> = HashMap::new();
    let mut hidden: HashMap<u32, Instant> = HashMap::new();
    status.lock().unwrap().state = State::Connected {
        aircraft: 0,
        messages: 0,
    };
    loop {
        if stop.load(Ordering::SeqCst) {
            return Ok(());
        }
        // Back to run() to renew the privacy database.
        if loaded.elapsed() > DDB_MAX_AGE {
            return Ok(());
        }
        // A vehicle that flew a third of the radius away gets a new filter.
        if let Some(now_c) = *centre.lock().unwrap() {
            if dist_km(now_c, c) > radius / 3.0 {
                return Ok(());
            }
        }
        if last_said.elapsed() > KEEPALIVE {
            w.write_all(b"#keepalive\r\n").map_err(|e| e.to_string())?;
            last_said = Instant::now();
        }
        if last_heard.elapsed() > Duration::from_secs(90) {
            return Err("OGN server went quiet".into());
        }
        line.clear();
        match r.read_line(&mut line) {
            Ok(0) => return Err("OGN server closed the connection".into()),
            Ok(_) => {
                last_heard = Instant::now();
                if line.starts_with('#') {
                    if line.contains("unverified") || line.contains("logresp") {
                        continue;
                    }
                    continue;
                }
                messages += 1;
                let Some(f) = parse(&line) else { continue };
                let now = Instant::now();
                let age = f
                    .tod
                    .map(|t| age_s(t, (unix_now() % 86_400) as u32))
                    .unwrap_or(0);
                if age > MAX_AGE_S {
                    continue;
                }
                let Some(name) = ddb.allow(&f) else {
                    // Stealth or no-track switched on after it was shown: it goes now.
                    let k = f.key();
                    traffic.lock().unwrap().retain_ogn(|x| x != k);
                    hidden.insert(k, now);
                    continue;
                };
                let heard = now
                    .checked_sub(Duration::from_secs(age as u64))
                    .unwrap_or(now);
                traffic
                    .lock()
                    .unwrap()
                    .merge_ogn(&f, if cfg.names { &name } else { "" }, heard);
                seen.insert(f.key(), now);
            }
            Err(e)
                if matches!(
                    e.kind(),
                    std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
                ) => {}
            Err(e) => return Err(e.to_string()),
        }
        let minute = Duration::from_secs(60);
        seen.retain(|_, t| t.elapsed() < minute);
        hidden.retain(|_, t| t.elapsed() < minute);
        let mut st = status.lock().unwrap();
        st.state = State::Connected {
            aircraft: seen.len() as u32,
            messages,
        };
        st.hidden = hidden.len() as u32;
    }
}

/// APRS-IS login names are callsign-like: letters and digits, at most 9.
fn login_name(software: &str) -> String {
    let n: String = software
        .split(' ')
        .next()
        .unwrap_or("APP")
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .take(9)
        .collect();
    if n.is_empty() {
        "APP".into()
    } else {
        n.to_ascii_uppercase()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const GLIDER: &str = "FLRDDA5BA>APRS,qAS,LFMX:/160829h4415.41N/00600.03E'342/049/A=005524 !W52! id0ADDA5BA -454fpm -1.1rot 8.8dB 0e +51.2kHz gps4x5";

    #[test]
    fn non_ascii_beacons_are_skipped_not_panicking() {
        assert!(
            parse("FLRDDA5BA>APRS,qAS,X:/12345\u{e9}h4415.41N/00600.03E'342/049/A=005524")
                .is_none()
        );
        assert!(
            parse("FLRDDA5BA>APRS,qAS,X:/123456h4415.41N/00600.03E'342/049/A=005524 \u{e9}")
                .is_none()
        );
    }

    #[test]
    fn ddb_keeps_address_types_apart() {
        let d = Ddb::parse(
            br#"{"devices":[
            {"device_type":"O","device_id":"DDA5BA","tracked":"N","identified":"N"},
            {"device_type":"F","device_id":"DDA5BA","registration":"D-1234","tracked":"Y","identified":"Y"}]}"#,
        )
        .unwrap();
        let mut f = parse(GLIDER).unwrap();
        assert_eq!(d.allow(&f).as_deref(), Some("D-1234"));
        assert!(d.key_tracked(f.key()));
        f.addr_type = 3;
        assert_eq!(d.allow(&f), None);
        assert!(!d.key_tracked(f.key()));
    }

    #[test]
    fn older_ogn_fixes_and_cleared_names() {
        let mut t = Traffic::default();
        let f = parse(GLIDER).unwrap();
        let now = Instant::now();
        t.merge_ogn(&f, "D-1234", now);
        let mut old = f.clone();
        old.lat += 0.1;
        t.merge_ogn(&old, "D-1234", now - Duration::from_secs(5));
        let v = t.snapshot(None, now).0;
        assert!((v[0].lat - f.lat).abs() < 1e-9, "an older beacon moved it");
        t.merge_ogn(&f, "", now + Duration::from_secs(1));
        assert_eq!(t.snapshot(None, now).0[0].callsign, "");
        t.retain_ogn(|k| k != f.key());
        assert!(t.snapshot(None, now).0.is_empty());
    }

    #[test]
    fn parses_a_glider() {
        let f = parse(GLIDER).unwrap();
        assert_eq!(f.addr_type, 2);
        assert_eq!(f.id, 0xDDA5BA);
        assert_eq!(f.aircraft, 2);
        assert!(!f.stealth && !f.no_track);
        assert!((f.lat - (44.0 + 15.415 / 60.0)).abs() < 1e-9);
        assert!((f.lon - (6.0 + 0.032 / 60.0)).abs() < 1e-9);
        assert!((f.alt.unwrap() - 5524.0 * FT).abs() < 0.01);
        assert_eq!(f.track, Some(342.0));
        assert!((f.speed.unwrap() - 49.0 * KT).abs() < 1e-3);
        assert!((f.climb.unwrap() + 454.0 * FT / 60.0).abs() < 1e-3);
        assert_eq!(f.tod, Some(16 * 3600 + 8 * 60 + 29));
        assert_eq!(key_name(f.key()).unwrap(), "FLRDDA5BA");
        assert_eq!(emitter(1), 9);
    }

    #[test]
    fn southern_western_icao_and_receivers() {
        let f = parse("ICA4B0E3A>OGFLR,qAS,Hoernle:/204459h3322.79S/07034.80W^054/325/A=002591 !W31! id054B0E3A +099fpm").unwrap();
        assert!(f.lat < -33.3 && f.lon < -70.5);
        assert_eq!(f.addr_type, 1);
        assert_eq!(f.key(), 0x4B0E3A);
        // Receivers have no id and are not traffic.
        assert!(parse(
            "Lachens>APRS,TCPIP*,qAC,GLIDERN2:/165334h4344.70NI00639.19E&/A=005435 v0.2.1 CPU:0.3"
        )
        .is_none());
        assert!(parse("# aprsc 2.1.4-g408ed49").is_none());
        assert!(parse("EPZR>APRS,TCPIP*,qAC,GLIDERN1:>093456h this is a comment").is_none());
        // Garbage never panics.
        for s in [
            "X>Y:/",
            "X>Y:/123456h",
            "X>Y:/123456h4415.41N/0060ÿ.03E'342/049/A=005524 id0ADDA5BA",
            "X>Y:/123456hxxxx.xxN/xxxxx.xxE'",
        ] {
            let _ = parse(s);
        }
    }

    #[test]
    fn privacy_rules() {
        let ddb = Ddb::parse(
            br#"{"devices":[
            {"device_type":"F","device_id":"DDA5BA","aircraft_model":"ASK 21","registration":"D-1234","cn":"XY","tracked":"Y","identified":"Y","aircraft_type":1},
            {"device_type":"F","device_id":"000001","aircraft_model":"","registration":"","cn":"","tracked":"N","identified":"N","aircraft_type":1},
            {"device_type":"F","device_id":"000002","aircraft_model":"","registration":"OY-ABC","cn":"","tracked":"Y","identified":"N","aircraft_type":1}]}"#,
        )
        .unwrap();
        let mut f = parse(GLIDER).unwrap();
        assert_eq!(ddb.allow(&f).as_deref(), Some("D-1234 XY"));
        f.id = 1;
        assert_eq!(ddb.allow(&f), None);
        f.id = 2;
        assert_eq!(ddb.allow(&f).as_deref(), Some(""));
        f.id = 3;
        assert_eq!(ddb.allow(&f).as_deref(), Some(""));
        f.no_track = true;
        assert_eq!(ddb.allow(&f), None);
        f.no_track = false;
        f.stealth = true;
        assert_eq!(ddb.allow(&f), None);
        // The flag bits come from the id field.
        assert!(
            parse("FLR000003>APRS,qAS,X:/160829h4415.41N/00600.03E'342/049/A=005524 id4A000003")
                .unwrap()
                .no_track
        );
        assert!(
            parse("FLR000003>APRS,qAS,X:/160829h4415.41N/00600.03E'342/049/A=005524 id8A000003")
                .unwrap()
                .stealth
        );
    }

    #[test]
    fn ages_wrap_midnight() {
        assert_eq!(age_s(100, 110), 10);
        assert_eq!(age_s(86_390, 5), 15);
        assert_eq!(age_s(110, 100), 0);
        assert_eq!(login_name("MavCraft 0.3.1"), "MAVCRAFT");
    }

    #[test]
    fn feed_reads_a_server_and_respects_privacy() {
        use std::net::TcpListener;
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = l.local_addr().unwrap().port();
        let dir = std::env::temp_dir().join(format!("ogn-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let ddb = dir.join("ddb.json");
        std::fs::write(&ddb, br#"{"devices":[{"device_type":"F","device_id":"000001","tracked":"N","identified":"N"},{"device_type":"F","device_id":"DDA5BA","registration":"D-1234","cn":"XY","tracked":"Y","identified":"Y"}]}"#).unwrap();
        let now = (unix_now() % 86_400) as u32;
        let ts = format!("{:02}{:02}{:02}h", now / 3600, now / 60 % 60, now % 60);
        let server = thread::spawn(move || {
            let (mut s, _) = l.accept().unwrap();
            let mut login = String::new();
            BufReader::new(s.try_clone().unwrap())
                .read_line(&mut login)
                .unwrap();
            assert!(
                login.starts_with(
                    "user MAVCRAFT pass -1 vers MavCraft 1.0 filter r/44.250/6.000/50"
                ),
                "{login}"
            );
            let lines = format!(
                "# logresp MAVCRAFT unverified, server GLIDERN1\r\nFLRDDA5BA>APRS,qAS,LFMX:/{ts}4415.41N/00600.03E'342/049/A=005524 id06DDA5BA +100fpm\r\nFLR000001>APRS,qAS,LFMX:/{ts}4416.41N/00601.03E'342/049/A=005524 id06000001 +100fpm\r\n"
            );
            s.write_all(lines.as_bytes()).unwrap();
            thread::sleep(Duration::from_secs(2));
        });
        let traffic = Arc::new(Mutex::new(Traffic::default()));
        let status = Arc::new(Mutex::new(Status::default()));
        let centre: Centre = Arc::new(Mutex::new(Some((44.25, 6.0))));
        let feed = Feed::start(
            Config {
                radius_km: 50.0,
                names: true,
            },
            FeedEnv {
                server: ("127.0.0.1".into(), port),
                ddb_file: Some(ddb),
                ddb_url: "http://127.0.0.1:9/none".into(),
                user_agent: "t".into(),
                software: "MavCraft 1.0".into(),
            },
            centre,
            traffic.clone(),
            status.clone(),
        );
        let until = Instant::now() + Duration::from_secs(5);
        let mut got = Vec::new();
        while Instant::now() < until {
            got = traffic.lock().unwrap().snapshot(None, Instant::now()).0;
            if !got.is_empty() && status.lock().unwrap().hidden > 0 {
                break;
            }
            thread::sleep(Duration::from_millis(50));
        }
        assert_eq!(got.len(), 1, "{got:?}");
        assert_eq!(got[0].icao, "FLRDDA5BA");
        assert_eq!(got[0].callsign, "D-1234 XY");
        assert_eq!(got[0].emitter, 9);
        assert_eq!(got[0].source, crate::adsb::Source::Ogn);
        let st = status.lock().unwrap().clone();
        assert_eq!(st.ddb, 2);
        assert_eq!(st.hidden, 1);
        drop(feed);
        server.join().unwrap();
        let _ = std::fs::remove_dir_all(dir);
    }
}
