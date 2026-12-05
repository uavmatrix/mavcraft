//! NMEA 0183 position sentences from a GPS receiver: GGA (position, fix,
//! satellites, altitude), RMC (position, speed, course) and VTG (speed,
//! course). Any talker (`GP`, `GN`, `GL`, `GA`, `BD`...). Sentences with a bad
//! checksum are dropped; a sentence without one is accepted (some phone apps
//! leave it out).

use serde::Serialize;

/// Fix quality, as GGA reports it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub enum FixQuality {
    #[default]
    None,
    /// A position without altitude (RMC only, or a 2D fix).
    Fix2d,
    Fix3d,
    Dgps,
    RtkFloat,
    RtkFixed,
    /// Dead reckoning or a simulator; usable, but say so.
    Estimated,
}

/// What one sentence said. Fields a sentence doesn't carry are `None`.
#[derive(Debug, Clone, PartialEq, Default)]
pub struct Sentence {
    pub lat: Option<f64>,
    pub lon: Option<f64>,
    /// Metres above mean sea level.
    pub alt_msl: Option<f32>,
    pub quality: Option<FixQuality>,
    pub sats: Option<u8>,
    pub hdop: Option<f32>,
    /// Metres per second over ground.
    pub speed: Option<f32>,
    /// Degrees true, 0..360.
    pub course: Option<f32>,
}

/// Splits a byte stream into lines and parses each one.
#[derive(Default)]
pub struct LineReader {
    buf: Vec<u8>,
    pub bad_checksum: u64,
}

impl LineReader {
    /// Feed bytes; returns the sentences completed by them.
    pub fn push(&mut self, data: &[u8]) -> Vec<Sentence> {
        let mut out = Vec::new();
        for &b in data {
            if b == b'\n' || b == b'\r' {
                if !self.buf.is_empty() {
                    let line = std::mem::take(&mut self.buf);
                    match std::str::from_utf8(&line).map(parse) {
                        Ok(Ok(Some(s))) => out.push(s),
                        Ok(Err(BadChecksum)) => self.bad_checksum += 1,
                        _ => {}
                    }
                }
            } else if self.buf.len() < 128 {
                self.buf.push(b);
            } else {
                // Not NMEA (binary UBX, or a wrong baud rate): start again.
                self.buf.clear();
            }
        }
        out
    }
}

#[derive(Debug, PartialEq)]
pub struct BadChecksum;

/// Parse one line. `Ok(None)` for a sentence we don't use or can't read.
pub fn parse(line: &str) -> Result<Option<Sentence>, BadChecksum> {
    let line = line.trim();
    let Some(start) = line.find('$') else {
        return Ok(None);
    };
    let line = &line[start + 1..];
    let body = match line.split_once('*') {
        Some((body, sum)) => {
            let want =
                u8::from_str_radix(sum.get(..2).unwrap_or(""), 16).map_err(|_| BadChecksum)?;
            if body.bytes().fold(0u8, |a, b| a ^ b) != want {
                return Err(BadChecksum);
            }
            body
        }
        None => line,
    };
    let f: Vec<&str> = body.split(',').collect();
    let kind = f[0].get(2..).unwrap_or("");
    Ok(match kind {
        "GGA" => gga(&f),
        "RMC" => rmc(&f),
        "VTG" => vtg(&f),
        _ => None,
    })
}

fn num<T: std::str::FromStr>(s: Option<&&str>) -> Option<T> {
    s.filter(|s| !s.is_empty()).and_then(|s| s.parse().ok())
}

/// `ddmm.mmmm` + hemisphere to signed degrees.
fn coord(v: Option<&&str>, hemi: Option<&&str>, deg_digits: usize) -> Option<f64> {
    let v = v.filter(|s| s.len() > deg_digits)?;
    let d: f64 = v.get(..deg_digits)?.parse().ok()?;
    let m: f64 = v.get(deg_digits..)?.parse().ok()?;
    if !(0.0..60.0).contains(&m) {
        return None;
    }
    let x = d + m / 60.0;
    match *hemi? {
        "N" | "E" => Some(x),
        "S" | "W" => Some(-x),
        _ => None,
    }
}

fn latlon(f: &[&str], at: usize) -> Option<(f64, f64)> {
    let lat = coord(f.get(at), f.get(at + 1), 2)?;
    let lon = coord(f.get(at + 2), f.get(at + 3), 3)?;
    ((-90.0..=90.0).contains(&lat) && (-180.0..=180.0).contains(&lon)).then_some((lat, lon))
}

fn gga(f: &[&str]) -> Option<Sentence> {
    let q: u8 = num(f.get(6)).unwrap_or(0);
    let quality = match q {
        0 => FixQuality::None,
        1 => FixQuality::Fix3d,
        2 | 3 => FixQuality::Dgps,
        4 => FixQuality::RtkFixed,
        5 => FixQuality::RtkFloat,
        6 | 8 => FixQuality::Estimated,
        _ => FixQuality::Fix3d,
    };
    let pos = (quality != FixQuality::None)
        .then(|| latlon(f, 2))
        .flatten();
    Some(Sentence {
        lat: pos.map(|p| p.0),
        lon: pos.map(|p| p.1),
        alt_msl: pos.and(num(f.get(9))),
        quality: Some(if pos.is_some() {
            quality
        } else {
            FixQuality::None
        }),
        sats: num(f.get(7)),
        hdop: num(f.get(8)),
        ..Default::default()
    })
}

const KNOT: f32 = 0.514_444;

fn rmc(f: &[&str]) -> Option<Sentence> {
    let valid = f.get(2) == Some(&"A");
    let pos = valid.then(|| latlon(f, 3)).flatten();
    Some(Sentence {
        lat: pos.map(|p| p.0),
        lon: pos.map(|p| p.1),
        speed: pos.and(num::<f32>(f.get(7))).map(|k| k * KNOT),
        course: pos.and(num(f.get(8))),
        quality: (!valid).then_some(FixQuality::None),
        ..Default::default()
    })
}

fn vtg(f: &[&str]) -> Option<Sentence> {
    // VTG,course T,T,course M,M,knots,N,km/h,K,mode
    if f.get(9).is_some_and(|m| *m == "N") {
        return None;
    }
    let kmh: Option<f32> = num(f.get(7));
    Some(Sentence {
        course: num(f.get(1)),
        speed: kmh
            .map(|k| k / 3.6)
            .or_else(|| num::<f32>(f.get(5)).map(|k| k * KNOT)),
        ..Default::default()
    })
}

/// Build a sentence with its checksum: `body` without `$` and `*`.
pub fn with_checksum(body: &str) -> String {
    let sum = body.bytes().fold(0u8, |a, b| a ^ b);
    format!("${body}*{sum:02X}\r\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn gga_with_fix() {
        let s = parse("$GPGGA,123519,4807.038,N,01131.000,E,1,08,0.9,545.4,M,46.9,M,,*47")
            .unwrap()
            .unwrap();
        assert!((s.lat.unwrap() - 48.1173).abs() < 1e-6);
        assert!((s.lon.unwrap() - 11.516_666).abs() < 1e-5);
        assert_eq!(s.alt_msl, Some(545.4));
        assert_eq!(s.sats, Some(8));
        assert_eq!(s.hdop, Some(0.9));
        assert_eq!(s.quality, Some(FixQuality::Fix3d));
    }

    #[test]
    fn southern_and_western_hemispheres() {
        let s = parse(&with_checksum(
            "GNGGA,000000.00,3521.79566,S,14909.91380,W,4,12,0.6,584.0,M,0,M,,",
        ))
        .unwrap()
        .unwrap();
        assert!((s.lat.unwrap() + 35.363_261).abs() < 1e-6);
        assert!((s.lon.unwrap() + 149.165_23).abs() < 1e-6);
        assert_eq!(s.quality, Some(FixQuality::RtkFixed));
    }

    #[test]
    fn gga_without_fix_has_no_position() {
        let s = parse(&with_checksum("GPGGA,123519,,,,,0,00,99.9,,M,,M,,"))
            .unwrap()
            .unwrap();
        assert_eq!(s.lat, None);
        assert_eq!(s.quality, Some(FixQuality::None));
    }

    #[test]
    fn rmc_speed_and_course() {
        let s = parse("$GPRMC,123519,A,4807.038,N,01131.000,E,022.4,084.4,230394,003.1,W*6A")
            .unwrap()
            .unwrap();
        assert!((s.speed.unwrap() - 22.4 * KNOT).abs() < 1e-4);
        assert_eq!(s.course, Some(84.4));
        let void = parse(&with_checksum("GPRMC,123519,V,,,,,,,230394,,"))
            .unwrap()
            .unwrap();
        assert_eq!(void.quality, Some(FixQuality::None));
        assert_eq!(void.lat, None);
    }

    #[test]
    fn vtg() {
        let s = parse(&with_checksum("GPVTG,054.7,T,034.4,M,005.5,N,010.2,K,A"))
            .unwrap()
            .unwrap();
        assert_eq!(s.course, Some(54.7));
        assert!((s.speed.unwrap() - 10.2 / 3.6).abs() < 1e-4);
    }

    #[test]
    fn bad_checksum_is_counted_not_used() {
        assert_eq!(
            parse("$GPGGA,123519,4807.038,N,01131.000,E,1,08,0.9,545.4,M,46.9,M,,*00"),
            Err(BadChecksum)
        );
        let mut r = LineReader::default();
        let out = r.push(b"$GPGGA,123519,4807.038,N,01131.000,E,1,08,0.9,545.4,M,46.9,M,,*00\r\n$GPGGA,123519,4807.038,N,01131.000,E,1,08,0.9,545.4,M,46.9,M,,*47\r\n");
        assert_eq!(out.len(), 1);
        assert_eq!(r.bad_checksum, 1);
    }

    #[test]
    fn line_reader_joins_split_reads_and_skips_binary() {
        let mut r = LineReader::default();
        assert!(r
            .push(b"\xb5\x62\x01\x07garbage\n$GPGGA,123519,48")
            .is_empty());
        let out = r.push(b"07.038,N,01131.000,E,1,08,0.9,545.4,M,46.9,M,,*47\r\n");
        assert_eq!(out.len(), 1);
        assert!(r.push(&[0u8; 300]).is_empty());
    }

    #[test]
    fn nonsense_is_ignored() {
        assert_eq!(parse("hello"), Ok(None));
        assert_eq!(parse(&with_checksum("GPGSV,3,1,11,03,03,111,00")), Ok(None));
        assert_eq!(
            parse(&with_checksum(
                "GPGGA,1,9907.038,N,01131.000,E,1,08,0.9,5,M,,M,,"
            ))
            .unwrap()
            .unwrap()
            .lat,
            None
        );
    }
}
