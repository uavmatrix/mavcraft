//! Weather for the map and the launch-site briefing, from free services that
//! allow use in apps:
//!
//! - Surface forecast: MET Norway Locationforecast 2.0 (CC BY 4.0, any use,
//!   global; the request must name the app in its User-Agent and honour
//!   `Expires`).
//! - Winds aloft and the map's wind field: Open-Meteo (CC BY 4.0; the free
//!   API is for non-commercial use, a customer key lifts that). Many points go
//!   in one request.
//! - Geomagnetic Kp index: NOAA SWPC (public domain).
//! - Rain radar frames: RainViewer's public weather-maps list (personal and
//!   educational use, tiles to zoom 7).
//!
//! This module builds the URLs and parses the answers; the app does the
//! fetching and caching. Everything is in SI units: m/s, m, °C, mm, %.

use serde::{Deserialize, Serialize};

/// MET Norway Locationforecast, the "complete" variant (gusts, fog, thunder).
pub const METNO_URL: &str = "https://api.met.no/weatherapi/locationforecast/2.0/complete";
/// Open-Meteo's free forecast API.
pub const OPEN_METEO_URL: &str = "https://api.open-meteo.com/v1/forecast";
/// Open-Meteo's API for customers with a key.
pub const OPEN_METEO_KEY_URL: &str = "https://customer-api.open-meteo.com/v1/forecast";
/// NOAA SWPC planetary Kp: three days observed, three predicted.
pub const KP_URL: &str =
    "https://services.swpc.noaa.gov/products/noaa-planetary-k-index-forecast.json";
/// RainViewer's list of radar frames.
pub const RAINVIEWER_URL: &str = "https://api.rainviewer.com/public/weather-maps.json";

/// Heights the winds aloft come at. Metre levels are above the ground;
/// pressure levels come with their height above sea level (geopotential).
pub const LEVELS: &[&str] = &["10m", "80m", "120m", "180m", "925hPa", "850hPa", "700hPa"];

/// Whether `level` is one of [`LEVELS`].
pub fn known_level(level: &str) -> bool {
    LEVELS.contains(&level)
}

fn is_pressure(level: &str) -> bool {
    level.ends_with("hPa")
}

/// MET Norway asks for at most 4 decimals; two (~1 km) keep its cache warm.
pub fn round2(v: f64) -> f64 {
    (v * 100.0).round() / 100.0
}

pub fn metno_url(lat: f64, lon: f64) -> String {
    format!("{METNO_URL}?lat={:.2}&lon={:.2}", round2(lat), round2(lon))
}

/// One hour of the surface forecast.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Hour {
    /// Unix seconds, start of the hour (UTC).
    pub t: i64,
    /// °C.
    pub temp: Option<f32>,
    /// Feels like, °C.
    pub feels: Option<f32>,
    /// Mean wind at 10 m, m/s.
    pub wind: Option<f32>,
    /// Where the wind comes from, degrees.
    pub wind_from: Option<f32>,
    /// m/s. MET Norway gives it in and around the Nordic countries only,
    /// and not for later days: see [`fill_gaps`].
    pub gust: Option<f32>,
    /// Precipitation in the hour (or the hour's share of the next 6), mm.
    pub rain: Option<f32>,
    /// %.
    pub rain_prob: Option<f32>,
    /// %. MET Norway gives it in and around the Nordic countries only.
    pub thunder_prob: Option<f32>,
    /// Thunder is forecast, where nobody gives a chance of it.
    #[serde(default)]
    pub thunder: bool,
    /// Cloud cover, %.
    pub cloud: Option<f32>,
    /// Low cloud cover, %.
    pub cloud_low: Option<f32>,
    /// Fog, % of the area.
    pub fog: Option<f32>,
    /// %.
    pub humidity: Option<f32>,
    /// °C.
    pub dew_point: Option<f32>,
    /// Sea-level pressure, hPa.
    pub pressure: Option<f32>,
    /// MET Norway's weather symbol ("lightrain", "clearsky_day"...).
    pub symbol: String,
}

#[derive(Deserialize)]
struct MetDoc {
    properties: MetProps,
}
#[derive(Deserialize)]
struct MetProps {
    timeseries: Vec<MetStep>,
}
#[derive(Deserialize)]
struct MetStep {
    time: String,
    data: MetData,
}
#[derive(Deserialize)]
struct MetData {
    instant: MetBlock,
    next_1_hours: Option<MetBlock>,
    next_6_hours: Option<MetBlock>,
}
#[derive(Deserialize, Default)]
struct MetBlock {
    #[serde(default)]
    details: std::collections::HashMap<String, f32>,
    summary: Option<MetSummary>,
}
#[derive(Deserialize)]
struct MetSummary {
    symbol_code: String,
}

/// Parse a Locationforecast answer into hours, oldest first. Steps past the
/// first two days are 6 hourly; their precipitation is spread over the hours.
pub fn parse_metno(body: &[u8]) -> Result<Vec<Hour>, String> {
    let doc: MetDoc =
        serde_json::from_slice(body).map_err(|e| format!("MET Norway answer: {e}"))?;
    let mut out = Vec::with_capacity(doc.properties.timeseries.len());
    for s in doc.properties.timeseries {
        let Some(t) = parse_time(&s.time) else {
            continue;
        };
        let i = &s.data.instant.details;
        let g = |k: &str| i.get(k).copied().filter(|v| v.is_finite());
        let (rain, rain_prob, thunder, symbol) = if let Some(n1) = &s.data.next_1_hours {
            let d = &n1.details;
            (
                d.get("precipitation_amount").copied(),
                d.get("probability_of_precipitation").copied(),
                d.get("probability_of_thunder").copied(),
                n1.summary.as_ref().map(|x| x.symbol_code.clone()),
            )
        } else if let Some(n6) = &s.data.next_6_hours {
            let d = &n6.details;
            (
                d.get("precipitation_amount").map(|v| v / 6.0),
                d.get("probability_of_precipitation").copied(),
                d.get("probability_of_thunder").copied(),
                n6.summary.as_ref().map(|x| x.symbol_code.clone()),
            )
        } else {
            (None, None, None, None)
        };
        out.push(Hour {
            t,
            temp: g("air_temperature"),
            feels: g("apparent_air_temperature"),
            wind: g("wind_speed"),
            wind_from: g("wind_from_direction"),
            gust: g("wind_speed_of_gust"),
            rain,
            rain_prob,
            thunder_prob: thunder,
            thunder: false,
            cloud: g("cloud_area_fraction"),
            cloud_low: g("cloud_area_fraction_low"),
            fog: g("fog_area_fraction"),
            humidity: g("relative_humidity"),
            dew_point: g("dew_point_temperature"),
            pressure: g("air_pressure_at_sea_level"),
            symbol: symbol.unwrap_or_default(),
        });
        if let Some(h) = out.last_mut() {
            h.thunder = thunder.is_none() && h.symbol.contains("thunder");
        }
    }
    if out.is_empty() {
        return Err("MET Norway answer has no forecast".into());
    }
    Ok(out)
}

/// Give the surface hours what MET Norway left out from Open-Meteo's answer
/// for the same place: its forecast outside the Nordic countries has no gusts
/// and no chance of thunder.
pub fn fill_gaps(hours: &mut [Hour], a: &Aloft) {
    for h in hours {
        let Some(i) = a.times.iter().position(|t| *t == h.t) else {
            continue;
        };
        // Each value is for the hour before its time: this hour's is in the next one.
        let near = |v: &[Option<f32>]| {
            v.iter()
                .skip(i)
                .take(2)
                .copied()
                .flatten()
                .fold(None, |m: Option<f32>, x| Some(m.map_or(x, |m| m.max(x))))
        };
        if h.gust.is_none() {
            h.gust = near(&a.gust);
        }
        // WMO codes 95 to 99 are thunderstorms.
        if h.thunder_prob.is_none() && near(&a.code).is_some_and(|c| c >= 95.0) {
            h.thunder = true;
        }
    }
}

/// "2026-12-18T10:00:00Z" (or without the Z) → Unix seconds.
pub fn parse_time(s: &str) -> Option<i64> {
    let s = s.trim().trim_end_matches('Z');
    let (date, time) = s.split_once('T')?;
    let mut d = date.split('-').map(|x| x.parse::<i64>().ok());
    let (y, m, day) = (d.next()??, d.next()??, d.next()??);
    let mut tm = time
        .split(':')
        .map(|x| x.split('.').next().unwrap_or("0").parse::<i64>().ok());
    let (h, mi) = (tm.next()??, tm.next()??);
    let sec = tm.next().flatten().unwrap_or(0);
    if !(1..=12).contains(&m) || !(1..=31).contains(&day) {
        return None;
    }
    Some(days_from_civil(y, m, day) * 86_400 + h * 3600 + mi * 60 + sec)
}

/// An HTTP date ("Thu, 18 Dec 2026 10:42:03 GMT") → Unix seconds.
pub fn parse_http_date(s: &str) -> Option<i64> {
    let mut it = s.split_whitespace().skip(1);
    let day: i64 = it.next()?.parse().ok()?;
    let name = it.next()?;
    let mon = [
        "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
    ]
    .iter()
    .position(|m| *m == name)? as i64
        + 1;
    let year: i64 = it.next()?.parse().ok()?;
    parse_time(&format!("{year:04}-{mon:02}-{day:02}T{}", it.next()?))
}

/// Days since 1970-01-01 (Howard Hinnant's algorithm).
fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = (m + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

// ------------------------------------------------------------------ Open-Meteo

/// Open-Meteo URL for winds at `levels` for each point, the next `hours` hours.
/// `surface`: gusts and the weather code too.
pub fn open_meteo_url(
    points: &[(f64, f64)],
    levels: &[&str],
    hours: u32,
    surface: bool,
    key: Option<&str>,
) -> String {
    let lat: Vec<String> = points.iter().map(|p| format!("{:.3}", p.0)).collect();
    let lon: Vec<String> = points.iter().map(|p| format!("{:.3}", p.1)).collect();
    let mut vars = Vec::new();
    for l in levels {
        vars.push(format!("wind_speed_{l}"));
        vars.push(format!("wind_direction_{l}"));
        if is_pressure(l) {
            vars.push(format!("geopotential_height_{l}"));
        }
    }
    if surface {
        vars.push("wind_gusts_10m".into());
        vars.push("weather_code".into());
    }
    let base = if key.is_some() {
        OPEN_METEO_KEY_URL
    } else {
        OPEN_METEO_URL
    };
    let mut url = format!(
        "{base}?latitude={}&longitude={}&hourly={}&wind_speed_unit=ms&forecast_hours={}&timeformat=unixtime&timezone=GMT",
        lat.join(","),
        lon.join(","),
        vars.join(","),
        hours.clamp(1, 48)
    );
    if let Some(k) = key {
        url.push_str("&apikey=");
        url.push_str(&urlencode(k));
    }
    url
}

fn urlencode(s: &str) -> String {
    s.bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                (b as char).to_string()
            }
            _ => format!("%{b:02X}"),
        })
        .collect()
}

/// Winds at one level over the forecast hours.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct LevelSeries {
    /// "10m", "850hPa"...
    pub level: String,
    /// The height is above the ground (metre levels) or above sea level (pressure levels).
    pub agl: bool,
    /// m, per hour (constant for metre levels).
    pub height: Vec<Option<f32>>,
    /// m/s, per hour.
    pub speed: Vec<Option<f32>>,
    /// Degrees the wind comes from, per hour.
    pub from: Vec<Option<f32>>,
}

/// Winds aloft at one point.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Aloft {
    pub lat: f64,
    pub lon: f64,
    /// The model's ground height, m MSL.
    pub elevation: Option<f32>,
    /// Unix seconds per hour.
    pub times: Vec<i64>,
    pub levels: Vec<LevelSeries>,
    /// Gusts at 10 m, m/s, per hour (when asked for).
    pub gust: Vec<Option<f32>>,
    /// WMO weather code, per hour (when asked for).
    #[serde(default)]
    pub code: Vec<Option<f32>>,
}

#[derive(Deserialize)]
struct OmPoint {
    latitude: f64,
    longitude: f64,
    elevation: Option<f32>,
    hourly: Option<serde_json::Map<String, serde_json::Value>>,
}

#[derive(Deserialize)]
struct OmError {
    reason: String,
}

fn floats(v: Option<&serde_json::Value>) -> Vec<Option<f32>> {
    v.and_then(|v| v.as_array())
        .map(|a| a.iter().map(|x| x.as_f64().map(|f| f as f32)).collect())
        .unwrap_or_default()
}

/// Parse an Open-Meteo answer (one point is an object, several an array) into
/// one [`Aloft`] per point, in the order asked.
pub fn parse_open_meteo(body: &[u8], levels: &[&str]) -> Result<Vec<Aloft>, String> {
    let v: serde_json::Value =
        serde_json::from_slice(body).map_err(|e| format!("Open-Meteo answer: {e}"))?;
    if let Ok(e) = serde_json::from_value::<OmError>(v.clone()) {
        return Err(format!("Open-Meteo: {}", e.reason));
    }
    let pts: Vec<OmPoint> = if v.is_array() {
        serde_json::from_value(v).map_err(|e| format!("Open-Meteo answer: {e}"))?
    } else {
        vec![serde_json::from_value(v).map_err(|e| format!("Open-Meteo answer: {e}"))?]
    };
    let mut out = Vec::with_capacity(pts.len());
    for p in pts {
        let h = p.hourly.unwrap_or_default();
        let times: Vec<i64> = h
            .get("time")
            .and_then(|t| t.as_array())
            .map(|a| a.iter().filter_map(|x| x.as_i64()).collect())
            .unwrap_or_default();
        let n = times.len();
        let mut series = Vec::new();
        for l in levels {
            let speed = floats(h.get(&format!("wind_speed_{l}")));
            let from = floats(h.get(&format!("wind_direction_{l}")));
            if speed.iter().all(Option::is_none) {
                continue;
            }
            let pressure = is_pressure(l);
            let height = if pressure {
                floats(h.get(&format!("geopotential_height_{l}")))
            } else {
                let m: f32 = l.trim_end_matches('m').parse().unwrap_or(10.0);
                vec![Some(m); n]
            };
            series.push(LevelSeries {
                level: l.to_string(),
                agl: !pressure,
                height,
                speed,
                from,
            });
        }
        out.push(Aloft {
            lat: p.latitude,
            lon: p.longitude,
            elevation: p.elevation,
            times,
            levels: series,
            gust: floats(h.get("wind_gusts_10m")),
            code: floats(h.get("weather_code")),
        });
    }
    Ok(out)
}

/// The map's wind field: a grid of points over an area, per forecast hour.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct WindGrid {
    /// [south, west, north, east] of the grid's points.
    pub bbox: [f64; 4],
    pub cols: u32,
    pub rows: u32,
    pub level: String,
    /// Unix seconds per hour.
    pub times: Vec<i64>,
    /// Per hour, per point (row by row from the south-west), m/s towards east and north.
    pub u: Vec<Vec<f32>>,
    pub v: Vec<Vec<f32>>,
    /// Pressure levels: the level's mean height above sea level over the
    /// grid now, m (from the model's geopotential). None for metre levels,
    /// which are above the ground.
    pub msl: Option<f32>,
}

/// Grid points of `bbox` ([s, w, n, e]), row by row from the south-west.
pub fn grid_points(bbox: [f64; 4], cols: u32, rows: u32) -> Vec<(f64, f64)> {
    let [s, w, n, e] = bbox;
    let mut out = Vec::with_capacity((cols * rows) as usize);
    for r in 0..rows {
        let lat = if rows > 1 {
            s + (n - s) * r as f64 / (rows - 1) as f64
        } else {
            (s + n) / 2.0
        };
        for c in 0..cols {
            let lon = if cols > 1 {
                w + (e - w) * c as f64 / (cols - 1) as f64
            } else {
                (w + e) / 2.0
            };
            out.push((lat, lon));
        }
    }
    out
}

/// Speed and the direction it comes from → (u, v), m/s towards east and north.
pub fn to_uv(speed: f32, from: f32) -> (f32, f32) {
    let to = (from + 180.0).to_radians();
    (speed * to.sin(), speed * to.cos())
}

/// Build the grid from the per-point answer. Missing values become calm.
pub fn grid_from(
    points: &[Aloft],
    bbox: [f64; 4],
    cols: u32,
    rows: u32,
    level: &str,
) -> Result<WindGrid, String> {
    if points.len() != (cols * rows) as usize {
        return Err(format!(
            "Open-Meteo gave {} points, asked for {}",
            points.len(),
            cols * rows
        ));
    }
    let times = points.first().map(|p| p.times.clone()).unwrap_or_default();
    let hs: Vec<f32> = points
        .iter()
        .filter_map(|p| p.levels.iter().find(|s| s.level == level))
        .filter(|s| !s.agl)
        .filter_map(|s| s.height.first().copied().flatten())
        .collect();
    let msl = (!hs.is_empty()).then(|| hs.iter().sum::<f32>() / hs.len() as f32);
    let mut u = vec![Vec::with_capacity(points.len()); times.len()];
    let mut v = vec![Vec::with_capacity(points.len()); times.len()];
    for p in points {
        let s = p.levels.iter().find(|s| s.level == level);
        for (h, (uh, vh)) in u.iter_mut().zip(v.iter_mut()).enumerate() {
            let sp = s.and_then(|s| s.speed.get(h).copied().flatten());
            let fr = s.and_then(|s| s.from.get(h).copied().flatten());
            let (a, b) = match (sp, fr) {
                (Some(sp), Some(fr)) => to_uv(sp, fr),
                _ => (0.0, 0.0),
            };
            uh.push(a);
            vh.push(b);
        }
    }
    Ok(WindGrid {
        bbox,
        cols,
        rows,
        level: level.to_string(),
        times,
        u,
        v,
        msl,
    })
}

/// Snap an area to a grid of about `n` points across, so small pans reuse the
/// same grid (and its cache). Returns the snapped bbox and its columns and rows.
pub fn snap_grid(bbox: [f64; 4], n: u32) -> ([f64; 4], u32, u32) {
    let [s, w, n_, e] = bbox;
    let span = (n_ - s).abs().max((e - w).abs()).max(0.01);
    // A "nice" step: 1, 2 or 5 times a power of ten degrees.
    let raw = span / n.max(2) as f64;
    let p = 10f64.powf(raw.log10().floor());
    let step = [1.0, 2.0, 5.0, 10.0]
        .iter()
        .map(|m| m * p)
        .find(|st| *st >= raw)
        .unwrap_or(10.0 * p);
    let s2 = ((s / step).floor() * step).max(-89.9);
    let n2 = ((n_ / step).ceil() * step).min(89.9);
    let w2 = (w / step).floor() * step;
    let e2 = (e / step).ceil() * step;
    let rows = (((n2 - s2) / step).round() as u32 + 1).clamp(2, 12);
    let cols = (((e2 - w2) / step).round() as u32 + 1).clamp(2, 12);
    ([s2, w2, n2, e2], cols, rows)
}

// ------------------------------------------------------------------ Kp

/// The geomagnetic Kp index around now.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Kp {
    /// The 3-hour slot that holds now.
    pub now: f32,
    /// Highest in the next 24 hours, and when.
    pub max24: f32,
    pub max24_t: i64,
    /// (start of slot, Kp, predicted) for yesterday to two days ahead.
    pub series: Vec<(i64, f32, bool)>,
}

/// Parse NOAA's Kp forecast (objects with time_tag/kp/observed, or the older
/// table with a header row) around `now` (Unix seconds).
pub fn parse_kp(body: &[u8], now: i64) -> Result<Kp, String> {
    let v: serde_json::Value =
        serde_json::from_slice(body).map_err(|e| format!("NOAA Kp answer: {e}"))?;
    let rows = v.as_array().ok_or("NOAA Kp answer is not a list")?;
    let mut all: Vec<(i64, f32, bool)> = Vec::new();
    for r in rows {
        let (t, kp, kind) = if let Some(o) = r.as_object() {
            (
                o.get("time_tag")
                    .and_then(|x| x.as_str())
                    .map(str::to_string),
                o.get("kp").and_then(|x| {
                    x.as_f64()
                        .or_else(|| x.as_str().and_then(|s| s.parse().ok()))
                }),
                o.get("observed")
                    .and_then(|x| x.as_str())
                    .unwrap_or("")
                    .to_string(),
            )
        } else if let Some(a) = r.as_array() {
            (
                a.first().and_then(|x| x.as_str()).map(str::to_string),
                a.get(1).and_then(|x| {
                    x.as_str()
                        .and_then(|s| s.parse().ok())
                        .or_else(|| x.as_f64())
                }),
                a.get(2).and_then(|x| x.as_str()).unwrap_or("").to_string(),
            )
        } else {
            continue;
        };
        let (Some(t), Some(kp)) = (t.and_then(|t| parse_time(&t.replace(' ', "T"))), kp) else {
            continue;
        };
        all.push((t, kp as f32, kind == "predicted"));
    }
    if all.is_empty() {
        return Err("NOAA Kp answer has no values".into());
    }
    all.sort_by_key(|x| x.0);
    let slot = all
        .iter()
        .rev()
        .find(|x| x.0 <= now)
        .or(all.first())
        .copied()
        .unwrap();
    let mut max24 = slot.1;
    let mut max24_t = slot.0;
    for x in all.iter().filter(|x| x.0 > slot.0 && x.0 < now + 24 * 3600) {
        if x.1 > max24 {
            max24 = x.1;
            max24_t = x.0;
        }
    }
    let series = all
        .into_iter()
        .filter(|x| x.0 >= now - 24 * 3600 && x.0 <= now + 48 * 3600)
        .collect();
    Ok(Kp {
        now: slot.1,
        max24,
        max24_t,
        series,
    })
}

// ------------------------------------------------------------------ radar

/// One radar image of the past two hours.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RadarFrame {
    /// Unix seconds.
    pub t: i64,
    /// Tile URL with {z}/{x}/{y}.
    pub url: String,
}

#[derive(Deserialize)]
struct RvDoc {
    host: String,
    radar: RvRadar,
}
#[derive(Deserialize)]
struct RvRadar {
    #[serde(default)]
    past: Vec<RvFrame>,
    #[serde(default)]
    nowcast: Vec<RvFrame>,
}
#[derive(Deserialize)]
struct RvFrame {
    time: i64,
    path: String,
}

/// RainViewer's frame list → tile URLs (256 px, the Universal Blue scheme,
/// smoothed, snow shown), oldest first.
pub fn parse_rainviewer(body: &[u8]) -> Result<Vec<RadarFrame>, String> {
    let d: RvDoc = serde_json::from_slice(body).map_err(|e| format!("RainViewer answer: {e}"))?;
    // Plain http only for a local stand-in (tests).
    if !(d.host.starts_with("https://") || d.host.starts_with("http://127.0.0.1:")) {
        return Err("RainViewer answer has no https host".into());
    }
    let mut out: Vec<RadarFrame> = d
        .radar
        .past
        .into_iter()
        .chain(d.radar.nowcast)
        .filter(|f| f.path.starts_with('/') && !f.path.contains(".."))
        .map(|f| RadarFrame {
            t: f.time,
            url: format!("{}{}/256/{{z}}/{{x}}/{{y}}/2/1_1.png", d.host, f.path),
        })
        .collect();
    out.sort_by_key(|f| f.t);
    out.dedup_by_key(|f| f.t);
    if out.is_empty() {
        return Err("RainViewer has no radar frames".into());
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn times_parse() {
        assert_eq!(parse_time("1970-01-01T00:00:00Z"), Some(0));
        assert_eq!(parse_time("2026-12-18T10:00:00Z"), Some(1_797_588_000));
        assert_eq!(parse_time("2026-12-18T09:00:00"), Some(1_797_584_400));
        assert_eq!(parse_time("nonsense"), None);
        assert_eq!(
            parse_http_date("Fri, 18 Dec 2026 10:00:00 GMT"),
            Some(1_797_588_000)
        );
        assert_eq!(parse_http_date("garbage"), None);
    }

    #[test]
    fn kp_objects_and_table() {
        let now = parse_time("2026-12-18T10:30:00Z").unwrap();
        let objs = br#"[{"time_tag":"2026-12-18T06:00:00","kp":1.67,"observed":"observed","noaa_scale":null},
            {"time_tag":"2026-12-18T09:00:00","kp":2,"observed":"estimated","noaa_scale":null},
            {"time_tag":"2026-12-18T12:00:00","kp":2.33,"observed":"estimated","noaa_scale":null},
            {"time_tag":"2026-12-19T03:00:00","kp":5.67,"observed":"predicted","noaa_scale":"G2"},
            {"time_tag":"2026-12-20T03:00:00","kp":7,"observed":"predicted","noaa_scale":"G3"}]"#;
        let k = parse_kp(objs, now).unwrap();
        assert_eq!(k.now, 2.0);
        assert!((k.max24 - 5.67).abs() < 1e-3);
        assert_eq!(k.max24_t, parse_time("2026-12-19T03:00:00").unwrap());
        assert!(k.series.iter().any(|x| x.2));
        let table = br#"[["time_tag","kp","observed","noaa_scale"],["2026-12-18 09:00:00","3.00","observed",null],["2026-12-18 12:00:00","4.33","predicted",null]]"#;
        let k = parse_kp(table, now).unwrap();
        assert_eq!(k.now, 3.0);
        assert!((k.max24 - 4.33).abs() < 1e-3);
        assert!(parse_kp(b"[]", now).is_err());
    }

    #[test]
    fn rainviewer_frames() {
        let body = br#"{"version":"2.0","generated":1797588900,"host":"https://tilecache.rainviewer.com",
            "radar":{"past":[{"time":1797588000,"path":"/v2/radar/aaa"},{"time":1797588600,"path":"/v2/radar/bbb"}],"nowcast":[]},
            "satellite":{"infrared":[]}}"#;
        let f = parse_rainviewer(body).unwrap();
        assert_eq!(f.len(), 2);
        assert_eq!(
            f[1].url,
            "https://tilecache.rainviewer.com/v2/radar/bbb/256/{z}/{x}/{y}/2/1_1.png"
        );
        assert!(parse_rainviewer(br#"{"host":"http://x","radar":{"past":[]}}"#).is_err());
    }

    #[test]
    fn grid_snaps_and_converts() {
        let (b, c, r) = snap_grid([59.81, 10.52, 60.02, 10.93], 6);
        assert!(b[0] <= 59.81 && b[2] >= 60.02 && b[1] <= 10.52 && b[3] >= 10.93);
        assert!((2..=12).contains(&c) && (2..=12).contains(&r));
        // A small pan inside the same cell gives the same grid.
        assert_eq!(snap_grid([59.815, 10.525, 60.015, 10.925], 6).0, b);
        let p = grid_points([0.0, 0.0, 1.0, 2.0], 3, 2);
        assert_eq!(
            p,
            vec![
                (0.0, 0.0),
                (0.0, 1.0),
                (0.0, 2.0),
                (1.0, 0.0),
                (1.0, 1.0),
                (1.0, 2.0)
            ]
        );
        // A wind from the west blows east.
        let (u, v) = to_uv(10.0, 270.0);
        assert!((u - 10.0).abs() < 1e-3 && v.abs() < 1e-3);
        let (u, v) = to_uv(5.0, 0.0);
        assert!(u.abs() < 1e-3 && (v + 5.0).abs() < 1e-3);
    }

    #[test]
    fn open_meteo_url_has_levels_and_key() {
        let u = open_meteo_url(
            &[(59.9, 10.75), (60.0, 10.9)],
            &["10m", "850hPa"],
            13,
            true,
            None,
        );
        assert!(u.starts_with(OPEN_METEO_URL));
        assert!(u.contains("latitude=59.900,60.000"));
        assert!(u.contains("geopotential_height_850hPa"));
        assert!(!u.contains("geopotential_height_10m"));
        assert!(u.contains("wind_gusts_10m") && u.contains("weather_code"));
        let k = open_meteo_url(&[(1.0, 2.0)], &["10m"], 5, false, Some("a b&c"));
        assert!(k.starts_with(OPEN_METEO_KEY_URL) && k.ends_with("&apikey=a%20b%26c"));
        let err = parse_open_meteo(
            br#"{"error":true,"reason":"Daily API request limit exceeded"}"#,
            &["10m"],
        )
        .unwrap_err();
        assert!(err.contains("limit"));
    }
}
