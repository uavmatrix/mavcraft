//! Print what a video URL delivers:
//! `cargo run -p mavcraft-video --example probe -- udp://0.0.0.0:5600 [secs] [out.h264]`.
//! With an output file, H.264 frames are written as Annex B, to check them
//! with `ffmpeg -i out.h264 -f null -`.
use std::io::Write;
use std::time::Duration;

#[tokio::main(flavor = "current_thread")]
async fn main() {
    let mut args = std::env::args().skip(1);
    let url = args.next().unwrap_or_else(|| "udp://0.0.0.0:5600".into());
    let secs: u64 = args.next().and_then(|s| s.parse().ok()).unwrap_or(5);
    let mut out = args
        .next()
        .map(|p| std::fs::File::create(p).expect("output file"));
    let (tx, mut rx) = tokio::sync::mpsc::channel(64);
    let src = tokio::spawn(async move { mavcraft_video::run(&url, tx).await });
    let (mut frames, mut keys, mut bytes) = (0u64, 0u64, 0u64);
    let end = tokio::time::Instant::now() + Duration::from_secs(secs);
    while let Ok(Some(ev)) = tokio::time::timeout_at(end, rx.recv()).await {
        match ev {
            mavcraft_video::VideoEvent::Frame { key, data, .. } => {
                if let Some(f) = out.as_mut() {
                    let mut d = &data[..];
                    while d.len() >= 4 {
                        let n = u32::from_be_bytes([d[0], d[1], d[2], d[3]]) as usize;
                        let nal = &d[4..(4 + n).min(d.len())];
                        let _ = f.write_all(&[0, 0, 0, 1]).and_then(|_| f.write_all(nal));
                        d = &d[(4 + n).min(d.len())..];
                    }
                }
                frames += 1;
                keys += key as u64;
                bytes += data.len() as u64;
            }
            mavcraft_video::VideoEvent::Config {
                codec,
                description,
                width,
                height,
            } => {
                println!("config {codec} {width}x{height}");
                // avcC: SPS and PPS in front of the frames.
                if let (Some(f), Some(&b5)) = (out.as_mut(), description.get(5)) {
                    let mut d = &description[6..];
                    for count in [usize::from(b5 & 0x1f), usize::MAX] {
                        let count = if count == usize::MAX {
                            let c = d.first().copied().unwrap_or(0) as usize;
                            d = d.get(1..).unwrap_or(&[]);
                            c
                        } else {
                            count
                        };
                        for _ in 0..count {
                            if d.len() < 2 {
                                break;
                            }
                            let n = u16::from_be_bytes([d[0], d[1]]) as usize;
                            let nal = d.get(2..2 + n).unwrap_or(&[]);
                            let _ = f.write_all(&[0, 0, 0, 1]).and_then(|_| f.write_all(nal));
                            d = d.get(2 + n..).unwrap_or(&[]);
                        }
                    }
                }
            }
            other => println!("{other:?}"),
        }
    }
    src.abort();
    println!("frames {frames} keyframes {keys} bytes {bytes}");
}
