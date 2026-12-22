//! Go live: publish the video with the HUD to YouTube, another RTMP(S)
//! server or an SRT receiver. Runs beside the HUD output (`hudout.rs`) with
//! its own encoder and settings, so neither can disturb the other. The
//! stream key, SRT stream ID and passphrase stay in the OS keychain; the UI
//! can store them and ask whether they are there, never read them back.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::Instant;

use mavcraft_video::live::{LiveOptions, LiveStatus};
use mavcraft_video::out::{Output, OutputOptions};
use mavcraft_video::{VideoError, VideoEvent};
use serde::{Deserialize, Serialize};
use tauri::ipc::{InvokeBody, Request};
use tauri::State;

use crate::hudout::{current_config, push_event, Running, StreamConfig, Take, Taken};
use crate::rtk::Stored;
use crate::{io_err, AppState, CmdError, CmdResult};

const SERVICE: &str = "com.uavmatrix.oxide.golive";

/// Secrets kept for this session only, when the OS has no keychain.
static SESSION: Mutex<Option<HashMap<String, String>>> = Mutex::new(None);

static LIVE: Mutex<Option<Running>> = Mutex::new(None);

/// Counts starts and stops, so a start that was slow (a keychain waiting for
/// the user, say) can tell that it is no longer wanted.
static TURN: AtomicU64 = AtomicU64::new(0);

/// The URL of the stream whose sound is sent, `None` for silence.
static SOUND: Mutex<Option<String>> = Mutex::new(None);

/// Whether the live stream needs the sound of `url`, whatever the speakers do.
pub(crate) fn wants_sound(url: &str) -> bool {
    SOUND.lock().unwrap().as_deref() == Some(url)
}

fn set_sound(state: &AppState, url: Option<String>) {
    *SOUND.lock().unwrap() = url;
    if let Some(r) = LIVE.lock().unwrap().as_mut() {
        // At once: what is buffered must not go out after sound was turned off.
        r.out.clear_sound();
        r.sound_from = Taken::default();
    }
    for s in state.video.lock().unwrap().values() {
        s.update_audio();
    }
}

/// Send the sound of the running stream `url`, or none.
#[tauri::command]
pub(crate) fn live_sound(state: State<'_, AppState>, url: Option<String>) {
    set_sound(&state, url);
}

/// Pass a received stream's sound on when the live stream sends it. `config`
/// gives the [`VideoEvent::AudioConfig`] that sound runs with.
pub(crate) fn sound(id: u64, url: &str, ev: &VideoEvent, config: impl Fn() -> Option<VideoEvent>) {
    let mut g = LIVE.lock().unwrap();
    let Some(r) = g.as_mut().filter(|_| wants_sound(url)) else {
        return;
    };
    let take = r.sound_from.take(id, true, Instant::now());
    if take == Take::No {
        return;
    }
    if take == Take::Switch {
        r.out.clear_sound();
        if let (VideoEvent::Audio { .. }, Some(c)) = (ev, config()) {
            let _ = r.out.event(&c);
        }
    }
    let _ = r.out.event(ev);
}

fn check(id: &str) -> CmdResult<()> {
    if ["youtube.key", "rtmp.key", "srt.streamId", "srt.passphrase"].contains(&id) {
        Ok(())
    } else {
        Err(io_err("unknown secret"))
    }
}

fn entry(id: &str) -> Option<keyring::Entry> {
    keyring::Entry::new(SERVICE, id).ok()
}

fn load(id: &str) -> Option<(String, Stored)> {
    if let Some(k) = SESSION.lock().unwrap().as_ref().and_then(|m| m.get(id)) {
        return Some((k.clone(), Stored::Session));
    }
    entry(id)
        .and_then(|e| e.get_password().ok())
        .map(|k| (k, Stored::Keychain))
}

/// Save a secret; an empty one deletes it. Says where it went.
#[tauri::command]
pub(crate) async fn live_secret_set(id: String, value: String) -> CmdResult<Stored> {
    check(&id)?;
    tauri::async_runtime::spawn_blocking(move || {
        let mut session = SESSION.lock().unwrap();
        let session = session.get_or_insert_with(HashMap::new);
        session.remove(&id);
        let e = entry(&id);
        let value = value.trim().to_string();
        if value.is_empty() {
            if let Some(e) = e {
                let _ = e.delete_credential();
            }
            return Stored::Keychain;
        }
        match e.map(|e| e.set_password(&value)) {
            Some(Ok(())) => Stored::Keychain,
            other => {
                if let Some(Err(err)) = other {
                    log::warn!(
                        "keychain unavailable, keeping the stream key for this session: {err}"
                    );
                }
                session.insert(id, value);
                Stored::Session
            }
        }
    })
    .await
    .map_err(io_err)
}

/// Where a secret is kept, `None` when there is none.
#[tauri::command]
pub(crate) async fn live_secret_has(id: String) -> CmdResult<Option<Stored>> {
    check(&id)?;
    tauri::async_runtime::spawn_blocking(move || load(&id).map(|(_, s)| s))
        .await
        .map_err(io_err)
}

#[derive(Debug, Clone, Copy, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Service {
    Youtube,
    Rtmp,
    Srt,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StartOptions {
    service: Service,
    url: String,
    #[serde(default)]
    latency_ms: u32,
    /// "Video only": the URL of the running stream to send on.
    tap: Option<String>,
    /// The URL of the stream whose sound is sent.
    sound: Option<String>,
}

/// Start publishing. Replaces a running stream.
#[tauri::command]
pub(crate) async fn live_start(state: State<'_, AppState>, opts: StartOptions) -> CmdResult<()> {
    stop();
    let turn = TURN.load(Ordering::SeqCst);
    let service = opts.service;
    let secrets = tauri::async_runtime::spawn_blocking(move || {
        let get = |id| load(id).map(|(k, _)| k).unwrap_or_default();
        match service {
            Service::Youtube => (get("youtube.key"), String::new(), String::new()),
            Service::Rtmp => (get("rtmp.key"), String::new(), String::new()),
            Service::Srt => (String::new(), get("srt.streamId"), get("srt.passphrase")),
        }
    })
    .await
    .map_err(io_err)?;
    let live = LiveOptions {
        url: opts.url,
        key: secrets.0,
        stream_id: secrets.1,
        passphrase: secrets.2,
        latency_ms: opts.latency_ms,
        encoded: opts.tap.is_none(),
        ..Default::default()
    };
    let out = OutputOptions {
        live: Some(live),
        ..Default::default()
    };
    let mut out = Output::start(&out, None).await.map_err(|e| match e {
        VideoError::Live(e) => CmdError {
            code: format!("goLive.{}", e.code),
            detail: e.detail,
        },
        e => io_err(e),
    })?;
    let mut slot = LIVE.lock().unwrap();
    if TURN.load(Ordering::SeqCst) != turn {
        return Ok(());
    }
    // As in the HUD output: the slot stays locked so no config is missed.
    if let Some(url) = &opts.tap {
        let Some(cfg) = current_config(&state, url) else {
            return Err(CmdError {
                code: "goLive.noStream".into(),
                detail: None,
            });
        };
        if let Some((codec, desc, w, h)) = cfg {
            out.config(&codec, &desc, w, h).map_err(io_err)?;
        }
    }
    *slot = Some(Running::new(out, opts.tap));
    drop(slot);
    set_sound(&state, opts.sound);
    Ok(())
}

/// "Video only": go on with another running stream (the main video changed).
/// False when that stream isn't running (yet).
#[tauri::command]
pub(crate) fn live_retap(state: State<'_, AppState>, url: String) -> CmdResult<bool> {
    let mut slot = LIVE.lock().unwrap();
    let Some(r) = slot.as_mut().filter(|r| r.is_tap()) else {
        return Ok(false);
    };
    let Some(cfg) = current_config(&state, &url) else {
        return Ok(false);
    };
    r.retap(url);
    if let Some((codec, desc, w, h)) = cfg {
        r.out.config(&codec, &desc, w, h).map_err(io_err)?;
    }
    Ok(true)
}

/// One encoded event from the UI, in the video channel's binary form, or sound
/// from a capture device: byte 0 is 5, then channels, sample rate (u32 LE) and
/// interleaved 16-bit samples.
#[tauri::command]
pub(crate) fn live_push(request: Request<'_>) -> CmdResult<()> {
    if let InvokeBody::Raw(b) = request.body() {
        if let [5, channels, r0, r1, r2, r3, pcm @ ..] = &b[..] {
            let g = LIVE.lock().unwrap();
            if let Some(r) = g.as_ref().filter(|_| SOUND.lock().unwrap().is_some()) {
                let rate = u32::from_le_bytes([*r0, *r1, *r2, *r3]);
                r.out.pcm(rate, *channels as u16, pcm);
            }
            return Ok(());
        }
    }
    push_event(&LIVE, "goLive", &request)
}

/// Pass a received stream's event on when "video only" sends `url`.
pub(crate) fn tap(id: u64, url: &str, ev: &VideoEvent, config: impl Fn() -> Option<StreamConfig>) {
    crate::hudout::tap_into(&LIVE, id, url, ev, config);
}

pub(crate) fn stop() {
    let mut slot = LIVE.lock().unwrap();
    TURN.fetch_add(1, Ordering::SeqCst);
    // Dropping the output says goodbye to the server in the background.
    slot.take();
    *SOUND.lock().unwrap() = None;
}

#[tauri::command]
pub(crate) fn live_stop(state: State<'_, AppState>) {
    stop();
    set_sound(&state, None);
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Status {
    frames: u64,
    width: u32,
    height: u32,
    #[serde(flatten)]
    live: LiveStatus,
}

/// How the stream is doing, `None` when stopped.
#[tauri::command]
pub(crate) fn live_status() -> Option<Status> {
    let g = LIVE.lock().unwrap();
    let s = g.as_ref()?.out.stats();
    Some(Status {
        frames: s.frames,
        width: s.width,
        height: s.height,
        live: s.live?,
    })
}
