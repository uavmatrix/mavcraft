//! HUD output: send the HUD over video (or the HUD alone) to other apps over
//! RTSP or RTP/UDP, and record it. The UI composites and encodes with
//! WebCodecs (the GPU encoder where there is one) and hands the encoded
//! frames to `hud_out_push`; this side only packetises and writes them.
//! "Video only" taps a running stream as it arrives, with no re-encoding.

use std::sync::Mutex;
use std::time::{Duration, Instant};

use mavcraft_video::out::{Output, OutputOptions, OutputStats};
use mavcraft_video::VideoEvent;
use serde::{Deserialize, Serialize};
use tauri::ipc::{InvokeBody, Request};
use tauri::{AppHandle, Manager, State};

use crate::{io_err, recording_name, AppState, CmdError, CmdResult};

/// One output being sent: this one, or the live stream (`golive.rs`).
pub(crate) struct Running {
    pub(crate) out: Output,
    /// The stream the sound comes from (live streams only).
    pub(crate) sound_from: Taken,
    /// For "video only": the stream URL whose frames go out as they are.
    tap: Option<String>,
    from: Taken,
}

/// How long the stream a tap takes its frames from may be quiet before
/// another one with the same URL replaces it.
const TAP_QUIET: Duration = Duration::from_millis(1500);

/// Which running stream a tap takes. One camera can be open more than once
/// (the main window and a pop-out), and every copy brings the same frames.
#[derive(Default)]
pub(crate) struct Taken(Option<(u64, Instant)>);

#[derive(Debug, PartialEq)]
pub(crate) enum Take {
    Yes,
    /// Yes, and it is another stream than before: its config goes first.
    Switch,
    No,
}

impl Taken {
    pub(crate) fn take(&mut self, id: u64, key: bool, now: Instant) -> Take {
        let r = match self.0 {
            Some((cur, _)) if cur == id => Take::Yes,
            Some((_, at)) if now.duration_since(at) < TAP_QUIET => return Take::No,
            // Another stream's frames only make sense from a keyframe on.
            _ if key => Take::Switch,
            _ => return Take::No,
        };
        self.0 = Some((id, now));
        r
    }
}

impl Running {
    pub(crate) fn new(out: Output, tap: Option<String>) -> Self {
        Self {
            out,
            sound_from: Taken::default(),
            tap,
            from: Taken::default(),
        }
    }
    pub(crate) fn is_tap(&self) -> bool {
        self.tap.is_some()
    }
    pub(crate) fn retap(&mut self, url: String) {
        self.tap = Some(url);
        self.from = Taken::default();
    }
}

static OUT: Mutex<Option<Running>> = Mutex::new(None);

/// Pass an event of the received stream `id` on when "video only" output taps
/// `url`. `config` gives the config that stream runs with.
pub(crate) fn tap(id: u64, url: &str, ev: &VideoEvent, config: impl Fn() -> Option<StreamConfig>) {
    tap_into(&OUT, id, url, ev, config);
}

pub(crate) fn tap_into(
    slot: &Mutex<Option<Running>>,
    id: u64,
    url: &str,
    ev: &VideoEvent,
    config: impl Fn() -> Option<StreamConfig>,
) {
    // Sound has its own way (`golive::sound`).
    if matches!(
        ev,
        VideoEvent::AudioConfig { .. } | VideoEvent::Audio { .. }
    ) {
        return;
    }
    let mut g = slot.lock().unwrap();
    let Some(r) = g.as_mut() else { return };
    if r.tap.as_deref() != Some(url) {
        return;
    }
    let res = match ev {
        VideoEvent::Frame { key, .. } => match r.from.take(id, *key, Instant::now()) {
            Take::No => return,
            Take::Yes => r.out.event(ev),
            Take::Switch => match config() {
                Some((codec, desc, w, h)) => r.out.config(&codec, &desc, w, h),
                None => Ok(()),
            }
            .and_then(|()| r.out.event(ev)),
        },
        // A stream not taken from brings its config when it is switched to.
        _ if r.from.0.is_some_and(|(cur, _)| cur == id) => r.out.event(ev),
        _ => return,
    };
    if let Err(e) = res {
        log::warn!("hud output: {e}");
    }
}

pub(crate) type StreamConfig = (String, Vec<u8>, u32, u32);

/// The config stream `url` runs with: `None` when no such stream runs, and
/// `Some(None)` while its first config is still to come.
pub(crate) fn current_config(state: &AppState, url: &str) -> Option<Option<StreamConfig>> {
    let streams = state.video.lock().unwrap();
    let mut running = streams.values().filter(|s| s.url == url).peekable();
    running.peek()?;
    Some(running.find_map(|s| s.ctl.lock().unwrap().config.clone()))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StartOptions {
    #[serde(flatten)]
    out: OutputOptions,
    /// Record to the Videos folder in this container (mp4, mov, mkv).
    record: Option<String>,
    /// Delete the oldest recordings first to stay under this size.
    max_mb: Option<u64>,
    /// "Video only": the URL of the running stream to send on.
    tap: Option<String>,
}

/// Start the output. Replaces a running one.
#[tauri::command]
pub(crate) async fn hud_out_start(
    app: AppHandle,
    state: State<'_, AppState>,
    opts: StartOptions,
) -> CmdResult<Option<String>> {
    let _ = stop();
    let product = app.package_info().name.clone();
    let mut first: Option<String> = None;
    let namer: Option<Box<dyn Fn() -> std::path::PathBuf + Send>> = match &opts.record {
        Some(fmt) => {
            let ext = Some(fmt.as_str())
                .filter(|f| mavcraft_video::record::FORMATS.contains(f))
                .unwrap_or("mp4")
                .to_string();
            let dir = app
                .path()
                .video_dir()
                .or_else(|_| app.path().home_dir())
                .map_err(io_err)?
                .join(&product);
            if let Some(mb) = opts.max_mb.filter(|&m| m > 0) {
                let running = crate::recordings_running(&state);
                let max = mb.saturating_mul(1024 * 1024);
                crate::prune_recordings(&dir, &product, max, &running);
            }
            let stem = format!("{product}-HUD");
            first = Some(dir.join(recording_name(&stem, &ext)).display().to_string());
            Some(Box::new(move || {
                // H.265 is always written as MKV whatever was picked, so
                // check that name too, or a quick restart could overwrite it.
                let taken = |p: &std::path::Path| p.exists() || p.with_extension("mkv").exists();
                let mut p = dir.join(recording_name(&stem, &ext));
                let mut n = 2;
                while taken(&p) {
                    let base = recording_name(&stem, &ext).replace(&format!(".{ext}"), "");
                    p = dir.join(format!("{base}-{n}.{ext}"));
                    n += 1;
                }
                p
            }))
        }
        None => None,
    };
    let mut out = Output::start(&opts.out, namer)
        .await
        .map_err(|e| CmdError {
            code: "hudOut.startFailed".into(),
            detail: Some(e.to_string()),
        })?;
    let mut slot = OUT.lock().unwrap();
    // Video only, mid-stream: start from the stream's current config. The
    // slot stays locked from here until the output is in it, so a config the
    // stream sends meanwhile waits in `tap` and reaches the output after this.
    if let Some(url) = &opts.tap {
        let Some(cfg) = current_config(&state, url) else {
            return Err(CmdError {
                code: "hudOut.noStream".into(),
                detail: Some(url.clone()),
            });
        };
        if let Some((codec, desc, w, h)) = cfg {
            out.config(&codec, &desc, w, h).map_err(io_err)?;
        }
    }
    log::info!(
        "hud output: started (udp {:?}, rtsp {:?}, record {:?}, tap {:?})",
        opts.out.udp,
        opts.out.rtsp.as_ref().map(|r| (r.port, r.lan, &r.path)),
        opts.record,
        opts.tap
    );
    *slot = Some(Running::new(out, opts.tap));
    Ok(first)
}

#[derive(Deserialize)]
struct WireConfig {
    codec: String,
    description: Vec<u8>,
    width: u32,
    height: u32,
}

/// One encoded HUD event from the UI, in the same binary form the video
/// channel uses: byte 0 is 0 (config JSON) or 1 (frame: key flag, i64 LE
/// timestamp in µs, AVC length-prefixed data).
#[tauri::command]
pub(crate) fn hud_out_push(request: Request<'_>) -> CmdResult<()> {
    push_event(&OUT, "hudOut", &request)
}

pub(crate) fn push_event(
    slot: &Mutex<Option<Running>>,
    what: &str,
    request: &Request<'_>,
) -> CmdResult<()> {
    let InvokeBody::Raw(b) = request.body() else {
        return Err(io_err("expected a binary body"));
    };
    let mut g = slot.lock().unwrap();
    let Some(r) = g.as_mut() else {
        return Err(CmdError {
            code: format!("{what}.notRunning"),
            detail: None,
        });
    };
    if r.tap.is_some() {
        return Ok(());
    }
    let res = match b.first() {
        Some(0) => {
            let c: WireConfig = serde_json::from_slice(&b[1..]).map_err(io_err)?;
            r.out.config(&c.codec, &c.description, c.width, c.height)
        }
        Some(1) if b.len() > 10 => {
            let ts = i64::from_le_bytes(b[2..10].try_into().unwrap());
            r.out.frame(b[1] != 0, ts, &b[10..])
        }
        _ => return Err(io_err("bad HUD output message")),
    };
    res.map_err(|e| CmdError {
        code: format!("{what}.failed"),
        detail: Some(e.to_string()),
    })
}

fn stop() -> Vec<String> {
    let r = OUT.lock().unwrap().take();
    match r {
        Some(r) => {
            log::info!("hud output: stopped");
            r.out
                .finish()
                .into_iter()
                .map(|p| p.display().to_string())
                .collect()
        }
        None => Vec::new(),
    }
}

/// Stop the output. Returns the recordings it finished.
#[tauri::command]
pub(crate) fn hud_out_stop() -> Vec<String> {
    stop()
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Status {
    #[serde(flatten)]
    stats: OutputStats,
    /// SDP for the UDP output, for VLC and other players.
    sdp: Option<String>,
}

/// Counters while running, `None` when stopped.
#[tauri::command]
pub(crate) fn hud_out_status() -> Option<Status> {
    let g = OUT.lock().unwrap();
    let r = g.as_ref()?;
    Some(Status {
        stats: r.out.stats(),
        sdp: r.out.udp_sdp(),
    })
}

/// The file the output is recorded to now.
pub(crate) fn recording() -> Option<std::path::PathBuf> {
    OUT.lock().unwrap().as_ref()?.out.recording()
}

/// This computer's addresses on other networks, for the RTSP link others open.
#[tauri::command]
pub(crate) fn hud_out_addresses() -> Vec<String> {
    // Route-less trick: a UDP "connect" picks the outgoing interface.
    let mut v = Vec::new();
    for probe in ["192.0.2.1:9", "10.255.255.255:9"] {
        if let Ok(s) = std::net::UdpSocket::bind("0.0.0.0:0") {
            if s.connect(probe).is_ok() {
                if let Ok(a) = s.local_addr() {
                    let ip = a.ip().to_string();
                    if !a.ip().is_unspecified() && !v.contains(&ip) {
                        v.push(ip);
                    }
                }
            }
        }
    }
    v
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_camera_open_twice_is_sent_once() {
        let mut t = Taken::default();
        let t0 = Instant::now();
        let ms = |n| t0 + Duration::from_millis(n);
        assert_eq!(t.take(1, false, ms(0)), Take::No);
        assert_eq!(t.take(1, true, ms(10)), Take::Switch);
        assert_eq!(t.take(2, true, ms(10)), Take::No);
        assert_eq!(t.take(1, false, ms(40)), Take::Yes);
        assert_eq!(t.take(2, false, ms(40)), Take::No);
        // The first one was closed: the other takes over at a keyframe.
        assert_eq!(t.take(2, false, ms(1600)), Take::No);
        assert_eq!(t.take(2, true, ms(1700)), Take::Switch);
        assert_eq!(t.take(2, false, ms(1740)), Take::Yes);
        assert_eq!(t.take(1, true, ms(1740)), Take::No);
    }
}
