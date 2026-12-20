//! A small Matroska (MKV) writer for one H.264 or H.265 track. Each cluster (one GOP,
//! at most 30 s) is written whole as soon as the next keyframe arrives, so a
//! file cut short by a crash or power loss still plays up to its last cluster.
//! The Info element holds a Void where the Duration goes: [`MkvWriter::finish`]
//! writes the length there, so players show it and can seek. A file cut short
//! keeps the Void and plays without a length, as before.

use std::fs::File;
use std::io::{BufWriter, Seek, SeekFrom, Write};

/// Size marker for "unknown" (the Segment, which grows until the file ends).
const UNKNOWN: [u8; 8] = [0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff];
/// Longest cluster, in ms: block times are signed 16-bit offsets from the cluster.
const MAX_CLUSTER_MS: i64 = 30_000;

pub struct MkvWriter {
    w: BufWriter<File>,
    cluster_ms: i64,
    blocks: Vec<u8>,
    /// Where in the file the Void that becomes the Duration is.
    duration_at: u64,
    /// Latest presentation time written, ms from the start (B-frames come
    /// out of order, so not always the last one).
    last_ms: i64,
}

/// A Void element as long as a Duration element (2-byte id, 1-byte size,
/// 8-byte float): 1-byte id, 1-byte size, 9 bytes of nothing.
const VOID_FOR_DURATION: [u8; 11] = [0xec, 0x89, 0, 0, 0, 0, 0, 0, 0, 0, 0];

/// The Duration element (ms, as the timestamp scale is 1 ms) that takes the Void's place.
fn duration_el(ms: f64) -> [u8; 11] {
    let mut d = [0u8; 11];
    d[..3].copy_from_slice(&[0x44, 0x89, 0x88]);
    d[3..].copy_from_slice(&ms.to_be_bytes());
    d
}

fn uint(v: u64) -> Vec<u8> {
    let b = v.to_be_bytes();
    let skip = b.iter().take(7).take_while(|&&x| x == 0).count();
    b[skip..].to_vec()
}

/// An element with an 8-byte size field.
fn el(id: &[u8], body: &[u8]) -> Vec<u8> {
    let mut v = Vec::with_capacity(id.len() + 8 + body.len());
    v.extend_from_slice(id);
    v.push(0x01);
    v.extend_from_slice(&(body.len() as u64).to_be_bytes()[1..]);
    v.extend_from_slice(body);
    v
}

fn cat(parts: &[Vec<u8>]) -> Vec<u8> {
    parts.concat()
}

impl MkvWriter {
    /// Write the header and the track. `config` is the avcC or hvcC record.
    pub fn create(
        f: File,
        hevc: bool,
        config: &[u8],
        width: u32,
        height: u32,
    ) -> std::io::Result<Self> {
        let mut w = BufWriter::new(f);
        let ebml = el(
            &[0x1a, 0x45, 0xdf, 0xa3],
            &cat(&[
                el(&[0x42, 0x86], &uint(1)),
                el(&[0x42, 0xf7], &uint(1)),
                el(&[0x42, 0xf2], &uint(4)),
                el(&[0x42, 0xf3], &uint(8)),
                el(&[0x42, 0x82], b"matroska"),
                el(&[0x42, 0x87], &uint(4)),
                el(&[0x42, 0x85], &uint(2)),
            ]),
        );
        w.write_all(&ebml)?;
        w.write_all(&[0x18, 0x53, 0x80, 0x67])?;
        w.write_all(&UNKNOWN)?;
        let app = concat!(env!("CARGO_PKG_NAME"), " ", env!("CARGO_PKG_VERSION"));
        let scale = el(&[0x2a, 0xd7, 0xb1], &uint(1_000_000)); // timestamps in ms
                                                               // Header, Segment id and size, Info id and size, the timestamp scale.
        let duration_at = (ebml.len() + 12 + 12 + scale.len()) as u64;
        let info = el(
            &[0x15, 0x49, 0xa9, 0x66],
            &cat(&[
                scale,
                VOID_FOR_DURATION.to_vec(),
                el(&[0x4d, 0x80], app.as_bytes()),
                el(&[0x57, 0x41], app.as_bytes()),
            ]),
        );
        let video = el(
            &[0xe0],
            &cat(&[
                el(&[0xb0], &uint(width as u64)),
                el(&[0xba], &uint(height as u64)),
            ]),
        );
        let track = el(
            &[0xae],
            &cat(&[
                el(&[0xd7], &uint(1)),
                el(&[0x73, 0xc5], &uint(1)),
                el(&[0x83], &uint(1)),
                el(&[0x9c], &uint(0)), // no lacing
                el(
                    &[0x86],
                    if hevc {
                        b"V_MPEGH/ISO/HEVC"
                    } else {
                        b"V_MPEG4/ISO/AVC"
                    },
                ),
                el(&[0x63, 0xa2], config),
                video,
            ]),
        );
        w.write_all(&info)?;
        w.write_all(&el(&[0x16, 0x54, 0xae, 0x6b], &track))?;
        w.flush()?;
        Ok(Self {
            w,
            cluster_ms: 0,
            blocks: Vec::new(),
            duration_at,
            last_ms: 0,
        })
    }

    /// Add one access unit (AVC length-prefixed) at `ms` from the start.
    pub fn push(&mut self, key: bool, ms: i64, data: &[u8]) -> std::io::Result<()> {
        self.last_ms = self.last_ms.max(ms);
        if !self.blocks.is_empty() && (key || ms - self.cluster_ms > MAX_CLUSTER_MS) {
            self.flush_cluster()?;
        }
        if self.blocks.is_empty() {
            self.cluster_ms = ms;
        }
        let rel = (ms - self.cluster_ms).clamp(0, i16::MAX as i64) as i16;
        let mut b = Vec::with_capacity(data.len() + 4);
        b.push(0x81); // track 1
        b.extend_from_slice(&rel.to_be_bytes());
        b.push(if key { 0x80 } else { 0x00 });
        b.extend_from_slice(data);
        self.blocks.extend(el(&[0xa3], &b));
        Ok(())
    }

    fn flush_cluster(&mut self) -> std::io::Result<()> {
        let body = cat(&[
            el(&[0xe7], &uint(self.cluster_ms.max(0) as u64)),
            std::mem::take(&mut self.blocks),
        ]);
        self.w.write_all(&el(&[0x1f, 0x43, 0xb6, 0x75], &body))?;
        self.w.flush()
    }

    /// Write the last cluster and the file's length: the latest frame's
    /// time plus `frame_ms`, how long one frame shows.
    pub fn finish(mut self, frame_ms: f64) -> std::io::Result<()> {
        if !self.blocks.is_empty() {
            self.flush_cluster()?;
        }
        self.w.flush()?;
        let f = self.w.get_mut();
        let end = f.stream_position()?;
        f.seek(SeekFrom::Start(self.duration_at))?;
        f.write_all(&duration_el(self.last_ms as f64 + frame_ms.max(0.0)))?;
        f.seek(SeekFrom::Start(end))?;
        f.flush()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The Void sits where Info's Duration goes, and finish() puts the
    /// length there: 10 frames 40 ms apart end at 400 ms. Frames come in
    /// decode order: the latest presentation time counts, not the last.
    #[test]
    fn finish_writes_the_duration() {
        let path =
            std::env::temp_dir().join(format!("mavcraft-mkv-dur-{}.mkv", std::process::id()));
        let mut m =
            MkvWriter::create(File::create(&path).unwrap(), false, &[1, 2, 3], 640, 360).unwrap();
        let at = m.duration_at as usize;
        // I0 P2 B1 P4 B3 ... (presentation order 0..9), as a B-frame stream sends them.
        for i in [0, 2, 1, 4, 3, 6, 5, 8, 7, 9] {
            m.push(i == 0 || i == 5, i * 40, &[0, 0, 0, 1, 0x41])
                .unwrap();
        }
        let before = std::fs::read(&path).unwrap();
        // Cut short (no finish): still a Void, so no wrong length.
        assert_eq!(before[at..at + 11], VOID_FOR_DURATION);
        m.finish(40.0).unwrap();
        let b = std::fs::read(&path).unwrap();
        assert_eq!(&b[at..at + 3], &[0x44, 0x89, 0x88]);
        assert_eq!(
            f64::from_be_bytes(b[at + 3..at + 11].try_into().unwrap()),
            400.0
        );
        // The Info element right before it: id, then its 8-byte size.
        let info = b
            .windows(4)
            .position(|w| w == [0x15, 0x49, 0xa9, 0x66])
            .unwrap();
        assert!(info < at);
        let _ = std::fs::remove_file(path);
    }
}
