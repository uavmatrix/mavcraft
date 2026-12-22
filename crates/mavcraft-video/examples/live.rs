//! Publish an MPEG-TS file in a loop with the Go live sender, to try a
//! server or leave it running:
//!
//! `cargo run -p mavcraft-video --example live -- clip.ts rtmps://host/app SECONDS`
//!
//! Instead of a file it takes a camera's address (`udp://`, `rtsp://`), and
//! then sends its sound too. `LIVE_FLAP=1` turns that off and on every 10 s.
//!
//! `LIVE_KEY`, `LIVE_STREAM_ID`, `LIVE_PASSPHRASE` and `LIVE_LATENCY_MS` set
//! the rest, `LIVE_ROOT` trusts one more certificate (DER file). `LIVE_STEP_MS`
//! puts frames that far apart in time while still sending 25 a second, to
//! reach the timestamps of a stream many hours long in minutes.

use std::time::{Duration, Instant};

use mavcraft_video::live::{Live, LiveOptions, LiveState};
use mavcraft_video::out::Track;
use mavcraft_video::ts::TsDemuxer;
use mavcraft_video::{run_audio, VideoEvent};
use tokio::sync::{mpsc, watch};

fn env(k: &str) -> String {
    std::env::var(k).unwrap_or_default()
}

fn options(url: &str) -> LiveOptions {
    LiveOptions {
        url: url.into(),
        key: env("LIVE_KEY"),
        stream_id: env("LIVE_STREAM_ID"),
        passphrase: env("LIVE_PASSPHRASE"),
        latency_ms: env("LIVE_LATENCY_MS").parse().unwrap_or(0),
        encoded: false,
        extra_roots: std::fs::read(env("LIVE_ROOT")).into_iter().collect(),
    }
}

async fn camera(from: &str, to: &str, secs: f64) {
    let live = match Live::start(&options(to)) {
        Ok(l) => l,
        Err(e) => return println!("refused: {e}"),
    };
    let (tx, mut rx) = mpsc::channel(8);
    let (sound, wanted) = watch::channel(true);
    let url = from.to_string();
    let camera = tokio::spawn(async move {
        loop {
            let r = run_audio(&url, tx.clone(), watch::channel(None).1, wanted.clone()).await;
            println!("camera: {r:?}");
            tokio::time::sleep(Duration::from_secs(1)).await;
        }
    });
    let flap = !env("LIVE_FLAP").is_empty();
    let t0 = Instant::now();
    let mut said = String::new();
    let mut next_say = 0.0;
    let mut slowest = Duration::ZERO;
    loop {
        let el = t0.elapsed().as_secs_f64();
        if flap {
            let on = el as u64 / 10 % 2 == 0;
            sound.send_if_modified(|v| std::mem::replace(v, on) != on);
        }
        match tokio::time::timeout(Duration::from_millis(500), rx.recv()).await {
            Ok(Some(VideoEvent::Config {
                codec,
                description,
                width,
                height,
            })) => {
                if let Some(t) = Track::new(&codec, &description, width, height) {
                    live.track(&t);
                }
            }
            Ok(Some(VideoEvent::Frame {
                key,
                timestamp_us,
                data,
            })) => {
                let q = Instant::now();
                live.frame(key, timestamp_us, &data);
                slowest = slowest.max(q.elapsed());
            }
            Ok(Some(e)) => live.sound(&e),
            _ => {}
        }
        let s = live.status();
        let now = format!(
            "{:?} {:?} sound={:?} slow={}",
            s.state, s.error, s.sound, s.slow
        );
        if now != said || el >= next_say {
            println!(
                "{el:7.1}s {now} sent={} dropped={} reconnects={}",
                s.sent, s.dropped, s.reconnects
            );
            said = now;
            next_say = el + (secs / 10.0).max(5.0);
        }
        if el > secs || s.state == LiveState::Failed {
            break;
        }
    }
    camera.abort();
    live.stop();
    tokio::time::sleep(Duration::from_millis(500)).await;
    println!("slowest hand-over {slowest:?}");
}

#[tokio::main]
async fn main() {
    let a: Vec<String> = std::env::args().collect();
    let secs: f64 = a.get(3).and_then(|s| s.parse().ok()).unwrap_or(10.0);
    if a[1].contains("://") {
        return camera(&a[1], &a[2], secs).await;
    }
    let clip = std::fs::read(&a[1]).expect("clip");
    let mut events = Vec::new();
    let mut d = TsDemuxer::new();
    for c in clip.chunks(1316) {
        events.extend(d.push(c));
    }
    let opts = options(&a[2]);
    let live = match Live::start(&opts) {
        Ok(l) => l,
        Err(e) => return println!("refused: {e}"),
    };
    let step: i64 = env("LIVE_STEP_MS").parse().unwrap_or(0);
    let t0 = Instant::now();
    let (mut offset, mut first, mut last) = (0i64, None, 0i64);
    let mut said = String::new();
    let (mut frames, mut slowest, mut next_say) = (0u64, Duration::ZERO, 0.0);
    'all: loop {
        for e in &events {
            match e {
                VideoEvent::Config {
                    codec,
                    description,
                    width,
                    height,
                } => {
                    if let Some(t) = Track::new(codec, description, *width, *height) {
                        live.track(&t);
                    }
                }
                VideoEvent::Frame {
                    key,
                    timestamp_us,
                    data,
                } => {
                    let ts = timestamp_us - *first.get_or_insert(*timestamp_us) + offset;
                    let due = Duration::from_micros(ts.max(0) as u64);
                    tokio::time::sleep(due.saturating_sub(t0.elapsed())).await;
                    let q = Instant::now();
                    let stamp = if step > 0 {
                        frames as i64 * step * 1000
                    } else {
                        ts
                    };
                    live.frame(*key, stamp, data);
                    slowest = slowest.max(q.elapsed());
                    frames += 1;
                    last = last.max(ts);
                }
                _ => {}
            }
            let el = t0.elapsed().as_secs_f64();
            let s = live.status();
            let now = format!("{:?} {:?} slow={}", s.state, s.error, s.slow);
            if now != said || el >= next_say {
                println!(
                    "{el:7.1}s {now} sent={} dropped={} reconnects={} rtt={:?} resent={:?}",
                    s.sent, s.dropped, s.reconnects, s.rtt_ms, s.resent
                );
                said = now;
                next_say = el + (secs / 10.0).max(5.0);
            }
            if el > secs || s.state == LiveState::Failed {
                break 'all;
            }
        }
        offset = last + 40_000;
    }
    live.stop();
    tokio::time::sleep(Duration::from_millis(500)).await;
    println!("fed {frames} frames, slowest hand-over {slowest:?}");
}
