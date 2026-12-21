//! Publish an MPEG-TS file in a loop with the Go live sender, to try a
//! server or leave it running:
//!
//! `cargo run -p mavcraft-video --example live -- clip.ts rtmps://host/app SECONDS`
//!
//! `LIVE_KEY`, `LIVE_STREAM_ID`, `LIVE_PASSPHRASE` and `LIVE_LATENCY_MS` set
//! the rest, `LIVE_ROOT` trusts one more certificate (DER file). `LIVE_STEP_MS`
//! puts frames that far apart in time while still sending 25 a second, to
//! reach the timestamps of a stream many hours long in minutes.

use std::time::{Duration, Instant};

use mavcraft_video::live::{Live, LiveOptions, LiveState};
use mavcraft_video::out::Track;
use mavcraft_video::ts::TsDemuxer;
use mavcraft_video::VideoEvent;

#[tokio::main]
async fn main() {
    let a: Vec<String> = std::env::args().collect();
    let env = |k: &str| std::env::var(k).unwrap_or_default();
    let secs: f64 = a.get(3).and_then(|s| s.parse().ok()).unwrap_or(10.0);
    let clip = std::fs::read(&a[1]).expect("clip");
    let mut events = Vec::new();
    let mut d = TsDemuxer::new();
    for c in clip.chunks(1316) {
        events.extend(d.push(c));
    }
    let opts = LiveOptions {
        url: a[2].clone(),
        key: env("LIVE_KEY"),
        stream_id: env("LIVE_STREAM_ID"),
        passphrase: env("LIVE_PASSPHRASE"),
        latency_ms: env("LIVE_LATENCY_MS").parse().unwrap_or(0),
        extra_roots: std::fs::read(env("LIVE_ROOT")).into_iter().collect(),
    };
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
