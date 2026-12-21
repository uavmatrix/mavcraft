//! Natural voice: decodes a voice clip (MP3) for the UI when the webview
//! can't (some Linux webviews have no MP3 decoder). The UI plays it with
//! Web Audio; see app/src/lib/voice/player.ts.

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
