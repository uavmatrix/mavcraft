//! openAIP airspace (<https://www.openaip.net>, data CC BY-NC 4.0).
//!
//! The core API needs a free API key from the user's own openAIP account.
//! Airspace is fetched per country, a page at a time: openAIP stopped
//! answering area (`bbox`, `pos`/`dist`) queries from apps in October 2026,
//! with a bare 403, so the map's area is matched on this side.

use serde::Serialize;
use serde_json::Value;

use super::{category_of, Airspace, Datum, Limit};

pub const API: &str = "https://api.core.openaip.net/api/airspaces";
/// Items per page the API allows.
pub const PAGE: u32 = 1000;

/// The URL for one page of a country's airspace (`country`: ISO 3166-1
/// alpha-2, "NO").
pub fn url(country: &str, page: u32) -> String {
    format!("{API}?country={country}&limit={PAGE}&page={page}")
}

/// Whether `s` is a country code the API takes: two ASCII capitals.
pub fn is_country(s: &str) -> bool {
    s.len() == 2 && s.bytes().all(|b| b.is_ascii_uppercase())
}

/// Why fetching from openAIP failed. `kind` is what the settings drawer
/// explains in plain words; `detail` is the HTTP status and openAIP's own
/// message, shown with it and written to the log.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct FetchError {
    /// "key": openAIP said the key is missing or unknown. "blocked": openAIP
    /// refused the request itself (not the key). "rate": too many requests.
    /// "offline": no answer at all. "server": openAIP had a problem (5xx).
    /// "data": an answer that could not be read. "other": anything else.
    pub kind: &'static str,
    pub detail: String,
}

impl FetchError {
    pub fn new(kind: &'static str, detail: impl Into<String>) -> Self {
        FetchError {
            kind,
            detail: detail.into(),
        }
    }

    /// No answer: DNS, connect, TLS or timeout.
    pub fn offline(detail: impl Into<String>) -> Self {
        Self::new("offline", detail)
    }

    /// Whether to stop fetching other countries (they would fail the same way).
    pub fn stops_all(&self) -> bool {
        matches!(self.kind, "key" | "blocked" | "rate" | "offline")
    }
}

impl std::fmt::Display for FetchError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.kind, self.detail)
    }
}

/// What a failed answer means.
///
/// openAIP answers a missing key with 403 `auth/forbidden` and an unknown
/// key with 404 "Failed to load user permissions"; a request it blocks
/// outright (such as the old area queries) gets a bare HTML 403, which is
/// not about the key at all, so only openAIP's own words blame the key.
pub fn http_error(code: u16, reason: &str, body: &[u8]) -> FetchError {
    let v: Option<Value> = serde_json::from_slice(body).ok();
    let field = |k: &str| {
        v.as_ref()
            .and_then(|v| v.get(k))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
    };
    let message = field("message");
    let api_code = field("code").unwrap_or("");
    let status = if reason.is_empty() {
        format!("HTTP {code}")
    } else {
        format!("HTTP {code} {reason}")
    };
    let detail = match message {
        Some(m) => format!("{status}: {}", m.chars().take(160).collect::<String>()),
        None => status,
    };
    let kind = if code == 401
        || api_code.starts_with("auth/")
        || (code == 404 && message.is_some_and(|m| m.contains("user permissions")))
    {
        "key"
    } else if code == 429 {
        "rate"
    } else if code == 403 {
        "blocked"
    } else if code >= 500 {
        "server"
    } else {
        "other"
    };
    FetchError::new(kind, detail)
}

/// openAIP `type` numbers to the short names pilots use. `None`: left out
/// (FIR/UIR and ATC sectors cover whole countries and help no one on a map).
fn kind(t: i64) -> Option<&'static str> {
    Some(match t {
        1 => "R",
        2 => "D",
        3 => "P",
        4 => "CTR",
        5 => "TMZ",
        6 => "RMZ",
        7 => "TMA",
        8 => "TRA",
        9 => "TSA",
        10 | 11 | 27 | 33 | 34 | 35 => return None,
        12 => "ADIZ",
        13 => "ATZ",
        14 => "MATZ",
        15 => "AWY",
        16 => "MTR",
        17 => "ALERT",
        18 => "WARNING",
        19 => "PROTECTED",
        20 => "HTZ",
        21 => "GLIDING",
        22 => "TRP",
        23 => "TIZ",
        24 => "TIA",
        25 => "MTA",
        26 => "CTA",
        28 => "SPORT",
        29 => "LOW",
        30 => "MRT",
        31 => "TFR",
        32 => "VFR",
        36 => "MCTR",
        _ => "OTHER",
    })
}

fn class(c: i64) -> Option<String> {
    ["A", "B", "C", "D", "E", "F", "G"]
        .get(usize::try_from(c).ok()?)
        .map(|s| s.to_string())
}

fn limit(v: &Value) -> Limit {
    let value = v.get("value").and_then(Value::as_f64).unwrap_or(0.0);
    let unit = match v.get("unit").and_then(Value::as_i64) {
        Some(0) => "m",
        Some(6) => "fl",
        _ => "ft",
    };
    let datum = match v.get("referenceDatum").and_then(Value::as_i64) {
        Some(0) => Datum::Gnd,
        Some(2) => Datum::Std,
        _ => Datum::Msl,
    };
    if unit != "fl" && datum == Datum::Std {
        // A flight level written in feet.
        return Limit::new((value / 100.0).round(), "fl", Datum::Std);
    }
    Limit::new(value, unit, datum)
}

fn ring(v: &Value) -> Option<Vec<[f64; 2]>> {
    v.as_array()?
        .iter()
        .map(|p| {
            let p = p.as_array()?;
            Some([p.get(1)?.as_f64()?, p.first()?.as_f64()?])
        })
        .collect()
}

fn polygons(geom: &Value) -> Vec<Vec<Vec<[f64; 2]>>> {
    let coords = geom.get("coordinates");
    let rings =
        |p: &Value| -> Option<Vec<Vec<[f64; 2]>>> { p.as_array()?.iter().map(ring).collect() };
    match geom.get("type").and_then(Value::as_str) {
        Some("Polygon") => coords.and_then(rings).into_iter().collect(),
        Some("MultiPolygon") => coords
            .and_then(Value::as_array)
            .map(|ps| ps.iter().filter_map(rings).collect())
            .unwrap_or_default(),
        _ => Vec::new(),
    }
}

/// One page of the API's answer: its airspace and how many pages there are.
pub fn parse_page(body: &[u8]) -> Result<(Vec<Airspace>, u32), FetchError> {
    let bad = |e: String| FetchError::new("data", format!("openAIP's answer: {e}"));
    let v: Value = serde_json::from_slice(body).map_err(|e| bad(e.to_string()))?;
    let items = v
        .get("items")
        .and_then(Value::as_array)
        .ok_or_else(|| bad("no items".into()))?;
    let pages = v.get("totalPages").and_then(Value::as_u64).unwrap_or(1) as u32;
    let mut out = Vec::new();
    for it in items {
        let Some(k) = kind(it.get("type").and_then(Value::as_i64).unwrap_or(0)) else {
            continue;
        };
        let id = it
            .get("_id")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let name = it
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string();
        let cls = it.get("icaoClass").and_then(Value::as_i64).and_then(class);
        let lower = it.get("lowerLimit").map(limit).unwrap_or_else(Limit::gnd);
        let upper = it
            .get("upperLimit")
            .map(limit)
            .unwrap_or_else(Limit::unlimited);
        let cat = category_of(k, cls.as_deref());
        let polys = it.get("geometry").map(polygons).unwrap_or_default();
        let many = polys.len() > 1;
        for (i, rings) in polys.into_iter().enumerate() {
            let id = if many {
                format!("{id}#{i}")
            } else {
                id.clone()
            };
            if let Some(a) = Airspace::new(
                format!("openaip:{id}"),
                name.clone(),
                k.to_string(),
                cls.clone(),
                cat,
                lower.clone(),
                upper.clone(),
                rings,
                "openaip".into(),
            ) {
                out.push(a);
            }
        }
    }
    Ok((out, pages.max(1)))
}

#[cfg(test)]
mod tests {
    use super::super::Category;
    use super::*;

    const PAGE_JSON: &str = r#"{"limit":1000,"page":1,"totalCount":3,"totalPages":2,"items":[
      {"_id":"r1","name":"EN R102 Oslo","type":1,"icaoClass":8,
       "lowerLimit":{"value":0,"unit":1,"referenceDatum":0},
       "upperLimit":{"value":95,"unit":6,"referenceDatum":2},
       "geometry":{"type":"Polygon","coordinates":[[[10.7,59.9],[10.8,59.9],[10.8,60.0],[10.7,60.0],[10.7,59.9]]]}},
      {"_id":"c1","name":"GARDERMOEN CTR","type":4,"icaoClass":3,
       "lowerLimit":{"value":0,"unit":1,"referenceDatum":0},
       "upperLimit":{"value":2500,"unit":1,"referenceDatum":1},
       "geometry":{"type":"Polygon","coordinates":[[[11.0,60.1],[11.2,60.1],[11.2,60.3],[11.0,60.1]]]}},
      {"_id":"f1","name":"POLARIS FIR","type":10,"icaoClass":6,
       "lowerLimit":{"value":0,"unit":1,"referenceDatum":0},
       "upperLimit":{"value":660,"unit":6,"referenceDatum":2},
       "geometry":{"type":"Polygon","coordinates":[[[0,50],[30,50],[30,80],[0,50]]]}}
    ]}"#;

    #[test]
    fn parses_a_page() {
        let (a, pages) = parse_page(PAGE_JSON.as_bytes()).unwrap();
        assert_eq!(pages, 2);
        assert_eq!(a.len(), 2, "the FIR is left out");
        assert_eq!(a[0].kind, "R");
        assert_eq!(a[0].category, Category::Restricted);
        assert_eq!(a[0].class, None);
        assert_eq!(a[0].upper.text, "FL95");
        assert_eq!(a[0].lower.text, "GND");
        assert!(a[0].contains(59.95, 10.75));
        assert_eq!(a[1].kind, "CTR");
        assert_eq!(a[1].class.as_deref(), Some("D"));
        assert_eq!(a[1].category, Category::Controlled);
        assert_eq!(a[1].upper.text, "2500 ft");
        assert_eq!(a[1].upper.datum, Datum::Msl);
    }

    #[test]
    fn url_asks_for_a_country_not_an_area() {
        let u = url("NO", 2);
        assert!(
            u.ends_with("/airspaces?country=NO&limit=1000&page=2"),
            "{u}"
        );
        assert!(!u.contains("bbox"));
        assert!(is_country("NO") && !is_country("no") && !is_country("NOR"));
        assert!(!is_country("../"));
    }

    #[test]
    fn tells_a_refused_key_from_other_errors() {
        // What openAIP sends (checked 12 Dec 2026).
        let no_key = br#"{"message":"No authenticated user found. Verify user first!","status":403,"code":"auth/forbidden"}"#;
        let bad_key = br#"{"message":"Failed to load user permissions. Not Found","status":404,"code":"app/not-found"}"#;
        let e = http_error(403, "Forbidden", no_key);
        assert_eq!(e.kind, "key");
        assert_eq!(
            e.detail,
            "HTTP 403 Forbidden: No authenticated user found. Verify user first!"
        );
        assert_eq!(http_error(404, "Not Found", bad_key).kind, "key");
        assert_eq!(http_error(401, "Unauthorized", b"").kind, "key");

        // A blocked request is not the key's fault.
        let html = b"<html><head><title>403 Forbidden</title></head></html>";
        let e = http_error(403, "Forbidden", html);
        assert_eq!(
            (e.kind, e.detail.as_str()),
            ("blocked", "HTTP 403 Forbidden")
        );
        assert_eq!(http_error(429, "Too Many Requests", b"").kind, "rate");
        let e = http_error(502, "", b"");
        assert_eq!((e.kind, e.detail.as_str()), ("server", "HTTP 502"));
        assert_eq!(http_error(404, "Not Found", b"").kind, "other");
        assert!(!e.stops_all() && http_error(429, "", b"").stops_all());
        assert_eq!(parse_page(b"<html>").unwrap_err().kind, "data");
    }
}
