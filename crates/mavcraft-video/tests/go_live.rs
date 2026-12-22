//! Go live end to end: a test clip published to ffmpeg, which takes it as an
//! RTMP server and as an SRT receiver and writes what it got to a file. Every
//! frame must arrive, in order, and decode without errors: also with B-frames,
//! and over a network that loses one packet in twenty. The camera's sound must
//! arrive at the right moment of the picture.
//!
//! Runs only when `MAVCRAFT_FFMPEG` is set, as `ffmpeg_sources.rs`.

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use mavcraft_video::live::{Live, LiveOptions, LiveState, LiveStatus, SoundState};
use mavcraft_video::out::Track;
use mavcraft_video::ts::TsDemuxer;
use mavcraft_video::VideoEvent;
use tokio::net::UdpSocket;

const FRAMES: usize = 200;

fn enabled() -> bool {
    let on = std::env::var("MAVCRAFT_FFMPEG").is_ok();
    if !on {
        eprintln!("MAVCRAFT_FFMPEG not set: skipping");
    }
    on
}

fn file(name: &str) -> PathBuf {
    Path::new(env!("CARGO_TARGET_TMPDIR")).join(name)
}

/// ffmpeg's moving test pattern, eight seconds at 25 fps, as the events a
/// camera gives.
fn clip(name: &str, codec: &[&str]) -> Vec<VideoEvent> {
    let path = file(name);
    let ok = Command::new("ffmpeg")
        .args(["-hide_banner", "-loglevel", "error", "-y"])
        .args(["-f", "lavfi", "-i", "testsrc2=size=640x480:rate=25"])
        .args(["-frames:v", &FRAMES.to_string(), "-pix_fmt", "yuv420p"])
        .args(codec)
        .args(["-g", "25", "-f", "mpegts"])
        .arg(&path)
        .status()
        .expect("start ffmpeg")
        .success();
    assert!(ok, "ffmpeg can't encode {codec:?}");
    let mut d = TsDemuxer::new();
    let bytes = std::fs::read(&path).unwrap();
    bytes.chunks(1316).flat_map(|c| d.push(c)).collect()
}

/// When the tone in [`with_sound`] begins.
const TONE_MS: i64 = 3_000;

/// Add sound in this codec to the clip: quiet, and a tone from [`TONE_MS`] on.
/// A frame of it comes when its last sample has been heard.
fn with_sound(ev: Vec<VideoEvent>, codec: &str) -> Vec<VideoEvent> {
    let start = ev
        .iter()
        .find_map(|e| match e {
            VideoEvent::Frame { timestamp_us, .. } => Some(*timestamp_us),
            _ => None,
        })
        .unwrap();
    let mut sound = vec![VideoEvent::AudioConfig {
        codec: codec.into(),
        sample_rate: if codec == "alaw" { 8_000 } else { 48_000 },
        channels: if codec == "alaw" { 1 } else { 2 },
        description: if codec == "alaw" {
            vec![]
        } else {
            vec![0x11, 0x90]
        },
    }];
    if codec == "alaw" {
        // 20 ms packets; a square wave of 1 kHz.
        for i in 1..=400i64 {
            let on = i * 20 > TONE_MS;
            let data = (0..160).map(|k| match (on, k / 4 % 2) {
                (true, 0) => 0xa5,
                (true, _) => 0x25,
                _ => 0xd5,
            });
            sound.push(VideoEvent::Audio {
                timestamp_us: start + i * 20_000,
                data: data.collect(),
            });
        }
    } else {
        let tone = format!("sine=1000:sample_rate=48000,volume=0:enable='lt(t,{})'", {
            TONE_MS as f64 / 1000.0
        });
        let o = Command::new("ffmpeg")
            .args(["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i"])
            .arg(tone)
            .args(["-t", "8", "-ac", "2", "-c:a", "aac", "-f", "adts", "-"])
            .output()
            .expect("start ffmpeg");
        let (mut d, mut n) = (&o.stdout[..], 0);
        while d.len() > 7 {
            let len = (d[3] as usize & 3) << 11 | (d[4] as usize) << 3 | (d[5] as usize) >> 5;
            // ffmpeg's encoder begins with a frame of its own.
            sound.push(VideoEvent::Audio {
                timestamp_us: start + n * 1_024_000 / 48,
                data: d[7..len].to_vec(),
            });
            d = &d[len..];
            n += 1;
        }
        assert!(n > 300, "{}", String::from_utf8_lossy(&o.stderr));
    }
    // Pictures stay in the order they are sent in, which with B-frames is not
    // the order of their times.
    let (mut out, mut sound) = (Vec::new(), sound.into_iter().peekable());
    let mut now = i64::MIN;
    for e in ev {
        if let VideoEvent::Frame { timestamp_us, .. } = &e {
            now = now.max(*timestamp_us);
        }
        while let Some(a) = sound.next_if(|a| match a {
            VideoEvent::Audio { timestamp_us, .. } => *timestamp_us <= now,
            _ => true,
        }) {
            out.push(a);
        }
        out.push(e);
    }
    out
}

/// Send the clip as it would arrive from a camera. Returns the status at the
/// end of it and the frames that went in.
async fn publish(opts: LiveOptions, events: &[VideoEvent]) -> (LiveStatus, usize) {
    let live = Live::start(&opts).expect("options");
    let t0 = Instant::now();
    let (mut first, mut n) = (None, 0);
    for e in events {
        match e {
            VideoEvent::Config {
                codec,
                description,
                width,
                height,
            } => live.track(&Track::new(codec, description, *width, *height).expect("track")),
            VideoEvent::Frame {
                key,
                timestamp_us,
                data,
            } => {
                let ts = timestamp_us - *first.get_or_insert(*timestamp_us);
                // B-frames are due before the one sent ahead of them.
                let due = Duration::from_micros(ts.max(0) as u64);
                tokio::time::sleep(due.saturating_sub(t0.elapsed())).await;
                live.frame(*key, *timestamp_us, data);
                n += 1;
            }
            VideoEvent::AudioConfig { .. } => live.sound(e),
            VideoEvent::Audio { timestamp_us, .. } => {
                let ts = timestamp_us - first.unwrap_or(*timestamp_us);
                let due = Duration::from_micros(ts.max(0) as u64);
                tokio::time::sleep(due.saturating_sub(t0.elapsed())).await;
                live.sound(e);
            }
            _ => {}
        }
    }
    // The last frames can still be on their way.
    tokio::time::sleep(Duration::from_secs(1)).await;
    let s = live.status();
    live.stop();
    tokio::time::sleep(Duration::from_millis(500)).await;
    (s, n)
}

/// ffmpeg waiting for a stream at `input`, which it copies to `out`.
async fn receiver(input: &[&str], out: &Path) -> tokio::task::JoinHandle<()> {
    let mut c = Command::new("ffmpeg")
        .args(["-hide_banner", "-loglevel", "error", "-y"])
        .args(input)
        .args(["-map", "0", "-c", "copy", "-f", "matroska"])
        .arg(out)
        .stdin(Stdio::null())
        .spawn()
        .expect("start ffmpeg");
    tokio::time::sleep(Duration::from_secs(1)).await;
    tokio::task::spawn_blocking(move || {
        let t0 = Instant::now();
        while c.try_wait().unwrap().is_none() {
            if t0.elapsed() > Duration::from_secs(30) {
                let _ = c.kill();
                panic!("the receiver didn't see the end of the stream");
            }
            std::thread::sleep(Duration::from_millis(100));
        }
    })
}

/// Where the tone begins in `path`, and where it should: the pictures are found
/// again in the `clip` they come from. In ms.
fn tone(path: &Path, clip: &Path) -> (i64, i64) {
    let run = |path: &Path, args: &[&str]| {
        let o = Command::new("ffmpeg")
            .args(["-hide_banner", "-loglevel", "warning", "-i"])
            .arg(path)
            .args(args)
            .output()
            .expect("start ffmpeg");
        let said = String::from_utf8_lossy(&o.stderr);
        assert!(said.trim().is_empty(), "{said}");
        o.stdout
    };
    let pictures = |path: &Path| -> Vec<(i64, String)> {
        let hashes = [
            "-map",
            "0:v",
            "-enc_time_base",
            "1:1000",
            "-f",
            "framemd5",
            "-",
        ];
        String::from_utf8_lossy(&run(path, &hashes))
            .lines()
            .filter(|l| !l.starts_with('#'))
            .map(|l| l.split(',').map(str::trim).collect::<Vec<_>>())
            .map(|l| (l[2].parse().unwrap(), l[5].to_owned()))
            .collect()
    };
    let (ms, last) = pictures(path).pop().unwrap();
    let i = pictures(clip).iter().position(|p| p.1 == last);
    let want = ms - (i.expect("a picture of the clip") as i64 * 40 - TONE_MS);
    let filter = "aresample=async=1:first_pts=0";
    let a = run(
        path,
        &[
            "-map", "0:a", "-af", filter, "-ac", "1", "-ar", "8000", "-f", "u8", "-",
        ],
    );
    let loud = |b: &[u8]| b.iter().filter(|v| v.abs_diff(128) > 4).count() > 20;
    let first = a.chunks(80).position(loud).expect("no sound") as i64 * 10;
    // From there on it is never quiet for long.
    let end = (a.len() / 80).min(first as usize / 10 + 400);
    let quiet = a.chunks(80).take(end).skip(first as usize / 10 + 1);
    assert_eq!(quiet.filter(|b| !loud(b)).count(), 0, "gaps in the sound");
    (first, want)
}

fn check_sound(s: &LiveStatus, path: &Path, clip: &str) {
    assert_eq!(s.sound, SoundState::On);
    let (tone, want) = tone(path, &file(clip));
    println!("sound {} ms after its picture", tone - want);
    assert!((tone - want).abs() < 100, "{tone} ms, not {want} ms");
}

/// How many frames `path` decodes to. Anything ffmpeg complains about, or a
/// frame missing between two others, fails.
fn decoded(path: &Path) -> usize {
    let o = Command::new("ffmpeg")
        .args(["-hide_banner", "-loglevel", "warning", "-i"])
        .arg(path)
        .args(["-map", "0:v", "-enc_time_base", "1:1000"])
        .args(["-f", "framemd5", "-"])
        .output()
        .expect("start ffmpeg");
    let said = String::from_utf8_lossy(&o.stderr);
    assert!(said.trim().is_empty(), "{said}");
    // Lines are: stream, dts, pts, duration, size, hash.
    let ms: Vec<i64> = String::from_utf8_lossy(&o.stdout)
        .lines()
        .filter(|l| !l.starts_with('#'))
        .map(|l| l.split(',').nth(2).unwrap().trim().parse().unwrap())
        .collect();
    // Stopping cuts the end off, where B-frames can be missing.
    for w in ms[..ms.len().saturating_sub(4)].windows(2) {
        assert!((35..=45).contains(&(w[1] - w[0])), "a gap at {w:?} ms");
    }
    ms.len()
}

/// Everything arrived except up to `late` frames: those from before the
/// connection was there, and the last few, which still waited for their sound.
fn check(s: &LiveStatus, fed: usize, path: &Path, late: usize) {
    assert_eq!(s.state, LiveState::Live, "{s:?}");
    assert_eq!((s.dropped, s.reconnects), (0, 0), "{s:?}");
    assert_eq!(fed, FRAMES);
    let got = decoded(path);
    println!("{got} of {fed} frames, {s:?}");
    assert!(got + late >= FRAMES, "{got} frames");
}

#[tokio::test(flavor = "multi_thread")]
async fn rtmp_with_b_frames() {
    if !enabled() {
        return;
    }
    let ev = clip("live-b.ts", &["-c:v", "libx264", "-bf", "2"]);
    let ev = with_sound(ev, "mp4a.40.2");
    let out = file("live-rtmp.mkv");
    let r = receiver(
        &["-listen", "1", "-i", "rtmp://127.0.0.1:19350/live/key"],
        &out,
    )
    .await;
    let opts = LiveOptions {
        url: "rtmp://127.0.0.1:19350/live".into(),
        key: "key".into(),
        ..Default::default()
    };
    let (s, n) = publish(opts, &ev).await;
    r.await.unwrap();
    check(&s, n, &out, 12);
    check_sound(&s, &out, "live-b.ts");
}

/// Passes UDP between a sender and `to`, losing every 20th packet each way.
async fn lossy(listen: &str, to: &str) {
    let (a, b) = (
        UdpSocket::bind(listen).await.unwrap(),
        UdpSocket::bind("127.0.0.1:0").await.unwrap(),
    );
    b.connect(to).await.unwrap();
    let (mut x, mut y) = ([0u8; 2048], [0u8; 2048]);
    let (mut from, mut n, mut m) = (None, 0u32, 0u32);
    loop {
        tokio::select! {
            Ok((len, who)) = a.recv_from(&mut x) => {
                from = Some(who);
                n += 1;
                if n % 20 != 0 {
                    let _ = b.send(&x[..len]).await;
                }
            }
            Ok(len) = b.recv(&mut y) => {
                m += 1;
                if let Some(who) = from.filter(|_| m % 20 != 0) {
                    let _ = a.send_to(&y[..len], who).await;
                }
            }
        }
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn encrypted_srt_h265_over_a_lossy_network() {
    if !enabled() {
        return;
    }
    let ev = clip(
        "live-265.ts",
        &["-c:v", "libx265", "-x265-params", "log-level=error"],
    );
    let ev = with_sound(ev, "alaw");
    let out = file("live-srt.mkv");
    let r = receiver(
        &[
            "-i",
            "srt://127.0.0.1:19360?mode=listener&passphrase=correcthorse",
        ],
        &out,
    )
    .await;
    let relay = tokio::spawn(lossy("127.0.0.1:19361", "127.0.0.1:19360"));
    let opts = LiveOptions {
        url: "srt://127.0.0.1:19361".into(),
        passphrase: "correcthorse".into(),
        latency_ms: 300,
        ..Default::default()
    };
    let (s, n) = publish(opts, &ev).await;
    r.await.unwrap();
    relay.abort();
    assert!(s.resent.unwrap_or(0) > 5, "nothing was lost: {s:?}");
    // SRT starts at the first keyframe after the call.
    check(&s, n, &out, 37);
    check_sound(&s, &out, "live-265.ts");
}
