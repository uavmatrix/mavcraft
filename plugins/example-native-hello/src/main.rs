//! Example full-access plugin program. MavCraft starts it with the plugin
//! and talks to it over stdin/stdout (newline-delimited JSON-RPC 2.0, see
//! `mavcraft_plugins::native_api`). Anything written to stderr shows in the
//! plugin's log on its page.
//!
//! It says hello, subscribes to each drone's height and shows a pop-up when
//! one climbs past 10 m (again after it has come below 9 m).

use std::collections::HashMap;

use mavcraft_plugins::native_api::{event, method, Client, TelemetryFrame};
use serde_json::json;

const UP: f64 = 10.0;
const RESET: f64 = 9.0;

fn main() {
    let (client, events) = Client::stdio();
    let hello = match client.hello() {
        Ok(h) => h,
        Err(e) => {
            eprintln!("no host: {e}");
            std::process::exit(1);
        }
    };
    eprintln!(
        "hello from {} {} (host API {}, app {})",
        hello.plugin.id, hello.plugin.version, hello.api, hello.app_version
    );
    if let Err(e) = client.call(method::TELEMETRY_SUBSCRIBE, json!({ "fields": ["alt_rel"] })) {
        eprintln!("can't follow telemetry: {e}");
        std::process::exit(1);
    }
    let mut above: HashMap<u8, bool> = HashMap::new();
    for ev in events {
        match ev.method.as_str() {
            event::TELEMETRY => {
                let Ok(frame) = serde_json::from_value::<TelemetryFrame>(ev.params) else {
                    continue;
                };
                for v in frame.vehicles {
                    let Some(alt) = v.values.get("alt_rel").and_then(|x| x.as_f64()) else {
                        continue;
                    };
                    let was = above.get(&v.sysid).copied().unwrap_or(false);
                    if !was && alt > UP {
                        above.insert(v.sysid, true);
                        eprintln!("drone {} passed {UP} m ({alt:.1} m)", v.sysid);
                        let text = format!("Drone {} is above {UP} m ({alt:.1} m)", v.sysid);
                        if let Err(e) = client.notify("info", &text) {
                            eprintln!("pop-up refused: {e}");
                        }
                    } else if was && alt < RESET {
                        above.insert(v.sysid, false);
                    }
                }
            }
            event::SHUTDOWN => break,
            _ => {}
        }
    }
    eprintln!("bye");
}
