//! Video sources end to end: ffmpeg's test pattern streamed the ways a
//! drone sends video (H.264 and H.265 over RTP/UDP, H.264 in MPEG-TS over
//! UDP), read by the same `mavcraft_video::run` the Fly view's video uses.
//! Each must give a decoder config with the right codec and size, a key
//! frame, and a steady frame rate with rising timestamps.
//!
//! Runs only when `MAVCRAFT_FFMPEG` is set (the All SITL workflow installs
//! ffmpeg and sets it); otherwise each test skips.

use std::process::{Child, Command, Stdio};
use std::time::Duration;

use mavcraft_video::VideoEvent;

struct Ffmpeg(Child);

impl Drop for Ffmpeg {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

/// ffmpeg's moving test pattern, 640x480 at 25 fps, encoded with `codec`
/// and sent with the output options `out`.
fn ffmpeg(codec: &[&str], out: &[&str]) -> Option<Ffmpeg> {
    if std::env::var("MAVCRAFT_FFMPEG").is_err() {
        eprintln!("MAVCRAFT_FFMPEG not set: skipping");
        return None;
    }
    let child = Command::new("ffmpeg")
        .args(["-hide_banner", "-loglevel", "error", "-re"])
        .args(["-f", "lavfi", "-i", "testsrc=size=640x480:rate=25"])
        .args(codec)
        .args(out)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("start ffmpeg");
    Some(Ffmpeg(child))
}

const H264: &[&str] = &[
    "-c:v",
    "libx264",
    "-preset",
    "ultrafast",
    "-tune",
    "zerolatency",
    "-g",
    "25",
    "-pix_fmt",
    "yuv420p",
];
const H265: &[&str] = &[
    "-c:v",
    "libx265",
    "-preset",
    "ultrafast",
    "-tune",
    "zerolatency",
    "-x265-params",
    "keyint=25:log-level=error",
    "-pix_fmt",
    "yuv420p",
];

struct Seen {
    codec: String,
    size: (u32, u32),
    frames: u64,
    keys: u64,
    increasing: bool,
}

/// Read `url` for `secs` seconds.
fn read(url: &str, secs: u64) -> Seen {
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    rt.block_on(async {
        let (tx, mut rx) = tokio::sync::mpsc::channel(256);
        let u = url.to_string();
        let src = tokio::spawn(async move { mavcraft_video::run(&u, tx).await });
        let mut s = Seen {
            codec: String::new(),
            size: (0, 0),
            frames: 0,
            keys: 0,
            increasing: true,
        };
        let mut last = i64::MIN;
        let end = tokio::time::Instant::now() + Duration::from_secs(secs);
        loop {
            let ev = match tokio::time::timeout_at(end, rx.recv()).await {
                Ok(Some(ev)) => ev,
                // The time is up: the source has been running all along.
                Err(_) => break,
                // The source stopped on its own (an error or a panic).
                Ok(None) => panic!("{url}: video source stopped early: {:?}", src.await),
            };
            match ev {
                VideoEvent::Config {
                    codec,
                    width,
                    height,
                    ..
                } => {
                    s.codec = codec;
                    s.size = (width, height);
                }
                VideoEvent::Frame {
                    key,
                    timestamp_us,
                    data,
                } => {
                    assert!(!data.is_empty());
                    if s.frames > 0 && timestamp_us <= last {
                        s.increasing = false;
                    }
                    last = timestamp_us;
                    s.frames += 1;
                    s.keys += key as u64;
                }
                VideoEvent::Status { .. }
                | VideoEvent::AudioConfig { .. }
                | VideoEvent::Audio { .. } => {}
            }
        }
        src.abort();
        s
    })
}

fn check(what: &str, s: &Seen, codec: &str, secs: u64) {
    eprintln!(
        "{what}: {} {}x{}, {} frames, {} key",
        s.codec, s.size.0, s.size.1, s.frames, s.keys
    );
    assert!(s.codec.starts_with(codec), "{what}: codec {}", s.codec);
    assert_eq!(s.size, (640, 480), "{what}: size");
    assert!(s.keys >= 1, "{what}: no key frame");
    // 25 fps; allow for start-up (first key frame) and a slow runner.
    let min = 25 * (secs - 2);
    assert!(s.frames >= min, "{what}: {} frames, want {min}+", s.frames);
    assert!(s.increasing, "{what}: timestamps go back");
}

#[test]
fn h264_over_rtp_udp() {
    let Some(_ff) = ffmpeg(H264, &["-f", "rtp", "rtp://127.0.0.1:5610"]) else {
        return;
    };
    let s = read("udp://0.0.0.0:5610", 6);
    check("H.264 RTP", &s, "avc1", 6);
}

#[test]
fn h265_over_rtp_udp() {
    let Some(_ff) = ffmpeg(H265, &["-f", "rtp", "rtp://127.0.0.1:5612"]) else {
        return;
    };
    let s = read("udp://0.0.0.0:5612", 6);
    check("H.265 RTP", &s, "hvc1", 6);
}

#[test]
fn h264_in_mpeg_ts_over_udp() {
    let Some(_ff) = ffmpeg(
        H264,
        &["-f", "mpegts", "udp://127.0.0.1:5614?pkt_size=1316"],
    ) else {
        return;
    };
    let s = read("udp://0.0.0.0:5614", 6);
    check("H.264 MPEG-TS", &s, "avc1", 6);
}

/// A camera with sound as UAVcast Pro sends it: H.264 RTP on `port` and
/// sound RTP on that port + 2. Returns the video frames, the sound's codec,
/// channels and description, and the sound frames of 5 seconds.
fn with_sound(port: u16, encode: &[&str]) -> (u64, (String, u16, Vec<u8>), u64) {
    let child = Command::new("ffmpeg")
        .args(["-hide_banner", "-loglevel", "error", "-re"])
        .args(["-f", "lavfi", "-i", "testsrc=size=640x480:rate=25"])
        .args([
            "-re",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=440:sample_rate=48000",
        ])
        .args(["-map", "0:v"])
        .args(H264)
        .args(["-f", "rtp", &format!("rtp://127.0.0.1:{port}")])
        .args(["-map", "1:a"])
        .args(encode)
        .args(["-f", "rtp", &format!("rtp://127.0.0.1:{}", port + 2)])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("start ffmpeg");
    let _ff = Ffmpeg(child);
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    rt.block_on(async {
        let (tx, mut rx) = tokio::sync::mpsc::channel(256);
        let (_on, sound) = tokio::sync::watch::channel(true);
        let pick = tokio::sync::watch::channel(None).1;
        let src = tokio::spawn(async move {
            mavcraft_video::run_audio(&format!("udp://0.0.0.0:{port}"), tx, pick, sound).await
        });
        let (mut video, mut codec, mut audio) = (0u64, (String::new(), 0, Vec::new()), 0u64);
        let end = tokio::time::Instant::now() + Duration::from_secs(5);
        while let Ok(Some(ev)) = tokio::time::timeout_at(end, rx.recv()).await {
            match ev {
                VideoEvent::Frame { .. } => video += 1,
                VideoEvent::AudioConfig {
                    codec: c,
                    channels,
                    description,
                    ..
                } => codec = (c, channels, description),
                VideoEvent::Audio { data, .. } => {
                    assert!(!data.is_empty());
                    audio += 1
                }
                _ => {}
            }
        }
        src.abort();
        (video, codec, audio)
    })
}

#[test]
fn h264_with_opus_sound_on_port_plus_two() {
    if std::env::var("MAVCRAFT_FFMPEG").is_err() {
        eprintln!("MAVCRAFT_FFMPEG not set: skipping");
        return;
    }
    let (video, (codec, ..), audio) = with_sound(5616, &["-c:a", "libopus", "-b:a", "32k"]);
    eprintln!("video {video} frames, sound {codec} {audio} frames");
    assert!(video >= 25 * 3, "{video} video frames");
    assert_eq!(codec, "opus");
    // 20 ms Opus frames: 50 a second.
    assert!(audio >= 50 * 3, "{audio} sound frames");
}

/// The same with AAC, which has no SDP to say so either.
#[test]
fn h264_with_aac_sound_on_port_plus_two() {
    if std::env::var("MAVCRAFT_FFMPEG").is_err() {
        eprintln!("MAVCRAFT_FFMPEG not set: skipping");
        return;
    }
    let aac = ["-c:a", "aac", "-ac", "2", "-ar", "48000", "-b:a", "128k"];
    let (video, (codec, channels, description), audio) = with_sound(5621, &aac);
    eprintln!("video {video} frames, sound {codec} {channels} ch {audio} frames");
    assert!(video >= 25 * 3, "{video} video frames");
    assert_eq!((codec.as_str(), channels), ("mp4a.40.2", 2));
    assert_eq!(description, [0x11, 0x90]);
    // 1024-sample frames at 48 kHz: 46.9 a second.
    assert!(audio >= 46 * 3, "{audio} sound frames");
}
