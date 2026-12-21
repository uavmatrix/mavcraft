//! Natural voice: decodes a voice clip (MP3) for the UI when the webview
//! can't (some Linux webviews have no MP3 decoder). The UI plays it with
//! Web Audio; see app/src/lib/voice/player.ts.
//!
//! Also fetches clips of text no voice pack has (a drone's name, a pilot's own
//! warning) from the UAVmatrix voice service, once per text, and keeps them
//! in the app's data folder. Only when the pilot allows it; nothing waits on
//! it (the UI says the line with the system voice meanwhile).

use symphonia::core::codecs::audio::AudioDecoderOptions;
use symphonia::core::errors::Error;
use symphonia::core::formats::probe::Hint;
use symphonia::core::formats::{FormatOptions, TrackType};
use symphonia::core::io::MediaSourceStream;
use symphonia::core::meta::MetadataOptions;

/// The most a clip may be: voice clips are a few kilobytes.
const MAX_CLIP_BYTES: usize = 1 << 20;

/// Decodes MP3 bytes to mono samples and their rate.
pub fn decode_mono(bytes: Vec<u8>) -> Result<(u32, Vec<f32>), String> {
    if bytes.len() > MAX_CLIP_BYTES {
        return Err("clip too large".into());
    }
    let mss = MediaSourceStream::new(Box::new(std::io::Cursor::new(bytes)), Default::default());
    let mut hint = Hint::new();
    hint.with_extension("mp3");
    let mut format = symphonia::default::get_probe()
        .probe(
            &hint,
            mss,
            FormatOptions::default(),
            MetadataOptions::default(),
        )
        .map_err(|e| e.to_string())?;
    let track = format.default_track(TrackType::Audio).ok_or("no audio")?;
    let params = track
        .codec_params
        .as_ref()
        .and_then(|p| p.audio())
        .ok_or("no audio")?;
    let mut decoder = symphonia::default::get_codecs()
        .make_audio_decoder(params, &AudioDecoderOptions::default())
        .map_err(|e| e.to_string())?;
    let id = track.id;
    let mut rate = 0;
    let mut out = Vec::new();
    let mut frame = Vec::new();
    loop {
        let packet = match format.next_packet() {
            Ok(Some(p)) => p,
            Ok(None) => break,
            Err(Error::IoError(_)) => break,
            Err(e) => return Err(e.to_string()),
        };
        if packet.track_id != id {
            continue;
        }
        match decoder.decode(&packet) {
            Ok(buf) => {
                rate = buf.spec().rate();
                let ch = buf.spec().channels().count().max(1);
                frame.resize(buf.samples_interleaved(), 0f32);
                buf.copy_to_slice_interleaved(&mut frame);
                out.extend(frame.chunks(ch).map(|c| c.iter().sum::<f32>() / ch as f32));
            }
            Err(Error::DecodeError(_)) => (),
            Err(e) => return Err(e.to_string()),
        }
    }
    if rate == 0 {
        return Err("nothing decoded".into());
    }
    Ok((rate, out))
}

/// `[u32 rate LE][i16 samples LE...]`, read by player.ts.
pub fn pack_pcm(rate: u32, samples: &[f32]) -> Vec<u8> {
    let mut v = Vec::with_capacity(4 + samples.len() * 2);
    v.extend_from_slice(&rate.to_le_bytes());
    for s in samples {
        v.extend_from_slice(&((s.clamp(-1.0, 1.0) * 32767.0) as i16).to_le_bytes());
    }
    v
}

#[tauri::command]
pub async fn voice_decode(bytes: Vec<u8>) -> Result<tauri::ipc::Response, String> {
    tauri::async_runtime::spawn_blocking(move || {
        decode_mono(bytes).map(|(rate, s)| tauri::ipc::Response::new(pack_pcm(rate, &s)))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Where clips of text no pack has are made (uavmatrix-store app/api/voice/clip).
const ONLINE_URL: &str = "https://uavmatrix.com/api/voice/clip";
/// Longest text sent; the service refuses longer.
const MAX_ONLINE_CHARS: usize = 64;

fn online_url() -> String {
    std::env::var("MAVCRAFT_VOICE_URL").unwrap_or_else(|_| ONLINE_URL.into())
}

/// The cache file for `text` in `lang`, keyed like the service (case-insensitive).
fn online_path(dir: &std::path::Path, lang: &str, text: &str) -> std::path::PathBuf {
    use sha2::{Digest, Sha256};
    let h = Sha256::digest(format!("{lang}|{}", text.to_lowercase()).as_bytes());
    let hex: String = h.iter().take(16).map(|b| format!("{b:02x}")).collect();
    dir.join(format!("{hex}.mp3"))
}

fn valid_lang(lang: &str) -> bool {
    !lang.is_empty()
        && lang.len() <= 8
        && lang.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
}

/// Asks the service for a clip and checks it is a short, decodable MP3.
fn fetch_online(url: &str, lang: &str, text: &str) -> Result<Vec<u8>, String> {
    let agent: ureq::Agent = ureq::Agent::config_builder()
        .timeout_connect(Some(std::time::Duration::from_secs(5)))
        .timeout_global(Some(std::time::Duration::from_secs(20)))
        .http_status_as_error(false)
        .user_agent("MavCraft voice")
        .build()
        .into();
    let body = serde_json::json!({ "text": text, "lang": lang }).to_string();
    let mut r = agent
        .post(url)
        .header("Content-Type", "application/json")
        .send(body.as_bytes())
        .map_err(|e| format!("offline: {e}"))?;
    let status = r.status().as_u16();
    if status != 200 {
        return Err(format!("HTTP {status}"));
    }
    let bytes = r
        .body_mut()
        .with_config()
        .limit(MAX_CLIP_BYTES as u64)
        .read_to_vec()
        .map_err(|e| e.to_string())?;
    decode_mono(bytes.clone()).map_err(|e| format!("not audio: {e}"))?;
    Ok(bytes)
}

/// The clip of `text` in `lang`: from this computer when it was fetched
/// before, else (with `fetch`) from the voice service, then kept. None when
/// there is none here and `fetch` is false.
pub fn online_clip(
    dir: &std::path::Path,
    url: &str,
    lang: &str,
    text: &str,
    fetch: bool,
) -> Result<Option<Vec<u8>>, String> {
    let text = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if text.is_empty() || text.chars().count() > MAX_ONLINE_CHARS || !valid_lang(lang) {
        return Err("not sent".into());
    }
    let dir = dir.join(lang);
    let path = online_path(&dir, lang, &text);
    if let Ok(b) = std::fs::read(&path) {
        return Ok(Some(b));
    }
    if !fetch {
        return Ok(None);
    }
    let bytes = fetch_online(url, lang, &text)?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let tmp = path.with_extension("part");
    std::fs::write(&tmp, &bytes).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, &path).map_err(|e| e.to_string())?;
    Ok(Some(bytes))
}

#[tauri::command]
pub async fn voice_online_clip(
    app: tauri::AppHandle,
    text: String,
    lang: String,
    fetch: bool,
) -> Result<tauri::ipc::Response, String> {
    use tauri::Manager;
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("voice-online");
    let url = online_url();
    // Empty bytes: not on this computer (and not fetched).
    tauri::async_runtime::spawn_blocking(move || {
        online_clip(&dir, &url, &lang, &text, fetch)
            .map(|o| tauri::ipc::Response::new(o.unwrap_or_default()))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn packs_rate_and_samples() {
        let v = pack_pcm(24_000, &[0.0, 1.0, -1.0]);
        assert_eq!(&v[..4], &24_000u32.to_le_bytes());
        assert_eq!(i16::from_le_bytes([v[6], v[7]]), 32767);
        assert_eq!(v.len(), 10);
    }

    #[test]
    fn refuses_junk() {
        assert!(decode_mono(vec![0; 64]).is_err());
        assert!(decode_mono(vec![0; MAX_CLIP_BYTES + 1]).is_err());
    }

    fn bundled_clip() -> Option<Vec<u8>> {
        let dir = concat!(env!("CARGO_MANIFEST_DIR"), "/../public/voices/en/clips");
        let clip = std::fs::read_dir(dir).ok()?.next()?.ok()?;
        std::fs::read(clip.path()).ok()
    }

    /// A one-shot HTTP server on localhost answering `status` with `body`,
    /// after `delay`; returns its URL and the request it got.
    fn serve(
        status: u16,
        body: Vec<u8>,
        delay: std::time::Duration,
    ) -> (String, std::sync::mpsc::Receiver<String>) {
        use std::io::{Read, Write};
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/api/voice/clip", l.local_addr().unwrap());
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            if let Ok((mut s, _)) = l.accept() {
                // Headers and the JSON body may come in separate reads.
                let mut got = Vec::new();
                let mut buf = [0u8; 4096];
                while !got.ends_with(b"}") {
                    match s.read(&mut buf) {
                        Ok(0) | Err(_) => break,
                        Ok(n) => got.extend_from_slice(&buf[..n]),
                    }
                }
                let _ = tx.send(String::from_utf8_lossy(&got).into_owned());
                std::thread::sleep(delay);
                let head = format!("HTTP/1.1 {status} X\r\nContent-Type: audio/mpeg\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len());
                let _ = s.write_all(head.as_bytes());
                let _ = s.write_all(&body);
            }
        });
        (url, rx)
    }

    #[test]
    fn online_clip_is_fetched_once_then_kept() {
        let Some(clip) = bundled_clip() else { return };
        let dir = std::env::temp_dir().join(format!("mc-voice-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        // Not here and not allowed to fetch: nothing, and no request.
        assert_eq!(
            online_clip(&dir, "http://127.0.0.1:9/x", "en", "David PI5", false).unwrap(),
            None
        );
        let (url, req) = serve(200, clip.clone(), std::time::Duration::ZERO);
        let got = online_clip(&dir, &url, "en", " David   PI5 ", true)
            .unwrap()
            .unwrap();
        assert_eq!(got, clip);
        let sent = req.recv().unwrap();
        assert!(
            sent.contains(r#""text":"David PI5""#) && sent.contains(r#""lang":"en""#),
            "{sent}"
        );
        // Kept: served offline, case-insensitive, without a server.
        assert_eq!(
            online_clip(&dir, "http://127.0.0.1:9/x", "en", "david pi5", false).unwrap(),
            Some(clip)
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn online_clip_failures_keep_nothing() {
        let dir = std::env::temp_dir().join(format!("mc-voice-f-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        // Server busy, junk instead of audio, nobody listening, bad input.
        let (url, _r) = serve(503, b"{}".to_vec(), std::time::Duration::ZERO);
        assert!(online_clip(&dir, &url, "en", "Rule one", true).is_err());
        let (url, _r) = serve(200, vec![0; 64], std::time::Duration::ZERO);
        assert!(online_clip(&dir, &url, "en", "Rule one", true)
            .unwrap_err()
            .starts_with("not audio"));
        assert!(
            online_clip(&dir, "http://127.0.0.1:9/x", "en", "Rule one", true)
                .unwrap_err()
                .starts_with("offline")
        );
        assert!(online_clip(&dir, "http://127.0.0.1:9/x", "en", &"x".repeat(65), true).is_err());
        assert!(online_clip(&dir, "http://127.0.0.1:9/x", "../en", "Rule one", true).is_err());
        assert_eq!(
            online_clip(&dir, "http://127.0.0.1:9/x", "en", "Rule one", false).unwrap(),
            None
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn decodes_a_bundled_clip() {
        let dir = concat!(env!("CARGO_MANIFEST_DIR"), "/../public/voices/en/clips");
        let Some(clip) = std::fs::read_dir(dir).ok().and_then(|mut d| d.next()) else {
            return; // no bundled voice in this checkout
        };
        let (rate, samples) = decode_mono(std::fs::read(clip.unwrap().path()).unwrap()).unwrap();
        assert_eq!(rate, 24_000);
        assert!(samples.len() > 1_000);
    }
}
