//! Find the video recordings that overlap a log, so replay can show them in
//! sync. A recording's start is its file time minus its length (the file is
//! finished right after its last frame), checked against the UTC time in
//! its name (`Product-2026-12-04-153012.mp4`) in case the file was copied.

use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

use serde::Serialize;

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Recording {
    pub path: String,
    pub start_us: u64,
    pub duration_us: u64,
}

/// Duration of an MP4 from its `mvhd` box, in microseconds.
pub fn mp4_duration_us(path: &Path) -> Option<u64> {
    let mut f = std::fs::File::open(path).ok()?;
    let size = f.metadata().ok()?.len();
    // Walk top-level boxes to `moov` (we write it at the end).
    let mut pos = 0u64;
    while pos + 8 <= size {
        f.seek(SeekFrom::Start(pos)).ok()?;
        let mut h = [0u8; 16];
        f.read_exact(&mut h[..8]).ok()?;
        let mut len = u32::from_be_bytes(h[0..4].try_into().ok()?) as u64;
        let kind: [u8; 4] = h[4..8].try_into().ok()?;
        let mut hdr = 8;
        if len == 1 {
            f.read_exact(&mut h[8..16]).ok()?;
            len = u64::from_be_bytes(h[8..16].try_into().ok()?);
            hdr = 16;
        } else if len == 0 {
            len = size - pos;
        }
        if len < hdr {
            return None;
        }
        if &kind == b"moov" {
            let mut moov = vec![0u8; (len - hdr).min(1 << 20) as usize];
            f.read_exact(&mut moov).ok()?;
            return mvhd(&moov);
        }
        pos += len;
    }
    None
}

fn mvhd(moov: &[u8]) -> Option<u64> {
    let mut i = 0;
    while i + 8 <= moov.len() {
        let len = u32::from_be_bytes(moov[i..i + 4].try_into().ok()?) as usize;
        if &moov[i + 4..i + 8] == b"mvhd" {
            let b = moov.get(i + 8..i + len)?;
            let (scale, dur) = if b[0] == 1 {
                (
                    u32::from_be_bytes(b[20..24].try_into().ok()?) as u64,
                    u64::from_be_bytes(b[24..32].try_into().ok()?),
                )
            } else {
                (
                    u32::from_be_bytes(b[12..16].try_into().ok()?) as u64,
                    u32::from_be_bytes(b[16..20].try_into().ok()?) as u64,
                )
            };
            return (scale > 0).then(|| dur * 1_000_000 / scale);
        }
        if len < 8 {
            return None;
        }
        i += len;
    }
    None
}

/// UTC time in a recording's name: `<product>-YYYY-MM-DD-HHMMSS[...].mp4` (or `.mov`).
pub fn time_from_name(name: &str) -> Option<u64> {
    // MP4 and QuickTime files share a layout, so both can be replayed.
    let stem = name
        .strip_suffix(".mp4")
        .or_else(|| name.strip_suffix(".mov"))?;
    let parts: Vec<&str> = stem.split('-').collect();
    // Find "YYYY", "MM", "DD", "HHMMSS" in a row.
    for w in parts.windows(4) {
        let (y, m, d, hms) = (w[0], w[1], w[2], w[3]);
        if y.len() == 4 && m.len() == 2 && d.len() == 2 && hms.len() == 6 {
            let y: i64 = y.parse().ok()?;
            let m: i64 = m.parse().ok()?;
            let d: i64 = d.parse().ok()?;
            let hh: i64 = hms[0..2].parse().ok()?;
            let mm: i64 = hms[2..4].parse().ok()?;
            let ss: i64 = hms[4..6].parse().ok()?;
            // Days from civil (Howard Hinnant).
            let y2 = if m <= 2 { y - 1 } else { y };
            let era = y2.div_euclid(400);
            let yoe = y2 - era * 400;
            let mp = (m + 9) % 12;
            let doy = (153 * mp + 2) / 5 + d - 1;
            let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
            let days = era * 146_097 + doe - 719_468;
            let secs = days * 86_400 + hh * 3600 + mm * 60 + ss;
            return u64::try_from(secs).ok().map(|s| s * 1_000_000);
        }
    }
    None
}

/// Work out when a recording started.
pub fn recording(path: &Path) -> Option<Recording> {
    let duration_us = mp4_duration_us(path)?;
    let mtime = std::fs::metadata(path)
        .ok()?
        .modified()
        .ok()?
        .duration_since(std::time::UNIX_EPOCH)
        .ok()?
        .as_micros() as u64;
    let by_mtime = mtime.saturating_sub(duration_us);
    let by_name = path
        .file_name()
        .and_then(|n| time_from_name(&n.to_string_lossy()));
    let start_us = match by_name {
        // The name is when recording was asked for; the first keyframe comes
        // within a few seconds. Trust the file time unless they disagree.
        Some(n) if by_mtime.abs_diff(n) > 30_000_000 => n,
        _ => by_mtime,
    };
    Some(Recording {
        path: path.display().to_string(),
        start_us,
        duration_us,
    })
}

/// Recordings in `dirs` that overlap `start_us..end_us`, oldest first.
pub fn find_recordings(dirs: &[PathBuf], start_us: u64, end_us: u64) -> Vec<Recording> {
    let mut out: Vec<Recording> = Vec::new();
    for dir in dirs {
        let Ok(rd) = std::fs::read_dir(dir) else {
            continue;
        };
        for p in rd.filter_map(Result::ok).map(|e| e.path()) {
            if !p
                .extension()
                .is_some_and(|x| x.eq_ignore_ascii_case("mp4") || x.eq_ignore_ascii_case("mov"))
            {
                continue;
            }
            // Skip by name first: no need to open files from other days.
            if let Some(n) = p
                .file_name()
                .and_then(|n| time_from_name(&n.to_string_lossy()))
            {
                if n > end_us + 60_000_000 || n + 24 * 3_600_000_000 < start_us {
                    continue;
                }
            }
            if let Some(r) = recording(&p) {
                if r.start_us < end_us
                    && r.start_us + r.duration_us > start_us
                    && !out.iter().any(|o| o.path == r.path)
                {
                    out.push(r);
                }
            }
        }
    }
    out.sort_by_key(|r| r.start_us);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn name_time() {
        assert_eq!(
            time_from_name("Product-2026-12-04-140512.mp4"),
            Some(1_796_393_112_000_000)
        );
        assert_eq!(
            time_from_name("My-App-2026-12-04-140512-2.mp4"),
            Some(1_796_393_112_000_000)
        );
        assert_eq!(time_from_name("clip.mp4"), None);
    }

    #[test]
    fn mvhd_v0() {
        // moov { mvhd v0: timescale 1000, duration 12_345 }
        let mut mvhd = vec![0u8; 100];
        mvhd[12..16].copy_from_slice(&1000u32.to_be_bytes());
        mvhd[16..20].copy_from_slice(&12_345u32.to_be_bytes());
        let mut moov = Vec::new();
        moov.extend_from_slice(&(108u32).to_be_bytes());
        moov.extend_from_slice(b"mvhd");
        moov.extend_from_slice(&mvhd);
        let mut file = Vec::new();
        file.extend_from_slice(&16u32.to_be_bytes());
        file.extend_from_slice(b"ftypisom\0\0\0\0");
        file.extend_from_slice(&((moov.len() + 8) as u32).to_be_bytes());
        file.extend_from_slice(b"moov");
        file.extend_from_slice(&moov);
        let dir = std::env::temp_dir().join(format!("mavcraft-media-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join("Product-2026-12-04-140512.mp4");
        std::fs::write(&p, &file).unwrap();
        assert_eq!(mp4_duration_us(&p), Some(12_345_000));
        let r = recording(&p).unwrap();
        assert_eq!(r.duration_us, 12_345_000);
        // Written just now, so the name (2026-12-04) disagrees with the file
        // time unless the test runs on that day; either way start is sane.
        assert!(r.start_us > 0);
        let _ = std::fs::remove_dir_all(dir);
    }
}
