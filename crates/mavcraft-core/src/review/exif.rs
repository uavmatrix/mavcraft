//! Just enough EXIF for geotagging: read when a JPEG was taken and its
//! thumbnail, and write a GPS position into it.
//!
//! Writing never moves existing EXIF data (maker notes hold absolute offsets
//! that break if moved): a copy of IFD0 with a GPS pointer, and the GPS IFD,
//! are appended to the TIFF block and the header is pointed at the new IFD0.

const SOI: [u8; 2] = [0xFF, 0xD8];

#[derive(Debug, Clone, Copy, PartialEq)]
enum Endian {
    Little,
    Big,
}

struct Tiff<'a> {
    b: &'a [u8],
    e: Endian,
}

impl Tiff<'_> {
    fn u16(&self, o: usize) -> Option<u16> {
        let s = self.b.get(o..o + 2)?;
        Some(match self.e {
            Endian::Little => u16::from_le_bytes([s[0], s[1]]),
            Endian::Big => u16::from_be_bytes([s[0], s[1]]),
        })
    }
    fn u32(&self, o: usize) -> Option<u32> {
        let s = self.b.get(o..o + 4)?;
        let a = [s[0], s[1], s[2], s[3]];
        Some(match self.e {
            Endian::Little => u32::from_le_bytes(a),
            Endian::Big => u32::from_be_bytes(a),
        })
    }

    /// Entries of the IFD at `o`: (tag, type, count, offset of the value field).
    fn entries(&self, o: usize) -> Option<Vec<(u16, u16, u32, usize)>> {
        let n = self.u16(o)? as usize;
        if n > 1000 {
            return None;
        }
        (0..n)
            .map(|i| {
                let p = o + 2 + i * 12;
                Some((self.u16(p)?, self.u16(p + 2)?, self.u32(p + 4)?, p + 8))
            })
            .collect()
    }

    /// Where an entry's value is: inline in the entry, or at its offset.
    fn value_at(&self, typ: u16, count: u32, field: usize) -> Option<usize> {
        let size = type_size(typ)? * count as usize;
        if size <= 4 {
            Some(field)
        } else {
            Some(self.u32(field)? as usize)
        }
    }

    fn ascii(&self, typ: u16, count: u32, field: usize) -> Option<String> {
        if typ != 2 {
            return None;
        }
        let at = self.value_at(typ, count, field)?;
        let s = self.b.get(at..at + count as usize)?;
        let end = s.iter().position(|&b| b == 0).unwrap_or(s.len());
        Some(String::from_utf8_lossy(&s[..end]).trim().to_string())
    }

    fn find(&self, ifd: usize, tag: u16) -> Option<(u16, u32, usize)> {
        self.entries(ifd)?
            .into_iter()
            .find(|e| e.0 == tag)
            .map(|e| (e.1, e.2, e.3))
    }
}

fn type_size(t: u16) -> Option<usize> {
    Some(match t {
        1 | 2 | 6 | 7 => 1,
        3 | 8 => 2,
        4 | 9 | 11 => 4,
        5 | 10 | 12 => 8,
        _ => return None,
    })
}

/// The Exif APP1 segment: (segment start, TIFF start, TIFF end).
fn find_app1(jpeg: &[u8]) -> Option<(usize, usize, usize)> {
    if !jpeg.starts_with(&SOI) {
        return None;
    }
    let mut i = 2;
    while i + 4 <= jpeg.len() {
        if jpeg[i] != 0xFF {
            return None;
        }
        let m = jpeg[i + 1];
        if m == 0xFF {
            i += 1;
            continue;
        }
        if m == 0xDA || m == 0xD9 {
            return None;
        }
        let len = u16::from_be_bytes([jpeg[i + 2], jpeg[i + 3]]) as usize;
        let end = i + 2 + len;
        if end > jpeg.len() || len < 2 {
            return None;
        }
        if m == 0xE1 && jpeg[i + 4..end].starts_with(b"Exif\0\0") {
            return Some((i, i + 10, end));
        }
        i = end;
    }
    None
}

fn tiff_of(b: &[u8]) -> Option<Tiff<'_>> {
    let e = match b.get(..4)? {
        [b'I', b'I', 42, 0] => Endian::Little,
        [b'M', b'M', 0, 42] => Endian::Big,
        _ => return None,
    };
    Some(Tiff { b, e })
}

/// What a photo's EXIF says about it.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct PhotoExif {
    /// When it was taken by the camera's clock, as microseconds since the
    /// Unix epoch as if that clock were UTC.
    pub taken_us: Option<i64>,
    /// The camera's offset from UTC, when it wrote one (OffsetTimeOriginal).
    pub utc_offset_s: Option<i64>,
    pub has_gps: bool,
}

/// "2026:12:05 14:03:22" to seconds since the epoch.
fn parse_datetime(s: &str) -> Option<i64> {
    let b = s.as_bytes();
    if b.len() < 19 {
        return None;
    }
    let n = |a: usize, l: usize| s.get(a..a + l)?.parse::<i64>().ok();
    let (y, mo, d) = (n(0, 4)?, n(5, 2)?, n(8, 2)?);
    let (h, mi, se) = (n(11, 2)?, n(14, 2)?, n(17, 2)?);
    if !(1..=12).contains(&mo) || !(1..=31).contains(&d) {
        return None;
    }
    // Days from civil (Howard Hinnant).
    let y2 = if mo <= 2 { y - 1 } else { y };
    let era = y2.div_euclid(400);
    let yoe = y2 - era * 400;
    let mp = (mo + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    Some(days * 86_400 + h * 3600 + mi * 60 + se)
}

pub fn read(jpeg: &[u8]) -> PhotoExif {
    let mut out = PhotoExif::default();
    let Some((_, a, b)) = find_app1(jpeg) else {
        return out;
    };
    let Some(t) = tiff_of(&jpeg[a..b]) else {
        return out;
    };
    let Some(ifd0) = t.u32(4).map(|v| v as usize) else {
        return out;
    };
    out.has_gps = t.find(ifd0, 0x8825).is_some();
    let mut taken = None;
    let mut sub = None;
    if let Some((_, _, f)) = t.find(ifd0, 0x8769) {
        if let Some(exif) = t.u32(f).map(|v| v as usize) {
            if let Some((ty, c, f)) = t.find(exif, 0x9003) {
                taken = t.ascii(ty, c, f).and_then(|s| parse_datetime(&s));
            }
            if let Some((ty, c, f)) = t.find(exif, 0x9291) {
                sub = t.ascii(ty, c, f);
            }
            if let Some((ty, c, f)) = t.find(exif, 0x9011) {
                out.utc_offset_s = t.ascii(ty, c, f).and_then(|s| {
                    let sign = if s.starts_with('-') { -1 } else { 1 };
                    let h: i64 = s.get(1..3)?.parse().ok()?;
                    let m: i64 = s.get(4..6)?.parse().ok()?;
                    Some(sign * (h * 3600 + m * 60))
                });
            }
        }
    }
    if taken.is_none() {
        if let Some((ty, c, f)) = t.find(ifd0, 0x0132) {
            taken = t.ascii(ty, c, f).and_then(|s| parse_datetime(&s));
        }
    }
    out.taken_us = taken.map(|s| {
        let frac = sub
            .as_deref()
            .map(|d| {
                d.chars()
                    .take_while(|c| c.is_ascii_digit())
                    .collect::<String>()
            })
            .filter(|d| !d.is_empty())
            .map(|d| format!("0.{d}").parse::<f64>().unwrap_or(0.0))
            .unwrap_or(0.0);
        s * 1_000_000 + (frac * 1e6) as i64
    });
    out
}

/// The small JPEG preview most cameras embed (IFD1), if any.
pub fn thumbnail(jpeg: &[u8]) -> Option<&[u8]> {
    let (_, a, b) = find_app1(jpeg)?;
    let t = tiff_of(&jpeg[a..b])?;
    let ifd0 = t.u32(4)? as usize;
    let n = t.u16(ifd0)? as usize;
    let ifd1 = t.u32(ifd0 + 2 + n * 12)? as usize;
    if ifd1 == 0 {
        return None;
    }
    let off = t.u32(t.find(ifd1, 0x0201)?.2)? as usize;
    let len = t.u32(t.find(ifd1, 0x0202)?.2)? as usize;
    let s = t.b.get(off..off + len)?;
    s.starts_with(&SOI).then_some(s)
}

/// Position to write.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct GpsTag {
    pub lat: f64,
    pub lon: f64,
    /// Metres above mean sea level.
    pub alt: f64,
    pub utc_us: Option<u64>,
    /// Camera heading, degrees true.
    pub yaw: Option<f64>,
}

struct Builder {
    e: Endian,
    entries: Vec<(u16, u16, u32, Vec<u8>)>,
}

impl Builder {
    fn u16b(&self, v: u16) -> [u8; 2] {
        match self.e {
            Endian::Little => v.to_le_bytes(),
            Endian::Big => v.to_be_bytes(),
        }
    }
    fn u32b(&self, v: u32) -> [u8; 4] {
        match self.e {
            Endian::Little => v.to_le_bytes(),
            Endian::Big => v.to_be_bytes(),
        }
    }
    fn rationals(&self, vals: &[(u32, u32)]) -> Vec<u8> {
        vals.iter()
            .flat_map(|&(n, d)| [self.u32b(n), self.u32b(d)].concat())
            .collect()
    }
    fn add(&mut self, tag: u16, typ: u16, count: u32, data: Vec<u8>) {
        self.entries.push((tag, typ, count, data));
    }
    /// The IFD laid out at `base`, its out-of-line values after it.
    fn build(mut self, base: usize, next: u32) -> Vec<u8> {
        self.entries.sort_by_key(|e| e.0);
        let n = self.entries.len();
        let mut head = Vec::new();
        head.extend(self.u16b(n as u16));
        let mut data = Vec::new();
        let data_at = base + 2 + n * 12 + 4;
        for (tag, typ, count, v) in &self.entries {
            head.extend(self.u16b(*tag));
            head.extend(self.u16b(*typ));
            head.extend(self.u32b(*count));
            if v.len() <= 4 {
                let mut f = v.clone();
                f.resize(4, 0);
                head.extend(f);
            } else {
                head.extend(self.u32b((data_at + data.len()) as u32));
                data.extend_from_slice(v);
                if data.len() % 2 == 1 {
                    data.push(0);
                }
            }
        }
        head.extend(self.u32b(next));
        head.extend(data);
        head
    }
}

fn dms(v: f64) -> [(u32, u32); 3] {
    let v = v.abs();
    let d = v.floor();
    let m = ((v - d) * 60.0).floor();
    let s = ((v - d) * 60.0 - m) * 60.0;
    [
        (d as u32, 1),
        (m as u32, 1),
        ((s * 10_000.0).round() as u32, 10_000),
    ]
}

fn gps_ifd(e: Endian, g: &GpsTag, base: usize) -> Vec<u8> {
    let mut b = Builder {
        e,
        entries: Vec::new(),
    };
    b.add(0x0000, 1, 4, vec![2, 3, 0, 0]);
    b.add(
        0x0001,
        2,
        2,
        vec![if g.lat >= 0.0 { b'N' } else { b'S' }, 0],
    );
    let lat = b.rationals(&dms(g.lat));
    b.add(0x0002, 5, 3, lat);
    b.add(
        0x0003,
        2,
        2,
        vec![if g.lon >= 0.0 { b'E' } else { b'W' }, 0],
    );
    let lon = b.rationals(&dms(g.lon));
    b.add(0x0004, 5, 3, lon);
    b.add(0x0005, 1, 1, vec![u8::from(g.alt < 0.0)]);
    let alt = b.rationals(&[((g.alt.abs() * 1000.0).round() as u32, 1000)]);
    b.add(0x0006, 5, 1, alt);
    if let Some(u) = g.utc_us {
        let (y, mo, d, h, mi, s) = crate::logging::civil(u);
        let ms = (u / 1000 % 1000) as u32;
        let ts = b.rationals(&[(h, 1), (mi, 1), (s * 1000 + ms, 1000)]);
        b.add(0x0007, 5, 3, ts);
        let mut date = format!("{y:04}:{mo:02}:{d:02}").into_bytes();
        date.push(0);
        b.add(0x001D, 2, 11, date);
    }
    if let Some(yaw) = g.yaw {
        b.add(0x0010, 2, 2, vec![b'T', 0]);
        let dir = b.rationals(&[((yaw.rem_euclid(360.0) * 100.0).round() as u32, 100)]);
        b.add(0x0011, 5, 1, dir);
    }
    b.add(0x0012, 2, 7, b"WGS-84\0".to_vec());
    b.build(base, 0)
}

/// `jpeg` with `g` written as its GPS position (replacing any it had).
pub fn write_gps(jpeg: &[u8], g: &GpsTag) -> Result<Vec<u8>, &'static str> {
    if !jpeg.starts_with(&SOI) {
        return Err("notJpeg");
    }
    let (tiff, seg) = match find_app1(jpeg) {
        Some((s, a, b)) => {
            let t = &jpeg[a..b];
            tiff_of(t).ok_or("badExif")?;
            (t.to_vec(), Some((s, b)))
        }
        None => {
            // A minimal TIFF: header and an empty IFD0.
            let mut t = b"II*\0".to_vec();
            t.extend(8u32.to_le_bytes());
            t.extend([0, 0, 0, 0, 0, 0]);
            (t, None)
        }
    };
    let tf = tiff_of(&tiff).ok_or("badExif")?;
    let e = tf.e;
    let ifd0 = tf.u32(4).ok_or("badExif")? as usize;
    let old = tf.entries(ifd0).ok_or("badExif")?;
    let next = tf.u32(ifd0 + 2 + old.len() * 12).unwrap_or(0);
    let mut new_tiff = tiff.clone();
    if new_tiff.len() % 2 == 1 {
        new_tiff.push(0);
    }
    let new_ifd0_at = new_tiff.len();
    let kept: Vec<&(u16, u16, u32, usize)> = old.iter().filter(|e| e.0 != 0x8825).collect();
    let n = kept.len() + 1;
    let gps_at = new_ifd0_at + 2 + n * 12 + 4;
    // IFD0 copy: old entries byte for byte (their offsets stay valid) plus GPS.
    let b = Builder {
        e,
        entries: Vec::new(),
    };
    let mut rows: Vec<(u16, Vec<u8>)> = kept
        .iter()
        .map(|en| (en.0, tiff[en.3 - 8..en.3 + 4].to_vec()))
        .collect();
    let mut gps_row = Vec::new();
    gps_row.extend(b.u16b(0x8825));
    gps_row.extend(b.u16b(4));
    gps_row.extend(b.u32b(1));
    gps_row.extend(b.u32b(gps_at as u32));
    rows.push((0x8825, gps_row));
    rows.sort_by_key(|r| r.0);
    new_tiff.extend(b.u16b(n as u16));
    for r in rows {
        new_tiff.extend(r.1);
    }
    new_tiff.extend(b.u32b(next));
    new_tiff.extend(gps_ifd(e, g, gps_at));
    let head = b.u32b(new_ifd0_at as u32);
    new_tiff[4..8].copy_from_slice(&head);

    let seg_len = 2 + 6 + new_tiff.len();
    if seg_len > 0xFFFF {
        return Err("exifTooBig");
    }
    let mut app1 = vec![0xFF, 0xE1];
    app1.extend((seg_len as u16).to_be_bytes());
    app1.extend_from_slice(b"Exif\0\0");
    app1.extend(new_tiff);
    let mut out = Vec::with_capacity(jpeg.len() + app1.len());
    match seg {
        Some((s, end)) => {
            out.extend_from_slice(&jpeg[..s]);
            out.extend(app1);
            out.extend_from_slice(&jpeg[end..]);
        }
        None => {
            // After SOI and any JFIF APP0.
            let mut at = 2;
            while at + 4 <= jpeg.len() && jpeg[at] == 0xFF && jpeg[at + 1] == 0xE0 {
                at += 2 + u16::from_be_bytes([jpeg[at + 2], jpeg[at + 3]]) as usize;
            }
            let at = at.min(jpeg.len());
            out.extend_from_slice(&jpeg[..at]);
            out.extend(app1);
            out.extend_from_slice(&jpeg[at..]);
        }
    }
    Ok(out)
}

/// Read back the GPS position of a JPEG (tests and the "already tagged" hint).
pub fn read_gps(jpeg: &[u8]) -> Option<(f64, f64, f64)> {
    let (_, a, b) = find_app1(jpeg)?;
    let t = tiff_of(&jpeg[a..b])?;
    let ifd0 = t.u32(4)? as usize;
    let gps = t.u32(t.find(ifd0, 0x8825)?.2)? as usize;
    let rat = |tag: u16| -> Option<Vec<f64>> {
        let (ty, c, f) = t.find(gps, tag)?;
        let at = t.value_at(ty, c, f)?;
        (0..c as usize)
            .map(|k| Some(t.u32(at + k * 8)? as f64 / t.u32(at + k * 8 + 4)?.max(1) as f64))
            .collect()
    };
    let refc = |tag: u16| -> Option<u8> {
        let (_, _, f) = t.find(gps, tag)?;
        t.b.get(f).copied()
    };
    let deg = |v: Vec<f64>| v[0] + v[1] / 60.0 + v[2] / 3600.0;
    let mut lat = deg(rat(2)?);
    let mut lon = deg(rat(4)?);
    if refc(1)? == b'S' {
        lat = -lat;
    }
    if refc(3)? == b'W' {
        lon = -lon;
    }
    let mut alt = rat(6).map(|v| v[0]).unwrap_or(0.0);
    if refc(5) == Some(1) {
        alt = -alt;
    }
    Some((lat, lon, alt))
}

/// A tiny JPEG (SOI, optional EXIF with DateTimeOriginal, EOI) for tests.
pub fn test_jpeg(taken: Option<&str>, big_endian: bool) -> Vec<u8> {
    let mut out = SOI.to_vec();
    // A JFIF APP0, like most encoders write.
    out.extend([0xFF, 0xE0, 0, 16]);
    out.extend(b"JFIF\0\x01\x01\0\0\x01\0\x01\0\0");
    if let Some(dt) = taken {
        let e = if big_endian {
            Endian::Big
        } else {
            Endian::Little
        };
        let mut tiff = if big_endian {
            b"MM\0*".to_vec()
        } else {
            b"II*\0".to_vec()
        };
        let b = Builder {
            e,
            entries: Vec::new(),
        };
        tiff.extend(b.u32b(8));
        // IFD0: Make, ExifIFD pointer. Exif IFD after it.
        let mut ifd0 = Builder {
            e,
            entries: Vec::new(),
        };
        ifd0.add(0x010F, 2, 5, b"Test\0".to_vec());
        let ifd0_len = 2 + 2 * 12 + 4 + 6;
        ifd0.add(0x8769, 4, 1, b.u32b((8 + ifd0_len) as u32).to_vec());
        tiff.extend(ifd0.build(8, 0));
        let mut ex = Builder {
            e,
            entries: Vec::new(),
        };
        let mut d = dt.as_bytes().to_vec();
        d.push(0);
        ex.add(0x9003, 2, 20, d);
        ex.add(0x9291, 2, 3, b"25\0".to_vec());
        tiff.extend(ex.build(8 + ifd0_len, 0));
        out.extend([0xFF, 0xE1]);
        out.extend(((2 + 6 + tiff.len()) as u16).to_be_bytes());
        out.extend(b"Exif\0\0");
        out.extend(tiff);
    }
    // A fake scan so the file has a body after the headers.
    out.extend([0xFF, 0xDA, 0, 2, 1, 2, 3, 0xFF, 0xD9]);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_time_and_writes_gps_both_endians() {
        for be in [false, true] {
            let j = test_jpeg(Some("2026:12:05 14:03:22"), be);
            let x = read(&j);
            assert_eq!(x.taken_us, Some(1_796_479_402_250_000), "be={be}");
            assert!(!x.has_gps);
            let g = GpsTag {
                lat: 59.91234567,
                lon: -10.7512345,
                alt: 123.4,
                utc_us: Some(1_796_479_402_000_000),
                yaw: Some(271.5),
            };
            let out = write_gps(&j, &g).unwrap();
            let (lat, lon, alt) = read_gps(&out).unwrap();
            assert!(
                (lat - g.lat).abs() < 1e-6 && (lon - g.lon).abs() < 1e-6,
                "{lat} {lon}"
            );
            assert!((alt - 123.4).abs() < 1e-3);
            // The old data is still there and still readable.
            let again = read(&out);
            assert_eq!(again.taken_us, x.taken_us);
            assert!(again.has_gps);
            // Writing twice replaces the position.
            let g2 = GpsTag { lat: -33.5, ..g };
            let out2 = write_gps(&out, &g2).unwrap();
            assert!((read_gps(&out2).unwrap().0 + 33.5).abs() < 1e-6);
            assert!(out2.ends_with(&[0xFF, 0xD9]));
        }
    }

    #[test]
    fn adds_exif_when_missing() {
        let j = test_jpeg(None, false);
        let g = GpsTag {
            lat: 1.0,
            lon: 2.0,
            alt: -5.0,
            utc_us: None,
            yaw: None,
        };
        let out = write_gps(&j, &g).unwrap();
        let (lat, lon, alt) = read_gps(&out).unwrap();
        assert!((lat - 1.0).abs() < 1e-9 && (lon - 2.0).abs() < 1e-9 && (alt + 5.0).abs() < 1e-9);
        // JFIF stays first.
        assert_eq!(&out[2..4], &[0xFF, 0xE0]);
        assert!(write_gps(b"nope", &g).is_err());
    }
}
