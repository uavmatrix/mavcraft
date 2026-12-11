//! The OpenAir airspace text format (the original and the extended one with
//! `AY`/`AI`), which many authorities and gliding clubs publish.
//!
//! Records start with `AC`; `AN` name, `AL`/`AH` floor and ceiling, `DP`
//! points, `V X=` arc centre, `V D=` arc direction, `DA` arc by angles,
//! `DB` arc between two points, `DC` circle. Lines starting with `*` are
//! comments. Records this reader doesn't understand are skipped.

use super::{category_of, Airspace, Datum, Limit};
use crate::geo;

const NM: f64 = 1852.0;
/// Degrees between points on arcs and circles.
const STEP: f64 = 3.0;

/// One coordinate part: "52:30:15.5", "52:30.25" or "52.5042".
fn dms(s: &str) -> Option<f64> {
    let parts: Vec<&str> = s.trim().split(':').collect();
    let n = |i: usize| -> Option<f64> {
        parts
            .get(i)
            .map(|p| p.trim().parse::<f64>().ok())
            .unwrap_or(Some(0.0))
    };
    if parts.len() > 3 || parts.iter().any(|p| p.trim().is_empty()) {
        return None;
    }
    let (d, m, s) = (n(0)?, n(1)?, n(2)?);
    if !(0.0..60.0).contains(&m) || !(0.0..60.0).contains(&s) {
        return None;
    }
    Some(d + m / 60.0 + s / 3600.0)
}

/// "52:30:00 N 013:20:00 E" (spaces optional) to `[lat, lon]`.
pub fn coord(s: &str) -> Option<[f64; 2]> {
    let s = s.trim().to_ascii_uppercase();
    let ns = s.find(['N', 'S'])?;
    let lat = dms(&s[..ns])? * if &s[ns..=ns] == "S" { -1.0 } else { 1.0 };
    let rest = &s[ns + 1..];
    let ew = rest.find(['E', 'W'])?;
    let lon = dms(&rest[..ew])? * if &rest[ew..=ew] == "W" { -1.0 } else { 1.0 };
    if !(-90.0..=90.0).contains(&lat) || !(-180.0..=180.0).contains(&lon) {
        return None;
    }
    Some([lat, lon])
}

/// "GND", "SFC", "FL95", "1500ft MSL", "1000 AGL", "500m AGL", "UNL".
pub fn altitude(s: &str) -> Option<Limit> {
    let u = s.trim().to_ascii_uppercase();
    let u = u.split('/').next().unwrap_or("").trim();
    if u.is_empty() {
        return None;
    }
    if ["GND", "SFC", "0", "SURFACE", "AGL", "ASFC"].contains(&u) {
        return Some(Limit::gnd());
    }
    if u.starts_with("UNL") {
        return Some(Limit::unlimited());
    }
    if let Some(fl) = u.strip_prefix("FL") {
        return fl
            .trim()
            .parse::<f64>()
            .ok()
            .map(|v| Limit::new(v, "fl", Datum::Std));
    }
    let end = u
        .find(|c: char| !(c.is_ascii_digit() || c == '.'))
        .unwrap_or(u.len());
    let v: f64 = u[..end].parse().ok()?;
    let rest = u[end..].trim();
    let unit = if rest.starts_with('M') && !rest.starts_with("MSL") {
        "m"
    } else {
        "ft"
    };
    let datum = if rest.contains("AGL") || rest.contains("SFC") || rest.contains("GND") {
        Datum::Gnd
    } else if rest.contains("STD") {
        return Some(Limit::new((v / 100.0).round(), "fl", Datum::Std));
    } else {
        Datum::Msl
    };
    Some(Limit::new(v, unit, datum))
}

/// The short type and ICAO class for an `AC` (and `AY`, if given). `None`: skip.
fn kind_and_class(ac: &str, ay: Option<&str>, name: &str) -> Option<(String, Option<String>)> {
    let ac = ac.trim().to_ascii_uppercase();
    let class = (ac.len() == 1 && ("A"..="G").contains(&ac.as_str())).then(|| ac.clone());
    let typed = |t: &str| -> Option<String> {
        Some(
            match t {
                "R" | "RESTRICTED" => "R",
                "P" | "PROHIBITED" | "GP" => "P",
                "Q" | "D" | "DANGER" => "D",
                "W" | "WARNING" => "WARNING",
                "CTR" | "TMA" | "CTA" | "ATZ" | "MATZ" | "TMZ" | "RMZ" | "TRA" | "TSA" | "TIZ"
                | "TIA" | "HTZ" | "TFR" | "ADIZ" | "MCTR" => t,
                "GSEC" | "GLIDING" | "GLIDING_SECTOR" | "GLIDING SECTOR" => "GLIDING",
                "FIR" | "UIR" | "ACC" | "FIS" | "FIS_SECTOR" | "OFR" => return None,
                _ => "OTHER",
            }
            .to_string(),
        )
    };
    if let Some(ay) = ay
        .map(|s| s.trim().to_ascii_uppercase())
        .filter(|s| !s.is_empty())
    {
        return typed(&ay).map(|k| (k, class));
    }
    if class.is_some() {
        // A plain class: take the type from the name when it says ("OSLO CTR").
        let n = name.to_ascii_uppercase();
        let k = ["CTR", "TMA", "CTA", "ATZ", "TIZ", "TIA"]
            .into_iter()
            .find(|k| {
                n.split(|c: char| !c.is_ascii_alphanumeric())
                    .any(|w| w == *k)
            })
            .unwrap_or("OTHER");
        return Some((k.to_string(), class));
    }
    typed(&ac).map(|k| (k, None))
}

#[derive(Default)]
struct Rec {
    ac: Option<String>,
    ay: Option<String>,
    id: Option<String>,
    name: String,
    low: Option<Limit>,
    high: Option<Limit>,
    pts: Vec<[f64; 2]>,
    centre: Option<[f64; 2]>,
    cw: bool,
}

fn arc(pts: &mut Vec<[f64; 2]>, c: [f64; 2], r: f64, from: f64, to: f64, cw: bool) {
    let mut sweep = if cw {
        (to - from).rem_euclid(360.0)
    } else {
        -(from - to).rem_euclid(360.0)
    };
    if sweep == 0.0 {
        sweep = if cw { 360.0 } else { -360.0 };
    }
    let n = (sweep.abs() / STEP).ceil().max(1.0) as usize;
    for i in 0..=n {
        let b = from + sweep * i as f64 / n as f64;
        let (la, lo) = geo::offset(c[0], c[1], b, r);
        pts.push([la, lo]);
    }
}

impl Rec {
    fn new() -> Self {
        Rec {
            cw: true,
            ..Default::default()
        }
    }

    fn finish(self, file: &str, n: usize, out: &mut Vec<Airspace>) {
        let Some(ac) = self.ac.as_deref() else { return };
        let Some((kind, class)) = kind_and_class(ac, self.ay.as_deref(), &self.name) else {
            return;
        };
        let cat = category_of(&kind, class.as_deref());
        let id = self.id.clone().unwrap_or_else(|| n.to_string());
        if let Some(a) = Airspace::new(
            format!("openair:{file}:{id}"),
            self.name,
            kind,
            class,
            cat,
            self.low.unwrap_or_else(Limit::gnd),
            self.high.unwrap_or_else(Limit::unlimited),
            vec![self.pts],
            format!("openair:{file}"),
        ) {
            out.push(a);
        }
    }
}

/// Parse a whole file. `file` names it in ids and sources. Returns the
/// airspace read and how many records were skipped.
pub fn parse(text: &str, file: &str) -> (Vec<Airspace>, usize) {
    let mut out = Vec::new();
    let mut cur: Option<Rec> = None;
    let mut records = 0usize;
    for raw in text.lines() {
        let line = raw
            .split('*')
            .next()
            .unwrap_or("")
            .trim()
            .trim_start_matches('\u{feff}');
        if line.len() < 2 {
            continue;
        }
        let (tag, arg) = line.split_at(line.find(' ').unwrap_or(line.len()));
        let arg = arg.trim();
        let tag = tag.to_ascii_uppercase();
        if tag == "AC" {
            if let Some(r) = cur.take() {
                r.finish(file, records, &mut out);
            }
            records += 1;
            let mut r = Rec::new();
            r.ac = Some(arg.to_string());
            cur = Some(r);
            continue;
        }
        let Some(r) = cur.as_mut() else { continue };
        match tag.as_str() {
            "AN" => r.name = arg.to_string(),
            "AY" => r.ay = Some(arg.to_string()),
            "AI" => r.id = Some(arg.to_string()),
            "AL" => r.low = altitude(arg),
            "AH" => r.high = altitude(arg),
            "DP" => {
                if let Some(p) = coord(arg) {
                    r.pts.push(p);
                }
            }
            "V" => {
                let (k, v) = arg.split_once('=').unwrap_or(("", ""));
                match k.trim().to_ascii_uppercase().as_str() {
                    "X" => r.centre = coord(v),
                    "D" => r.cw = v.trim() != "-",
                    _ => {}
                }
            }
            "DC" => {
                if let (Some(c), Ok(nm)) = (r.centre, arg.parse::<f64>()) {
                    arc(&mut r.pts, c, nm * NM, 0.0, 360.0, true);
                    r.pts.pop();
                }
            }
            "DA" => {
                let v: Vec<f64> = arg
                    .split(',')
                    .filter_map(|s| s.trim().parse().ok())
                    .collect();
                if let (Some(c), [rad, a, b]) = (r.centre, v.as_slice()) {
                    arc(&mut r.pts, c, rad * NM, *a, *b, r.cw);
                }
            }
            "DB" => {
                if let (Some(c), Some((p1, p2))) = (r.centre, arg.split_once(',')) {
                    if let (Some(p1), Some(p2)) = (coord(p1), coord(p2)) {
                        let rad = geo::distance(c[0], c[1], p1[0], p1[1]);
                        let a = geo::bearing(c[0], c[1], p1[0], p1[1]);
                        let b = geo::bearing(c[0], c[1], p2[0], p2[1]);
                        r.pts.push(p1);
                        arc(&mut r.pts, c, rad, a, b, r.cw);
                        r.pts.push(p2);
                    }
                }
            }
            _ => {}
        }
    }
    if let Some(r) = cur.take() {
        r.finish(file, records, &mut out);
    }
    let skipped = records.saturating_sub(out.len());
    (out, skipped)
}

#[cfg(test)]
mod tests {
    use super::super::Category;
    use super::*;

    const FILE: &str = "\
* Test file
AC R
AN EN R102 OSLO
AL GND
AH FL95
DP 59:54:00 N 010:42:00 E
DP 59:54:00 N 010:48:00 E
DP 60:00:00 N 010:48:00 E
DP 60:00:00 N 010:42:00 E

AC D
AN GARDERMOEN CTR
AL GND
AH 2500ft MSL
V X=60:11:38 N 011:06:02 E
DC 5

AC CTR
AY CTR
AN ARC TEST
AL 1000 AGL
AH 3500 MSL
V X=60:00:00 N 011:00:00 E
V D=-
DA 3,90,0
DP 60:00:00 N 011:00:00 E

AC Q
AN NOT CLOSED
AL GND
AH 1000ft
DP 59:00:00 N 010:00:00 E

AC UNKNOWN_FIR
AY FIR
AN SKIP ME
DP 59:00:00 N 010:00:00 E
DP 59:00:00 N 011:00:00 E
DP 60:00:00 N 011:00:00 E
";

    #[test]
    fn reads_points_circles_and_arcs() {
        let (a, skipped) = parse(FILE, "test.txt");
        assert_eq!(a.len(), 3);
        assert_eq!(skipped, 2);

        assert_eq!(a[0].kind, "R");
        assert_eq!(a[0].category, Category::Restricted);
        assert_eq!(a[0].upper.text, "FL95");
        assert!(a[0].contains(59.95, 10.75));
        assert_eq!(a[0].source, "openair:test.txt");

        assert_eq!(a[1].kind, "CTR", "type from the name for a class record");
        assert_eq!(a[1].class.as_deref(), Some("D"));
        assert_eq!(a[1].category, Category::Controlled);
        assert!(
            a[1].contains(60.1939, 11.1004),
            "Gardermoen is inside its CTR"
        );
        // 5 NM radius: 9.26 km north of the centre is outside, 8 km inside.
        let (la, lo) = geo::offset(60.1939, 11.1006, 0.0, 9_500.0);
        assert!(!a[1].contains(la, lo));
        let (la, lo) = geo::offset(60.1939, 11.1006, 0.0, 8_000.0);
        assert!(a[1].contains(la, lo));

        // Anticlockwise from 90° to 0°: a quarter pie to the north-east.
        assert_eq!(a[2].lower.text, "1000 ft AGL");
        assert_eq!(a[2].lower.datum, Datum::Gnd);
        let (la, lo) = geo::offset(60.0, 11.0, 45.0, 3_000.0);
        assert!(a[2].contains(la, lo));
        let (la, lo) = geo::offset(60.0, 11.0, 225.0, 3_000.0);
        assert!(!a[2].contains(la, lo));
    }

    #[test]
    fn coordinates_and_altitudes() {
        let c = coord("52:30:00 N 013:20:00 E").unwrap();
        assert!((c[0] - 52.5).abs() < 1e-9 && (c[1] - 13.3333333).abs() < 1e-6);
        let c = coord("33:56.5S 151:10.25W").unwrap();
        assert!((c[0] + 33.941666).abs() < 1e-5 && (c[1] + 151.170833).abs() < 1e-5);
        assert!(coord("91:00:00 N 010:00:00 E").is_none());
        assert!(coord("garbage").is_none());
        assert_eq!(altitude("SFC").unwrap(), Limit::gnd());
        assert_eq!(altitude("FL 65").unwrap().text, "FL65");
        assert_eq!(altitude("500m AGL").unwrap().text, "500 m AGL");
        assert_eq!(altitude("3000F MSL").unwrap().text, "3000 ft");
        assert_eq!(altitude("1500 ft AMSL").unwrap().datum, Datum::Msl);
        assert_eq!(altitude("UNLIM").unwrap().text, "UNL");
    }
}
