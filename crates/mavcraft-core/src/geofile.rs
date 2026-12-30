//! Shapes from GIS files for the planner: KML, KMZ and ESRI shapefiles (`.shp`
//! with its `.dbf` names and `.prj` projection, alone or zipped).
//!
//! Everything comes out as WGS84 points, polygons (with their holes) and lines.
//! Shapefiles in UTM are converted; other projected systems, and older datums
//! that don't match GPS positions, are refused with a message that says what to do.

use std::io::{Cursor, Read};

use quick_xml::events::Event;
use quick_xml::Reader;
use serde::{Deserialize, Serialize};

use crate::Error;

/// Refuse files beyond this many points: the planner and the map are for missions, not survey datasets.
pub const MAX_POINTS: usize = 250_000;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Shape {
    Point,
    Line,
    Polygon,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq)]
pub struct GeoPoint {
    pub lat: f64,
    pub lon: f64,
    /// metres, as written in the file (KML is AMSL or relative, per its altitudeMode)
    pub alt: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Feature {
    pub name: String,
    pub shape: Shape,
    /// Polygons are open rings: the closing point is not repeated.
    pub points: Vec<GeoPoint>,
    /// Holes of a polygon, open rings too.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub holes: Vec<Vec<GeoPoint>>,
}

impl Feature {
    fn new(name: String, shape: Shape, points: Vec<GeoPoint>) -> Self {
        Feature {
            name,
            shape,
            points,
            holes: Vec::new(),
        }
    }

    fn len(&self) -> usize {
        self.points.len() + self.holes.iter().map(Vec::len).sum::<usize>()
    }
}

/// Read a GIS file. `sidecar(ext)` returns a sibling file with the same stem
/// (`dbf`, `prj`), for a shapefile picked on its own.
pub fn read(
    file_name: &str,
    bytes: &[u8],
    sidecar: impl Fn(&str) -> Option<Vec<u8>>,
) -> Result<Vec<Feature>, Error> {
    let ext = file_name
        .rsplit('.')
        .next()
        .unwrap_or("")
        .to_ascii_lowercase();
    let out = match ext.as_str() {
        "kml" => from_kml(&String::from_utf8_lossy(bytes))?,
        "kmz" | "zip" => from_zip(bytes)?,
        "shp" => {
            let prj = sidecar("prj").map(|b| String::from_utf8_lossy(&b).into_owned());
            from_shapefile(bytes, sidecar("dbf").as_deref(), prj.as_deref())?
        }
        _ => return Err(Error::BadFile(format!("unsupported file type .{ext}"))),
    };
    if out.is_empty() {
        return Err(Error::BadFile("no points, lines or polygons found".into()));
    }
    Ok(out)
}

fn bad(s: impl Into<String>) -> Error {
    Error::BadFile(s.into())
}

fn check_size(features: &[Feature]) -> Result<(), Error> {
    let n: usize = features.iter().map(Feature::len).sum();
    if n > MAX_POINTS {
        return Err(bad(format!(
            "{n} points is too many (at most {MAX_POINTS})"
        )));
    }
    Ok(())
}

// ------------------------------------------------------------------ KML

fn parse_coords(text: &str) -> Vec<GeoPoint> {
    text.split_whitespace()
        .filter_map(|t| {
            let mut it = t.split(',');
            let lon: f64 = it.next()?.trim().parse().ok()?;
            let lat: f64 = it.next()?.trim().parse().ok()?;
            let alt = it.next().and_then(|a| a.trim().parse().ok());
            ((-90.0..=90.0).contains(&lat) && (-180.0..=180.0).contains(&lon)).then_some(GeoPoint {
                lat,
                lon,
                alt,
            })
        })
        .collect()
}

fn close_ring(mut pts: Vec<GeoPoint>) -> Vec<GeoPoint> {
    if pts.len() > 1 {
        let (a, b) = (pts[0], pts[pts.len() - 1]);
        if a.lat == b.lat && a.lon == b.lon {
            pts.pop();
        }
    }
    pts
}

/// Area of a ring in square degrees: positive counter-clockwise, negative clockwise.
fn ring_area(ring: &[GeoPoint]) -> f64 {
    let Some(o) = ring.first() else { return 0.0 };
    let xy = |p: &GeoPoint| (p.lon - o.lon, p.lat - o.lat);
    let next = ring.iter().cycle().skip(1);
    ring.iter()
        .zip(next)
        .map(|(a, b)| {
            let ((ax, ay), (bx, by)) = (xy(a), xy(b));
            (ax * by - bx * ay) / 2.0
        })
        .sum()
}

fn in_ring(p: &GeoPoint, ring: &[GeoPoint]) -> bool {
    let mut inside = false;
    let mut b = ring[ring.len() - 1];
    for &a in ring {
        if (a.lat > p.lat) != (b.lat > p.lat)
            && p.lon < (b.lon - a.lon) * (p.lat - a.lat) / (b.lat - a.lat) + a.lon
        {
            inside = !inside;
        }
        b = a;
    }
    inside
}

/// South, west, north and east edge of a ring.
fn bounds(ring: &[GeoPoint]) -> [f64; 4] {
    ring.iter().fold([90.0, 180.0, -90.0, -180.0], |b, p| {
        [
            b[0].min(p.lat),
            b[1].min(p.lon),
            b[2].max(p.lat),
            b[3].max(p.lon),
        ]
    })
}

/// The polygons of one shapefile record: its rings are outlines and holes in
/// any order, told apart by the way they run. Outlines should run clockwise,
/// but not every program writes them so; the largest ring is always one.
fn polygons(name: &str, rings: Vec<Vec<GeoPoint>>) -> Vec<Feature> {
    let rings: Vec<(f64, Vec<GeoPoint>)> = rings
        .into_iter()
        .map(close_ring)
        .filter(|r| r.len() >= 3)
        .map(|r| (ring_area(&r), r))
        .collect();
    let largest = rings
        .iter()
        .map(|r| r.0)
        .max_by(|a, b| a.abs().total_cmp(&b.abs()))
        .unwrap_or(0.0);
    let (outlines, holes): (Vec<_>, Vec<_>) = rings
        .into_iter()
        .partition(|(area, _)| (*area < 0.0) == (largest < 0.0));
    // Smallest first: a hole can have an island in it with holes of its own.
    let mut by_size: Vec<(f64, usize, [f64; 4])> = outlines
        .iter()
        .enumerate()
        .map(|(i, (area, r))| (area.abs(), i, bounds(r)))
        .collect();
    by_size.sort_by(|a, b| a.0.total_cmp(&b.0));
    let polygon = |r| Feature::new(name.to_string(), Shape::Polygon, r);
    let mut out: Vec<Feature> = outlines.into_iter().map(|(_, r)| polygon(r)).collect();
    for (_, hole) in holes {
        let h = bounds(&hole);
        let around = by_size.iter().find(|(_, i, b)| {
            // The bounds first: a file can have thousands of fields.
            b[0] <= h[0]
                && b[1] <= h[1]
                && b[2] >= h[2]
                && b[3] >= h[3]
                && hole.iter().any(|p| in_ring(p, &out[*i].points))
        });
        match around {
            Some(&(_, i, _)) => out[i].holes.push(hole),
            // Outside every outline, so it is no hole.
            None => out.push(polygon(hole)),
        }
    }
    out
}

/// KML 2.2 placemarks: Point, LineString, Polygon, LinearRing, in any MultiGeometry or folder.
pub fn from_kml(text: &str) -> Result<Vec<Feature>, Error> {
    let mut r = Reader::from_str(text);
    let mut stack: Vec<String> = Vec::new();
    let mut out = Vec::new();
    // Placemark being read: its name and the shapes found so far.
    let mut name: Option<String> = None;
    let mut first = 0usize;
    // Where the polygon being read starts in `out`.
    let mut polygon = 0usize;
    let mut points = 0usize;
    let mut coords = String::new();
    let mut text_buf = String::new();
    let mut anon = 0;
    loop {
        match r.read_event().map_err(|e| bad(format!("KML: {e}")))? {
            Event::Start(e) => {
                let n = e.local_name().as_ref().to_string();
                if n == "Placemark" {
                    name = None;
                    first = out.len();
                } else if n == "Polygon" {
                    polygon = out.len();
                }
                stack.push(n);
                text_buf.clear();
                coords.clear();
            }
            Event::End(_) => {
                let Some(n) = stack.pop() else { continue };
                let inside = |tag: &str| stack.iter().any(|s| s == tag);
                match n.as_str() {
                    "name" if stack.last().is_some_and(|p| p == "Placemark") => {
                        name = Some(text_buf.trim().to_string());
                    }
                    "coordinates" if inside("innerBoundaryIs") => {
                        let hole = close_ring(parse_coords(&coords));
                        if let (Some(f), true) = (out.get_mut(polygon), hole.len() >= 3) {
                            let f: &mut Feature = f;
                            points += hole.len();
                            f.holes.push(hole);
                        }
                        coords.clear();
                    }
                    "coordinates" => {
                        let shape = if inside("Point") {
                            Some(Shape::Point)
                        } else if inside("LineString") {
                            Some(Shape::Line)
                        } else if inside("Polygon") || inside("LinearRing") {
                            Some(Shape::Polygon)
                        } else {
                            None
                        };
                        let pts = parse_coords(&coords);
                        if let Some(shape) = shape {
                            let pts = if shape == Shape::Polygon {
                                close_ring(pts)
                            } else {
                                pts
                            };
                            let min = match shape {
                                Shape::Point => 1,
                                Shape::Line => 2,
                                Shape::Polygon => 3,
                            };
                            if pts.len() >= min {
                                let pts = if shape == Shape::Point {
                                    pts[..1].to_vec()
                                } else {
                                    pts
                                };
                                points += pts.len();
                                out.push(Feature::new(String::new(), shape, pts));
                            }
                        }
                        coords.clear();
                    }
                    "Placemark" => {
                        let label = name.take().filter(|s| !s.is_empty()).unwrap_or_else(|| {
                            anon += 1;
                            format!("#{anon}")
                        });
                        for f in &mut out[first..] {
                            f.name = label.clone();
                        }
                    }
                    _ => {}
                }
                text_buf.clear();
                if points > MAX_POINTS {
                    check_size(&out)?;
                }
            }
            Event::Text(t) => {
                let s = t.xml10_content();
                if stack.last().is_some_and(|n| n == "coordinates") {
                    coords.push_str(&s);
                    coords.push(' ');
                } else {
                    text_buf.push_str(&s);
                }
            }
            Event::GeneralRef(r) => {
                let c = match r.resolve_char_ref() {
                    Ok(Some(c)) => Some(c),
                    _ => match r.xml10_content().as_ref() {
                        "amp" => Some('&'),
                        "lt" => Some('<'),
                        "gt" => Some('>'),
                        "quot" => Some('"'),
                        "apos" => Some('\''),
                        _ => None,
                    },
                };
                if let (Some(c), false) = (c, stack.last().is_some_and(|n| n == "coordinates")) {
                    text_buf.push(c);
                }
            }
            Event::CData(t) => {
                if stack.last().is_some_and(|n| n == "name") {
                    text_buf.push_str(&t.xml10_content());
                }
            }
            Event::Eof => break,
            _ => {}
        }
    }
    check_size(&out)?;
    Ok(out)
}

// ------------------------------------------------------------------ zip (KMZ, zipped shapefiles)

fn from_zip(bytes: &[u8]) -> Result<Vec<Feature>, Error> {
    let mut z = zip::ZipArchive::new(Cursor::new(bytes)).map_err(|e| bad(format!("zip: {e}")))?;
    let names: Vec<String> = z
        .file_names()
        .filter_map(|n| n.ok().map(|n| n.into_owned()))
        // A zip made on a Mac has "__MACOSX/._field.shp" beside "field.shp": the file's
        // attributes (where it was downloaded from), under the same extension.
        .filter(|n| !n.rsplit('/').next().is_some_and(|f| f.starts_with("._")))
        .collect();
    let mut read = |name: &str| -> Option<Vec<u8>> {
        let mut f = z.by_name(name).ok()?;
        // Guard against zip bombs: GIS files for a mission are small.
        let mut buf = Vec::new();
        f.by_ref().take(256 << 20).read_to_end(&mut buf).ok()?;
        Some(buf)
    };
    let lower = |n: &String| n.to_ascii_lowercase();
    // KMZ: doc.kml by convention, else the first .kml.
    let kml = names
        .iter()
        .find(|n| lower(n) == "doc.kml")
        .or_else(|| names.iter().find(|n| lower(n).ends_with(".kml")));
    if let Some(k) = kml.cloned() {
        let b = read(&k).ok_or_else(|| bad("could not read the KML inside"))?;
        return from_kml(&String::from_utf8_lossy(&b));
    }
    let mut out = Vec::new();
    for shp in names.iter().filter(|n| lower(n).ends_with(".shp")) {
        let stem = &shp[..shp.len() - 4];
        let side = |ext: &str| {
            names
                .iter()
                .find(|n| {
                    n.len() == stem.len() + 4
                        && n.starts_with(stem)
                        && lower(n).ends_with(&format!(".{ext}"))
                })
                .cloned()
        };
        let (dbf, prj) = (side("dbf"), side("prj"));
        let s = read(shp).ok_or_else(|| bad("could not read the shapefile inside"))?;
        let d = dbf.and_then(|n| read(&n));
        let p = prj
            .and_then(|n| read(&n))
            .map(|b| String::from_utf8_lossy(&b).into_owned());
        out.extend(from_shapefile(&s, d.as_deref(), p.as_deref())?);
    }
    if out.is_empty() && !names.iter().any(|n| lower(n).ends_with(".shp")) {
        return Err(bad("the archive has no .kml or .shp file"));
    }
    check_size(&out)?;
    Ok(out)
}

// ------------------------------------------------------------------ shapefile

fn le_i32(b: &[u8], at: usize) -> Option<i32> {
    Some(i32::from_le_bytes(b.get(at..at + 4)?.try_into().ok()?))
}
fn be_i32(b: &[u8], at: usize) -> Option<i32> {
    Some(i32::from_be_bytes(b.get(at..at + 4)?.try_into().ok()?))
}
fn le_f64(b: &[u8], at: usize) -> Option<f64> {
    Some(f64::from_le_bytes(b.get(at..at + 8)?.try_into().ok()?))
}

/// How to turn shapefile x/y into lat/lon.
#[derive(Debug, Clone, Copy, PartialEq)]
enum Proj {
    Geographic,
    /// `unit`: metres in one of its units.
    Utm {
        zone: u8,
        north: bool,
        unit: f64,
    },
}

/// The number after the name in the first (or last) `key["name",number,...]` of a .prj in capitals.
fn wkt_number(up: &str, key: &str, last: bool) -> Option<f64> {
    let tag = format!("{key}[");
    let at = if last { up.rfind(&tag) } else { up.find(&tag) }?;
    let after_name = up[at + tag.len()..].splitn(3, '"').nth(2)?;
    let number = after_name.trim_start_matches([',', ' ']);
    let end = number.find([',', ']']).unwrap_or(number.len());
    number[..end].trim().parse().ok()
}

/// Whether a .prj's datum lies where GPS does. Every datum made for satellite
/// positions (WGS84, ETRS89, NAD83, GDA, SIRGAS...) is on an ellipsoid with this
/// radius, to a few metres; the ones from before (NAD27, ED50, OSGB36, Tokyo...)
/// are on others, and their coordinates are 50 to 500 m from the same GPS ones.
fn matches_gps(up: &str) -> bool {
    wkt_number(up, "SPHEROID", false)
        .or_else(|| wkt_number(up, "ELLIPSOID", false))
        .is_none_or(|a| (a - 6_378_137.0).abs() < 5.0)
}

/// The .prj (in capitals) up to its height system, and that one.
fn split_heights(up: &str) -> (&str, &str) {
    let at = ["VERTCS[", "VERT_CS["]
        .iter()
        .filter_map(|k| up.find(k))
        .min();
    up.split_at(at.unwrap_or(up.len()))
}

/// Metres in one unit of the lengths in `up`.
fn metres(up: &str) -> Option<f64> {
    // The last one is the length; the one before it is the angle, in radians.
    wkt_number(up, "UNIT", true).filter(|u| *u > 0.1)
}

/// Metres in one unit of the shapefile's own heights: its height system's,
/// or without one the unit its positions are in.
fn height_unit(prj: Option<&str>) -> f64 {
    let up = prj.unwrap_or_default().to_ascii_uppercase();
    let (flat, heights) = split_heights(&up);
    metres(heights).or_else(|| metres(flat)).unwrap_or(1.0)
}

fn projection(prj: Option<&str>) -> Result<Proj, Error> {
    let Some(p) = prj.map(str::trim).filter(|p| !p.is_empty()) else {
        return Ok(Proj::Geographic);
    };
    let up = p.to_ascii_uppercase();
    if !matches_gps(&up) {
        return Err(bad(
            "the shapefile uses an older map datum, which is up to a few hundred metres off from GPS positions; save it as WGS84 (EPSG:4326)",
        ));
    }
    if !up.starts_with("PROJCS") {
        return Ok(Proj::Geographic);
    }
    // Name like "WGS_1984_UTM_Zone_33N", "ETRS89 / UTM zone 32N" or "NAD83 / UTM zone 15N".
    if let Some(i) = up.find("UTM") {
        let rest = &up[i + 3..];
        if let Some(z) = rest.find("ZONE") {
            let tail: String = rest[z + 4..]
                .chars()
                .skip_while(|c| *c == '_' || *c == ' ')
                .take(4)
                .collect();
            let digits: String = tail.chars().take_while(char::is_ascii_digit).collect();
            let hemi = tail.chars().nth(digits.len());
            if let (Ok(zone), Some(h)) = (digits.parse::<u8>(), hemi) {
                if (1..=60).contains(&zone) && (h == 'N' || h == 'S') {
                    return Ok(Proj::Utm {
                        zone,
                        north: h == 'N',
                        unit: metres(split_heights(&up).0).unwrap_or(1.0),
                    });
                }
            }
        }
    }
    Err(bad(
        "the shapefile uses a projection MavCraft can't convert; save it as WGS84 (EPSG:4326) or UTM",
    ))
}

/// UTM (WGS84) easting/northing to lat/lon in degrees.
fn utm_to_latlon(e: f64, n: f64, zone: u8, north: bool) -> (f64, f64) {
    let a = 6_378_137.0_f64;
    let f = 1.0 / 298.257_223_563;
    let e2 = f * (2.0 - f);
    let ep2 = e2 / (1.0 - e2);
    let k0 = 0.9996;
    let x = e - 500_000.0;
    let y = if north { n } else { n - 10_000_000.0 };
    let m = y / k0;
    let mu = m / (a * (1.0 - e2 / 4.0 - 3.0 * e2 * e2 / 64.0 - 5.0 * e2 * e2 * e2 / 256.0));
    let e1 = (1.0 - (1.0 - e2).sqrt()) / (1.0 + (1.0 - e2).sqrt());
    let phi1 = mu
        + (3.0 * e1 / 2.0 - 27.0 * e1.powi(3) / 32.0) * (2.0 * mu).sin()
        + (21.0 * e1 * e1 / 16.0 - 55.0 * e1.powi(4) / 32.0) * (4.0 * mu).sin()
        + (151.0 * e1.powi(3) / 96.0) * (6.0 * mu).sin()
        + (1097.0 * e1.powi(4) / 512.0) * (8.0 * mu).sin();
    let (s, c) = phi1.sin_cos();
    let t = s / c;
    let n1 = a / (1.0 - e2 * s * s).sqrt();
    let t1 = t * t;
    let c1 = ep2 * c * c;
    let r1 = a * (1.0 - e2) / (1.0 - e2 * s * s).powf(1.5);
    let d = x / (n1 * k0);
    let lat = phi1
        - (n1 * t / r1)
            * (d * d / 2.0
                - (5.0 + 3.0 * t1 + 10.0 * c1 - 4.0 * c1 * c1 - 9.0 * ep2) * d.powi(4) / 24.0
                + (61.0 + 90.0 * t1 + 298.0 * c1 + 45.0 * t1 * t1 - 252.0 * ep2 - 3.0 * c1 * c1)
                    * d.powi(6)
                    / 720.0);
    let lon = (d - (1.0 + 2.0 * t1 + c1) * d.powi(3) / 6.0
        + (5.0 - 2.0 * c1 + 28.0 * t1 - 3.0 * c1 * c1 + 8.0 * ep2 + 24.0 * t1 * t1) * d.powi(5)
            / 120.0)
        / c;
    let lon0 = (zone as f64 - 1.0) * 6.0 - 180.0 + 3.0;
    (lat.to_degrees(), lon0 + lon.to_degrees())
}

/// Names from the .dbf: the first field called something with "name", else the first text field.
fn dbf_names(dbf: &[u8]) -> Option<Vec<String>> {
    let count = u32::from_le_bytes(dbf.get(4..8)?.try_into().ok()?) as usize;
    let header = u16::from_le_bytes(dbf.get(8..10)?.try_into().ok()?) as usize;
    let rec = u16::from_le_bytes(dbf.get(10..12)?.try_into().ok()?) as usize;
    let mut fields = Vec::new(); // (name, type, offset, len)
    let mut at = 32;
    let mut off = 1; // deletion flag
    while at + 32 <= dbf.len() && dbf[at] != 0x0d {
        let d = &dbf[at..at + 32];
        let name: String = d[..11]
            .iter()
            .take_while(|&&b| b != 0)
            .map(|&b| b as char)
            .collect();
        let len = d[16] as usize;
        fields.push((name, d[11], off, len));
        off += len;
        at += 32;
    }
    let pick = fields
        .iter()
        .find(|f| f.0.to_ascii_lowercase().contains("name"))
        .or_else(|| fields.iter().find(|f| f.1 == b'C'))?;
    let mut out = Vec::with_capacity(count);
    for i in 0..count {
        let start = header + i * rec + pick.2;
        let raw = dbf.get(start..start + pick.3)?;
        out.push(String::from_utf8_lossy(raw).trim().to_string());
    }
    Some(out)
}

/// An ESRI shapefile: points, multipoints, polylines and polygons (plain, Z and M).
pub fn from_shapefile(
    shp: &[u8],
    dbf: Option<&[u8]>,
    prj: Option<&str>,
) -> Result<Vec<Feature>, Error> {
    if be_i32(shp, 0) != Some(9994) || shp.len() < 100 {
        return Err(bad("not a shapefile"));
    }
    let proj = projection(prj)?;
    let height = height_unit(prj);
    let names = dbf.and_then(dbf_names).unwrap_or_default();
    let mut out = Vec::new();
    let mut at = 100;
    let mut rec = 0usize;
    let mut total = 0usize;
    while at + 8 <= shp.len() {
        let len = be_i32(shp, at + 4).ok_or_else(|| bad("shapefile: truncated"))? as usize * 2;
        let c = at + 8;
        let body = shp
            .get(c..c + len)
            .ok_or_else(|| bad("shapefile: truncated record"))?;
        at = c + len;
        let name = names
            .get(rec)
            .filter(|s| !s.is_empty())
            .cloned()
            .unwrap_or_else(|| format!("#{}", rec + 1));
        rec += 1;
        let ty = le_i32(body, 0).unwrap_or(0);
        let has_z = matches!(ty, 11 | 13 | 15 | 18);
        let xy = |i: usize, base: usize| -> Option<(f64, f64)> {
            Some((
                le_f64(body, base + i * 16)?,
                le_f64(body, base + i * 16 + 8)?,
            ))
        };
        match ty {
            0 => {}
            1 | 11 | 21 => {
                let (x, y) = xy(0, 4).ok_or_else(|| bad("shapefile: bad point"))?;
                let alt = if ty == 11 { le_f64(body, 20) } else { None };
                let p = to_point(x, y, alt, proj)?;
                out.push(Feature::new(name, Shape::Point, vec![p]));
            }
            8 | 18 | 28 => {
                let n = le_i32(body, 36).unwrap_or(0).max(0) as usize;
                total += n;
                if total > MAX_POINTS {
                    return Err(bad(format!("more than {MAX_POINTS} points")));
                }
                let zbase = 40 + n * 16 + 16;
                for i in 0..n {
                    let (x, y) = xy(i, 40).ok_or_else(|| bad("shapefile: bad multipoint"))?;
                    let alt = if has_z {
                        le_f64(body, zbase + i * 8)
                    } else {
                        None
                    };
                    let p = to_point(x, y, alt, proj)?;
                    out.push(Feature::new(name.clone(), Shape::Point, vec![p]));
                }
            }
            3 | 13 | 23 | 5 | 15 | 25 => {
                let parts = le_i32(body, 36).unwrap_or(0).max(0) as usize;
                let n = le_i32(body, 40).unwrap_or(0).max(0) as usize;
                total += n;
                if total > MAX_POINTS {
                    return Err(bad(format!("more than {MAX_POINTS} points")));
                }
                let pts_at = 44 + parts * 4;
                let zbase = pts_at + n * 16 + 16;
                let starts: Vec<usize> = (0..parts)
                    .map(|p| le_i32(body, 44 + p * 4).unwrap_or(0).max(0) as usize)
                    .collect();
                let polygon = matches!(ty, 5 | 15 | 25);
                let mut rings: Vec<Vec<GeoPoint>> = Vec::new();
                for (p, &s) in starts.iter().enumerate() {
                    let e = starts.get(p + 1).copied().unwrap_or(n).min(n);
                    let mut ring = Vec::with_capacity(e.saturating_sub(s));
                    for i in s..e {
                        let (x, y) = xy(i, pts_at).ok_or_else(|| bad("shapefile: bad shape"))?;
                        let alt = if has_z {
                            le_f64(body, zbase + i * 8)
                        } else {
                            None
                        };
                        ring.push(to_point(x, y, alt, proj)?);
                    }
                    rings.push(ring);
                }
                if polygon {
                    out.extend(polygons(&name, rings));
                } else {
                    let lines = rings.into_iter().filter(|r| r.len() >= 2);
                    out.extend(lines.map(|r| Feature::new(name.clone(), Shape::Line, r)));
                }
            }
            other => {
                return Err(bad(format!(
                    "shapefile: shape type {other} is not supported"
                )))
            }
        }
    }
    for p in out.iter_mut().flat_map(|f| &mut f.points) {
        p.alt = p.alt.map(|z| z * height);
    }
    Ok(out)
}

fn to_point(x: f64, y: f64, alt: Option<f64>, proj: Proj) -> Result<GeoPoint, Error> {
    let (lat, lon) = match proj {
        Proj::Geographic => (y, x),
        Proj::Utm { zone, north, unit } => utm_to_latlon(x * unit, y * unit, zone, north),
    };
    if !(-90.0..=90.0).contains(&lat) || !(-180.0..=180.0).contains(&lon) {
        return Err(bad("coordinates are not WGS84 latitude/longitude; add the .prj file or save as WGS84 (EPSG:4326)"));
    }
    Ok(GeoPoint { lat, lon, alt })
}

#[cfg(test)]
mod tests {
    use super::*;

    const KML: &str = include_str!("../tests/fixtures/field.kml");

    #[test]
    fn reads_kml() {
        let f = from_kml(KML).unwrap();
        assert_eq!(f.len(), 4, "{f:#?}");
        assert_eq!(f[0].name, "Launch & recovery");
        assert_eq!(f[0].shape, Shape::Point);
        assert_eq!(f[0].points[0].alt, Some(12.0));
        assert_eq!(f[1].shape, Shape::Line);
        assert_eq!(f[1].points.len(), 3);
        // Polygon: closing point dropped, also of its hole.
        assert_eq!(f[2].name, "Field A");
        assert_eq!(f[2].shape, Shape::Polygon);
        assert_eq!(f[2].points.len(), 4);
        assert_eq!(f[2].holes.len(), 1);
        assert_eq!(f[2].holes[0].len(), 3);
        assert_eq!(f[2].holes[0][0].lon, 10.705);
        assert!(f[3].holes.is_empty());
        assert!(
            (f[2].points[0].lat - 59.9).abs() < 1e-9 && (f[2].points[0].lon - 10.7).abs() < 1e-9
        );
        // MultiGeometry part keeps the placemark name.
        assert_eq!(f[3].name, "Field A");
        assert_eq!(f[3].shape, Shape::Line);
    }

    #[test]
    fn reads_kmz() {
        let mut buf = Cursor::new(Vec::new());
        {
            let mut z = zip::ZipWriter::new(&mut buf);
            z.start_file("doc.kml", zip::write::SimpleFileOptions::default())
                .unwrap();
            std::io::Write::write_all(&mut z, KML.as_bytes()).unwrap();
            z.finish().unwrap();
        }
        let f = read("field.kmz", buf.get_ref(), |_| None).unwrap();
        assert_eq!(f.len(), 4);
    }

    /// Finder's Compress adds a "._" file for each one with attributes, as downloaded files have.
    #[test]
    fn reads_zips_made_on_a_mac() {
        // AppleDouble: magic, version 2, then the attributes.
        let extra: &[u8] = b"\x00\x05\x16\x07\x00\x02\x00\x00Mac OS X        ";
        let zip = |files: &[(&str, &[u8])]| {
            let mut buf = Cursor::new(Vec::new());
            let mut z = zip::ZipWriter::new(&mut buf);
            for (name, bytes) in files {
                z.start_file(*name, zip::write::SimpleFileOptions::default())
                    .unwrap();
                std::io::Write::write_all(&mut z, bytes).unwrap();
            }
            z.finish().unwrap();
            buf.into_inner()
        };
        let ring = [(10.0, 60.0), (10.01, 60.0), (10.01, 59.99), (10.0, 60.0)];
        let shp = square_shp(&ring, &[0]);
        let d = dbf("North field");
        let f = read(
            "field.zip",
            &zip(&[
                ("field/field.shp", &shp),
                ("__MACOSX/field/._field.shp", extra),
                ("field/field.dbf", &d),
                ("__MACOSX/field/._field.dbf", extra),
            ]),
            |_| None,
        )
        .unwrap();
        assert_eq!((f.len(), f[0].name.as_str()), (1, "North field"));
        // Whatever the order in the archive.
        let kmz = zip(&[
            ("__MACOSX/._field.kml", extra),
            ("field.kml", KML.as_bytes()),
        ]);
        assert_eq!(read("field.kmz", &kmz, |_| None).unwrap().len(), 4);
    }

    /// A tiny polygon shapefile: one square with a hole, plus a .dbf with a NAME field.
    fn square_shp(coords: &[(f64, f64)], parts: &[i32]) -> Vec<u8> {
        let mut rec = Vec::new();
        rec.extend(5i32.to_le_bytes());
        rec.extend([0u8; 32]); // bbox
        rec.extend((parts.len() as i32).to_le_bytes());
        rec.extend((coords.len() as i32).to_le_bytes());
        for p in parts {
            rec.extend(p.to_le_bytes());
        }
        for (x, y) in coords {
            rec.extend(x.to_le_bytes());
            rec.extend(y.to_le_bytes());
        }
        let mut out = vec![0u8; 100];
        out[..4].copy_from_slice(&9994i32.to_be_bytes());
        out[32..36].copy_from_slice(&5i32.to_le_bytes());
        out.extend(1i32.to_be_bytes());
        out.extend(((rec.len() / 2) as i32).to_be_bytes());
        out.extend(rec);
        out
    }

    fn point_z_shp(x: f64, y: f64, z: f64) -> Vec<u8> {
        let mut rec = 11i32.to_le_bytes().to_vec();
        for v in [x, y, z, 0.0] {
            rec.extend(v.to_le_bytes());
        }
        let mut out = vec![0u8; 100];
        out[..4].copy_from_slice(&9994i32.to_be_bytes());
        out[32..36].copy_from_slice(&11i32.to_le_bytes());
        out.extend(1i32.to_be_bytes());
        out.extend(((rec.len() / 2) as i32).to_be_bytes());
        out.extend(rec);
        out
    }

    fn dbf(name: &str) -> Vec<u8> {
        let mut d = vec![0u8; 32];
        d[4..8].copy_from_slice(&1u32.to_le_bytes());
        d[8..10].copy_from_slice(&65u16.to_le_bytes());
        d[10..12].copy_from_slice(&21u16.to_le_bytes());
        let mut f = [0u8; 32];
        f[..4].copy_from_slice(b"NAME");
        f[11] = b'C';
        f[16] = 20;
        d.extend(f);
        d.push(0x0d);
        d.push(b' ');
        let mut v = name.as_bytes().to_vec();
        v.resize(20, b' ');
        d.extend(v);
        d
    }

    #[test]
    fn reads_shapefile_polygon_with_hole() {
        // Outer clockwise (x=lon, y=lat), hole counter-clockwise.
        let outer = [
            (10.0, 60.0),
            (10.01, 60.0),
            (10.01, 59.99),
            (10.0, 59.99),
            (10.0, 60.0),
        ];
        let hole = [
            (10.004, 59.996),
            (10.006, 59.996),
            (10.006, 59.994),
            (10.004, 59.994),
            (10.004, 59.996),
        ];
        let hole_ccw: Vec<_> = hole.iter().rev().copied().collect();
        let coords: Vec<_> = outer.iter().copied().chain(hole_ccw).collect();
        let shp = square_shp(&coords, &[0, 5]);
        let d = dbf("North field");
        let f = read("x.shp", &shp, |ext| (ext == "dbf").then(|| d.clone())).unwrap();
        assert_eq!(f.len(), 1);
        assert_eq!(f[0].name, "North field");
        assert_eq!(f[0].shape, Shape::Polygon);
        assert_eq!(f[0].points.len(), 4);
        assert_eq!(f[0].points[1].lon, 10.01);
        assert_eq!(f[0].holes.len(), 1);
        assert_eq!(f[0].holes[0].len(), 4);
        // The other way round, as some programs write them.
        let coords: Vec<_> = outer.iter().rev().chain(&hole).copied().collect();
        let g = from_shapefile(&square_shp(&coords, &[0, 5]), None, None).unwrap();
        assert_eq!(g.len(), 1);
        assert_eq!((g[0].points.len(), g[0].holes.len()), (4, 1));
        assert!((g[0].points[0].lat - 60.0).abs() < 1e-9);
    }

    #[test]
    fn holes_go_to_the_polygon_around_them() {
        let square = |x: f64, y: f64, d: f64, cw: bool| {
            let mut r = [(x, y), (x, y + d), (x + d, y + d), (x + d, y), (x, y)];
            if !cw {
                r.reverse();
            }
            r
        };
        let rings = [
            square(10.0, 60.0, 0.1, true),        // field
            square(10.01, 60.01, 0.05, false),    // its lake
            square(10.02, 60.02, 0.02, true),     // an island in the lake
            square(10.025, 60.025, 0.005, false), // with a pond
            square(10.2, 60.0, 0.1, true),        // a second field
            square(10.21, 60.01, 0.01, false),    // and its hole
        ];
        let parts: Vec<i32> = (0..6).map(|i| i * 5).collect();
        let f = from_shapefile(&square_shp(&rings.concat(), &parts), None, None).unwrap();
        let got: Vec<_> = f
            .iter()
            .map(|f| (f.points[0].lon, f.holes.iter().map(|h| h[0].lon).collect()))
            .collect::<Vec<(f64, Vec<f64>)>>();
        assert_eq!(
            got,
            [
                (10.0, vec![10.01]),
                (10.02, vec![10.025]),
                (10.2, vec![10.21])
            ]
        );
    }

    /// As many fields with a hole as fit in one record: the import must not
    /// compare every hole with every field.
    #[test]
    fn reads_many_holes_quickly() {
        let n = MAX_POINTS / 10;
        let mut coords = Vec::with_capacity(n * 10);
        let mut kml = String::from("<kml><Placemark>");
        for i in 0..n {
            let (x, y) = ((i % 160) as f64, (i / 160) as f64 / 4.0);
            let ring = |a: f64, b: f64| [(a, a), (a, b), (b, b), (b, a), (a, a)];
            let at = |(dx, dy): (f64, f64)| (x + dx, y + dy);
            coords.extend(ring(0.0, 0.2).map(at));
            let mut hole = ring(0.05, 0.1).map(at);
            hole.reverse();
            coords.extend(hole);
        }
        let parts: Vec<i32> = (0..n as i32 * 2).map(|i| i * 5).collect();
        let shp = square_shp(&coords, &parts);
        let start = std::time::Instant::now();
        let f = from_shapefile(&shp, None, None).unwrap();
        assert_eq!(f.len(), n);
        assert!(f
            .iter()
            .all(|f| f.holes.len() == 1 && in_ring(&f.holes[0][0], &f.points)));
        // One polygon with as many holes.
        kml += "<Polygon><outerBoundaryIs><coordinates>0,0 9,0 9,9</coordinates></outerBoundaryIs>";
        for _ in 0..n * 3 {
            kml += "<innerBoundaryIs><coordinates>1,1 2,1 2,2</coordinates></innerBoundaryIs>";
        }
        kml += "</Polygon></Placemark></kml>";
        assert_eq!(from_kml(&kml).unwrap()[0].holes.len(), n * 3);
        // Seconds even in a debug build; minutes when every pair is looked at.
        assert!(start.elapsed().as_secs() < 30, "{:?}", start.elapsed());
    }

    #[test]
    fn converts_utm() {
        // Oslo, UTM 32N.
        let (lat, lon) = utm_to_latlon(597_000.0, 6_643_000.0, 32, true);
        assert!(
            (lat - 59.9139).abs() < 0.01 && (lon - 10.7426).abs() < 0.03,
            "{lat} {lon}"
        );
        let prj = r#"PROJCS["WGS_1984_UTM_Zone_32N",GEOGCS["GCS_WGS_1984"]]"#;
        assert_eq!(
            projection(Some(prj)).unwrap(),
            Proj::Utm {
                zone: 32,
                north: true,
                unit: 1.0
            }
        );
        assert_eq!(
            projection(Some("PROJCS[\"ETRS89 / UTM zone 33S\"]")).unwrap(),
            Proj::Utm {
                zone: 33,
                north: false,
                unit: 1.0
            }
        );
        assert!(projection(Some("PROJCS[\"Lambert\"]")).is_err());
        let shp = square_shp(
            &[
                (597_000.0, 6_643_000.0),
                (597_100.0, 6_643_000.0),
                (597_100.0, 6_642_900.0),
                (597_000.0, 6_643_000.0),
            ],
            &[0],
        );
        let f = from_shapefile(&shp, None, Some(prj)).unwrap();
        assert!((f[0].points[0].lat - 59.91).abs() < 0.05);
    }

    /// .prj files as ArcGIS and QGIS write them.
    #[test]
    fn refuses_datums_that_are_off_from_gps() {
        let geographic = |datum: &str, spheroid: &str| {
            format!(
                r#"GEOGCS["GCS",DATUM["{datum}",SPHEROID[{spheroid}]],PRIMEM["Greenwich",0.0],UNIT["Degree",0.0174532925199433]]"#
            )
        };
        let utm = |g: &str, unit: &str| {
            format!(
                r#"PROJCS["X_UTM_Zone_13N",{g},PROJECTION["Transverse_Mercator"],PARAMETER["Scale_Factor",0.9996],UNIT[{unit}]]"#
            )
        };
        let nad83 = geographic(
            "D_North_American_1983",
            r#""GRS_1980",6378137.0,298.257222101"#,
        );
        let wgs84 = geographic("D_WGS_1984", r#""WGS_1984",6378137.0,298.257223563"#);
        for g in [&nad83, &wgs84] {
            assert_eq!(projection(Some(g)).unwrap(), Proj::Geographic);
        }
        // 213 m off in Colorado, 127 m in Germany and 463 m in Tokyo.
        let nad27 = geographic(
            "D_North_American_1927",
            r#""Clarke_1866",6378206.4,294.978698213898"#,
        );
        let ed50 = geographic("D_European_1950", r#""International_1924",6378388.0,297.0"#);
        let tokyo = geographic("D_Tokyo", r#""Bessel_1841",6377397.155,299.1528128"#);
        for g in [&nad27, &ed50, &tokyo] {
            let metre = utm(g, r#""Meter",1.0"#);
            for prj in [g, &metre] {
                let e = projection(Some(prj)).unwrap_err().to_string();
                assert!(e.contains("datum"), "{prj}: {e}");
            }
        }
        // US survey feet, as American states use: the same place as in metres.
        let at = |prj: &str, x: f64, y: f64| {
            to_point(x, y, None, projection(Some(prj)).unwrap()).unwrap()
        };
        let m = at(&utm(&nad83, r#""Meter",1.0"#), 500_000.0, 4_427_757.0);
        let ft = 0.3048006096012192;
        let f = at(
            &utm(&nad83, r#""Foot_US",0.3048006096012192"#),
            500_000.0 / ft,
            4_427_757.0 / ft,
        );
        assert!(
            (m.lat - 40.0).abs() < 1e-3 && (m.lon + 105.0).abs() < 1e-9,
            "{m:?}"
        );
        assert!(
            (m.lat - f.lat).abs() < 1e-9 && (m.lon - f.lon).abs() < 1e-9,
            "{f:?}"
        );
        // A height system after it has a unit of its own.
        let feet_up = r#",VERTCS["NAVD_1988",VDATUM["NAVD_1988"],PARAMETER["Vertical_Shift",0.0],UNIT["Foot_US",0.3048006096012192]]"#;
        let both = utm(&nad83, r#""Meter",1.0"#) + feet_up;
        assert_eq!(at(&both, 500_000.0, 4_427_757.0).lat, m.lat);
        // The heights in the file: a point with z 100.
        let feet = utm(&nad83, r#""Foot_US",0.3048006096012192"#);
        let deg = nad83.clone() + feet_up;
        for (prj, x, y, z) in [
            (&both, 500_000.0, 4_427_757.0, 100.0 * ft),
            (&feet, 500_000.0 / ft, 4_427_757.0 / ft, 100.0 * ft),
            (&deg, -105.0, 40.0, 100.0 * ft),
            (&nad83, -105.0, 40.0, 100.0),
        ] {
            let p = from_shapefile(&point_z_shp(x, y, 100.0), None, Some(prj)).unwrap();
            assert!(
                (p[0].points[0].alt.unwrap() - z).abs() < 1e-6,
                "{prj}: {p:?}"
            );
        }
    }

    #[test]
    fn refuses_projected_without_prj() {
        let shp = square_shp(
            &[
                (597_000.0, 6_643_000.0),
                (597_100.0, 6_643_000.0),
                (597_100.0, 6_642_900.0),
            ],
            &[0],
        );
        assert!(from_shapefile(&shp, None, None).is_err());
        assert!(read("x.gpx", b"", |_| None).is_err());
    }
}
