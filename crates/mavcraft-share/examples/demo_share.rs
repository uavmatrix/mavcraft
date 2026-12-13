//! Shares two simulated copters flying a square, for trying the viewer page.
//!
//! MAVCRAFT_SHARE_RELAY=http://127.0.0.1:8080 cargo run -p mavcraft-share --example demo_share -- 120
//!
//! DEMO_VIDEO=<file> also shares video, replayed in a loop while someone
//! watches. The file is JSON lines: first `{"codec","description","width",
//! "height"}`, then `{"key":bool,"ts":µs,"data":[bytes]}` per frame (made with
//! WebCodecs' VideoEncoder, AVC format).

use std::time::{Duration, SystemTime, UNIX_EPOCH};

use mavcraft_share::model::*;
use mavcraft_share::{relay_url, Config, Share};

fn main() {
    let secs: u64 = std::env::args()
        .nth(1)
        .and_then(|s| s.parse().ok())
        .unwrap_or(60);
    let share = Share::create(&Config {
        relay: relay_url(),
        expires_in: 4 * 3600,
        end_after_idle: 120,
        max_viewers: 25,
        client: "MavCraft/0.0.0-demo (linux)".into(),
    })
    .expect("create share");
    println!("{}", share.link());
    let video = std::env::var("DEMO_VIDEO").ok();
    if let Some(path) = video.clone() {
        let share = share.clone();
        std::thread::spawn(move || replay_video(&share, &path));
    }
    let (lat0, lon0) = (59.9105, 10.7522);
    let square = [(0.0, 0.0), (0.0012, 0.0), (0.0012, 0.0024), (0.0, 0.0024)];
    let mission = MissionFrame {
        missions: vec![SharedMission {
            id: 1,
            points: square
                .iter()
                .enumerate()
                .map(|(i, (a, b))| MissionPoint {
                    seq: i as u16 + 1,
                    lat: lat0 + a,
                    lon: lon0 + b,
                    alt: 50.0,
                })
                .collect(),
            fences: vec![Fence {
                inclusion: true,
                ring: vec![
                    [lat0 - 0.0006, lon0 - 0.0012],
                    [lat0 + 0.0018, lon0 - 0.0012],
                    [lat0 + 0.0018, lon0 + 0.0036],
                    [lat0 - 0.0006, lon0 + 0.0036],
                ],
            }],
        }],
    };
    let mut tracks: Vec<Vec<[f64; 2]>> = vec![vec![], vec![]];
    let start = std::time::Instant::now();
    let mut n = 0u64;
    while start.elapsed().as_secs() < secs && !share.is_ended() {
        let t = start.elapsed().as_secs_f64();
        let mut vehicles = vec![];
        for (i, (name, color, phase)) in
            [("Copter 1", "#ff7a1f", 0.0), ("Copter 2", "#4f8dff", 1.7)]
                .into_iter()
                .enumerate()
        {
            let a = t / 25.0 + phase;
            let (lat, lon) = (
                lat0 + 0.0006 + 0.0006 * a.sin(),
                lon0 + 0.0012 + 0.0012 * a.cos(),
            );
            tracks[i].push([lat, lon]);
            if tracks[i].len() > 300 {
                tracks[i].remove(0);
            }
            vehicles.push(SharedVehicle {
                id: i as u16 + 1,
                name: name.into(),
                kind: "copter".into(),
                frame: if i == 0 { "quad" } else { "hexa" }.into(),
                color: color.into(),
                lat: Some(lat),
                lon: Some(lon),
                heading: Some(((a.to_degrees() + 180.0).rem_euclid(360.0)) as f32),
                alt: Some(50.0 - 5.0 * i as f32),
                roll: Some((t * 0.7).sin() as f32 * 15.0),
                pitch: Some((t * 0.5).cos() as f32 * 5.0),
                speed: Some(10.0 - 0.4 * i as f32),
                climb: Some(0.0),
                mode: Some("Auto".into()),
                armed: Some(true),
                battery: Some(47 + 20 * i as u8),
                gps: Some("rtk".into()),
                link: Some("ok".into()),
                wp: Some(3 - i as u16),
                wp_dist: Some(114.0 - 38.0 * i as f32),
                // DEMO_HOME=1: home right under the vehicle (checks drawing order).
                home: std::env::var("DEMO_HOME").ok().map(|_| [lat, lon]),
                sats: Some(18 + i as u8),
                volts: Some(15.6 - 0.3 * i as f32),
                home_dist: None,
                flight_s: Some(t as u32 + 60),
            });
        }
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_millis() as u64;
        share
            .send_state(&StateFrame {
                t: now,
                title: "Survey at the harbour".into(),
                vehicles,
                video: video.is_some(),
                map: std::env::var("DEMO_MAP").ok(),
            })
            .ok();
        if n % 20 == 0 {
            share.send_mission(&mission).ok();
            share
                .send_track(&TrackFrame {
                    tracks: tracks
                        .iter()
                        .enumerate()
                        .map(|(i, p)| SharedTrack {
                            id: i as u16 + 1,
                            points: p.clone(),
                        })
                        .collect(),
                })
                .ok();
            eprintln!("status: {:?}", share.status());
        }
        n += 1;
        std::thread::sleep(Duration::from_millis(500));
    }
    if !share.is_ended() {
        share.stop().ok();
    }
}

#[derive(serde::Deserialize)]
struct DemoFrame {
    key: bool,
    ts: i64,
    data: Vec<u8>,
}

fn replay_video(share: &Share, path: &str) {
    let text = std::fs::read_to_string(path).expect("read DEMO_VIDEO");
    let mut lines = text.lines();
    let config = lines.next().expect("config line").to_string();
    let frames: Vec<DemoFrame> = lines.filter_map(|l| serde_json::from_str(l).ok()).collect();
    let span = frames.last().map(|f| f.ts + 50_000).unwrap_or(1);
    let mut lap = 0i64;
    while !share.is_ended() {
        if !share.watched() {
            std::thread::sleep(Duration::from_millis(200));
            continue;
        }
        share.send_video_config(config.as_bytes()).ok();
        for f in &frames {
            if share.is_ended() {
                return;
            }
            share.send_video(f.key, f.ts + lap * span, &f.data).ok();
            std::thread::sleep(Duration::from_millis(50));
        }
        lap += 1;
    }
}
