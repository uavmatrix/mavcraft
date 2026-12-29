//! KML (Google Earth) and GPX of a reviewed log's flight path. Points carry
//! UTC times when the log has GPS time; mode changes become KML pins. And CSV
//! of the graphed fields, every sample.

use std::io::{self, Write};

use super::{Column, ReviewLog};
use crate::logging::iso8601;

fn xml(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

/// The track at most 10 points a second (plenty for a map, keeps files small).
fn points(log: &ReviewLog) -> Vec<(f64, f64, f64, f64)> {
    let tr = log.track();
    let mut out = Vec::with_capacity(tr.len());
    let mut next = f64::NEG_INFINITY;
    for i in 0..tr.len() {
        if tr.t[i] < next && i + 1 != tr.len() {
            continue;
        }
        next = tr.t[i] + 0.1;
        out.push((tr.t[i], tr.lat[i], tr.lon[i], tr.alt[i]));
    }
    out
}

pub fn kml(log: &ReviewLog, out: &mut impl Write) -> io::Result<()> {
    let info = log.info();
    let name = xml(&info.name);
    let pts = points(log);
    let utc = info.start_utc_us.is_some();
    writeln!(out, r#"<?xml version="1.0" encoding="UTF-8"?>"#)?;
    writeln!(
        out,
        r#"<kml xmlns="http://www.opengis.net/kml/2.2" xmlns:gx="http://www.google.com/kml/ext/2.2">"#
    )?;
    writeln!(out, "<Document><name>{name}</name>")?;
    if !info.firmware.is_empty() {
        writeln!(out, "<description>{}</description>", xml(&info.firmware))?;
    }
    // UAVmatrix orange; KML colours are aabbggrr.
    writeln!(
        out,
        r#"<Style id="track"><LineStyle><color>ff1673f9</color><width>3</width></LineStyle><PolyStyle><color>401673f9</color></PolyStyle></Style>"#
    )?;
    if utc {
        writeln!(
            out,
            "<Placemark><name>{name}</name><styleUrl>#track</styleUrl><gx:Track><altitudeMode>absolute</altitudeMode>"
        )?;
        for p in &pts {
            writeln!(
                out,
                "<when>{}</when>",
                iso8601(log.utc_at(p.0).unwrap_or(0))
            )?;
        }
        for p in &pts {
            writeln!(out, "<gx:coord>{:.7} {:.7} {:.2}</gx:coord>", p.2, p.1, p.3)?;
        }
        writeln!(out, "</gx:Track></Placemark>")?;
    }
    writeln!(
        out,
        "<Placemark><name>{name} (line)</name><styleUrl>#track</styleUrl><LineString><extrude>1</extrude><altitudeMode>absolute</altitudeMode><coordinates>"
    )?;
    for p in &pts {
        writeln!(out, "{:.7},{:.7},{:.2}", p.2, p.1, p.3)?;
    }
    writeln!(out, "</coordinates></LineString></Placemark>")?;
    writeln!(out, "<Folder><name>Modes</name>")?;
    for m in &info.modes {
        let Some((lat, lon, alt)) = log
            .track()
            .at(m.t0)
            .or_else(|| pts.first().map(|p| (p.1, p.2, p.3)))
        else {
            break;
        };
        let when = log
            .utc_at(m.t0)
            .map(|u| format!("<TimeStamp><when>{}</when></TimeStamp>", iso8601(u)))
            .unwrap_or_default();
        writeln!(
            out,
            "<Placemark><name>{}</name>{when}<Point><altitudeMode>absolute</altitudeMode><coordinates>{lon:.7},{lat:.7},{alt:.2}</coordinates></Point></Placemark>",
            xml(&m.name)
        )?;
    }
    writeln!(out, "</Folder></Document></kml>")
}

pub fn gpx(log: &ReviewLog, out: &mut impl Write) -> io::Result<()> {
    let name = xml(&log.info().name);
    writeln!(out, r#"<?xml version="1.0" encoding="UTF-8"?>"#)?;
    writeln!(
        out,
        r#"<gpx version="1.1" creator="{}" xmlns="http://www.topografix.com/GPX/1/1">"#,
        env!("CARGO_PKG_NAME")
    )?;
    writeln!(out, "<trk><name>{name}</name><trkseg>")?;
    for p in points(log) {
        write!(
            out,
            r#"<trkpt lat="{:.7}" lon="{:.7}"><ele>{:.2}</ele>"#,
            p.1, p.2, p.3
        )?;
        if let Some(u) = log.utc_at(p.0) {
            write!(out, "<time>{}</time>", iso8601(u))?;
        }
        writeln!(out, "</trkpt>")?;
    }
    writeln!(out, "</trkseg></trk></gpx>")
}

/// One value for a CSV cell: quoted when it holds a comma, quote or line break.
fn cell(s: &str) -> String {
    if s.contains([',', '"', '\r', '\n']) {
        format!("\"{}\"", s.replace('"', "\"\""))
    } else {
        s.to_string()
    }
}

/// Every sample of `fields` (message key, field) in `[t0, t1]` as CSV: one row
/// per time something was logged, the cells of the other fields left empty.
/// Fields the log doesn't have are left out. Returns the rows written.
pub fn csv(
    log: &ReviewLog,
    fields: &[(String, String)],
    t0: f64,
    t1: f64,
    out: &mut impl Write,
) -> io::Result<usize> {
    let info = log.info();
    let unit = |key: &str, field: &str| {
        let msg = info.messages.iter().find(|m| m.key == key)?;
        msg.fields.iter().find(|f| f.name == field)?.unit.clone()
    };
    let utc = info.start_utc_us.is_some();
    write!(out, "time_s")?;
    if utc {
        write!(out, ",utc")?;
    }
    let mut cols: Vec<std::sync::Arc<Column>> = Vec::new();
    for (key, field) in fields {
        let Some(c) = log.column(key, field) else {
            continue;
        };
        let name = match unit(key, field) {
            Some(u) => format!("{key}.{field} [{u}]"),
            // A calculated graph is named by its formula.
            None if key == super::formula::CALC_KEY => format!("= {field}"),
            None => format!("{key}.{field}"),
        };
        write!(out, ",{}", cell(&name))?;
        cols.push(c);
    }
    write!(out, "\r\n")?;
    let slices: Vec<(&[f64], &[f64])> = cols.iter().map(|c| c.slice(t0, t1)).collect();
    let mut at = vec![0usize; slices.len()];
    let mut rows = 0;
    loop {
        let next = slices
            .iter()
            .zip(&at)
            .filter_map(|((t, _), &i)| t.get(i).copied())
            .fold(f64::INFINITY, f64::min);
        if !next.is_finite() {
            return Ok(rows);
        }
        write!(out, "{next:.6}")?;
        if utc {
            write!(
                out,
                ",{}",
                log.utc_at(next).map(iso8601).unwrap_or_default()
            )?;
        }
        for ((t, v), i) in slices.iter().zip(at.iter_mut()) {
            write!(out, ",")?;
            if t.get(*i) == Some(&next) {
                if v[*i].is_finite() {
                    write!(out, "{}", v[*i])?;
                }
                *i += 1;
            }
        }
        write!(out, "\r\n")?;
        rows += 1;
    }
}
