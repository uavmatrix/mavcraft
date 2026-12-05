//! Refresh the ArduPilot parameter docs bundled with the app:
//! `cargo run -p mavcraft-core --example param_docs_bundle`
//! Change the releases in `param_docs::BUNDLED` first when a new stable one ships.

use std::io::Write;

use mavcraft_core::param_docs::{convert, fetch_online, Fetched, BUNDLED};

fn main() {
    let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src/param_docs");
    for (key, _) in BUNDLED {
        let Fetched::Ok(raw) = fetch_online(key) else {
            panic!("could not download {key}");
        };
        let params = convert(&raw).expect("convert");
        let mut gz = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::best());
        gz.write_all(params.as_bytes()).unwrap();
        let bytes = gz.finish().unwrap();
        std::fs::write(dir.join(format!("{key}.json.gz")), &bytes).unwrap();
        println!(
            "{key}: {} kB raw, {} kB bundled",
            params.len() / 1024,
            bytes.len() / 1024
        );
    }
}
