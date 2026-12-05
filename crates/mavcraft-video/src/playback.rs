//! Read back an MP4 recording frame by frame, for replay in sync with a
//! telemetry log. Frames go to the UI as the same messages a live stream
//! sends, so they are decoded by the same WebCodecs path.

use std::fs::File;
use std::io::BufReader;
use std::path::Path;

use mp4::Mp4Reader;

use crate::h264::{avcc_from_sps_pps, codec_string};
use crate::{VideoError, VideoEvent};

pub struct Mp4Source {
    r: Mp4Reader<BufReader<File>>,
    track: u32,
    /// Start of each sample in µs from the start of the file.
    times: Vec<i64>,
    /// Whether each sample is a keyframe.
    keys: Vec<bool>,
    config: VideoEvent,
    duration_us: i64,
}

impl Mp4Source {
    pub fn open(path: &Path) -> Result<Self, VideoError> {
        let f = File::open(path).map_err(|e| VideoError::Source(e.to_string()))?;
        let size = f
            .metadata()
            .map_err(|e| VideoError::Source(e.to_string()))?
            .len();
        let r = Mp4Reader::read_header(BufReader::new(f), size).map_err(err)?;
        let (track, t) = r
            .tracks()
            .iter()
            .find(|(_, t)| t.sequence_parameter_set().is_ok())
            .ok_or_else(|| VideoError::Source("no H.264 track".into()))?;
        let sps = t.sequence_parameter_set().map_err(err)?.to_vec();
        let pps = t.picture_parameter_set().map_err(err)?.to_vec();
        let scale = t.timescale().max(1) as i64;
        let stbl = &t.trak.mdia.minf.stbl;
        let n = t.sample_count() as usize;
        let mut times = Vec::with_capacity(n);
        let mut ticks = 0i64;
        for e in &stbl.stts.entries {
            for _ in 0..e.sample_count {
                times.push(ticks * 1_000_000 / scale);
                ticks += e.sample_delta as i64;
            }
        }
        times.truncate(n);
        let mut keys = vec![stbl.stss.is_none(); times.len()];
        if let Some(stss) = &stbl.stss {
            for &s in &stss.entries {
                if let Some(k) = keys.get_mut(s as usize - 1) {
                    *k = true;
                }
            }
        }
        let config = VideoEvent::Config {
            codec: codec_string(&sps),
            description: avcc_from_sps_pps(&sps, &pps),
            width: t.width() as u32,
            height: t.height() as u32,
        };
        let track = *track;
        Ok(Self {
            r,
            track,
            times,
            keys,
            config,
            duration_us: ticks * 1_000_000 / scale,
        })
    }

    pub fn config(&self) -> VideoEvent {
        self.config.clone()
    }

    pub fn len(&self) -> usize {
        self.times.len()
    }

    pub fn is_empty(&self) -> bool {
        self.times.is_empty()
    }

    pub fn duration_us(&self) -> i64 {
        self.duration_us
    }

    /// Start time of frame `i`.
    pub fn time(&self, i: usize) -> i64 {
        self.times[i]
    }

    pub fn is_key(&self, i: usize) -> bool {
        self.keys[i]
    }

    /// The frame showing at `t_us`: the last one starting at or before it.
    pub fn index_at(&self, t_us: i64) -> usize {
        self.times.partition_point(|&s| s <= t_us).saturating_sub(1)
    }

    /// The keyframe at or before frame `i`.
    pub fn key_before(&self, i: usize) -> usize {
        (0..=i.min(self.keys.len().saturating_sub(1)))
            .rev()
            .find(|&j| self.keys[j])
            .unwrap_or(0)
    }

    /// Frame `i` as a message for the UI.
    pub fn frame(&mut self, i: usize) -> Result<VideoEvent, VideoError> {
        let s = self
            .r
            .read_sample(self.track, i as u32 + 1)
            .map_err(err)?
            .ok_or_else(|| VideoError::Source(format!("no frame {i}")))?;
        Ok(VideoEvent::Frame {
            key: self.keys[i],
            timestamp_us: self.times[i],
            data: s.bytes.to_vec(),
        })
    }
}

fn err(e: mp4::Error) -> VideoError {
    VideoError::Source(e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::record::Recorder;

    const SPS: [u8; 12] = [
        0x67, 0x42, 0xc0, 0x1f, 0xda, 0x01, 0x40, 0x16, 0xec, 0x04, 0x40, 0x00,
    ];
    const PPS: [u8; 4] = [0x68, 0xce, 0x3c, 0x80];

    #[test]
    fn reads_back_a_recording() {
        let dir = std::env::temp_dir().join(format!("mavcraft-play-{}", std::process::id()));
        let path = dir.join("t.mp4");
        let avcc = avcc_from_sps_pps(&SPS, &PPS);
        let mut r = Recorder::create(&path, "avc1.42c01f", &avcc, 1280, 720).unwrap();
        for i in 0..30i64 {
            let key = i % 10 == 0;
            let nal: &[u8] = if key {
                &[0, 0, 0, 2, 0x65, 0x88]
            } else {
                &[0, 0, 0, 2, 0x41, 0x9a]
            };
            r.push(key, 33_333 * i, nal).unwrap();
        }
        r.finish().unwrap();
        let mut s = Mp4Source::open(&path).unwrap();
        assert_eq!(s.len(), 30);
        assert!(matches!(
            s.config(),
            VideoEvent::Config {
                width: 1280,
                height: 720,
                ..
            }
        ));
        assert!(s.is_key(10) && !s.is_key(11));
        let i = s.index_at(500_000);
        assert_eq!(i, 15);
        assert_eq!(s.key_before(i), 10);
        match s.frame(10).unwrap() {
            VideoEvent::Frame { key, data, .. } => {
                assert!(key);
                assert_eq!(data, vec![0, 0, 0, 2, 0x65, 0x88]);
            }
            _ => panic!(),
        }
        assert!(
            (s.duration_us() - 1_000_000).abs() < 50_000,
            "{}",
            s.duration_us()
        );
        let _ = std::fs::remove_dir_all(dir);
    }
}
