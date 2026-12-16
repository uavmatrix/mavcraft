//! A fake SBS-1 (BaseStation) server for testing ADS-B traffic with many
//! aircraft, like dump1090's port 30003.
//!
//! ```sh
//! cargo run -p mavcraft-sim --example sbs_feed -- [aircraft=300] [port=30003] [lat=59.9118] [lon=10.7509]
//! ```
//!
//! Then turn on "Connect to ADS-B SBS server" (127.0.0.1, 30003) in the Map
//! drawer. Each aircraft reports position and velocity once a second and its
//! callsign every ten seconds. Clients can come and go.

use std::io::Write;
use std::net::{TcpListener, TcpStream};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

struct Ac {
    icao: u32,
    callsign: String,
    lat: f64,
    lon: f64,
    alt_ft: f32,
    kt: f32,
    track: f32,
    vs_fpm: f32,
}

fn main() {
    let a: Vec<String> = std::env::args().skip(1).collect();
    let n: usize = a.first().and_then(|v| v.parse().ok()).unwrap_or(300);
    let port: u16 = a.get(1).and_then(|v| v.parse().ok()).unwrap_or(30003);
    let lat0: f64 = a.get(2).and_then(|v| v.parse().ok()).unwrap_or(59.9118);
    let lon0: f64 = a.get(3).and_then(|v| v.parse().ok()).unwrap_or(10.7509);

    // A tiny LCG: deterministic, no dependency.
    let mut seed = 0x2545_F491_4F6C_DD1Du64;
    let mut rnd = move || {
        seed = seed
            .wrapping_mul(6364136223846793005)
            .wrapping_add(1442695040888963407);
        (seed >> 33) as f64 / (1u64 << 31) as f64
    };
    let mut fleet: Vec<Ac> = (0..n)
        .map(|i| Ac {
            icao: 0x400000 + i as u32 * 7,
            callsign: format!(
                "{}{}",
                ["SAS", "NOZ", "WIF", "KLM", "DLH", "BAW", "FIN", "LN"][i % 8],
                100 + i
            ),
            // Spread over about 150 km around the centre.
            lat: lat0 + (rnd() - 0.5) * 1.4,
            lon: lon0 + (rnd() - 0.5) * 2.8,
            alt_ft: (500.0 + rnd() * 39_000.0) as f32,
            kt: (90.0 + rnd() * 400.0) as f32,
            track: (rnd() * 360.0) as f32,
            vs_fpm: ((rnd() - 0.5) * 3000.0) as f32,
        })
        .collect();

    let clients: Arc<Mutex<Vec<TcpStream>>> = Default::default();
    let l = TcpListener::bind(("0.0.0.0", port)).expect("bind");
    println!("SBS feed: {n} aircraft on tcp port {port}");
    {
        let clients = clients.clone();
        thread::spawn(move || {
            for s in l.incoming().flatten() {
                println!("client {:?}", s.peer_addr());
                let _ = s.set_nodelay(true);
                clients.lock().unwrap().push(s);
            }
        });
    }
    let start = Instant::now();
    let mut sec = 0u64;
    loop {
        thread::sleep(Duration::from_secs(1));
        sec += 1;
        let now = chrono_like(start.elapsed().as_secs());
        let mut out = String::with_capacity(n * 200);
        for ac in &mut fleet {
            // Move one second along the track; turn gently; stay in the area.
            let m = ac.kt as f64 * 0.514444;
            let (s, c) = (ac.track as f64).to_radians().sin_cos();
            ac.lat += m * c / 111_320.0;
            ac.lon += m * s / (111_320.0 * ac.lat.to_radians().cos());
            ac.alt_ft = (ac.alt_ft + ac.vs_fpm / 60.0).clamp(300.0, 41_000.0);
            if ac.alt_ft <= 300.0 || ac.alt_ft >= 41_000.0 {
                ac.vs_fpm = -ac.vs_fpm;
            }
            if (ac.lat - lat0).abs() > 0.8 || (ac.lon - lon0).abs() > 1.6 {
                ac.track = (ac.track + 180.0) % 360.0;
            }
            let id = format!("{:06X}", ac.icao);
            if sec % 10 == (ac.icao as u64 % 10) {
                out += &format!(
                    "MSG,1,1,1,{id},1,{now},{now},{},,,,,,,,,,,0\r\n",
                    ac.callsign
                );
            }
            out += &format!(
                "MSG,3,1,1,{id},1,{now},{now},,{:.0},,,{:.5},{:.5},,,0,0,0,0\r\n",
                ac.alt_ft, ac.lat, ac.lon
            );
            out += &format!(
                "MSG,4,1,1,{id},1,{now},{now},,,{:.0},{:.1},,,{:.0},,,,,0\r\n",
                ac.kt, ac.track, ac.vs_fpm
            );
        }
        clients
            .lock()
            .unwrap()
            .retain_mut(|c| c.write_all(out.as_bytes()).is_ok());
    }
}

/// `2026/12/04,19:00:00.000`-shaped date and time (the values don't matter to readers).
fn chrono_like(secs: u64) -> String {
    format!(
        "2026/01/01,{:02}:{:02}:{:02}.000",
        (secs / 3600) % 24,
        (secs / 60) % 60,
        secs % 60
    )
}
