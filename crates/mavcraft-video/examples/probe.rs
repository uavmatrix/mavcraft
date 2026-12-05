//! Print what a video source delivers: `cargo run -p mavcraft-video --example probe -- udp://:5600`
#[tokio::main]
async fn main() {
    let url = std::env::args()
        .nth(1)
        .unwrap_or_else(|| "udp://0.0.0.0:5600".into());
    let (tx, mut rx) = tokio::sync::mpsc::channel(64);
    let h = tokio::spawn(async move { mavcraft_video::run(&url, tx).await });
    let mut frames = 0;
    let mut keys = 0;
    let mut bytes = 0;
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(5);
    while let Ok(Some(ev)) = tokio::time::timeout_at(deadline, rx.recv()).await {
        match ev {
            mavcraft_video::VideoEvent::Frame { key, data, .. } => {
                frames += 1;
                keys += key as u32;
                bytes += data.len();
            }
            other => println!("{other:?}"),
        }
    }
    println!("frames={frames} keyframes={keys} bytes={bytes}");
    h.abort();
}
