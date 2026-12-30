//! Geotag photos from a flight: give each JPEG the position the vehicle was
//! at when it was taken, then write it into the photo's EXIF.
//!
//! Two ways to match:
//! - **Triggers**: the log's camera messages (ArduPilot CAM/TRIG, PX4
//!   camera_capture) in order, photo n to shot n (`skip` lines them up when
//!   the camera missed a shot or took an extra one).
//! - **Time**: the photo's EXIF time plus an offset (camera clock to UTC),
//!   then the position on the flight path at that time. Needs GPS time in the
//!   log.
//!
//! Writing never touches the originals unless asked: tagged copies go to a
//! `geotagged` folder next to them.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use super::exif::{self, GpsTag};
use super::ReviewLog;

#[derive(Debug, Clone, Serialize)]
pub struct Photo {
    pub path: String,
    pub name: String,
    /// EXIF time by the camera's clock (µs, as if UTC).
    pub taken_us: Option<i64>,
    pub utc_offset_s: Option<i64>,
    pub has_gps: bool,
}

/// Every JPEG in `dir` (not subfolders), in the order they were taken.
/// Hidden files are left out: a Mac writes a `._IMG_1.JPG` beside each photo on
/// a memory card, which is no picture.
pub fn scan(dir: &Path) -> std::io::Result<Vec<Photo>> {
    let mut out = Vec::new();
    for e in std::fs::read_dir(dir)? {
        let e = e?;
        if e.file_name().to_string_lossy().starts_with('.') {
            continue;
        }
        let p = e.path();
        let ext = p
            .extension()
            .map(|x| x.to_string_lossy().to_ascii_lowercase());
        if !matches!(ext.as_deref(), Some("jpg" | "jpeg")) || !p.is_file() {
            continue;
        }
        // EXIF is in the first 64 KB; no need to read whole photos.
        let head = read_head(&p, 128 * 1024)?;
        let x = exif::read(&head);
        out.push(Photo {
            path: p.to_string_lossy().into_owned(),
            name: p
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_default(),
            taken_us: x.taken_us,
            utc_offset_s: x.utc_offset_s,
            has_gps: x.has_gps,
        });
    }
    sort(&mut out);
    Ok(out)
}

fn sort(p: &mut [Photo]) {
    p.sort_by(|a, b| {
        a.taken_us
            .unwrap_or(i64::MAX)
            .cmp(&b.taken_us.unwrap_or(i64::MAX))
            .then_with(|| a.name.cmp(&b.name))
    });
}

fn read_head(p: &Path, n: usize) -> std::io::Result<Vec<u8>> {
    use std::io::Read;
    let mut f = std::fs::File::open(p)?;
    let mut buf = Vec::with_capacity(n);
    f.by_ref().take(n as u64).read_to_end(&mut buf)?;
    Ok(buf)
}

#[derive(Debug, Clone, Copy, Deserialize, PartialEq)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Mode {
    /// Photo n to camera shot n + skip (negative skip drops the first photos).
    Triggers { skip: i64 },
    /// UTC = camera time + offset_s.
    Time { offset_s: f64 },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum MatchStatus {
    Ok,
    /// The photo has no EXIF time (time mode).
    NoTime,
    /// The time falls outside the flight path, or the camera shot has no
    /// position and falls outside it.
    Outside,
    /// More photos than camera shots.
    NoTrigger,
    /// The log has no GPS time (time mode).
    NoLogTime,
}

#[derive(Debug, Clone, Serialize)]
pub struct Matched {
    pub path: String,
    pub name: String,
    pub status: MatchStatus,
    /// Log time of the photo.
    pub t: Option<f64>,
    pub lat: f64,
    pub lon: f64,
    pub alt: f64,
    pub yaw: Option<f64>,
    /// Index of the camera shot, in triggers mode.
    pub trigger: Option<usize>,
    pub utc_us: Option<u64>,
}

#[derive(Debug, Clone, Serialize)]
pub struct Preview {
    pub photos: Vec<Matched>,
    pub triggers: usize,
    pub matched: usize,
    /// Camera clock to UTC, from the first shot (or the photo's own UTC offset).
    pub suggested_offset_s: Option<f64>,
    pub log_has_utc: bool,
}

/// Camera-clock-to-UTC offset that lines up the first photo with the first
/// camera shot; else the camera's own UTC offset.
pub fn suggest_offset(log: &ReviewLog, photos: &[Photo]) -> Option<f64> {
    let first = photos.iter().find_map(|p| p.taken_us)?;
    if let Some(tr) = log.triggers().first() {
        if let Some(u) = log.utc_at(tr.t) {
            return Some(((u as i64 - first) as f64 / 1e6 * 10.0).round() / 10.0);
        }
    }
    photos
        .iter()
        .find_map(|p| p.utc_offset_s)
        .map(|o| -(o as f64))
}

pub fn preview(log: &ReviewLog, photos: &[Photo], mode: Mode) -> Preview {
    let trig = log.triggers();
    let mut out = Vec::with_capacity(photos.len());
    for (i, p) in photos.iter().enumerate() {
        let mut m = Matched {
            path: p.path.clone(),
            name: p.name.clone(),
            status: MatchStatus::Ok,
            t: None,
            lat: 0.0,
            lon: 0.0,
            alt: 0.0,
            yaw: None,
            trigger: None,
            utc_us: None,
        };
        match mode {
            Mode::Triggers { skip } => {
                let k = i as i64 + skip;
                match (k >= 0).then(|| trig.get(k as usize)).flatten() {
                    Some(tr) => {
                        if !tr.has_position() {
                            m.status = MatchStatus::Outside;
                        }
                        m.t = Some(tr.t);
                        m.lat = tr.lat;
                        m.lon = tr.lon;
                        m.alt = tr.alt;
                        m.yaw = tr.yaw;
                        m.trigger = Some(k as usize);
                        m.utc_us = log.utc_at(tr.t);
                    }
                    None => m.status = MatchStatus::NoTrigger,
                }
            }
            Mode::Time { offset_s } => {
                if log.info().start_utc_us.is_none() {
                    m.status = MatchStatus::NoLogTime;
                } else if let Some(taken) = p.taken_us {
                    let utc = taken as f64 + offset_s * 1e6;
                    let t = log.t_of_utc(utc.max(0.0) as u64);
                    match t.and_then(|t| Some((t, log.track().at(t)?))) {
                        Some((t, (lat, lon, alt))) => {
                            m.t = Some(t);
                            m.lat = lat;
                            m.lon = lon;
                            m.alt = alt;
                            m.utc_us = Some(utc as u64);
                            m.yaw = log
                                .col("ATT", "Yaw")
                                .or_else(|| log.col("GPS", "GCrs"))
                                .and_then(|c| c.at(t));
                        }
                        None => m.status = MatchStatus::Outside,
                    }
                } else {
                    m.status = MatchStatus::NoTime;
                }
            }
        }
        out.push(m);
    }
    let matched = out.iter().filter(|m| m.status == MatchStatus::Ok).count();
    Preview {
        photos: out,
        triggers: trig.len(),
        matched,
        suggested_offset_s: suggest_offset(log, photos),
        log_has_utc: log.info().start_utc_us.is_some(),
    }
}

#[derive(Debug, Clone, Default, Serialize)]
pub struct Written {
    pub written: usize,
    pub folder: String,
    /// (file name, reason key)
    pub failed: Vec<(String, String)>,
}

/// Write the matched positions. `in_place` overwrites the photos; otherwise
/// copies go to `<photos>/geotagged/`.
pub fn write(photos: &[Matched], in_place: bool) -> Written {
    let mut res = Written::default();
    for m in photos.iter().filter(|m| m.status == MatchStatus::Ok) {
        let src = PathBuf::from(&m.path);
        let dst = if in_place {
            src.clone()
        } else {
            let dir = src
                .parent()
                .map(|p| p.join("geotagged"))
                .unwrap_or_else(|| PathBuf::from("geotagged"));
            if let Err(e) = std::fs::create_dir_all(&dir) {
                res.failed.push((m.name.clone(), e.to_string()));
                continue;
            }
            dir.join(&m.name)
        };
        if let Some(d) = dst.parent() {
            res.folder = d.to_string_lossy().into_owned();
        }
        let g = GpsTag {
            lat: m.lat,
            lon: m.lon,
            alt: m.alt,
            utc_us: m.utc_us,
            yaw: m.yaw,
        };
        let r = std::fs::read(&src)
            .map_err(|e| e.to_string())
            .and_then(|b| exif::write_gps(&b, &g).map_err(|e| e.to_string()))
            .and_then(|out| {
                // Write next to the target and rename, so a crash never leaves half a photo.
                let tmp = dst.with_extension("mavcraft-tmp");
                std::fs::write(&tmp, out).map_err(|e| e.to_string())?;
                std::fs::rename(&tmp, &dst).map_err(|e| e.to_string())
            });
        match r {
            Ok(()) => res.written += 1,
            Err(e) => res.failed.push((m.name.clone(), e)),
        }
    }
    res
}

/// The photo's embedded thumbnail, for the preview.
pub fn thumbnail(path: &Path) -> Option<Vec<u8>> {
    let head = read_head(path, 128 * 1024).ok()?;
    exif::thumbnail(&head).map(|t| t.to_vec())
}
