//! openAIP airspace (<https://www.openaip.net>, data CC BY-NC 4.0).
//!
//! The core API needs a free API key from the user's own openAIP account.
//! Airspace is fetched per bounding box, a page at a time.

use serde_json::Value;

use super::{category_of, Airspace, Datum, Limit};

pub const API: &str = "https://api.core.openaip.net/api/airspaces";
/// Items per page the API allows.
pub const PAGE: u32 = 1000;

/// The URL for one page of airspace touching `[s, w, n, e]`.
pub fn url(bbox: &[f64; 4], page: u32) -> String {
    format!(
        "{API}?bbox={:.4},{:.4},{:.4},{:.4}&limit={PAGE}&page={page}",
        bbox[1], bbox[0], bbox[3], bbox[2]
    )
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
pub fn parse_page(body: &[u8]) -> Result<(Vec<Airspace>, u32), String> {
    let v: Value = serde_json::from_slice(body).map_err(|e| e.to_string())?;
    let items = v
        .get("items")
        .and_then(Value::as_array)
        .ok_or("no items in the answer")?;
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
    fn url_is_west_south_east_north() {
        let u = url(&[59.0, 10.0, 61.0, 12.0], 2);
        assert!(
            u.ends_with("?bbox=10.0000,59.0000,12.0000,61.0000&limit=1000&page=2"),
            "{u}"
        );
    }
}
