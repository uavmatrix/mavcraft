//! Export a `.tlog` to CSV (a tidy telemetry table, or every message), KML
//! (Google Earth) and GPX (most mapping tools).

use std::io::{self, Write};

use mavlink::dialects::ardupilotmega::MavMessage;
use serde::Deserialize;

use super::iso8601;
use super::replay::{analyze, find_vehicle};
use super::tlog::Tlog;
use crate::link::RADIO_STATUS_ID;
use crate::state::VehicleState;

#[derive(Debug, Clone, Copy, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub enum Format {
    /// Telemetry at 10 Hz, one column per value.
    Csv,
    /// Every message, one row each.
    MessagesCsv,
    Kml,
    Gpx,
}

impl Format {
    pub fn extension(self) -> &'static str {
        match self {
            Format::Csv | Format::MessagesCsv => "csv",
            Format::Kml => "kml",
            Format::Gpx => "gpx",
        }
    }
}

pub fn export(log: &Tlog, format: Format, out: &mut impl Write) -> io::Result<()> {
    match format {
        Format::Csv => telemetry_csv(log, out),
        Format::MessagesCsv => messages_csv(log, out),
        Format::Kml => kml(log, out),
        Format::Gpx => gpx(log, out),
    }
}

/// Telemetry sampled every 100 ms of log time, from the same state model
/// the live UI uses, so the numbers match what was on screen.
pub fn telemetry_csv(log: &Tlog, out: &mut impl Write) -> io::Result<()> {
    writeln!(
        out,
        "time_utc,t_s,mode,armed,lat,lon,alt_msl_m,alt_rel_m,roll_deg,pitch_deg,yaw_deg,heading_deg,\
groundspeed_ms,airspeed_ms,climb_ms,throttle_pct,battery_v,battery_a,battery_pct,gps_fix,gps_sats,\
gps_hdop,dist_home_m,wp,wp_dist_m,vibe_x,vibe_y,vibe_z,rssi,remrssi"
    )?;
    let Some((sys, comp)) = find_vehicle(log) else {
        return Ok(());
    };
    let start = log.start_us();
    let mut st = VehicleState::new();
    let mut next = 0u64;
    for f in &log.frames {
        // A telemetry radio reports its signal under an id of its own.
        let radio = f.msgid == RADIO_STATUS_ID;
        if !radio && (f.sysid != sys || (f.compid != comp && f.msgid != 253)) {
            continue;
        }
        let Some((h, msg)) = log.decode(f) else {
            continue;
        };
        st.log_time_us = Some(f.t_us);
        if radio {
            st.apply_uncounted(&msg);
        } else {
            st.apply(h.sequence, &msg);
        }
        if f.t_us < next {
            continue;
        }
        next = f.t_us - f.t_us % 100_000 + 100_000;
        let t = st.snapshot();
        if !t.has_position && t.mode.is_empty() {
            continue;
        }
        writeln!(
            out,
            "{},{:.3},{},{},{:.7},{:.7},{:.2},{:.2},{:.2},{:.2},{:.2},{:.1},{:.2},{:.2},{:.2},{},{:.2},{:.2},{},{},{},{:.2},{:.1},{},{:.1},{:.2},{:.2},{:.2},{},{}",
            iso8601(f.t_us),
            (f.t_us - start) as f64 / 1e6,
            csv_field(&t.mode),
            t.armed as u8,
            t.lat,
            t.lon,
            t.alt_msl,
            t.alt_rel,
            t.roll.to_degrees(),
            t.pitch.to_degrees(),
            t.yaw.to_degrees().rem_euclid(360.0),
            t.heading,
            t.groundspeed,
            t.airspeed,
            t.climb,
            t.throttle,
            t.battery_voltage,
            t.battery_current,
            t.battery_remaining,
            t.gps_fix,
            t.gps_sats,
            t.gps_hdop,
            t.dist_to_home,
            t.wp_current,
            t.wp_dist,
            t.vibe_x,
            t.vibe_y,
            t.vibe_z,
            t.rssi,
            t.remrssi,
        )?;
    }
    Ok(())
}

/// Every message: time, sender, name, then `field,value` pairs.
pub fn messages_csv(log: &Tlog, out: &mut impl Write) -> io::Result<()> {
    writeln!(out, "time_utc,t_s,sysid,compid,message,fields...")?;
    let start = log.start_us();
    for f in &log.frames {
        let Some((_, msg)) = log.decode(f) else {
            continue;
        };
        let v = serde_json::to_value(&msg).unwrap_or_default();
        let Some(obj) = v.as_object() else { continue };
        let name = obj.get("type").and_then(|t| t.as_str()).unwrap_or("?");
        write!(
            out,
            "{},{:.6},{},{},{}",
            iso8601(f.t_us),
            (f.t_us - start) as f64 / 1e6,
            f.sysid,
            f.compid,
            name
        )?;
        for (k, val) in obj.iter().filter(|(k, _)| *k != "type") {
            let s = match val {
                serde_json::Value::String(s) => s.clone(),
                serde_json::Value::Object(o) if o.contains_key("bits") => o["bits"].to_string(),
                serde_json::Value::Object(o) if o.contains_key("type") => {
                    o["type"].as_str().unwrap_or("").to_string()
                }
                other => other.to_string(),
            };
            write!(out, ",{},{}", k, csv_field(&s))?;
        }
        writeln!(out)?;
    }
    Ok(())
}

fn csv_field(s: &str) -> String {
    if s.contains([',', '"', '\n']) {
        format!("\"{}\"", s.replace('"', "\"\""))
    } else {
        s.to_string()
    }
}

fn xml(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

/// Track points (t_us, lat, lon, alt MSL m) at most 5 per second.
fn track(log: &Tlog) -> Vec<(u64, f64, f64, f64)> {
    let Some((sys, comp)) = find_vehicle(log) else {
        return Vec::new();
    };
    let mut out: Vec<(u64, f64, f64, f64)> = Vec::new();
    for f in log
        .frames
        .iter()
        .filter(|f| f.msgid == 33 && f.sysid == sys && f.compid == comp)
    {
        if out.last().is_some_and(|l| f.t_us < l.0 + 200_000) {
            continue;
        }
        if let Some((_, MavMessage::GLOBAL_POSITION_INT(p))) = log.decode(f) {
            if p.lat != 0 || p.lon != 0 {
                out.push((
                    f.t_us,
                    p.lat as f64 / 1e7,
                    p.lon as f64 / 1e7,
                    p.alt as f64 / 1000.0,
                ));
            }
        }
    }
    out
}

pub fn kml(log: &Tlog, out: &mut impl Write) -> io::Result<()> {
    let info = analyze(log);
    let pts = track(log);
    let name = xml(&info.name);
    writeln!(out, r#"<?xml version="1.0" encoding="UTF-8"?>"#)?;
    writeln!(
        out,
        r#"<kml xmlns="http://www.opengis.net/kml/2.2" xmlns:gx="http://www.google.com/kml/ext/2.2">"#
    )?;
    writeln!(out, "<Document><name>{name}</name>")?;
    // UAVmatrix orange, KML colours are aabbggrr.
    writeln!(
        out,
        r#"<Style id="track"><LineStyle><color>ff1673f9</color><width>3</width></LineStyle><PolyStyle><color>401673f9</color></PolyStyle></Style>"#
    )?;
    writeln!(
        out,
        "<Placemark><name>{name}</name><styleUrl>#track</styleUrl><gx:Track><altitudeMode>absolute</altitudeMode>"
    )?;
    for p in &pts {
        writeln!(out, "<when>{}</when>", iso8601(p.0))?;
    }
    for p in &pts {
        writeln!(out, "<gx:coord>{:.7} {:.7} {:.2}</gx:coord>", p.2, p.1, p.3)?;
    }
    writeln!(out, "</gx:Track></Placemark>")?;
    // A plain line too, for tools without gx:Track.
    writeln!(
        out,
        "<Placemark><name>{name} (line)</name><styleUrl>#track</styleUrl><LineString><extrude>1</extrude><altitudeMode>absolute</altitudeMode><coordinates>"
    )?;
    for p in &pts {
        writeln!(out, "{:.7},{:.7},{:.2}", p.2, p.1, p.3)?;
    }
    writeln!(out, "</coordinates></LineString></Placemark>")?;
    // Mode changes as pins where they happened.
    writeln!(out, "<Folder><name>Modes</name>")?;
    for m in &info.modes {
        let i = pts.partition_point(|p| p.0 < m.t_us);
        let Some(p) = pts.get(i).or(pts.last()) else {
            break;
        };
        writeln!(
            out,
            "<Placemark><name>{}{}</name><TimeStamp><when>{}</when></TimeStamp><Point><altitudeMode>absolute</altitudeMode><coordinates>{:.7},{:.7},{:.2}</coordinates></Point></Placemark>",
            xml(&m.mode),
            if m.armed { "" } else { " (disarmed)" },
            iso8601(m.t_us),
            p.2,
            p.1,
            p.3
        )?;
    }
    writeln!(out, "</Folder></Document></kml>")
}

pub fn gpx(log: &Tlog, out: &mut impl Write) -> io::Result<()> {
    let name = xml(&log
        .path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default());
    writeln!(out, r#"<?xml version="1.0" encoding="UTF-8"?>"#)?;
    writeln!(
        out,
        r#"<gpx version="1.1" creator="{}" xmlns="http://www.topografix.com/GPX/1/1">"#,
        env!("CARGO_PKG_NAME")
    )?;
    writeln!(out, "<trk><name>{name}</name><trkseg>")?;
    for p in track(log) {
        writeln!(
            out,
            r#"<trkpt lat="{:.7}" lon="{:.7}"><ele>{:.2}</ele><time>{}</time></trkpt>"#,
            p.1,
            p.2,
            p.3,
            iso8601(p.0)
        )?;
    }
    writeln!(out, "</trkseg></trk></gpx>")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::logging::replay::tests::{hb, pos};
    use crate::logging::tlog::encode;
    use mavlink::MavHeader;

    fn sample() -> Tlog {
        let t0 = 1_796_393_112_000_000u64;
        let mut d = Vec::new();
        let mut push = |t: u64, seq: u8, m: MavMessage| {
            d.extend_from_slice(&t.to_be_bytes());
            d.extend_from_slice(&encode(
                MavHeader {
                    system_id: 1,
                    component_id: 1,
                    sequence: seq,
                },
                &m,
            ));
        };
        push(t0, 0, hb(4, true));
        for i in 0..20u64 {
            push(
                t0 + 50_000 * (i + 1),
                1 + i as u8,
                pos(59.9 + i as f64 * 1e-5, 10.7),
            );
        }
        Tlog::from_bytes(d)
    }

    fn text(f: impl Fn(&Tlog, &mut Vec<u8>) -> io::Result<()>) -> String {
        let mut v = Vec::new();
        f(&sample(), &mut v).unwrap();
        String::from_utf8(v).unwrap()
    }

    #[test]
    fn csv_rows_at_10hz() {
        let s = text(telemetry_csv);
        let lines: Vec<&str> = s.lines().collect();
        assert!(lines[0].starts_with("time_utc,t_s,mode,armed,lat,lon"));
        // 1 s of data at 10 Hz: 10 or 11 rows.
        assert!((10..=12).contains(&(lines.len() - 1)), "{}", lines.len());
        assert!(lines[2].contains(",GUIDED,1,59.9"), "{}", lines[2]);
        let cols = lines[0].split(',').count();
        assert!(lines[1..].iter().all(|l| l.split(',').count() == cols));
    }

    /// A SiK radio sends RADIO_STATUS as system 51, component 68.
    #[test]
    fn csv_has_the_signal_of_a_telemetry_radio() {
        let mut d = Vec::new();
        let mut push = |i: u64, id: (u32, u8), m: MavMessage| {
            let h = MavHeader {
                system_id: id.0,
                component_id: id.1,
                sequence: i as u8,
            };
            d.extend_from_slice(&(1_796_393_112_000_000 + i * 200_000).to_be_bytes());
            d.extend_from_slice(&encode(h, &m));
        };
        push(0, (1, 1), hb(4, true));
        push(1, (1, 1), pos(59.9, 10.7));
        let radio = mavlink::dialects::ardupilotmega::RADIO_STATUS_DATA {
            rssi: 172,
            remrssi: 165,
            ..Default::default()
        };
        push(2, (51, 68), MavMessage::RADIO_STATUS(radio));
        push(3, (1, 1), pos(59.9, 10.7));
        let mut v = Vec::new();
        telemetry_csv(&Tlog::from_bytes(d), &mut v).unwrap();
        let s = String::from_utf8(v).unwrap();
        assert!(s.lines().next().unwrap().ends_with(",rssi,remrssi"));
        assert!(s.lines().last().unwrap().ends_with(",172,165"), "{s}");
    }

    #[test]
    fn messages_csv_has_every_frame() {
        let s = text(messages_csv);
        assert_eq!(s.lines().count(), 22);
        let l = s.lines().nth(1).unwrap();
        assert!(
            l.contains(",1,1,HEARTBEAT,") && l.contains(",custom_mode,4,"),
            "{l}"
        );
    }

    #[test]
    fn kml_and_gpx() {
        let k = text(kml);
        assert!(k.contains("<gx:coord>10.7000000 59.9000000 100.00</gx:coord>"));
        assert!(k.contains("<name>GUIDED</name>"));
        assert!(k.trim_end().ends_with("</kml>"));
        let g = text(gpx);
        // 5 Hz: 20 points over 1 s become 5.
        assert_eq!(g.matches("<trkpt").count(), 5);
        assert!(g.contains(r#"<trkpt lat="59.9000000" lon="10.7000000"><ele>100.00</ele><time>2026-12-04T14:05:12.050Z</time>"#));
    }
}
