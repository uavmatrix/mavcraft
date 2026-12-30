//! Record a stream as it arrives, without re-encoding: the H.264 access units
//! the UI decodes are written as they are. The file's extension picks the
//! container: `.mp4`, `.mov` (QuickTime) or `.mkv` (Matroska, which survives
//! a crash or power loss mid-recording). H.265 streams are always written as
//! MKV.

use std::collections::VecDeque;
use std::fs::File;
use std::io::BufWriter;
use std::path::{Path, PathBuf};

use mp4::{AvcConfig, MediaConfig, Mp4Config, Mp4Sample, Mp4Writer, TrackConfig, TrackType};

use crate::mkv::MkvWriter;
use crate::VideoError;

/// Container formats a recording can be written in.
pub const FORMATS: [&str; 3] = ["mp4", "mov", "mkv"];

const TIMESCALE: u32 = 90_000;

enum Sink {
    Mp4(Mp4Writer<BufWriter<File>>),
    Mkv(MkvWriter),
}

/// Time it shows (µs), keyframe, data.
type Frame = (i64, bool, Vec<u8>);

pub struct Recorder {
    w: Sink,
    path: PathBuf,
    /// The latest frames in the order they came, on their way into an MP4:
    /// B-frames still to come decide when these are decoded.
    held: VecDeque<Frame>,
    /// When the frames held show, in order: the decode times still to give out.
    times: Vec<i64>,
    /// First decode time in the MP4, how much later than it every frame shows,
    /// and the length of the latest frame.
    first_us: Option<i64>,
    delay_us: i64,
    step_us: i64,
    /// Time of the previous frame, and the latest time so far.
    last_us: Option<(i64, i64)>,
    start_us: Option<i64>,
    /// Added to the stream's timestamps so the file's time keeps running
    /// when the stream's clock starts over (see [`Recorder::push`]).
    offset_us: i64,
    /// Length of the last frame, for the frame after a jump.
    frame_us: i64,
    written: u64,
}

/// A forward jump in the stream's clock longer than this is a new clock,
/// not a pause: the file goes on from where it was.
const MAX_GAP_US: i64 = 5_000_000;

/// A step back in the stream's clock longer than this is a new clock. Shorter
/// ones are B-frames: sent in decode order, they show before the frame that
/// came ahead of them, a few frames back at most.
const MAX_REORDER_US: i64 = 1_000_000;

/// H.264 sends a frame at most this many frames ahead of one shown before it.
const MAX_REORDER: usize = 16;

/// Frame length assumed until two frames have been seen (30 fps).
const DEFAULT_FRAME_US: i64 = 33_333;

/// SPS and PPS from an avcC record.
pub fn sps_pps_from_avcc(avcc: &[u8]) -> Option<(Vec<u8>, Vec<u8>)> {
    if avcc.len() < 8 || avcc[0] != 1 {
        return None;
    }
    let n_sps = (avcc[5] & 0x1f) as usize;
    let mut i = 6;
    let mut sps = None;
    for _ in 0..n_sps {
        let len = u16::from_be_bytes([*avcc.get(i)?, *avcc.get(i + 1)?]) as usize;
        sps.get_or_insert_with(|| avcc.get(i + 2..i + 2 + len).map(|s| s.to_vec()));
        i += 2 + len;
    }
    let n_pps = *avcc.get(i)? as usize;
    i += 1;
    let mut pps = None;
    for _ in 0..n_pps {
        let len = u16::from_be_bytes([*avcc.get(i)?, *avcc.get(i + 1)?]) as usize;
        pps.get_or_insert_with(|| avcc.get(i + 2..i + 2 + len).map(|s| s.to_vec()));
        i += 2 + len;
    }
    Some((sps??, pps??))
}

impl Recorder {
    /// Start a file for an H.264 stream with the given avcC record and size.
    /// A name that is taken gets a number ([`Recorder::path`] says which file it
    /// became), so a recording never replaces another one.
    pub fn create(
        path: &Path,
        codec: &str,
        avcc: &[u8],
        width: u32,
        height: u32,
    ) -> Result<Self, VideoError> {
        let hevc = codec.starts_with("hvc1") || codec.starts_with("hev1");
        if !codec.starts_with("avc1") && !hevc {
            return Err(VideoError::Source(format!(
                "recording {codec} is not supported yet"
            )));
        }
        let ext = path
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("mp4")
            .to_ascii_lowercase();
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir).map_err(|e| VideoError::Source(e.to_string()))?;
        }
        // H.265 is always written as MKV: the MP4 writer can't store its parameter sets.
        if ext == "mkv" || hevc {
            let (f, path) = create_free(&path.with_extension("mkv")).map_err(io)?;
            let w = MkvWriter::create(f, hevc, avcc, width, height).map_err(io)?;
            return Ok(Self::new(Sink::Mkv(w), path));
        }
        let (sps, pps) = sps_pps_from_avcc(avcc)
            .ok_or_else(|| VideoError::Source("no SPS/PPS to record".into()))?;
        let (f, path) = create_free(path).map_err(io)?;
        let qt = ext == "mov";
        let cfg = Mp4Config {
            major_brand: str::parse(if qt { "qt  " } else { "isom" }).unwrap(),
            minor_version: 512,
            compatible_brands: vec![
                str::parse("isom").unwrap(),
                str::parse("iso2").unwrap(),
                str::parse("avc1").unwrap(),
                str::parse("mp41").unwrap(),
            ],
            timescale: 1000,
        };
        let mut w = Mp4Writer::write_start(BufWriter::new(f), &cfg).map_err(err)?;
        w.add_track(&TrackConfig {
            track_type: TrackType::Video,
            timescale: TIMESCALE,
            language: "und".into(),
            media_conf: MediaConfig::AvcConfig(AvcConfig {
                width: width as u16,
                height: height as u16,
                seq_param_set: sps,
                pic_param_set: pps,
            }),
        })
        .map_err(err)?;
        Ok(Self::new(Sink::Mp4(w), path))
    }

    fn new(w: Sink, path: PathBuf) -> Self {
        Self {
            w,
            path,
            held: VecDeque::new(),
            times: Vec::new(),
            first_us: None,
            delay_us: 0,
            step_us: DEFAULT_FRAME_US,
            last_us: None,
            start_us: None,
            offset_us: 0,
            frame_us: DEFAULT_FRAME_US,
            written: 0,
        }
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    /// Add one access unit (AVC length-prefixed). Recording starts at a keyframe.
    ///
    /// The stream's clock starts over when the stream does: a stalled stream
    /// that MavCraft starts again, or a camera that restarts, begins at 0
    /// again (or at a random RTP time). The file's time keeps running instead,
    /// the next frame one frame after the last, so the recording goes on
    /// rather than piling the rest of it up at one instant. Small steps back
    /// are B-frames and keep their times.
    pub fn push(&mut self, key: bool, ts_us: i64, data: &[u8]) -> Result<(), VideoError> {
        if self.start_us.is_none() {
            if !key {
                return Ok(());
            }
            self.start_us = Some(ts_us);
        }
        let mut ts_us = ts_us + self.offset_us;
        if let Some((last, newest)) = self.last_us {
            let step = ts_us - last;
            if !(-MAX_REORDER_US..=MAX_GAP_US).contains(&step) {
                let next = newest + self.frame_us;
                self.offset_us += next - ts_us;
                ts_us = next;
            } else if step > 0 {
                self.frame_us = step;
            }
        }
        let newest = self.last_us.map_or(ts_us, |(_, n)| n.max(ts_us));
        self.last_us = Some((ts_us, newest));
        if let Sink::Mkv(m) = &mut self.w {
            // Matroska takes the time a frame shows; the order says the rest.
            let rel_us = (ts_us - self.start_us.unwrap_or(ts_us)).max(0);
            m.push(key, rel_us / 1000, data).map_err(io)?;
            self.written += 1;
            return Ok(());
        }
        let at = self.times.partition_point(|&t| t <= ts_us);
        self.times.insert(at, ts_us);
        self.held.push_back((ts_us, key, data.to_vec()));
        if self.held.len() > 2 * MAX_REORDER {
            self.write_next(MAX_REORDER + 1)?;
        }
        Ok(())
    }

    /// Write the oldest frame held to the MP4. Frames are stored in the order
    /// they came, each with how long until the next is decoded and how much
    /// later than that it shows. A camera sends only the time a frame shows,
    /// so the frames are decoded at those same times, taken in order.
    /// Decode times are certain for the first `sure` frames held: no frame
    /// still to come shows before them.
    fn write_next(&mut self, sure: usize) -> Result<(), VideoError> {
        let Sink::Mp4(w) = &mut self.w else {
            return Ok(());
        };
        // Everything shows this much later, so no frame shows before it is
        // decoded. A camera that starts to reorder more later on (an encoder
        // picks B-frames by what it sees) adds to it from there, which holds
        // one picture a frame or two longer and keeps all of them in order.
        let early = |((pts, _, _), dts): (&Frame, &i64)| dts - pts;
        let early = self.held.iter().zip(&self.times).take(sure).map(early);
        self.delay_us = early.fold(self.delay_us, i64::max);
        let delay = self.delay_us;
        let Some((pts, is_sync, data)) = self.held.pop_front() else {
            return Ok(());
        };
        let dts = self.times.remove(0);
        // The last frame shows as long as the one before it did.
        let next = self.times.first().map_or(dts + self.step_us, |t| *t);
        self.step_us = next - dts;
        let start = *self.first_us.get_or_insert(dts);
        let ticks = |us: i64| (us - start) * TIMESCALE as i64 / 1_000_000;
        w.write_sample(
            1,
            &Mp4Sample {
                start_time: ticks(dts) as u64,
                duration: (ticks(next) - ticks(dts)).max(1) as u32,
                rendering_offset: (ticks(pts + delay) - ticks(dts)).max(0) as i32,
                is_sync,
                bytes: bytes::Bytes::from(data),
            },
        )
        .map_err(err)?;
        self.written += 1;
        Ok(())
    }

    /// Write the frames still held and the index. Returns the file and frame count.
    pub fn finish(mut self) -> Result<(PathBuf, u64), VideoError> {
        while !self.held.is_empty() {
            self.write_next(self.held.len())?;
        }
        match self.w {
            Sink::Mp4(mut w) => w.write_end().map_err(err)?,
            Sink::Mkv(m) => m.finish(self.frame_us as f64 / 1000.0).map_err(io)?,
        }
        Ok((self.path, self.written))
    }
}

/// Make a new file at `path`, or at `name-2.ext`, `name-3.ext`... when it is
/// taken: names have seconds, and two cameras can start in the same one. The
/// file system decides, so two that start at once never share a file.
fn create_free(path: &Path) -> std::io::Result<(File, PathBuf)> {
    let stem = path.file_stem().and_then(|s| s.to_str()).unwrap_or("video");
    let ext = path.extension().and_then(|s| s.to_str()).unwrap_or("mp4");
    let mut to = path.to_path_buf();
    let mut n = 2;
    loop {
        match File::create_new(&to) {
            Ok(f) => return Ok((f, to)),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                to = path.with_file_name(format!("{stem}-{n}.{ext}"));
                n += 1;
            }
            Err(e) => return Err(e),
        }
    }
}

fn io(e: std::io::Error) -> VideoError {
    VideoError::Source(e.to_string())
}

fn err(e: mp4::Error) -> VideoError {
    VideoError::Source(e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::h264::avcc_from_sps_pps;

    const SPS: [u8; 12] = [
        0x67, 0x42, 0xc0, 0x1f, 0xda, 0x01, 0x40, 0x16, 0xec, 0x04, 0x40, 0x00,
    ];
    const PPS: [u8; 4] = [0x68, 0xce, 0x3c, 0x80];

    #[test]
    fn avcc_roundtrip() {
        let avcc = avcc_from_sps_pps(&SPS, &PPS);
        assert_eq!(sps_pps_from_avcc(&avcc), Some((SPS.to_vec(), PPS.to_vec())));
    }

    /// Two H.265 cameras that start in the same second are given one name.
    #[test]
    fn a_taken_name_gets_a_number() {
        let dir = std::env::temp_dir().join(format!("mavcraft-taken-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let path = dir.join("MavCraft-2026-12-30-120000.mp4");
        let avcc = avcc_from_sps_pps(&SPS, &PPS);
        let start = |codec: &str| Recorder::create(&path, codec, &avcc, 1280, 720).unwrap();
        let name = |r: &Recorder| r.path().file_name().unwrap().to_str().unwrap().to_string();
        for (codec, ext) in [("hvc1.1.6.L93.B0", "mkv"), ("avc1.42c01f", "mp4")] {
            let mut all: Vec<Recorder> = (0..3).map(|_| start(codec)).collect();
            for (n, r) in (1u8..).zip(&mut all) {
                r.push(true, 0, &[0, 0, 0, 3, 0x65, 0x88, n]).unwrap();
            }
            let names: Vec<_> = all.iter().map(name).collect();
            let stem = "MavCraft-2026-12-30-120000";
            assert_eq!(
                names,
                ["", "-2", "-3"].map(|n| format!("{stem}{n}.{ext}")),
                "{codec}"
            );
            // Each file has its own camera's picture.
            for (n, r) in (1u8..).zip(all) {
                let (p, frames) = r.finish().unwrap();
                assert_eq!(frames, 1);
                let bytes = std::fs::read(p).unwrap();
                let frame = [0x65, 0x88, n];
                assert!(bytes.windows(3).any(|w| w == frame), "{codec} {n}");
            }
        }
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn writes_a_playable_file() {
        let dir = std::env::temp_dir().join(format!("mavcraft-rec-{}", std::process::id()));
        let path = dir.join("t.mp4");
        let avcc = avcc_from_sps_pps(&SPS, &PPS);
        let mut r = Recorder::create(&path, "avc1.42c01f", &avcc, 1280, 720).unwrap();
        // A delta before the first keyframe is skipped.
        r.push(false, 0, &[0, 0, 0, 2, 0x41, 0]).unwrap();
        for i in 0..30 {
            let nal: &[u8] = if i % 10 == 0 {
                &[0, 0, 0, 2, 0x65, 0x88]
            } else {
                &[0, 0, 0, 2, 0x41, 0x9a]
            };
            r.push(i % 10 == 0, 33_333 * (i + 1), nal).unwrap();
        }
        let (p, n) = r.finish().unwrap();
        assert_eq!(n, 30);
        // Read it back: one H.264 track with 30 samples, about one second long.
        let f = File::open(&p).unwrap();
        let size = f.metadata().unwrap().len();
        let m = mp4::Mp4Reader::read_header(std::io::BufReader::new(f), size).unwrap();
        let t = m.tracks().values().next().unwrap();
        assert_eq!(t.sample_count(), 30);
        assert_eq!(t.width(), 1280);
        assert!(
            (m.duration().as_secs_f64() - 1.0).abs() < 0.1,
            "{:?}",
            m.duration()
        );
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn writes_mkv_and_mov() {
        let dir = std::env::temp_dir().join(format!("mavcraft-rec-fmt-{}", std::process::id()));
        let avcc = avcc_from_sps_pps(&SPS, &PPS);
        for ext in ["mkv", "mov"] {
            let path = dir.join(format!("t.{ext}"));
            let mut r = Recorder::create(&path, "avc1.42c01f", &avcc, 1280, 720).unwrap();
            for i in 0..30 {
                let nal: &[u8] = if i % 10 == 0 {
                    &[0, 0, 0, 2, 0x65, 0x88]
                } else {
                    &[0, 0, 0, 2, 0x41, 0x9a]
                };
                r.push(i % 10 == 0, 33_333 * i, nal).unwrap();
            }
            let (p, n) = r.finish().unwrap();
            assert_eq!(n, 30);
            let bytes = std::fs::read(&p).unwrap();
            if ext == "mkv" {
                assert_eq!(&bytes[..4], &[0x1a, 0x45, 0xdf, 0xa3]);
                // Three GOPs, three clusters.
                let clusters = bytes
                    .windows(4)
                    .filter(|w| *w == [0x1f, 0x43, 0xb6, 0x75])
                    .count();
                assert_eq!(clusters, 3);
            } else {
                assert_eq!(&bytes[8..12], b"qt  ");
            }
        }
        let _ = std::fs::remove_dir_all(dir);
    }

    /// The .mkv's length counts the last frame at the stream's own rate
    /// (25 fps here), not at 30 fps.
    #[test]
    fn mkv_length_at_the_streams_frame_rate() {
        let dir = std::env::temp_dir().join(format!("mavcraft-rec-len-{}", std::process::id()));
        let avcc = avcc_from_sps_pps(&SPS, &PPS);
        let mut r = Recorder::create(&dir.join("t.mkv"), "avc1.42c01f", &avcc, 1280, 720).unwrap();
        for i in 0..10 {
            let nal: &[u8] = if i == 0 {
                &[0, 0, 0, 2, 0x65, 0x88]
            } else {
                &[0, 0, 0, 2, 0x41, 0x9a]
            };
            r.push(i == 0, 1_000_000 + 40_000 * i, nal).unwrap();
        }
        let (p, _) = r.finish().unwrap();
        let b = std::fs::read(&p).unwrap();
        let at = b.windows(3).position(|w| w == [0x44, 0x89, 0x88]).unwrap() + 3;
        assert_eq!(f64::from_be_bytes(b[at..at + 8].try_into().unwrap()), 400.0);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn hevc_goes_to_mkv() {
        let dir = std::env::temp_dir().join(format!("mavcraft-rec-hevc-{}", std::process::id()));
        let cfg = crate::h265::hvcc(
            &[0x40, 0x01, 0x0c],
            &crate::h265::tests_sps(),
            &[0x44, 0x01, 0xc1],
        );
        let mut r =
            Recorder::create(&dir.join("t.mp4"), "hvc1.1.6.L123.90", &cfg, 1920, 1080).unwrap();
        r.push(true, 0, &[0, 0, 0, 3, 0x26, 0x01, 0xaf]).unwrap();
        let (p, n) = r.finish().unwrap();
        assert_eq!((p.extension().unwrap().to_str().unwrap(), n), ("mkv", 1));
        let bytes = std::fs::read(&p).unwrap();
        assert!(bytes.windows(16).any(|w| w == b"V_MPEGH/ISO/HEVC"));
        let _ = std::fs::remove_dir_all(dir);
    }

    /// A camera that sends B-frames: the file is as long as the stream, and
    /// every frame shows at its own time, in an MP4 and a MOV.
    #[test]
    fn keeps_the_times_of_b_frames() {
        let dir = std::env::temp_dir().join(format!("mavcraft-rec-b-{}", std::process::id()));
        let avcc = avcc_from_sps_pps(&SPS, &PPS);
        // Shown 0 1 2 3 4 ..., sent 0 4 2 1 3 8 6 5 7 ... (25 fps).
        let mut sent = vec![0i64];
        for g in 0..25 {
            sent.extend([4, 2, 1, 3].map(|n| g * 4 + n));
        }
        for ext in ["mp4", "mov"] {
            let path = dir.join(format!("t.{ext}"));
            let mut r = Recorder::create(&path, "avc1.4d401f", &avcc, 1280, 720).unwrap();
            for n in &sent {
                let nal: &[u8] = &[0, 0, 0, 2, if *n == 0 { 0x65 } else { 0x41 }, 0x88];
                r.push(*n == 0, 7_000_000 + 40_000 * n, nal).unwrap();
            }
            let (p, n) = r.finish().unwrap();
            assert_eq!(n, 101);
            let f = File::open(&p).unwrap();
            let size = f.metadata().unwrap().len();
            let mut m = mp4::Mp4Reader::read_header(std::io::BufReader::new(f), size).unwrap();
            assert!((m.duration().as_secs_f64() - 4.04).abs() < 0.01);
            let mut shown = Vec::new();
            for i in 1..=101 {
                let s = m.read_sample(1, i).unwrap().unwrap();
                assert_eq!((s.start_time, s.duration), ((i as u64 - 1) * 3600, 3600));
                assert!(s.rendering_offset >= 0);
                shown.push(s.start_time as i64 + s.rendering_offset as i64);
            }
            // Two frames of delay: the most a frame is sent late.
            let want: Vec<i64> = sent.iter().map(|n| (n + 2) * 3600).collect();
            assert_eq!(shown, want);
        }
        let _ = std::fs::remove_dir_all(dir);
    }

    /// B-frames that only start well into the recording: from there the frames
    /// show two frames later, still in order and evenly spaced.
    #[test]
    fn b_frames_that_start_later_stay_in_order() {
        let dir = std::env::temp_dir().join(format!("mavcraft-rec-lb-{}", std::process::id()));
        let avcc = avcc_from_sps_pps(&SPS, &PPS);
        let mut sent: Vec<i64> = (0..=20).collect();
        for g in 5..15 {
            sent.extend([4, 2, 1, 3].map(|n| g * 4 + n));
        }
        let mut r = Recorder::create(&dir.join("t.mp4"), "avc1.4d401f", &avcc, 1280, 720).unwrap();
        for n in &sent {
            let nal: &[u8] = &[0, 0, 0, 2, if *n == 0 { 0x65 } else { 0x41 }, 0x88];
            r.push(*n == 0, 40_000 * n, nal).unwrap();
        }
        let (p, _) = r.finish().unwrap();
        let f = File::open(&p).unwrap();
        let size = f.metadata().unwrap().len();
        let mut m = mp4::Mp4Reader::read_header(std::io::BufReader::new(f), size).unwrap();
        let mut shown = Vec::new();
        for (i, n) in sent.iter().enumerate() {
            let s = m.read_sample(1, i as u32 + 1).unwrap().unwrap();
            shown.push((*n, s.start_time as i64 + s.rendering_offset as i64));
        }
        shown.sort_unstable();
        let steps: Vec<i64> = shown.windows(2).map(|w| w[1].1 - w[0].1).collect();
        assert_eq!(steps.iter().filter(|s| **s != 3600).count(), 1, "{steps:?}");
        assert_eq!(steps.iter().max(), Some(&(3 * 3600)));
        assert_eq!(shown.last().unwrap().1, (sent.len() as i64 - 1 + 2) * 3600);
        let _ = std::fs::remove_dir_all(dir);
    }

    /// The stream's clock starting over mid-recording (the stream stalled and
    /// was started again, or the camera restarted) must not squash the rest
    /// of the recording into one instant: the file's time keeps running.
    #[test]
    fn keeps_time_running_when_the_stream_restarts() {
        let dir = std::env::temp_dir().join(format!("mavcraft-rec-restart-{}", std::process::id()));
        let avcc = avcc_from_sps_pps(&SPS, &PPS);
        for ext in ["mp4", "mkv"] {
            let path = dir.join(format!("t.{ext}"));
            let mut r = Recorder::create(&path, "avc1.42c01f", &avcc, 1280, 720).unwrap();
            let mut times = Vec::new();
            // Two seconds, the clock starts over at 0 for two more, then a
            // sender with a random clock far ahead for two more.
            for base in [0i64, 0, 9_000_000_000] {
                for i in 0..60i64 {
                    let key = i % 30 == 0;
                    let nal: &[u8] = if key {
                        &[0, 0, 0, 2, 0x65, 0x88]
                    } else {
                        &[0, 0, 0, 2, 0x41, 0x9a]
                    };
                    r.push(key, base + 33_333 * i, nal).unwrap();
                    times.push(r.last_us.unwrap().0);
                }
            }
            assert!(times.windows(2).all(|w| w[1] - w[0] == 33_333), "{times:?}");
            let (p, n) = r.finish().unwrap();
            assert_eq!(n, 180);
            if ext == "mp4" {
                let f = File::open(&p).unwrap();
                let size = f.metadata().unwrap().len();
                let m = mp4::Mp4Reader::read_header(std::io::BufReader::new(f), size).unwrap();
                assert!(
                    (m.duration().as_secs_f64() - 6.0).abs() < 0.1,
                    "{:?}",
                    m.duration()
                );
            }
        }
        let _ = std::fs::remove_dir_all(dir);
    }

    /// B-frames come in decode order, so their times step back a little:
    /// that is no restart, and their times are kept as they are.
    #[test]
    fn b_frames_keep_their_times() {
        let dir = std::env::temp_dir().join(format!("mavcraft-rec-bframes-{}", std::process::id()));
        let avcc = avcc_from_sps_pps(&SPS, &PPS);
        let mut r = Recorder::create(&dir.join("t.mkv"), "avc1.42c01f", &avcc, 1280, 720).unwrap();
        // I0 P3 B1 B2 P6 B4 B5 ... in frames of 33 ms.
        let mut order = vec![0i64];
        for g in 0..20i64 {
            order.extend([3 * g + 3, 3 * g + 1, 3 * g + 2]);
        }
        for (i, f) in order.iter().enumerate() {
            let nal: &[u8] = if i == 0 {
                &[0, 0, 0, 2, 0x65, 0x88]
            } else {
                &[0, 0, 0, 2, 0x41, 0x9a]
            };
            r.push(i == 0, f * 33_333, nal).unwrap();
            assert_eq!(r.last_us.unwrap().0, f * 33_333);
        }
        assert_eq!(r.offset_us, 0);
        let _ = std::fs::remove_dir_all(dir);
    }
}
