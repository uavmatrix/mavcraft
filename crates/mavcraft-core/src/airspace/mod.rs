//! Airports and airspace for the map and the mission check.
//!
//! Sources, all usable in a GPLv3 app:
//! - Airports: OurAirports (public domain), one CSV for the whole world.
//! - Airspace: openAIP (CC BY-NC 4.0, which openAIP allows in apps that don't
//!   sell its data), fetched with the user's own free API key and cached per
//!   area for offline use.
//! - Airspace files in the OpenAir format, imported by the user (many national
//!   authorities and gliding clubs publish them).
//!
//! Nothing here talks to a vehicle or the UI; [`store::AirspaceDb`] keeps the
//! data on disk and answers map queries.

pub mod openaip;
pub mod openair;
pub mod ourairports;
pub mod store;

use serde::{Deserialize, Serialize};

const FT: f64 = 0.3048;

/// What a limit is measured from.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Datum {
    /// Above the ground (AGL, SFC, GND).
    Gnd,
    /// Above mean sea level.
    Msl,
    /// A flight level: pressure altitude on 1013.25 hPa.
    Std,
}

/// A floor or ceiling.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Limit {
    /// Height in metres from `datum`. A flight level is its pressure
    /// altitude in metres, which the mission check treats as AMSL.
    pub m: f64,
    pub datum: Datum,
    /// As published: "GND", "2500 ft", "1000 ft AGL", "FL95", "UNL".
    pub text: String,
}

impl Limit {
    pub fn gnd() -> Self {
        Limit {
            m: 0.0,
            datum: Datum::Gnd,
            text: "GND".into(),
        }
    }

    pub fn unlimited() -> Self {
        Limit {
            m: 99_999.0,
            datum: Datum::Std,
            text: "UNL".into(),
        }
    }

    /// `v` in `unit` ("ft", "m" or "fl") above `datum`.
    pub fn new(v: f64, unit: &str, datum: Datum) -> Self {
        let (m, text) = match unit {
            "fl" => (v * 100.0 * FT, format!("FL{}", v.round() as i64)),
            "m" => (v, format!("{} m", v.round() as i64)),
            _ => (v * FT, format!("{} ft", v.round() as i64)),
        };
        if unit == "fl" {
            return Limit {
                m,
                datum: Datum::Std,
                text,
            };
        }
        if datum == Datum::Gnd && v == 0.0 {
            return Limit::gnd();
        }
        let text = match datum {
            Datum::Gnd => format!("{text} AGL"),
            Datum::Msl => text,
            Datum::Std => text,
        };
        Limit { m, datum, text }
    }
}

/// How the map colours an airspace and whether the mission check warns.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Category {
    /// No flying at all.
    Prohibited,
    /// No flying without permission (R, TFR, TSA).
    Restricted,
    /// Hazards: danger, alert, warning areas, TRA.
    Danger,
    /// Air traffic control or mandatory radio/transponder: CTR, TMA, CTA,
    /// ATZ, class A-D, TMZ, RMZ.
    Controlled,
    /// Everything else (class E-G, gliding sectors, sporting areas…).
    Other,
}

/// One airspace. Rings are `[lat, lon]`; the first is the outline, any
/// others are holes (rare).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Airspace {
    pub id: String,
    pub name: String,
    /// Short type as pilots know it: "CTR", "TMA", "R", "P", "D", "TMZ"…
    pub kind: String,
    /// ICAO class "A".."G", if it has one.
    pub class: Option<String>,
    pub category: Category,
    pub lower: Limit,
    pub upper: Limit,
    pub rings: Vec<Vec<[f64; 2]>>,
    /// `[south, west, north, east]` of the outline.
    pub bbox: [f64; 4],
    /// "openaip" or "openair:<file name>".
    pub source: String,
}

impl Airspace {
    /// Build one, working out its bounding box. `None` without a usable outline.
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        id: String,
        name: String,
        kind: String,
        class: Option<String>,
        category: Category,
        lower: Limit,
        upper: Limit,
        rings: Vec<Vec<[f64; 2]>>,
        source: String,
    ) -> Option<Self> {
        let outline = rings.first()?;
        if outline.len() < 3 {
            return None;
        }
        let mut b = [f64::MAX, f64::MAX, f64::MIN, f64::MIN];
        for p in outline {
            if !p[0].is_finite() || !p[1].is_finite() {
                return None;
            }
            b[0] = b[0].min(p[0]);
            b[1] = b[1].min(p[1]);
            b[2] = b[2].max(p[0]);
            b[3] = b[3].max(p[1]);
        }
        Some(Airspace {
            id,
            name,
            kind,
            class,
            category,
            lower,
            upper,
            rings,
            bbox: b,
            source,
        })
    }

    /// Whether the bounding box touches `[s, w, n, e]`.
    pub fn touches(&self, b: &[f64; 4]) -> bool {
        bbox_overlap(&self.bbox, b)
    }

    /// Whether `lat, lon` is inside the outline and not in a hole.
    pub fn contains(&self, lat: f64, lon: f64) -> bool {
        let b = &self.bbox;
        if lat < b[0] || lat > b[2] || lon < b[1] || lon > b[3] {
            return false;
        }
        let mut rings = self.rings.iter();
        let Some(outline) = rings.next() else {
            return false;
        };
        point_in_ring(lat, lon, outline) && !rings.any(|h| point_in_ring(lat, lon, h))
    }
}

/// Category for a short type and ICAO class, shared by the openAIP and OpenAir readers.
pub fn category_of(kind: &str, class: Option<&str>) -> Category {
    match kind {
        "P" => Category::Prohibited,
        "R" | "TFR" | "TSA" => Category::Restricted,
        "D" | "Q" | "ALERT" | "WARNING" | "TRA" | "W" | "MTR" => Category::Danger,
        "CTR" | "MCTR" | "TMA" | "CTA" | "ATZ" | "MATZ" | "TMZ" | "RMZ" | "TIZ" | "TIA" | "HTZ" => {
            Category::Controlled
        }
        _ => match class {
            Some("A" | "B" | "C" | "D") => Category::Controlled,
            _ => Category::Other,
        },
    }
}

/// An airport, heliport or seaplane base.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Airport {
    /// ICAO or local code ("ENGM", "K00A").
    pub ident: String,
    pub name: String,
    /// "large", "medium", "small", "heliport" or "seaplane".
    pub kind: String,
    pub lat: f64,
    pub lon: f64,
    pub elev_m: Option<f64>,
    pub iata: String,
    pub country: String,
}

impl Airport {
    /// Bigger is more important: large 3, medium 2, small 1, the rest 0.
    pub fn rank(&self) -> u8 {
        match self.kind.as_str() {
            "large" => 3,
            "medium" => 2,
            "small" => 1,
            _ => 0,
        }
    }
}

pub fn bbox_overlap(a: &[f64; 4], b: &[f64; 4]) -> bool {
    a[0] <= b[2] && a[2] >= b[0] && a[1] <= b[3] && a[3] >= b[1]
}

/// Even-odd ray cast on `[lat, lon]` points (fine at airspace sizes).
pub fn point_in_ring(lat: f64, lon: f64, ring: &[[f64; 2]]) -> bool {
    let mut inside = false;
    let n = ring.len();
    if n < 3 {
        return false;
    }
    let mut j = n - 1;
    for i in 0..n {
        let (yi, xi) = (ring[i][0], ring[i][1]);
        let (yj, xj) = (ring[j][0], ring[j][1]);
        if (yi > lat) != (yj > lat) && lon < (xj - xi) * (lat - yi) / (yj - yi) + xi {
            inside = !inside;
        }
        j = i;
    }
    inside
}

#[cfg(test)]
mod tests {
    use super::*;

    fn square() -> Airspace {
        Airspace::new(
            "a".into(),
            "Test".into(),
            "R".into(),
            None,
            Category::Restricted,
            Limit::gnd(),
            Limit::new(95.0, "fl", Datum::Std),
            vec![
                vec![[0.0, 0.0], [0.0, 1.0], [1.0, 1.0], [1.0, 0.0]],
                vec![[0.4, 0.4], [0.4, 0.6], [0.6, 0.6], [0.6, 0.4]],
            ],
            "test".into(),
        )
        .unwrap()
    }

    #[test]
    fn contains_respects_holes_and_bbox() {
        let a = square();
        assert!(a.contains(0.2, 0.2));
        assert!(!a.contains(0.5, 0.5));
        assert!(!a.contains(1.5, 0.5));
        assert_eq!(a.bbox, [0.0, 0.0, 1.0, 1.0]);
        assert!(a.touches(&[0.9, 0.9, 2.0, 2.0]));
        assert!(!a.touches(&[1.1, 1.1, 2.0, 2.0]));
    }

    #[test]
    fn limits_convert_to_metres() {
        let fl = Limit::new(95.0, "fl", Datum::Msl);
        assert_eq!(fl.datum, Datum::Std);
        assert!((fl.m - 2895.6).abs() < 0.1);
        assert_eq!(fl.text, "FL95");
        let agl = Limit::new(1000.0, "ft", Datum::Gnd);
        assert!((agl.m - 304.8).abs() < 0.01);
        assert_eq!(agl.text, "1000 ft AGL");
        assert_eq!(Limit::new(0.0, "ft", Datum::Gnd).text, "GND");
        assert_eq!(Limit::new(2500.0, "ft", Datum::Msl).text, "2500 ft");
    }

    #[test]
    fn categories() {
        assert_eq!(category_of("P", None), Category::Prohibited);
        assert_eq!(category_of("CTR", Some("D")), Category::Controlled);
        assert_eq!(category_of("OTHER", Some("C")), Category::Controlled);
        assert_eq!(category_of("OTHER", Some("G")), Category::Other);
        assert_eq!(category_of("TRA", None), Category::Danger);
    }

    #[test]
    fn needs_an_outline() {
        assert!(Airspace::new(
            "x".into(),
            "x".into(),
            "R".into(),
            None,
            Category::Restricted,
            Limit::gnd(),
            Limit::unlimited(),
            vec![vec![[0.0, 0.0], [1.0, 1.0]]],
            "t".into()
        )
        .is_none());
    }
}
