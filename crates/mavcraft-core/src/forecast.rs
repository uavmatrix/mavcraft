//! Balloon flight forecasts from a Tawhiri prediction service (the open
//! source predictor behind SondeHub and CUSF), using forecast winds (GFS).
//!
//! Before launch it gives the path and landing for a launch site, time,
//! ascent rate, burst altitude and descent rate. In flight its winds fill the
//! altitudes the balloon has not measured yet (above it, before burst), so
//! the live prediction no longer has to guess them.

use std::collections::BTreeMap;
use std::time::Duration;

use serde::{Deserialize, Serialize};

use crate::Error;

/// SondeHub's public Tawhiri instance.
pub const SONDEHUB_TAWHIRI: &str = "https://api.v2.sondehub.org/tawhiri";

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct Request {
    pub lat: f64,
    pub lon: f64,
    /// Launch altitude, m MSL.
    pub alt: f64,
    /// Launch time, Unix seconds (UTC).
    pub launch_time: i64,
    pub ascent_rate: f64,
    /// m MSL.
    pub burst_alt: f64,
    /// Sea-level descent rate, m/s.
    pub descent_rate: f64,
}

#[derive(Debug, Clone, Serialize)]
pub struct Forecast {
    pub request: Request,
    /// [lat, lon, alt MSL, seconds after launch], up then down.
    pub path: Vec<[f64; 4]>,
    /// Highest point: [lat, lon, alt].
    pub burst: [f64; 3],
    pub landing: [f64; 3],
    /// Seconds from launch to landing.
    pub flight_time: f64,
    /// The wind dataset (forecast run) used, as the service names it.
    pub dataset: String,
}

/// The query for the service (longitude 0..360, as Tawhiri wants it).
pub fn query(base: &str, r: &Request) -> String {
    let lon = (r.lon + 360.0) % 360.0;
    format!(
        "{base}?launch_latitude={:.6}&launch_longitude={:.6}&launch_altitude={:.0}&launch_datetime={}&ascent_rate={:.2}&burst_altitude={:.0}&descent_rate={:.2}",
        r.lat,
        lon,
        r.alt,
        rfc3339(r.launch_time),
        r.ascent_rate,
        r.burst_alt.max(r.alt + 100.0),
        r.descent_rate
    )
}

/// Ask the service. Blocks for up to 30 s.
pub fn fetch(base: &str, r: &Request, user_agent: &str) -> Result<Forecast, Error> {
    let agent: ureq::Agent = ureq::Agent::config_builder()
        .timeout_connect(Some(Duration::from_secs(8)))
        .timeout_global(Some(Duration::from_secs(30)))
        .http_status_as_error(false)
        .user_agent(user_agent)
        .build()
        .into();
    let mut resp = agent
        .get(&query(base, r))
        .header("Accept", "application/json")
        .call()
        .map_err(|e| Error::Io(format!("forecast service: {e}")))?;
    let code = resp.status().as_u16();
    let body = resp
        .body_mut()
        .read_to_string()
        .map_err(|e| Error::Io(format!("forecast service: {e}")))?;
    if code != 200 {
        // Tawhiri explains errors as {"error": {"type", "description"}}.
        let why = serde_json::from_str::<serde_json::Value>(&body)
            .ok()
            .and_then(|v| v["error"]["description"].as_str().map(str::to_string))
            .unwrap_or_else(|| format!("HTTP {code}"));
        return Err(Error::Rejected(format!("forecast: {why}")));
    }
    parse(&body, *r)
}

/// Read a Tawhiri answer.
pub fn parse(body: &str, request: Request) -> Result<Forecast, Error> {
    let v: serde_json::Value =
        serde_json::from_str(body).map_err(|e| Error::Io(format!("forecast: {e}")))?;
    if let Some(d) = v["error"]["description"].as_str() {
        return Err(Error::Rejected(format!("forecast: {d}")));
    }
    let stages = v["prediction"]
        .as_array()
        .ok_or_else(|| Error::Io("forecast: no prediction".into()))?;
    let mut path: Vec<[f64; 4]> = Vec::new();
    let mut t0: Option<i64> = None;
    for stage in stages {
        for p in stage["trajectory"].as_array().into_iter().flatten() {
            let (Some(lat), Some(lon), Some(alt), Some(t)) = (
                p["latitude"].as_f64(),
                p["longitude"].as_f64(),
                p["altitude"].as_f64(),
                p["datetime"].as_str().and_then(parse_rfc3339),
            ) else {
                continue;
            };
            let t0 = *t0.get_or_insert(t);
            let lon = (lon + 540.0) % 360.0 - 180.0;
            let pt = [lat, lon, alt, (t - t0) as f64];
            // Stages repeat the point where they meet.
            if path.last().is_none_or(|l| l[3] < pt[3] || l[2] != pt[2]) {
                path.push(pt);
            }
        }
    }
    if path.len() < 2 {
        return Err(Error::Io("forecast: empty path".into()));
    }
    let top = path
        .iter()
        .copied()
        .fold(path[0], |a, b| if b[2] > a[2] { b } else { a });
    let last = *path.last().unwrap();
    Ok(Forecast {
        request,
        burst: [top[0], top[1], top[2]],
        landing: [last[0], last[1], last[2]],
        flight_time: last[3],
        dataset: v["request"]["dataset"]
            .as_str()
            .unwrap_or_default()
            .to_string(),
        path,
    })
}

/// Winds (north, east m/s) by 250 m altitude band, from the forecast path's
/// ascent: each step's drift over its time.
pub fn winds(f: &Forecast, band: f64) -> BTreeMap<i32, (f64, f64)> {
    let mut sums: BTreeMap<i32, (f64, f64, f64)> = BTreeMap::new();
    for w in f.path.windows(2) {
        let (a, b) = (w[0], w[1]);
        let dt = b[3] - a[3];
        if dt <= 0.0 {
            continue;
        }
        let m = 111_320.0;
        let n = (b[0] - a[0]) * m;
        let mut dlon = b[1] - a[1];
        if dlon > 180.0 {
            dlon -= 360.0;
        } else if dlon < -180.0 {
            dlon += 360.0;
        }
        let e = dlon * m * a[0].to_radians().cos();
        let k = ((a[2] + b[2]) / 2.0 / band).floor() as i32;
        let s = sums.entry(k).or_default();
        s.0 += n;
        s.1 += e;
        s.2 += dt;
    }
    sums.into_iter()
        .map(|(k, (n, e, t))| (k, (n / t, e / t)))
        .collect()
}

/// Unix seconds as "2026-12-06T10:00:00Z".
pub fn rfc3339(t: i64) -> String {
    let days = t.div_euclid(86_400);
    let secs = t.rem_euclid(86_400);
    let (y, m, d) = civil_from_days(days);
    format!(
        "{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}Z",
        secs / 3600,
        secs / 60 % 60,
        secs % 60
    )
}

/// "2026-12-06T10:00:00Z", "...T10:00:00.5+01:00" → Unix seconds.
pub fn parse_rfc3339(s: &str) -> Option<i64> {
    let b = s.as_bytes();
    if b.len() < 19 || b[4] != b'-' || b[7] != b'-' || !matches!(b[10], b'T' | b't' | b' ') {
        return None;
    }
    let num = |r: std::ops::Range<usize>| s.get(r)?.parse::<i64>().ok();
    let (y, mo, d) = (num(0..4)?, num(5..7)?, num(8..10)?);
    let (h, mi, se) = (num(11..13)?, num(14..16)?, num(17..19)?);
    let mut rest = &s[19..];
    if let Some(r) = rest.strip_prefix('.') {
        rest = r.trim_start_matches(|c: char| c.is_ascii_digit());
    }
    let off = match rest {
        "Z" | "z" | "" => 0,
        r if r.len() == 6 && (r.starts_with('+') || r.starts_with('-')) => {
            let sign = if r.starts_with('-') { -1 } else { 1 };
            sign * (r[1..3].parse::<i64>().ok()? * 3600 + r[4..6].parse::<i64>().ok()? * 60)
        }
        _ => return None,
    };
    Some(days_from_civil(y, mo, d) * 86_400 + h * 3600 + mi * 60 + se - off)
}

// Howard Hinnant's civil calendar algorithms.
fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = (m + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

fn civil_from_days(z: i64) -> (i64, i64, i64) {
    let z = z + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    (if m <= 2 { y + 1 } else { y }, m, d)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn time_round_trip() {
        let t = parse_rfc3339("2026-12-06T10:00:00Z").unwrap();
        assert_eq!(t, 1_796_551_200);
        assert_eq!(rfc3339(t), "2026-12-06T10:00:00Z");
        assert_eq!(parse_rfc3339("2026-12-06T11:00:00.25+01:00"), Some(t));
        assert_eq!(parse_rfc3339("2000-02-29T00:00:00Z"), Some(951_782_400));
        assert_eq!(parse_rfc3339("nonsense"), None);
    }

    fn req() -> Request {
        Request {
            lat: 59.9,
            lon: -10.75,
            alt: 30.0,
            launch_time: 1_796_551_200,
            ascent_rate: 5.0,
            burst_alt: 30_000.0,
            descent_rate: 5.0,
        }
    }

    #[test]
    fn query_uses_0_to_360_longitude() {
        let q = query(SONDEHUB_TAWHIRI, &req());
        assert!(q.contains("launch_longitude=349.250000"), "{q}");
        assert!(q.contains("launch_datetime=2026-12-06T10:00:00Z"));
        assert!(q.contains("burst_altitude=30000"));
    }

    #[test]
    fn parses_stages_and_errors() {
        let body = r#"{"request":{"dataset":"2026-12-06T06:00:00Z"},"prediction":[
          {"stage":"ascent","trajectory":[
            {"latitude":59.9,"longitude":349.25,"altitude":30,"datetime":"2026-12-06T10:00:00Z"},
            {"latitude":59.95,"longitude":349.5,"altitude":30000,"datetime":"2026-12-06T11:39:54Z"}]},
          {"stage":"descent","trajectory":[
            {"latitude":59.95,"longitude":349.5,"altitude":30000,"datetime":"2026-12-06T11:39:54Z"},
            {"latitude":60.0,"longitude":350.0,"altitude":40,"datetime":"2026-12-06T12:20:00Z"}]}]}"#;
        let f = parse(body, req()).unwrap();
        assert_eq!(f.path.len(), 3);
        assert_eq!(f.burst, [59.95, -10.5, 30_000.0]);
        assert_eq!(f.landing, [60.0, -10.0, 40.0]);
        assert_eq!(f.flight_time, 8_400.0);
        assert_eq!(f.dataset, "2026-12-06T06:00:00Z");
        let err = parse(
            r#"{"error":{"type":"RequestException","description":"Latitude out of range"}}"#,
            req(),
        );
        assert!(matches!(err, Err(Error::Rejected(m)) if m.contains("Latitude")));
    }
}
