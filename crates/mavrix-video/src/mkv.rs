//! A small Matroska (MKV) writer for one H.264 or H.265 track. Each cluster (one GOP,
//! at most 30 s) is written whole as soon as the next keyframe arrives, so a
//! file cut short by a crash or power loss still plays up to its last cluster.

use std::fs::File;
use std::io::{BufWriter, Write};

/// Size marker for "unknown" (the Segment, which grows until the file ends).
const UNKNOWN: [u8; 8] = [0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff];
/// Longest cluster, in ms: block times are signed 16-bit offsets from the cluster.
const MAX_CLUSTER_MS: i64 = 30_000;

pub struct MkvWriter {
    w: BufWriter<File>,
    cluster_ms: i64,
    blocks: Vec<u8>,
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
        let info = el(
            &[0x15, 0x49, 0xa9, 0x66],
            &cat(&[
                el(&[0x2a, 0xd7, 0xb1], &uint(1_000_000)), // timestamps in ms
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
        })
    }

    /// Add one access unit (AVC length-prefixed) at `ms` from the start.
    pub fn push(&mut self, key: bool, ms: i64, data: &[u8]) -> std::io::Result<()> {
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

    pub fn finish(mut self) -> std::io::Result<()> {
        if !self.blocks.is_empty() {
            self.flush_cluster()?;
        }
        self.w.flush()
    }
}
