//! ADS-B traffic from a free internet aggregator (airplanes.live, adsb.fi or
//! adsb.lol), polled around a point and merged into the same [`Traffic`]
//! table as the SBS feed and the vehicle's own `ADSB_VEHICLE` messages.
//!
//! Internet data is seconds old when it arrives and has gaps: it is for
//! awareness, never for collision avoidance. Each target is back-dated by the
//! aggregator's own position age, so the 60 s drop and the UI's fade treat it
//! the same as a local receiver's.
//!
//! The poller keeps each provider's rate limit (one request per interval, the
//! interval never shorter than the provider allows), backs off when offline
//! and honours `429 Too Many Requests` with its `Retry-After`.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use crate::adsb::Traffic;

const FT: f32 = 0.3048;
const KT: f32 = 0.514_444;
/// Positions older than this when fetched are skipped (the table drops at 60 s).
const MAX_POS_AGE_S: f32 = 45.0;
/// Most aircraft taken from one response.
const MAX_AIRCRAFT: usize = 1500;
/// Largest radius every provider serves, nautical miles.
pub const MAX_RADIUS_NM: f32 = 250.0;
/// Non-ICAO addresses (TIS-B, `~` prefix) are kept apart from ICAO ones with this bit.
pub const NON_ICAO_BIT: u32 = 0x100_0000;

/// A free aggregator with a "aircraft within a radius" endpoint.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Provider {
    /// api.airplanes.live: 1 request/s, personal and non-commercial use.
    AirplanesLive,
    /// opendata.adsb.fi: 1 request/s, personal and non-commercial use,
    /// must be credited with a link.
    AdsbFi,
    /// api.adsb.lol: ODbL 1.0 data, 500 requests a day per IP without a key.
    AdsbLol,
}

impl Provider {
    /// Base URL of the public API.
    pub fn base(self) -> &'static str {
        match self {
            Provider::AirplanesLive => "https://api.airplanes.live",
            Provider::AdsbFi => "https://opendata.adsb.fi/api",
            Provider::AdsbLol => "https://api.adsb.lol",
        }
    }

    /// The request path for aircraft within `radius_nm` of a point.
    pub fn path(self, lat: f64, lon: f64, radius_nm: f32) -> String {
        let r = radius_nm.clamp(1.0, MAX_RADIUS_NM).round() as u32;
        match self {
            Provider::AdsbFi => format!("/v3/lat/{lat:.4}/lon/{lon:.4}/dist/{r}"),
            Provider::AirplanesLive | Provider::AdsbLol => {
                format!("/v2/point/{lat:.4}/{lon:.4}/{r}")
            }
        }
    }

    /// Shortest time between requests this provider allows us.
    pub fn min_interval(self) -> Duration {
        match self {
            // 1 request/s; we stay well under it.
            Provider::AirplanesLive | Provider::AdsbFi => Duration::from_secs(2),
            // 500 requests a day per IP without a key: one a minute is about
            // eight hours of use a day.
            Provider::AdsbLol => Duration::from_secs(60),
        }
    }

    pub fn name(self) -> &'static str {
        match self {
            Provider::AirplanesLive => "airplanes.live",
            Provider::AdsbFi => "adsb.fi",
            Provider::AdsbLol => "adsb.lol",
        }
    }
}

/// Settings for the internet source.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct NetConfig {
    pub provider: Provider,
    /// Nautical miles, 1-250.
    pub radius_nm: f32,
    /// Seconds between requests; raised to the provider's minimum.
    pub interval_s: f32,
}

impl NetConfig {
    pub fn interval(&self) -> Duration {
        Duration::from_secs_f32(self.interval_s.clamp(0.0, 3600.0))
            .max(self.provider.min_interval())
    }
}

/// Where the internet source is.
#[derive(Debug, Clone, Serialize, Default, PartialEq)]
#[serde(rename_all = "camelCase", tag = "state")]
pub enum NetState {
    #[default]
    Off,
    /// Waiting for a point to poll around (no vehicle position or map yet).
    NoCentre { provider: Provider },
    /// Last request worked.
    Ok {
        provider: Provider,
        /// Aircraft with a position in the last response.
        aircraft: u32,
    },
    /// Offline or refused; retrying in `retry_s`.
    Error {
        provider: Provider,
        error: String,
        retry_s: u32,
    },
    /// The provider's rate limit (429); retrying in `retry_s`.
    Limited { provider: Provider, retry_s: u32 },
}

#[derive(Debug, Clone, Serialize, Default)]
pub struct NetStatus {
    #[serde(flatten)]
    pub state: NetState,
    /// Requests sent since the source started.
    pub requests: u64,
}

/// One aircraft in a readsb-style (ADSBExchange v2) JSON response. Only the
/// fields we use; everything else is ignored.
#[derive(Debug, Deserialize)]
struct Ac {
    hex: Option<String>,
    flight: Option<String>,
    lat: Option<f64>,
    lon: Option<f64>,
    /// Feet, or the string "ground".
    alt_baro: Option<serde_json::Value>,
    /// Feet (GNSS height, close to MSL).
    alt_geom: Option<f32>,
    /// Knots.
    gs: Option<f32>,
    track: Option<f32>,
    true_heading: Option<f32>,
    /// ft/min.
    baro_rate: Option<f32>,
    geom_rate: Option<f32>,
    squawk: Option<String>,
    category: Option<String>,
    /// Seconds since the last position.
    seen_pos: Option<f32>,
    seen: Option<f32>,
}

#[derive(Debug, Deserialize)]
struct Resp {
    ac: Option<Vec<Ac>>,
    aircraft: Option<Vec<Ac>>,
}

/// One aircraft from an internet source, in SI units.
#[derive(Debug, Clone, PartialEq)]
pub struct NetAc {
    /// ICAO address, or a non-ICAO address with [`NON_ICAO_BIT`] set.
    pub icao: u32,
    pub callsign: String,
    pub lat: f64,
    pub lon: f64,
    /// m, GNSS height when known, else barometric.
    pub alt: Option<f32>,
    pub track: Option<f32>,
    /// m/s.
    pub speed: Option<f32>,
    /// m/s, positive up.
    pub climb: Option<f32>,
    pub squawk: Option<u16>,
    pub on_ground: bool,
    /// ADSB_EMITTER_TYPE.
    pub emitter: u8,
    /// How old the position already was, seconds.
    pub age_s: f32,
}

/// ADS-B emitter category ("A1".."C5") as MAVLink's ADSB_EMITTER_TYPE.
pub fn emitter_from_category(c: &str) -> u8 {
    match c {
        "A1" => 1,
        "A2" => 2,
        "A3" => 3,
        "A4" => 4,
        "A5" => 5,
        "A6" => 6,
        "A7" => 7,
        "B1" => 9,
        "B2" => 10,
        "B3" => 11,
        "B4" => 12,
        "B6" => 14,
        "B7" => 15,
        "C1" => 17,
        "C2" => 18,
        "C3" | "C4" | "C5" => 19,
        _ => 0,
    }
}

/// Parse a readsb-style response (`{"ac": [...]}` or `{"aircraft": [...]}`).
/// Aircraft without a position, or with one older than 45 s, are left out.
pub fn parse_response(body: &[u8]) -> Result<Vec<NetAc>, String> {
    let r: Resp = serde_json::from_slice(body).map_err(|e| format!("bad response: {e}"))?;
    let list = r.ac.or(r.aircraft).unwrap_or_default();
    let mut out = Vec::with_capacity(list.len().min(MAX_AIRCRAFT));
    for a in list {
        if out.len() >= MAX_AIRCRAFT {
            break;
        }
        let Some(hex) = a.hex.as_deref() else {
            continue;
        };
        let (bit, hex) = match hex.strip_prefix('~') {
            Some(h) => (NON_ICAO_BIT, h),
            None => (0, hex),
        };
        let Some(icao) = u32::from_str_radix(hex.trim(), 16)
            .ok()
            .filter(|&v| v != 0 && v <= 0xFF_FFFF)
        else {
            continue;
        };
        let (Some(lat), Some(lon)) = (a.lat, a.lon) else {
            continue;
        };
        if !(-90.0..=90.0).contains(&lat) || !(-180.0..=180.0).contains(&lon) {
            continue;
        }
        let age_s = a.seen_pos.or(a.seen).unwrap_or(0.0).max(0.0);
        if !age_s.is_finite() || age_s > MAX_POS_AGE_S {
            continue;
        }
        let on_ground = matches!(&a.alt_baro, Some(serde_json::Value::String(s)) if s == "ground");
        let baro = a
            .alt_baro
            .as_ref()
            .and_then(|v| v.as_f64())
            .map(|v| v as f32);
        let fin = |v: Option<f32>| v.filter(|x| x.is_finite());
        out.push(NetAc {
            icao: icao | bit,
            callsign: a.flight.as_deref().unwrap_or("").trim().to_string(),
            lat,
            lon,
            alt: fin(a.alt_geom).or(fin(baro)).map(|v| v * FT),
            track: fin(a.track).or(fin(a.true_heading)),
            speed: fin(a.gs).map(|v| v * KT),
            climb: fin(a.geom_rate).or(fin(a.baro_rate)).map(|v| v * FT / 60.0),
            squawk: a.squawk.as_deref().and_then(|s| s.parse().ok()),
            on_ground,
            emitter: a
                .category
                .as_deref()
                .map(emitter_from_category)
                .unwrap_or(0),
            age_s,
        });
    }
    Ok(out)
}

impl Traffic {
    /// Merge aircraft from an internet source fetched at `now`. A target a
    /// local receiver or the vehicle heard more recently keeps that data.
    pub fn apply_net(&mut self, list: &[NetAc], now: Instant) {
        for a in list {
            let heard = now
                .checked_sub(Duration::from_secs_f32(a.age_s))
                .unwrap_or(now);
            if self.heard_since(a.icao, heard) {
                continue;
            }
            self.merge_net(a, heard);
        }
    }
}

/// The poller's view of where to look: the vehicle, else the map centre.
pub type Centre = Arc<Mutex<Option<(f64, f64)>>>;

/// A running internet source. Dropping it stops the thread (within a tenth
/// of a second, or when a request in flight times out).
pub struct NetFeed {
    stop: Arc<AtomicBool>,
    thread: Option<JoinHandle<()>>,
}

impl Drop for NetFeed {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
    }
}

impl NetFeed {
    /// Poll `cfg.provider` around `centre` until dropped.
    pub fn start(
        cfg: NetConfig,
        user_agent: String,
        centre: Centre,
        traffic: Arc<Mutex<Traffic>>,
        status: Arc<Mutex<NetStatus>>,
    ) -> Self {
        Self::start_at(
            cfg.provider.base().to_string(),
            cfg,
            user_agent,
            centre,
            traffic,
            status,
        )
    }

    /// As [`start`](Self::start), against another base URL (tests).
    pub fn start_at(
        base: String,
        cfg: NetConfig,
        user_agent: String,
        centre: Centre,
        traffic: Arc<Mutex<Traffic>>,
        status: Arc<Mutex<NetStatus>>,
    ) -> Self {
        let stop = Arc::new(AtomicBool::new(false));
        let thread = {
            let stop = stop.clone();
            thread::Builder::new()
                .name("adsb-net".into())
                .spawn(move || run(&base, cfg, &user_agent, &centre, &traffic, &status, &stop))
                .ok()
        };
        Self { stop, thread }
    }
}

enum Outcome {
    Ok(Vec<NetAc>),
    Limited(Duration),
    Err(String),
}

fn fetch(agent: &ureq::Agent, url: &str) -> Outcome {
    let mut resp = match agent.get(url).header("Accept", "application/json").call() {
        Ok(r) => r,
        Err(e) => return Outcome::Err(e.to_string()),
    };
    let code = resp.status().as_u16();
    if code == 429 {
        let after = resp
            .headers()
            .get("retry-after")
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.trim().parse::<u64>().ok())
            .unwrap_or(60)
            .clamp(5, 6 * 3600);
        return Outcome::Limited(Duration::from_secs(after));
    }
    if code != 200 {
        return Outcome::Err(format!("HTTP {code}"));
    }
    match resp
        .body_mut()
        .with_config()
        .limit(16 * 1024 * 1024)
        .read_to_vec()
    {
        Ok(b) => match parse_response(&b) {
            Ok(v) => Outcome::Ok(v),
            Err(e) => Outcome::Err(e),
        },
        Err(e) => Outcome::Err(e.to_string()),
    }
}

fn run(
    base: &str,
    cfg: NetConfig,
    user_agent: &str,
    centre: &Mutex<Option<(f64, f64)>>,
    traffic: &Mutex<Traffic>,
    status: &Mutex<NetStatus>,
    stop: &AtomicBool,
) {
    let p = cfg.provider;
    let agent: ureq::Agent = ureq::Agent::config_builder()
        .timeout_connect(Some(Duration::from_secs(5)))
        .timeout_global(Some(Duration::from_secs(15)))
        .http_status_as_error(false)
        .user_agent(user_agent)
        .build()
        .into();
    let set = |s: NetState| status.lock().unwrap().state = s;
    let interval = cfg.interval();
    let mut backoff = Duration::from_secs(5);
    let mut next = Instant::now();
    while !stop.load(Ordering::SeqCst) {
        if Instant::now() < next {
            thread::sleep(Duration::from_millis(100));
            continue;
        }
        let Some((lat, lon)) = *centre.lock().unwrap() else {
            set(NetState::NoCentre { provider: p });
            next = Instant::now() + Duration::from_secs(1);
            continue;
        };
        let url = format!("{base}{}", p.path(lat, lon, cfg.radius_nm));
        let started = Instant::now();
        status.lock().unwrap().requests += 1;
        let out = fetch(&agent, &url);
        if stop.load(Ordering::SeqCst) {
            break;
        }
        match out {
            Outcome::Ok(list) => {
                backoff = Duration::from_secs(5);
                traffic.lock().unwrap().apply_net(&list, Instant::now());
                set(NetState::Ok {
                    provider: p,
                    aircraft: list.len() as u32,
                });
                next = started + interval;
            }
            Outcome::Limited(after) => {
                log::info!("ADS-B {}: rate limited, retrying in {after:?}", p.name());
                set(NetState::Limited {
                    provider: p,
                    retry_s: after.as_secs() as u32,
                });
                next = Instant::now() + after.max(interval);
            }
            Outcome::Err(e) => {
                log::info!("ADS-B {}: {e}; retrying in {backoff:?}", p.name());
                let wait = backoff.max(interval);
                set(NetState::Error {
                    provider: p,
                    error: e,
                    retry_s: wait.as_secs() as u32,
                });
                next = Instant::now() + wait;
                backoff = (backoff * 2).min(Duration::from_secs(120));
            }
        }
    }
    set(NetState::Off);
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::adsb::Source;

    const SAMPLE: &str = r#"{"ac":[
        {"hex":"4ca2d6","type":"adsb_icao","flight":"SAS123  ","alt_baro":35000,"alt_geom":35500,"gs":450.2,"track":90.5,"baro_rate":-640,"squawk":"2341","category":"A3","lat":59.95,"lon":10.80,"seen_pos":1.2,"seen":0.4},
        {"hex":"~2a0b1c","type":"tisb_other","alt_baro":"ground","lat":59.9,"lon":10.7,"seen_pos":3.0},
        {"hex":"478f00","flight":"LNOXA","alt_baro":1500,"category":"A7","lat":59.92,"lon":10.76},
        {"hex":"abcdef","alt_baro":20000},
        {"hex":"123456","lat":59.0,"lon":10.0,"seen_pos":120.0}
    ],"msg":"No error","now":1764957600000,"total":5}"#;

    #[test]
    fn parses_readsb_json() {
        let v = parse_response(SAMPLE.as_bytes()).unwrap();
        // No position, and a 2-minute-old position, are left out.
        assert_eq!(v.len(), 3);
        let a = &v[0];
        assert_eq!(a.icao, 0x4CA2D6);
        assert_eq!(a.callsign, "SAS123");
        assert!(
            (a.alt.unwrap() - 35500.0 * FT).abs() < 0.1,
            "geometric altitude first"
        );
        assert!((a.speed.unwrap() - 450.2 * KT).abs() < 0.01);
        assert!((a.climb.unwrap() + 640.0 * FT / 60.0).abs() < 0.01);
        assert_eq!(a.squawk, Some(2341));
        assert_eq!(a.emitter, 3);
        assert!((a.age_s - 1.2).abs() < 1e-6);
        let t = &v[1];
        assert_eq!(t.icao, 0x2A0B1C | NON_ICAO_BIT);
        assert!(t.on_ground);
        assert_eq!(t.alt, None);
        assert_eq!(v[2].emitter, 7);
        assert!((v[2].alt.unwrap() - 1500.0 * FT).abs() < 0.1);
        // adsb.fi v2 shape.
        let fi = parse_response(br#"{"aircraft":[{"hex":"4ca2d6","lat":1,"lon":2}]}"#).unwrap();
        assert_eq!(fi.len(), 1);
        assert!(parse_response(b"<html>").is_err());
    }

    #[test]
    fn paths_and_intervals() {
        assert_eq!(
            Provider::AirplanesLive.path(59.91184, 10.75091, 25.0),
            "/v2/point/59.9118/10.7509/25"
        );
        assert_eq!(
            Provider::AdsbFi.path(59.9, -10.7, 900.0),
            "/v3/lat/59.9000/lon/-10.7000/dist/250"
        );
        let c = NetConfig {
            provider: Provider::AdsbLol,
            radius_nm: 25.0,
            interval_s: 1.0,
        };
        assert_eq!(c.interval(), Duration::from_secs(60));
        let c = NetConfig {
            provider: Provider::AirplanesLive,
            interval_s: 5.0,
            ..c
        };
        assert_eq!(c.interval(), Duration::from_secs(5));
    }

    #[test]
    fn internet_targets_are_back_dated_and_never_override_fresher_local_data() {
        let now = Instant::now();
        let mut tr = Traffic::default();
        let mut list = parse_response(SAMPLE.as_bytes()).unwrap();
        tr.apply_net(&list, now);
        let (v, _) = tr.snapshot(None, now);
        assert_eq!(v.len(), 3);
        let sas = v.iter().find(|t| t.icao == "4CA2D6").unwrap();
        assert_eq!(sas.source, Source::Internet);
        assert!((1100..=1300).contains(&sas.age_ms), "{}", sas.age_ms);
        assert!(v.iter().any(|t| t.icao == "~2A0B1C"));
        // The local receiver hears it now; an older internet fix doesn't move it back.
        assert!(tr.apply_sbs("MSG,3,1,1,4CA2D6,1,,,,,,30000,,,60.0,11.0,,,,,,0", now));
        list[0].lat = 1.0;
        tr.apply_net(&list, now);
        let (v, _) = tr.snapshot(None, now);
        let sas = v.iter().find(|t| t.icao == "4CA2D6").unwrap();
        assert_eq!(sas.source, Source::Sbs);
        assert_eq!(sas.lat, 60.0);
    }

    /// A one-shot HTTP server answering each request from `replies` in turn.
    fn server(
        replies: Vec<(u16, &'static str, &'static str)>,
    ) -> (String, Arc<Mutex<Vec<String>>>) {
        use std::io::{BufRead, BufReader, Write};
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", l.local_addr().unwrap());
        let paths = Arc::new(Mutex::new(Vec::new()));
        let seen = paths.clone();
        thread::spawn(move || {
            for (code, extra, body) in replies {
                let Ok((s, _)) = l.accept() else { return };
                let mut r = BufReader::new(s.try_clone().unwrap());
                let mut first = String::new();
                r.read_line(&mut first).unwrap();
                seen.lock()
                    .unwrap()
                    .push(first.split(' ').nth(1).unwrap_or("").to_string());
                loop {
                    let mut h = String::new();
                    if r.read_line(&mut h).unwrap() == 0 || h == "\r\n" {
                        break;
                    }
                }
                let mut s = s;
                let _ = write!(
                    s,
                    "HTTP/1.1 {code} X\r\nContent-Type: application/json\r\n{extra}Content-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
            }
        });
        (base, paths)
    }

    fn wait(mut f: impl FnMut() -> bool) {
        let deadline = Instant::now() + Duration::from_secs(5);
        while !f() && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(20));
        }
        assert!(f(), "timed out");
    }

    #[test]
    fn feed_polls_around_the_centre_and_honours_rate_limits() {
        let (base, paths) = server(vec![
            (429, "Retry-After: 5\r\n", "{}"),
            (
                200,
                "",
                r#"{"ac":[{"hex":"4ca2d6","lat":59.9,"lon":10.7,"alt_geom":1000}]}"#,
            ),
        ]);
        let traffic = Arc::new(Mutex::new(Traffic::default()));
        let status = Arc::new(Mutex::new(NetStatus::default()));
        let centre: Centre = Default::default();
        let cfg = NetConfig {
            provider: Provider::AirplanesLive,
            radius_nm: 30.0,
            interval_s: 2.0,
        };
        let feed = NetFeed::start_at(
            base,
            cfg,
            "test".into(),
            centre.clone(),
            traffic.clone(),
            status.clone(),
        );
        // Nothing to poll around yet.
        wait(|| matches!(status.lock().unwrap().state, NetState::NoCentre { .. }));
        assert_eq!(status.lock().unwrap().requests, 0);
        *centre.lock().unwrap() = Some((59.91, 10.75));
        wait(|| {
            matches!(
                status.lock().unwrap().state,
                NetState::Limited { retry_s: 5, .. }
            )
        });
        assert_eq!(paths.lock().unwrap()[0], "/v2/point/59.9100/10.7500/30");
        assert!(traffic.lock().unwrap().is_empty());
        drop(feed);
        assert_eq!(status.lock().unwrap().state, NetState::Off);
    }

    #[test]
    fn feed_reports_offline() {
        // A port nothing listens on.
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", l.local_addr().unwrap());
        drop(l);
        let status = Arc::new(Mutex::new(NetStatus::default()));
        let centre: Centre = Arc::new(Mutex::new(Some((59.9, 10.7))));
        let cfg = NetConfig {
            provider: Provider::AdsbFi,
            radius_nm: 30.0,
            interval_s: 2.0,
        };
        let feed = NetFeed::start_at(
            base,
            cfg,
            "test".into(),
            centre,
            Default::default(),
            status.clone(),
        );
        wait(|| matches!(status.lock().unwrap().state, NetState::Error { .. }));
        drop(feed);
    }

    #[test]
    fn feed_merges_a_response() {
        let (base, _) = server(vec![(
            200,
            "",
            r#"{"ac":[{"hex":"4ca2d6","lat":59.9,"lon":10.7,"alt_geom":1000,"seen_pos":2}]}"#,
        )]);
        let traffic = Arc::new(Mutex::new(Traffic::default()));
        let status = Arc::new(Mutex::new(NetStatus::default()));
        let centre: Centre = Arc::new(Mutex::new(Some((59.9, 10.7))));
        let cfg = NetConfig {
            provider: Provider::AirplanesLive,
            radius_nm: 30.0,
            interval_s: 60.0,
        };
        let feed = NetFeed::start_at(
            base,
            cfg,
            "test".into(),
            centre,
            traffic.clone(),
            status.clone(),
        );
        wait(|| {
            matches!(
                status.lock().unwrap().state,
                NetState::Ok { aircraft: 1, .. }
            )
        });
        assert_eq!(traffic.lock().unwrap().len(), 1);
        drop(feed);
    }
}
