//! Share a read-only view: a private link that shows the map, the vehicles
//! and their missions in any browser (view.uavmatrix.com).
//!
//! The UI picks what is shared (Share drawer) and hands over names, colours
//! and missions; a pump thread reads the fleet twice a second and sends it
//! through `mavcraft_share`. Nothing here, nor in that crate, can send to a
//! vehicle: the pump only reads `Gcs::fleet()`, and viewers can't send
//! anything back except a ping (the relay closes them for anything else).

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use mavcraft_core::autopilot::{VehicleClass, Vtol};
use mavcraft_core::fleet::{FleetVehicle, LinkHealth};
use mavcraft_core::Gcs;
use mavcraft_share::{
    Config, Fence, MissionFrame, MissionPoint, Saved, Share, SharedMission, SharedTrack,
    SharedVehicle, Show, StateFrame, Status, TrackFrame,
};
use serde::{Deserialize, Serialize};
use tauri::ipc::{InvokeBody, Request};
use tauri::State;

use crate::{AppState, CmdError, CmdResult};

const KEYCHAIN_SERVICE: &str = "MavCraft share link";
const KEYCHAIN_ACCOUNT: &str = "current";
/// Points kept per vehicle track (about 10 minutes at one point per second).
const TRACK_POINTS: usize = 600;
/// A new track point once a vehicle moved this far, m.
const TRACK_STEP_M: f64 = 2.0;
const STATE_EVERY: Duration = Duration::from_millis(500);
const TRACK_EVERY: Duration = Duration::from_secs(5);

/// A vehicle's name and colour as the app shows them.
#[derive(Debug, Clone, Default, Deserialize, Serialize)]
pub struct Meta {
    pub name: String,
    pub color: String,
}

/// A mission the app shows for one vehicle, as the UI hands it over.
#[derive(Debug, Clone, Default, Deserialize, Serialize, PartialEq)]
pub struct UiMission {
    pub sysid: u8,
    pub points: Vec<MissionPoint>,
    #[serde(default)]
    pub fences: Vec<Fence>,
}

/// What the person picked in the Share drawer.
#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Opts {
    /// Shown at the top of the viewer page.
    pub title: String,
    pub show: Show,
    /// The vehicles shared, by system id; empty shares all of them.
    pub vehicles: Vec<u8>,
    /// By system id.
    pub meta: HashMap<u8, Meta>,
    pub missions: Vec<UiMission>,
    /// The main video is shared too (the UI encodes and pushes it).
    pub video: bool,
    /// MavCraft's map is dark (Map drawer › Dark map): the viewer's map follows.
    pub map_dark: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StartReq {
    pub opts: Opts,
    /// Seconds the link works (at most 24 h).
    pub expires_in: u64,
    pub max_viewers: u32,
    /// Keep the link in the keychain and pick it up again after a restart.
    pub keep: bool,
}

/// What the drawer shows.
#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Info {
    /// A share exists (it may have ended; see `status.ended`).
    pub active: bool,
    pub link: Option<String>,
    pub status: Status,
    pub keep: bool,
}

struct Running {
    share: Share,
    opts: Arc<Mutex<Opts>>,
    /// Bumped when the opts change, so the pump resends the missions.
    rev: Arc<std::sync::atomic::AtomicU64>,
    stop: Arc<AtomicBool>,
    keep: bool,
    /// Per-share vehicle numbers, also for naming the drone a video comes from.
    ids: Arc<Mutex<Ids>>,
}

impl Drop for Running {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
    }
}

#[derive(Default)]
pub struct ShareState(Mutex<Option<Running>>);

#[derive(Serialize, Deserialize)]
struct Kept {
    saved: Saved,
    opts: Opts,
}

fn keychain() -> Option<keyring::Entry> {
    keyring::Entry::new(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT).ok()
}

fn forget_kept() {
    if let Some(e) = keychain() {
        let _ = e.delete_credential();
    }
}

fn keep_now(r: &Running) {
    if !r.keep {
        return;
    }
    let kept = Kept {
        saved: r.share.saved(),
        opts: r.opts.lock().unwrap().clone(),
    };
    if let (Some(e), Ok(json)) = (keychain(), serde_json::to_string(&kept)) {
        if let Err(err) = e.set_password(&json) {
            log::warn!("share: could not keep the link in the keychain: {err}");
        }
    }
}

fn share_err(e: mavcraft_share::Error) -> CmdError {
    let code = match e {
        mavcraft_share::Error::Gone => "shareGone",
        mavcraft_share::Error::Busy => "shareBusy",
        _ => "shareRelay",
    };
    CmdError {
        code: code.into(),
        detail: Some(e.to_string()),
    }
}

fn client() -> String {
    format!(
        "MavCraft/{} ({})",
        env!("CARGO_PKG_VERSION"),
        std::env::consts::OS
    )
}

fn info(slot: &Option<Running>) -> Info {
    match slot {
        Some(r) => Info {
            active: true,
            link: Some(r.share.link()),
            status: r.share.status(),
            keep: r.keep,
        },
        None => Info::default(),
    }
}

fn run(
    gcs: Gcs,
    share: Share,
    opts: Arc<Mutex<Opts>>,
    rev: Arc<std::sync::atomic::AtomicU64>,
    stop: Arc<AtomicBool>,
    shared_ids: Arc<Mutex<Ids>>,
) {
    crate::diag::supervised("share-pump", move || {
        let mut tracks: HashMap<u8, Vec<[f64; 2]>> = HashMap::new();
        let mut sent_rev = u64::MAX;
        let mut last_track = Instant::now() - TRACK_EVERY;
        let mut armed_at: HashMap<u8, Instant> = HashMap::new();
        while !stop.load(Ordering::SeqCst) && !share.is_ended() {
            let started = Instant::now();
            let opts_now = opts.lock().unwrap().clone();
            let mut ids = shared_ids.lock().unwrap();
            let now = Instant::now();
            let fleet: Vec<Seen> = gcs
                .fleet()
                .iter()
                .map(|f| {
                    let mut v = Seen::from(f);
                    // Every vehicle, shared or not, so a disarm while one isn't
                    // shared still starts its next flight's time from zero.
                    v.armed_s = armed_for(&mut armed_at, v.sysid, v.armed, now);
                    v
                })
                .filter(|v| opts_now.vehicles.is_empty() || opts_now.vehicles.contains(&v.sysid))
                .collect();
            let frame = StateFrame {
                t: SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .map(|d| d.as_millis() as u64)
                    .unwrap_or(0),
                title: opts_now.title.clone(),
                video: opts_now.video,
                map: Some(if opts_now.map_dark { "dark" } else { "light" }.into()),
                vehicles: fleet
                    .iter()
                    .map(|v| shared_vehicle(v, ids.of(v.sysid), &opts_now))
                    .collect(),
            };
            let _ = share.send_state(&frame);

            if opts_now.show.position {
                for v in &fleet {
                    if v.has_position && !hides_home(v, &opts_now.show) {
                        add_track_point(tracks.entry(v.sysid).or_default(), [v.lat, v.lon]);
                    }
                }
            } else {
                tracks.clear();
            }
            if last_track.elapsed() >= TRACK_EVERY {
                last_track = Instant::now();
                let frame = TrackFrame {
                    tracks: fleet
                        .iter()
                        .filter_map(|v| {
                            let pts = tracks.get(&v.sysid)?;
                            Some(SharedTrack {
                                id: ids.of(v.sysid),
                                points: pts.clone(),
                            })
                        })
                        .collect(),
                };
                let _ = share.send_track(&frame);
            }

            let r = rev.load(Ordering::SeqCst);
            if r != sent_rev {
                sent_rev = r;
                let _ = share.send_mission(&missions(&opts_now, &mut ids));
            }
            drop(ids);
            let spent = started.elapsed();
            if spent < STATE_EVERY {
                std::thread::sleep(STATE_EVERY - spent);
            }
        }
    });
}

/// Seconds `sysid` has been armed, counted from when this share first saw it
/// armed; `None` while disarmed.
pub fn armed_for(
    armed_at: &mut HashMap<u8, Instant>,
    sysid: u8,
    armed: bool,
    now: Instant,
) -> Option<u32> {
    if !armed {
        armed_at.remove(&sysid);
        return None;
    }
    let since = *armed_at.entry(sysid).or_insert(now);
    Some(now.saturating_duration_since(since).as_secs() as u32)
}

/// Per-share vehicle numbers: 1, 2, 3 in the order vehicles are first seen.
/// The viewer never learns MAVLink system ids.
#[derive(Default)]
pub struct Ids(HashMap<u8, u16>);

impl Ids {
    pub fn of(&mut self, sysid: u8) -> u16 {
        let next = self.0.len() as u16 + 1;
        *self.0.entry(sysid).or_insert(next)
    }
}

fn distance_m(a: [f64; 2], b: [f64; 2]) -> f64 {
    let r = 6_371_000.0_f64;
    let (la1, la2) = (a[0].to_radians(), b[0].to_radians());
    let dla = la2 - la1;
    let dlo = (b[1] - a[1]).to_radians();
    let h = (dla / 2.0).sin().powi(2) + la1.cos() * la2.cos() * (dlo / 2.0).sin().powi(2);
    2.0 * r * h.sqrt().asin()
}

pub fn add_track_point(track: &mut Vec<[f64; 2]>, p: [f64; 2]) {
    if track
        .last()
        .is_some_and(|l| distance_m(*l, p) < TRACK_STEP_M)
    {
        return;
    }
    track.push(p);
    if track.len() > TRACK_POINTS {
        let extra = track.len() - TRACK_POINTS;
        track.drain(..extra);
    }
}

pub fn kind(class: VehicleClass, vtol: Vtol, mav_type: u32) -> &'static str {
    match class {
        VehicleClass::Copter if mav_type == 4 => "heli",
        VehicleClass::Copter => "copter",
        VehicleClass::Plane if vtol == Vtol::Yes => "vtol",
        VehicleClass::Plane => "plane",
        VehicleClass::Rover => "rover",
        VehicleClass::Boat => "boat",
        VehicleClass::Sub => "sub",
        VehicleClass::Other => "other",
    }
}

/// The map icon, the same choice as `frameIcon()` in the app's
/// components/vehicleIcon.ts (MAV_TYPE tells the frame apart).
pub fn frame(class: VehicleClass, vtol: Vtol, mav_type: u32) -> &'static str {
    match class {
        VehicleClass::Copter => match mav_type {
            3 | 4 => "heli",
            15 => "tri",
            13 => "hexa",
            14 | 29 | 35 => "octo",
            _ => "quad",
        },
        VehicleClass::Plane if vtol == Vtol::Yes || (19..=25).contains(&mav_type) => "vtol",
        VehicleClass::Plane => "plane",
        VehicleClass::Rover => "rover",
        VehicleClass::Boat => "boat",
        VehicleClass::Sub => "sub",
        VehicleClass::Other => match mav_type {
            8 => "balloon",
            9 => "rocket",
            7 => "airship",
            _ => "arrow",
        },
    }
}

/// The parts of a fleet vehicle a share may use. Built from `FleetVehicle`;
/// kept separate so the choice of what leaves the app is easy to test.
#[derive(Debug, Clone, Default)]
pub struct Seen {
    pub sysid: u8,
    pub kind: &'static str,
    pub frame: &'static str,
    pub has_position: bool,
    pub lat: f64,
    pub lon: f64,
    pub heading: f32,
    pub alt_rel: f32,
    pub groundspeed: f32,
    pub climb: f32,
    /// Degrees.
    pub roll: f32,
    pub pitch: f32,
    pub mode: String,
    pub armed: bool,
    pub battery_remaining: i8,
    pub battery_voltage: f32,
    pub gps_fix: u8,
    pub gps_sats: u8,
    pub link: &'static str,
    pub wp_current: u16,
    pub wp_dist: f32,
    pub home: Option<[f64; 2]>,
    pub dist_to_home: f32,
    /// Seconds armed, filled in by the share loop.
    pub armed_s: Option<u32>,
}

impl From<&FleetVehicle> for Seen {
    fn from(v: &FleetVehicle) -> Self {
        Seen {
            sysid: v.sysid,
            kind: kind(v.class, v.vtol, v.mav_type),
            frame: frame(v.class, v.vtol, v.mav_type),
            has_position: v.has_position && v.lat.is_finite() && v.lon.is_finite(),
            lat: v.lat,
            lon: v.lon,
            heading: v.heading,
            alt_rel: v.alt_rel,
            groundspeed: v.groundspeed,
            climb: v.climb,
            roll: v.roll.to_degrees(),
            pitch: v.pitch.to_degrees(),
            mode: v.mode.clone(),
            armed: v.armed,
            battery_remaining: v.battery_remaining,
            battery_voltage: v.battery_voltage,
            gps_fix: v.gps_fix,
            gps_sats: v.gps_sats,
            link: match v.health {
                LinkHealth::Ok => "ok",
                LinkHealth::Stale => "slow",
                LinkHealth::Lost => "lost",
            },
            wp_current: v.wp_current,
            wp_dist: v.wp_dist,
            home: (v.has_home && v.home_lat.is_finite() && v.home_lon.is_finite())
                .then_some([v.home_lat, v.home_lon]),
            dist_to_home: v.dist_to_home,
            armed_s: None,
        }
    }
}

/// With home hidden, the track leaves out the area around home, so it doesn't
/// start (or end) on the doorstep. The live position still shows a vehicle
/// standing there; the drawer says so.
const HOME_PRIVACY_M: f64 = 150.0;

pub fn hides_home(v: &Seen, show: &Show) -> bool {
    !show.home
        && v.home
            .is_some_and(|h| distance_m(h, [v.lat, v.lon]) < HOME_PRIVACY_M)
}

fn gps_text(fix: u8) -> &'static str {
    match fix {
        0 | 1 => "none",
        2 => "2d",
        3 => "3d",
        4 => "dgps",
        5 => "rtk-float",
        _ => "rtk",
    }
}

/// One vehicle as the viewer gets it: only what `opts.show` allows.
pub fn shared_vehicle(v: &Seen, id: u16, opts: &Opts) -> SharedVehicle {
    let meta = opts.meta.get(&v.sysid);
    let s = &opts.show;
    let mut out = SharedVehicle {
        id,
        name: meta
            .map(|m| m.name.clone())
            .filter(|n| !n.trim().is_empty())
            .unwrap_or_else(|| format!("Vehicle {id}")),
        kind: v.kind.into(),
        frame: v.frame.into(),
        color: meta
            .map(|m| m.color.clone())
            .filter(|c| valid_color(c))
            .unwrap_or_else(|| "#ff8a3d".into()),
        ..Default::default()
    };
    if s.position && v.has_position {
        out.lat = Some(v.lat);
        out.lon = Some(v.lon);
        out.heading = Some(v.heading.rem_euclid(360.0));
    }
    if s.flight {
        out.alt = Some(v.alt_rel);
        out.speed = Some(v.groundspeed);
        out.climb = Some(v.climb);
        out.roll = Some(v.roll);
        out.pitch = Some(v.pitch);
    }
    if s.status {
        out.mode = Some(v.mode.clone());
        out.armed = Some(v.armed);
        out.battery = (v.battery_remaining >= 0).then_some(v.battery_remaining as u8);
        out.gps = Some(gps_text(v.gps_fix).into());
        out.link = Some(v.link.into());
        out.sats = (v.gps_fix > 0 || v.gps_sats > 0).then_some(v.gps_sats);
        out.volts = (v.battery_voltage.is_finite() && v.battery_voltage > 0.1)
            .then_some((v.battery_voltage * 10.0).round() / 10.0);
        out.flight_s = v.armed.then_some(v.armed_s).flatten();
    }
    if s.mission && v.wp_current > 0 {
        out.wp = Some(v.wp_current);
        out.wp_dist = Some(v.wp_dist);
    }
    if s.home {
        out.home = v.home;
        if v.home.is_some() && v.dist_to_home.is_finite() {
            out.home_dist = Some(v.dist_to_home.round());
        }
    }
    out
}

fn valid_color(c: &str) -> bool {
    c.len() == 7 && c.starts_with('#') && c[1..].chars().all(|ch| ch.is_ascii_hexdigit())
}

/// Missions of the shared vehicles, or none when the person turned missions off.
pub fn missions(opts: &Opts, ids: &mut Ids) -> MissionFrame {
    if !opts.show.mission {
        return MissionFrame::default();
    }
    MissionFrame {
        missions: opts
            .missions
            .iter()
            .filter(|m| opts.vehicles.is_empty() || opts.vehicles.contains(&m.sysid))
            .map(|m| SharedMission {
                id: ids.of(m.sysid),
                points: m.points.clone(),
                fences: m.fences.clone(),
            })
            .collect(),
    }
}

fn start_running(gcs: Gcs, share: Share, opts: Opts, keep: bool) -> Running {
    let r = Running {
        share: share.clone(),
        opts: Arc::new(Mutex::new(opts)),
        rev: Arc::new(std::sync::atomic::AtomicU64::new(0)),
        stop: Arc::new(AtomicBool::new(false)),
        keep,
        ids: Arc::new(Mutex::new(Ids::default())),
    };
    run(
        gcs,
        share,
        r.opts.clone(),
        r.rev.clone(),
        r.stop.clone(),
        r.ids.clone(),
    );
    r
}

/// Makes a new link and starts sharing. Ends any share running before.
#[tauri::command]
pub async fn share_start(
    state: State<'_, AppState>,
    share: State<'_, ShareState>,
    req: StartReq,
) -> CmdResult<Info> {
    let gcs = state.gcs.clone();
    let old = share.0.lock().unwrap().take();
    let made = tauri::async_runtime::spawn_blocking(move || {
        if let Some(old) = old {
            let _ = old.share.stop();
        }
        forget_kept();
        let keep_idle = if req.keep { 3600 } else { 600 };
        Share::create(&Config {
            relay: mavcraft_share::relay_url(),
            expires_in: req.expires_in.min(mavcraft_share::MAX_LIFETIME_S),
            end_after_idle: keep_idle,
            max_viewers: req.max_viewers.clamp(1, 100),
            client: client(),
        })
        .map(|s| (s, req))
    })
    .await
    .map_err(crate::io_err)?;
    let (made, req) = made.map_err(share_err)?;
    let r = start_running(gcs, made, req.opts, req.keep);
    keep_now(&r);
    let mut slot = share.0.lock().unwrap();
    *slot = Some(r);
    Ok(info(&slot))
}

/// Picks up the link kept in the keychain after a restart, if it still works.
#[tauri::command]
pub async fn share_resume(
    state: State<'_, AppState>,
    share: State<'_, ShareState>,
) -> CmdResult<Info> {
    if share.0.lock().unwrap().is_some() {
        return Ok(info(&share.0.lock().unwrap()));
    }
    let Some(json) = keychain().and_then(|e| e.get_password().ok()) else {
        return Ok(Info::default());
    };
    let Ok(kept) = serde_json::from_str::<Kept>(&json) else {
        forget_kept();
        return Ok(Info::default());
    };
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    if kept.saved.expires_at <= now {
        forget_kept();
        return Ok(Info::default());
    }
    let gcs = state.gcs.clone();
    let saved = kept.saved.clone();
    let resumed = tauri::async_runtime::spawn_blocking(move || Share::resume(&saved))
        .await
        .map_err(crate::io_err)?;
    match resumed {
        Ok(s) => {
            let r = start_running(gcs, s, kept.opts, true);
            let mut slot = share.0.lock().unwrap();
            *slot = Some(r);
            Ok(info(&slot))
        }
        Err(mavcraft_share::Error::Gone) => {
            forget_kept();
            Ok(Info::default())
        }
        Err(e) => Err(share_err(e)),
    }
}

/// Ends the share for everyone watching.
#[tauri::command]
pub async fn share_stop(share: State<'_, ShareState>) -> CmdResult<()> {
    let old = share.0.lock().unwrap().take();
    forget_kept();
    if let Some(old) = old {
        tauri::async_runtime::spawn_blocking(move || old.share.stop())
            .await
            .map_err(crate::io_err)?
            .map_err(share_err)?;
    }
    Ok(())
}

/// Adds time to the link (up to 24 hours from when it was made).
#[tauri::command]
pub async fn share_extend(share: State<'_, ShareState>, secs: u64) -> CmdResult<Info> {
    let s = share.0.lock().unwrap().as_ref().map(|r| r.share.clone());
    let Some(s) = s else {
        return Err(share_err(mavcraft_share::Error::Gone));
    };
    tauri::async_runtime::spawn_blocking(move || s.extend(secs))
        .await
        .map_err(crate::io_err)?
        .map_err(share_err)?;
    let slot = share.0.lock().unwrap();
    if let Some(r) = slot.as_ref() {
        keep_now(r);
    }
    Ok(info(&slot))
}

/// New title, shown items, vehicles, names or missions; takes effect within half a second.
#[tauri::command]
pub fn share_update(share: State<'_, ShareState>, opts: Opts) {
    let slot = share.0.lock().unwrap();
    if let Some(r) = slot.as_ref() {
        *r.opts.lock().unwrap() = opts;
        r.rev.fetch_add(1, Ordering::SeqCst);
        keep_now(r);
    }
}

/// One piece of the shared video from the UI's encoder, in the HUD output's
/// wire form: byte 0 is 0 (decoder config JSON) or 1 (key flag, i64 LE
/// timestamp in µs, AVC data). Dropped when video is off or nobody watches.
#[tauri::command]
pub fn share_video_push(share: State<'_, ShareState>, request: Request<'_>) -> CmdResult<()> {
    let InvokeBody::Raw(b) = request.body() else {
        return Err(crate::io_err("expected a binary body"));
    };
    let (s, ids) = {
        let slot = share.0.lock().unwrap();
        match slot.as_ref() {
            Some(r) if r.opts.lock().unwrap().video => (r.share.clone(), r.ids.clone()),
            _ => return Ok(()),
        }
    };
    let res = match b.first() {
        Some(0) if b.len() > 1 => {
            s.send_video_config(&video_config_for_viewers(&b[1..], &mut ids.lock().unwrap()))
        }
        Some(1) if b.len() > 10 => {
            let ts = i64::from_le_bytes(b[2..10].try_into().unwrap());
            s.send_video(b[1] == 1, ts, &b[10..])
        }
        _ => return Err(crate::io_err("bad video data")),
    };
    res.map_err(share_err)
}

/// The UI names each stream's vehicle by MAVLink system id (`sysid`); the
/// viewer gets the share's own vehicle number (`vehicle`) instead, so it can
/// match cameras to drones without learning system ids.
pub fn video_config_for_viewers(json: &[u8], ids: &mut Ids) -> Vec<u8> {
    let Ok(mut v) = serde_json::from_slice::<serde_json::Value>(json) else {
        return json.to_vec();
    };
    if let Some(streams) = v.get_mut("streams").and_then(|s| s.as_array_mut()) {
        for st in streams.iter_mut().filter_map(|s| s.as_object_mut()) {
            if let Some(sysid) = st.remove("sysid").and_then(|x| x.as_u64()) {
                if let Ok(sysid) = u8::try_from(sysid) {
                    st.insert("vehicle".into(), ids.of(sysid).into());
                }
            }
        }
    }
    serde_json::to_vec(&v).unwrap_or_else(|_| json.to_vec())
}

#[tauri::command]
pub fn share_status(share: State<'_, ShareState>) -> Info {
    info(&share.0.lock().unwrap())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn vehicle(sysid: u8) -> Seen {
        Seen {
            sysid,
            kind: "copter",
            link: "ok",
            ..Default::default()
        }
    }

    #[test]
    fn frames_match_the_app_map_icons() {
        assert_eq!(frame(VehicleClass::Copter, Vtol::No, 2), "quad");
        assert_eq!(frame(VehicleClass::Copter, Vtol::No, 13), "hexa");
        assert_eq!(frame(VehicleClass::Copter, Vtol::No, 4), "heli");
        assert_eq!(frame(VehicleClass::Plane, Vtol::Yes, 1), "vtol");
        assert_eq!(frame(VehicleClass::Plane, Vtol::No, 1), "plane");
        assert_eq!(frame(VehicleClass::Other, Vtol::No, 0), "arrow");
    }

    #[test]
    fn video_configs_name_vehicles_by_share_number() {
        let mut ids = Ids::default();
        ids.of(9);
        let out = video_config_for_viewers(
            br#"{"v":2,"streams":[{"name":"DF3","sysid":42},null,{"name":"x"}]}"#,
            &mut ids,
        );
        let v: serde_json::Value = serde_json::from_slice(&out).unwrap();
        assert_eq!(v["streams"][0]["vehicle"], 2);
        assert!(v["streams"][0].get("sysid").is_none());
        assert!(v["streams"][2].get("vehicle").is_none());
    }

    #[test]
    fn ids_are_per_share_not_sysids() {
        let mut ids = Ids::default();
        assert_eq!(ids.of(42), 1);
        assert_eq!(ids.of(7), 2);
        assert_eq!(ids.of(42), 1);
    }

    #[test]
    fn leaves_out_what_was_not_picked() {
        let mut v = vehicle(3);
        v.has_position = true;
        v.lat = 59.9;
        v.lon = 10.7;
        v.home = Some([59.0, 10.0]);
        v.mode = "AUTO".into();
        v.battery_remaining = 80;
        let mut opts = Opts::default();
        let out = shared_vehicle(&v, 1, &opts);
        assert_eq!(out.lat, Some(59.9));
        assert_eq!(out.home, None, "home is off by default");
        assert_eq!(out.mode.as_deref(), Some("AUTO"));
        assert_eq!(out.battery, Some(80));
        assert_eq!(out.name, "Vehicle 1");

        opts.show = Show {
            position: false,
            flight: false,
            status: false,
            mission: false,
            home: false,
        };
        let out = shared_vehicle(&v, 1, &opts);
        assert_eq!(
            (out.lat, out.alt, out.mode, out.battery, out.home),
            (None, None, None, None, None)
        );

        opts.show.home = true;
        opts.meta.insert(
            3,
            Meta {
                name: "Survey".into(),
                color: "javascript:".into(),
            },
        );
        let out = shared_vehicle(&v, 1, &opts);
        assert_eq!(out.home, Some([59.0, 10.0]));
        assert_eq!(out.name, "Survey");
        assert_eq!(out.color, "#ff8a3d", "a bad colour falls back");
    }

    #[test]
    fn home_distance_only_with_home_and_flight_time_only_while_armed() {
        let mut v = vehicle(3);
        v.home = Some([59.0, 10.0]);
        v.dist_to_home = 231.6;
        v.gps_fix = 3;
        v.gps_sats = 14;
        v.battery_voltage = 15.84;
        let mut opts = Opts::default();
        let out = shared_vehicle(&v, 1, &opts);
        assert_eq!(
            out.home_dist, None,
            "a distance over time would give home away"
        );
        assert_eq!(
            (out.sats, out.volts, out.flight_s),
            (Some(14), Some(15.8), None)
        );
        opts.show.home = true;
        assert_eq!(shared_vehicle(&v, 1, &opts).home_dist, Some(232.0));

        let mut at = HashMap::new();
        let t0 = Instant::now();
        assert_eq!(armed_for(&mut at, 3, true, t0), Some(0));
        assert_eq!(
            armed_for(&mut at, 3, true, t0 + Duration::from_secs(75)),
            Some(75)
        );
        v.armed = true;
        v.armed_s = Some(75);
        assert_eq!(shared_vehicle(&v, 1, &opts).flight_s, Some(75));
        assert_eq!(
            armed_for(&mut at, 3, false, t0 + Duration::from_secs(80)),
            None
        );
        assert_eq!(
            armed_for(&mut at, 3, true, t0 + Duration::from_secs(90)),
            Some(0),
            "a new flight starts again"
        );
    }

    #[test]
    fn missions_follow_the_picked_vehicles() {
        let mut ids = Ids::default();
        let mut opts = Opts {
            vehicles: vec![2],
            missions: vec![
                UiMission {
                    sysid: 1,
                    ..Default::default()
                },
                UiMission {
                    sysid: 2,
                    ..Default::default()
                },
            ],
            ..Default::default()
        };
        let m = missions(&opts, &mut ids);
        assert_eq!(m.missions.len(), 1);
        assert_eq!(m.missions[0].id, 1);
        opts.show.mission = false;
        assert!(missions(&opts, &mut ids).missions.is_empty());
    }

    #[test]
    fn track_leaves_out_home_unless_shown() {
        let mut v = vehicle(1);
        v.home = Some([59.0, 10.0]);
        v.lat = 59.0005;
        v.lon = 10.0;
        let mut show = Show::default();
        assert!(hides_home(&v, &show), "55 m from home");
        v.lat = 59.01;
        assert!(!hides_home(&v, &show), "1.1 km from home");
        v.lat = 59.0005;
        show.home = true;
        assert!(!hides_home(&v, &show));
    }

    #[test]
    fn track_skips_tiny_moves_and_stays_short() {
        let mut t = Vec::new();
        add_track_point(&mut t, [59.0, 10.0]);
        add_track_point(&mut t, [59.000001, 10.0]);
        assert_eq!(t.len(), 1);
        for i in 0..(TRACK_POINTS + 50) {
            add_track_point(&mut t, [59.0 + i as f64 * 0.001, 10.0]);
        }
        assert_eq!(t.len(), TRACK_POINTS);
    }
}
