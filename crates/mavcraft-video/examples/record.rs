//! Record what the UI would receive from a source, for UI decode tests:
//! `cargo run -p mavcraft-video --example record -- udp://0.0.0.0:5600 out.bin 3`
//! Output: each message as u32 LE length followed by its wire bytes.
use std::io::Write;

#[tokio::main]
async fn main() {
    let mut a = std::env::args().skip(1);
    let url = a.next().unwrap_or_else(|| "udp://0.0.0.0:5600".into());
    let out = a.next().unwrap_or_else(|| "video.bin".into());
    let secs: u64 = a.next().and_then(|s| s.parse().ok()).unwrap_or(3);
    let (tx, mut rx) = tokio::sync::mpsc::channel(256);
    let h = tokio::spawn(async move { mavcraft_video::run(&url, tx).await });
    let mut f = std::fs::File::create(&out).unwrap();
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(secs);
    let mut n = 0;
    while let Ok(Some(ev)) = tokio::time::timeout_at(deadline, rx.recv()).await {
        let b = ev.to_wire();
        f.write_all(&(b.len() as u32).to_le_bytes()).unwrap();
        f.write_all(&b).unwrap();
        n += 1;
    }
    println!("{n} messages -> {out}");
    h.abort();
}
