//! Extra simulated vehicles for trying the Pair window against a running
//! simulated fleet (`mavcraft --demo-fleet 5`, ports 14600-14604).
//!
//! `cargo run -p mavcraft-sim --example pair_demo -- <port> <sysid> [<port> <sysid> ...]`
//! e.g. `-- 14600 9 14601 3` adds a new vehicle 9, and a vehicle 3 that clashes.
use mavcraft_sim::{fleet_home, Sim, SimOptions};

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let mut sims = Vec::new();
    for (i, pair) in args.chunks(2).enumerate() {
        let port: u16 = pair[0].parse().expect("port");
        let sysid: u8 = pair.get(1).and_then(|s| s.parse().ok()).expect("sysid");
        let opts = SimOptions {
            sysid,
            home: fleet_home(10 + i),
            px4: false,
            ..Default::default()
        };
        sims.push(Sim::start_with(&format!("udpout:127.0.0.1:{port}"), opts).expect("sim"));
        println!("vehicle {sysid} sending to udp {port}");
    }
    loop {
        std::thread::sleep(std::time::Duration::from_secs(60));
    }
}
