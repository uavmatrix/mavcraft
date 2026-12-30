//! Payload control: the gimbals and cameras on the active vehicle.
//!
//! What a vehicle carries, and which protocol each part speaks, is found out,
//! never guessed:
//! * Gimbal protocol v2: a gimbal manager answers GIMBAL_MANAGER_INFORMATION
//!   (asked of every component of the vehicle). It is aimed with
//!   MAV_CMD_DO_GIMBAL_MANAGER_PITCHYAW and GIMBAL_MANAGER_SET_PITCHYAW, or
//!   GIMBAL_MANAGER_SET_ATTITUDE where PX4 is the manager.
//! * Mount protocol (v1): no gimbal manager, but the autopilot has a mount
//!   configured (ArduPilot `MNT1_TYPE`/`MNT_TYPE`, PX4 `MNT_MODE_IN` set to a
//!   v1 input). It is aimed with MAV_CMD_DO_MOUNT_CONTROL.
//! * Camera protocol v2: a camera answers CAMERA_INFORMATION; its flags say
//!   whether it takes pictures, records video, zooms, focuses and has modes.
//! * Camera trigger (v1): no camera answers, but the autopilot has a camera
//!   trigger configured (ArduPilot `CAM1_TYPE`, PX4 `TRIG_MODE`). It only
//!   takes pictures, with MAV_CMD_DO_DIGICAM_CONTROL.
//!
//! A command for something that was not found is refused.

use std::thread;
use std::time::{Duration, Instant};

use mavlink::dialects::ardupilotmega::*;
use mavlink::MavHeader;
use mavlink::Message as _;
use serde::{Deserialize, Serialize};

use crate::autopilot::Firmware;
use crate::gcs::{our_sysid, Gcs, GCS_COMPID};
use crate::Error;

/// The autopilot itself, answering for cameras that are wired to it.
const AUTOPILOT: u8 = MavComponent::MAV_COMP_ID_AUTOPILOT1 as u8;
/// Cameras an autopilot can have (`camera_device_id` 1 to 6).
const AUTOPILOT_CAMERAS: u8 = 6;

const MSG_CAMERA_INFORMATION: f32 = 259.0;
const MSG_CAMERA_SETTINGS: f32 = 260.0;
const MSG_CAMERA_CAPTURE_STATUS: f32 = 262.0;
const MSG_CAMERA_FOV_STATUS: f32 = 271.0;
const MSG_GIMBAL_MANAGER_INFORMATION: f32 = 280.0;
const MSG_GIMBAL_MANAGER_STATUS: f32 = 281.0;
const MSG_GIMBAL_DEVICE_ATTITUDE_STATUS: f32 = 285.0;
const MSG_MOUNT_STATUS: f32 = 158.0;

/// Rounds of asking for gimbal managers and cameras, and the wait after each.
const SEARCH_ROUNDS: u32 = 3;
const SEARCH_WAIT: Duration = Duration::from_millis(1200);
/// Rounds after the vehicle restarted: its gimbal and camera may start slower
/// than the autopilot, and those known from before don't end the search.
const RESTART_ROUNDS: u32 = 10;
/// An attitude older than this is not shown.
const ATTITUDE_STALE: Duration = Duration::from_secs(3);
/// Fastest a stream of aiming commands goes out.
const STREAM_PERIOD: Duration = Duration::from_millis(80);
/// A stick that was quiet for this long has let go, also when its stop never
/// came: something else may have turned the gimbal since.
const STICK_QUIET: Duration = Duration::from_millis(500);

/// Which protocol a gimbal or camera is driven with.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Protocol {
    /// Gimbal protocol v2 / camera protocol v2.
    V2,
    /// MAV_CMD_DO_MOUNT_CONTROL / MAV_CMD_DO_DIGICAM_CONTROL.
    V1,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum Search {
    /// Nobody asked yet.
    #[default]
    Idle,
    Searching,
    Done,
}

/// A gimbal or camera: the component that answers for it, and its id there.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct PartRef {
    pub comp: u8,
    pub device: u8,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct GimbalView {
    pub comp: u8,
    pub device: u8,
    pub protocol: Protocol,
    /// Limits, degrees. Yaw is relative to the vehicle's nose.
    pub pitch_min: f32,
    pub pitch_max: f32,
    pub yaw_min: f32,
    pub yaw_max: f32,
    pub has_pitch: bool,
    pub has_yaw: bool,
    pub can_retract: bool,
    pub can_neutral: bool,
    /// Can hold its heading relative to north while the vehicle turns.
    pub can_lock: bool,
    /// Where it points now, degrees (yaw relative to the nose), when reported.
    pub pitch: Option<f32>,
    pub yaw: Option<f32>,
    /// Yaw held relative to north.
    pub locked: bool,
    pub retracted: bool,
    /// Another ground station or controller has control of it (its system id).
    pub controller: Option<u8>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct CameraView {
    pub comp: u8,
    pub device: u8,
    pub protocol: Protocol,
    /// Vendor and model, when the camera says.
    pub name: String,
    pub can_photo: bool,
    pub can_video: bool,
    pub has_modes: bool,
    pub can_zoom: bool,
    pub can_focus: bool,
    /// "image", "video" or "survey", when the camera reports it.
    pub mode: Option<&'static str>,
    /// 0..100, when reported.
    pub zoom: Option<f32>,
    pub recording: bool,
    /// Length of the recording so far, ms.
    pub recording_ms: u32,
    /// Pictures taken, when reported (-1 unknown).
    pub images: i32,
    /// Settings from the camera's definition file: whether there is one and
    /// how loading it went. The settings themselves come from `camera_settings`.
    pub settings: crate::camera_settings::DefStatus,
    /// Its storage (SD cards...), when it reports any.
    pub storage: Vec<crate::camera_settings::StorageView>,
    /// Field of view now, degrees (horizontal, vertical), when the camera
    /// reports it (CAMERA_FOV_STATUS, else its sensor size and focal length).
    pub hfov: Option<f32>,
    pub vfov: Option<f32>,
    /// Object tracking it offers (CAMERA_CAP_FLAGS_HAS_TRACKING_*): click a
    /// spot, draw a box, and report the object's position on the ground.
    pub can_track_point: bool,
    pub can_track_rect: bool,
    pub can_track_geo: bool,
    pub tracking: crate::camera_track::TrackingView,
}

#[derive(Debug, Clone, PartialEq, Serialize, Default)]
pub struct PayloadView {
    pub sysid: u8,
    pub search: Search,
    pub gimbals: Vec<GimbalView>,
    pub cameras: Vec<CameraView>,
}

/// Gimbal targets from the panel or a joystick.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum GimbalMode {
    Retract,
    Neutral,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", content = "value", rename_all = "snake_case")]
pub enum Zoom {
    /// -1 zoom out, 0 stop, 1 zoom in (continuous, while held).
    Step(i8),
    /// 0..100 % of the range.
    Level(f32),
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", content = "value", rename_all = "snake_case")]
pub enum Focus {
    /// -1 focus nearer, 0 stop, 1 further (continuous, while held).
    Step(i8),
    Auto,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CameraModeName {
    Image,
    Video,
}

#[derive(Debug, Clone, Copy, PartialEq)]
struct Attitude {
    /// Kept so the picture's orientation is known past nadir (pitch -100° is
    /// pitch -80°, yaw 180°, roll 180°).
    roll: f32,
    pitch: f32,
    yaw: f32,
    /// Yaw is relative to north (else to the nose).
    earth: bool,
    /// The device says it is retracted (ArduPilot sets this here, not in
    /// GIMBAL_MANAGER_STATUS).
    retracted: bool,
    at: Instant,
}

#[derive(Debug, Clone)]
struct GimbalState {
    comp: u8,
    device: u8,
    caps: u32,
    pitch_min: f32,
    pitch_max: f32,
    yaw_min: f32,
    yaw_max: f32,
    /// GIMBAL_MANAGER_STATUS flags.
    flags: Option<u32>,
    primary: (u8, u8),
}

#[derive(Debug, Clone)]
pub(crate) struct CameraState {
    pub(crate) comp: u8,
    pub(crate) device: u8,
    /// Its number came from the lens id, see [`camera_number`].
    by_lens: bool,
    flags: u32,
    pub(crate) name: String,
    /// CAMERA_INFORMATION's definition file and its version.
    pub(crate) uri: String,
    pub(crate) def_version: u16,
    pub(crate) def: crate::camera_settings::DefSlot,
    mode: Option<CameraMode>,
    zoom: Option<f32>,
    recording: bool,
    recording_ms: u32,
    /// It has said "recording" at least once, so its "not recording" counts.
    reports_video: bool,
    status_at: Instant,
    images: i32,
    /// CAMERA_FOV_STATUS, degrees.
    fov: Option<(f32, f32)>,
    /// From CAMERA_INFORMATION's sensor size and focal length, degrees.
    lens_fov: Option<(f32, f32)>,
    /// Object tracking: what we started and what the camera reports.
    pub(crate) track: crate::camera_track::TrackState,
}

impl CameraState {
    /// The vehicle doesn't say whether this camera records: `recording` is
    /// what we asked for last.
    fn assumed_recording(&self) -> bool {
        self.comp == AUTOPILOT && !self.reports_video
    }
}

/// The number of a camera on component `comp`. ArduPilot up to 4.7 leaves
/// `camera_device_id` out and tells its cameras apart by the lens id, which
/// counts from 0 (AP_Camera_Backend::send_camera_information).
fn camera_number(comp: u8, device: u8, lens_id: u8) -> u8 {
    if comp == AUTOPILOT && device == 0 && (1..AUTOPILOT_CAMERAS).contains(&lens_id) {
        lens_id + 1
    } else {
        device
    }
}

/// Payload state of the active vehicle.
#[derive(Debug, Default)]
pub struct Store {
    pub(crate) sysid: u8,
    search: Search,
    /// Which search is the current one: one begun before a restart stops.
    search_id: u32,
    /// The vehicle restarted since the last search.
    after_restart: bool,
    gimbals: Vec<GimbalState>,
    pub(crate) cameras: Vec<CameraState>,
    /// Latest attitude per gimbal device id.
    attitudes: Vec<(u8, Attitude)>,
    /// We asked to be the gimbals' primary controller (v2).
    in_control: bool,
    /// Yaw lock the operator picked (v2), sent with every aiming command.
    lock: bool,
    /// Mount protocol: where we last aimed, to move from with rates.
    v1_target: Option<(f32, f32)>,
    /// PX4's gimbal manager: where the stick has moved the aim to so far, and
    /// whether its yaw is a bearing (yaw lock). None while nobody moves it.
    px4_target: Option<(f32, f32, bool)>,
    last_stream: Option<Instant>,
    last_status_ask: Option<Instant>,
    /// Tracking we started, by vehicle, component and camera, kept while
    /// another vehicle is shown: a camera that reports no status (ArduPilot's
    /// ViewPro and Topotek drivers) keeps tracking, and must still offer Stop
    /// when its vehicle is shown again.
    kept_tracks: Vec<(u8, u8, u8, crate::camera_track::TrackKind)>,
    /// Recordings we started on cameras that never report them, by vehicle,
    /// component and camera, with the start: kept the same way.
    kept_recordings: Vec<(u8, u8, u8, Instant)>,
    /// What goes on until it is told to stop, with the message that stops it
    /// (see [`Gcs::payload_let_go`]).
    running: Vec<(Running, MavMessage)>,
}

/// A movement a gimbal or camera keeps up by itself once started.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Running {
    Gimbal,
    Zoom,
    Focus,
}

/// COMMAND_LONG to a component of a vehicle.
fn command_msg(sys: u8, comp: u8, cmd: MavCmd, p: [f32; 7]) -> MavMessage {
    MavMessage::COMMAND_LONG(COMMAND_LONG_DATA {
        param1: p[0],
        param2: p[1],
        param3: p[2],
        param4: p[3],
        param5: p[4],
        param6: p[5],
        param7: p[6],
        command: cmd,
        target_system: sys,
        target_component: comp,
        confirmation: 0,
    })
}

impl Store {
    /// Forget what belonged to another vehicle, except tracking we started.
    fn for_vehicle(&mut self, sysid: u8) {
        if self.sysid != sysid {
            let mut kept = std::mem::take(&mut self.kept_tracks);
            let old = self.sysid;
            kept.retain(|k| k.0 != old);
            kept.extend(
                self.cameras
                    .iter()
                    .filter_map(|c| Some((old, c.comp, c.device, c.track.requested?))),
            );
            let mut recordings = std::mem::take(&mut self.kept_recordings);
            recordings.retain(|k| k.0 != old);
            recordings.extend(
                self.cameras
                    .iter()
                    .filter(|c| c.recording && c.assumed_recording())
                    .map(|c| (old, c.comp, c.device, c.status_at)),
            );
            *self = Store {
                sysid,
                search_id: self.search_id.wrapping_add(1),
                kept_tracks: kept,
                kept_recordings: recordings,
                running: std::mem::take(&mut self.running),
                ..Default::default()
            };
        }
    }

    /// The vehicle restarted: it knows nothing of the control we had or of the
    /// message rates we asked for, and may have a gimbal it didn't have before.
    pub(crate) fn restarted(&mut self, sysid: u8) {
        if self.sysid == sysid {
            self.in_control = false;
            self.v1_target = None;
            self.search = Search::Idle;
            self.search_id = self.search_id.wrapping_add(1);
            self.after_restart = true;
            for c in &mut self.cameras {
                // Nothing will say that these stopped.
                if c.assumed_recording() {
                    c.recording = false;
                }
                c.reports_video = false;
            }
        }
    }

    /// Begin a search: its id and rounds. None while one is running.
    fn begin_search(&mut self) -> Option<(u32, u32)> {
        if self.search == Search::Searching {
            return None;
        }
        self.search = Search::Searching;
        self.search_id = self.search_id.wrapping_add(1);
        let rounds = if std::mem::take(&mut self.after_restart) {
            RESTART_ROUNDS
        } else {
            SEARCH_ROUNDS
        };
        Some((self.search_id, rounds))
    }

    /// Tracking this ground station started before on camera `comp`/`device`
    /// of the shown vehicle, taken back from the kept list.
    fn take_kept_track(&mut self, comp: u8, device: u8) -> Option<crate::camera_track::TrackKind> {
        let sysid = self.sysid;
        let i = self
            .kept_tracks
            .iter()
            .position(|k| k.0 == sysid && k.1 == comp && k.2 == device)?;
        Some(self.kept_tracks.remove(i).3)
    }

    /// Whether another camera of component `comp` (not `device`) still
    /// tracks for us: (needs the image status, needs the geo status).
    pub(crate) fn tracking_on(&self, comp: u8, device: u8) -> (bool, bool) {
        let mut out = (false, false);
        for c in self
            .cameras
            .iter()
            .filter(|c| c.comp == comp && c.device != device)
        {
            if c.track.requested.is_some() {
                out.0 = true;
                out.1 |= CameraCapFlags::from_bits_truncate(c.flags)
                    .contains(CameraCapFlags::CAMERA_CAP_FLAGS_HAS_TRACKING_GEO_STATUS);
            }
        }
        out
    }

    pub(crate) fn apply(&mut self, hdr: &MavHeader, msg: &MavMessage, now: Instant) {
        let comp = hdr.component_id;
        match msg {
            MavMessage::GIMBAL_MANAGER_INFORMATION(m) => {
                let g = GimbalState {
                    comp,
                    device: m.gimbal_device_id,
                    caps: m.cap_flags.bits(),
                    pitch_min: deg_or(m.pitch_min, -90.0),
                    pitch_max: deg_or(m.pitch_max, 30.0),
                    yaw_min: deg_or(m.yaw_min, -180.0),
                    yaw_max: deg_or(m.yaw_max, 180.0),
                    flags: None,
                    primary: (0, 0),
                };
                match self
                    .gimbals
                    .iter_mut()
                    .find(|x| x.comp == comp && x.device == g.device)
                {
                    Some(x) => {
                        let (flags, primary) = (x.flags, x.primary);
                        *x = GimbalState {
                            flags,
                            primary,
                            ..g
                        };
                    }
                    None => self.gimbals.push(g),
                }
            }
            MavMessage::GIMBAL_MANAGER_STATUS(m) => {
                let one = self.gimbals.len() == 1;
                if let Some(g) = self
                    .gimbals
                    .iter_mut()
                    .find(|x| (x.comp == comp && x.device == m.gimbal_device_id) || one)
                {
                    g.flags = Some(m.flags.bits());
                    let was = g.primary.0;
                    g.primary = (m.primary_control_sysid, m.primary_control_compid);
                    // Nobody has control any more (another station had it and
                    // let go): ask for it again before the next command. A
                    // manager that never names anyone isn't asked each time.
                    if was != 0 && g.primary.0 == 0 {
                        self.in_control = false;
                    }
                }
            }
            MavMessage::GIMBAL_DEVICE_ATTITUDE_STATUS(m) => {
                let Some((roll, pitch, yaw)) = euler(m.q) else {
                    return;
                };
                let f = m.flags.bits();
                let in_vehicle =
                    f & GimbalDeviceFlags::GIMBAL_DEVICE_FLAGS_YAW_IN_VEHICLE_FRAME.bits() != 0;
                let earth = !in_vehicle
                    && f & (GimbalDeviceFlags::GIMBAL_DEVICE_FLAGS_YAW_IN_EARTH_FRAME.bits()
                        | GimbalDeviceFlags::GIMBAL_DEVICE_FLAGS_YAW_LOCK.bits())
                        != 0;
                // A gimbal device that is its own component reports id 0.
                let id = if m.gimbal_device_id != 0 {
                    m.gimbal_device_id
                } else {
                    comp
                };
                self.set_attitude(
                    id,
                    Attitude {
                        roll,
                        pitch,
                        yaw,
                        earth,
                        retracted: f & GimbalDeviceFlags::GIMBAL_DEVICE_FLAGS_RETRACT.bits() != 0,
                        at: now,
                    },
                );
            }
            MavMessage::MOUNT_STATUS(m) => {
                // Mount protocol: centidegrees, yaw relative to the nose. It has
                // no retract flag, so keep what the device status last said.
                let retracted = self
                    .attitudes
                    .iter()
                    .find(|x| x.0 == 1)
                    .is_some_and(|x| x.1.retracted);
                self.set_attitude(
                    1,
                    Attitude {
                        roll: m.pointing_b as f32 / 100.0,
                        pitch: m.pointing_a as f32 / 100.0,
                        yaw: m.pointing_c as f32 / 100.0,
                        earth: false,
                        retracted,
                        at: now,
                    },
                );
            }
            MavMessage::CAMERA_INFORMATION(m) => {
                let name = [text(&m.vendor_name), text(&m.model_name)]
                    .into_iter()
                    .filter(|s| !s.is_empty())
                    .collect::<Vec<_>>()
                    .join(" ");
                let uri = text(&m.cam_definition_uri[..]);
                let device = camera_number(comp, m.camera_device_id, m.lens_id);
                let c = CameraState {
                    comp,
                    device,
                    by_lens: device != m.camera_device_id,
                    flags: m.flags.bits(),
                    name,
                    uri,
                    def_version: m.cam_definition_version,
                    def: Default::default(),
                    mode: None,
                    zoom: None,
                    recording: false,
                    recording_ms: 0,
                    reports_video: false,
                    status_at: now,
                    images: -1,
                    fov: None,
                    lens_fov: lens_fov(m.sensor_size_h, m.sensor_size_v, m.focal_length),
                    track: Default::default(),
                };
                match self
                    .cameras
                    .iter_mut()
                    .find(|x| x.comp == comp && x.device == c.device)
                {
                    Some(x) => {
                        x.flags = c.flags;
                        x.name = c.name;
                        x.lens_fov = c.lens_fov;
                        // Another file (or version of it): load it again.
                        if x.uri != c.uri || x.def_version != c.def_version {
                            x.uri = c.uri;
                            x.def_version = c.def_version;
                            x.def = Default::default();
                        }
                    }
                    None => {
                        let mut c = c;
                        if let Some(k) = self.take_kept_track(c.comp, c.device) {
                            c.track.resumed(k);
                        }
                        let key = (self.sysid, c.comp, c.device);
                        let kept = &mut self.kept_recordings;
                        if let Some(i) = kept.iter().position(|k| (k.0, k.1, k.2) == key) {
                            c.recording = true;
                            c.status_at = kept.remove(i).3;
                        }
                        self.cameras.push(c)
                    }
                }
            }
            MavMessage::CAMERA_SETTINGS(m) => {
                if let Some(c) = self.camera_from(comp, m.camera_device_id) {
                    c.mode = Some(m.mode_id);
                    c.zoom = m
                        .zoomLevel
                        .is_finite()
                        .then_some(m.zoomLevel.clamp(0.0, 100.0));
                }
            }
            MavMessage::CAMERA_FOV_STATUS(m) => {
                let ok = |v: f32| v.is_finite() && v > 0.5 && v < 179.5;
                if let Some(c) = self.camera_from(comp, m.camera_device_id) {
                    c.fov = (ok(m.hfov) && ok(m.vfov)).then_some((m.hfov, m.vfov));
                }
            }
            MavMessage::CAMERA_TRACKING_IMAGE_STATUS(m) => {
                if let Some(c) = self.camera_from(comp, m.camera_device_id) {
                    c.track.on_image(m, now);
                }
            }
            MavMessage::CAMERA_TRACKING_GEO_STATUS(m) => {
                if let Some(c) = self.camera_from(comp, m.camera_device_id) {
                    c.track.on_geo(m, now);
                }
            }
            MavMessage::CAMERA_CAPTURE_STATUS(m) => {
                if let Some(c) = self.camera_from(comp, m.camera_device_id) {
                    c.images = m.image_count;
                    let recording = m.video_status == 1;
                    c.reports_video |= recording;
                    // ArduPilot answers for cameras on its own ports and
                    // scripts, and always says "not recording" for them
                    // (AP_Camera_Backend::send_camera_capture_status). Go by
                    // what it accepted, or Stop would never be offered.
                    if recording || !c.assumed_recording() {
                        c.recording = recording;
                        c.recording_ms = m.recording_time_ms;
                        c.status_at = now;
                    }
                }
            }
            MavMessage::PARAM_EXT_VALUE(_)
            | MavMessage::PARAM_EXT_ACK(_)
            | MavMessage::STORAGE_INFORMATION(_) => {
                // Settings and storage belong to the component's camera.
                if let Some(c) = self.cameras.iter_mut().find(|c| c.comp == comp) {
                    c.def.apply(msg, now);
                }
            }
            _ => {}
        }
    }

    fn set_attitude(&mut self, id: u8, a: Attitude) {
        match self.attitudes.iter_mut().find(|x| x.0 == id) {
            Some(x) => x.1 = a,
            None => self.attitudes.push((id, a)),
        }
    }

    /// The camera a status message from `comp` is about: by its id, or the
    /// only camera that component has. None when it could be about several.
    fn camera_from(&mut self, comp: u8, device: u8) -> Option<&mut CameraState> {
        let n = self.cameras.iter().filter(|c| c.comp == comp).count();
        let numberless = |c: &CameraState| c.comp == comp && c.by_lens;
        if device == 0 && n > 1 && self.cameras.iter().any(numberless) {
            return None;
        }
        self.cameras
            .iter_mut()
            .find(|c| c.comp == comp && (c.device == device || n == 1))
    }

    /// The number to command an autopilot's camera by, 0 for "all" or "the
    /// only one".
    fn command_number(&self, comp: u8, device: u8) -> u8 {
        let mut on = self.cameras.iter().filter(|c| c.comp == comp);
        if comp != AUTOPILOT || !on.clone().any(|c| c.by_lens) {
            return device;
        }
        match on.nth(1) {
            // The first of several says nothing about its number.
            Some(_) => device.max(1),
            None => 0,
        }
    }

    /// Tracking state of camera `device` on component `comp`.
    pub(crate) fn track_of(
        &mut self,
        comp: u8,
        device: u8,
    ) -> Option<&mut crate::camera_track::TrackState> {
        self.cameras
            .iter_mut()
            .find(|c| c.comp == comp && c.device == device)
            .map(|c| &mut c.track)
    }

    /// The roll gimbal `device` reports now (degrees), while fresh.
    pub(crate) fn reported_roll(&self, device: u8) -> Option<f32> {
        self.attitude(device, Instant::now()).map(|a| a.roll)
    }

    /// The attitude of gimbal `device`, or the only one reported.
    fn attitude(&self, device: u8, now: Instant) -> Option<Attitude> {
        let a = self
            .attitudes
            .iter()
            .find(|x| x.0 == device)
            .or_else(|| (self.attitudes.len() == 1).then(|| &self.attitudes[0]))
            .map(|x| x.1)?;
        (now.duration_since(a.at) < ATTITUDE_STALE).then_some(a)
    }
}

/// The vehicle's own parameters, as far as payload detection needs them.
pub(crate) struct Fallback {
    pub firmware: Firmware,
    pub autopilot: u8,
    /// Mount type (ArduPilot) or mount input mode (PX4).
    pub mount: Option<f64>,
    pub trigger: Option<f64>,
    /// Pitch and yaw limits, degrees, when the parameters give them.
    pub pitch: Option<(f32, f32)>,
    pub yaw: Option<(f32, f32)>,
}

impl Fallback {
    /// Ask for MOUNT_STATUS only for a mount the panel drives with protocol v1:
    /// no gimbal manager answered and the parameters set a mount up.
    fn wants_mount_status(&self, managers: usize) -> bool {
        managers == 0 && self.mount_v1()
    }

    fn mount_v1(&self) -> bool {
        match (self.firmware, self.mount) {
            (Firmware::ArduPilot, Some(t)) => t > 0.0,
            // MNT_MODE_IN 2 and 3: MAVLink gimbal protocol v1.
            (Firmware::Px4, Some(m)) => m == 2.0 || m == 3.0,
            _ => false,
        }
    }

    fn trigger_v1(&self) -> bool {
        matches!(self.firmware, Firmware::ArduPilot | Firmware::Px4)
            && self.trigger.is_some_and(|t| t > 0.0)
    }
}

/// What the panel shows, from the messages heard and the vehicle's parameters.
pub(crate) fn view(s: &Store, fb: &Fallback, heading: f32, now: Instant) -> PayloadView {
    let mut gimbals: Vec<GimbalView> = s
        .gimbals
        .iter()
        .map(|g| {
            let caps = GimbalManagerCapFlags::from_bits_truncate(g.caps);
            let has = |f: GimbalManagerCapFlags| caps.contains(f);
            let flags = g.flags.unwrap_or(0);
            let att = s.attitude(g.device, now);
            let us = (our_sysid(), GCS_COMPID);
            let controller = (g.primary.0 != 0 && g.primary.0 != s.sysid && g.primary != us)
                .then_some(g.primary.0);
            GimbalView {
                comp: g.comp,
                device: g.device,
                protocol: Protocol::V2,
                pitch_min: g.pitch_min,
                pitch_max: g.pitch_max,
                yaw_min: g.yaw_min,
                yaw_max: g.yaw_max,
                has_pitch: has(GimbalManagerCapFlags::GIMBAL_MANAGER_CAP_FLAGS_HAS_PITCH_AXIS),
                has_yaw: has(GimbalManagerCapFlags::GIMBAL_MANAGER_CAP_FLAGS_HAS_YAW_AXIS),
                can_retract: has(GimbalManagerCapFlags::GIMBAL_MANAGER_CAP_FLAGS_HAS_RETRACT),
                can_neutral: has(GimbalManagerCapFlags::GIMBAL_MANAGER_CAP_FLAGS_HAS_NEUTRAL),
                can_lock: has(GimbalManagerCapFlags::GIMBAL_MANAGER_CAP_FLAGS_HAS_YAW_LOCK),
                pitch: att.map(|a| a.pitch),
                yaw: att.map(|a| nose_yaw(a, heading)),
                locked: match g.flags {
                    Some(f) => f & GimbalManagerFlags::GIMBAL_MANAGER_FLAGS_YAW_LOCK.bits() != 0,
                    None => s.lock,
                },
                retracted: flags & GimbalManagerFlags::GIMBAL_MANAGER_FLAGS_RETRACT.bits() != 0
                    || att.is_some_and(|a| a.retracted),
                controller,
            }
        })
        .collect();
    if gimbals.is_empty() && fb.mount_v1() {
        let att = s.attitude(1, now);
        let (pitch_min, pitch_max) = fb.pitch.unwrap_or((-90.0, 30.0));
        let (yaw_min, yaw_max) = fb.yaw.unwrap_or((-180.0, 180.0));
        gimbals.push(GimbalView {
            comp: fb.autopilot,
            device: 1,
            protocol: Protocol::V1,
            pitch_min,
            pitch_max,
            yaw_min,
            yaw_max,
            has_pitch: true,
            has_yaw: yaw_max > yaw_min,
            can_retract: true,
            can_neutral: true,
            can_lock: false,
            pitch: att.map(|a| a.pitch),
            yaw: att.map(|a| nose_yaw(a, heading)),
            locked: false,
            retracted: false,
            controller: None,
        });
    }
    let mut cameras: Vec<CameraView> = s
        .cameras
        .iter()
        .map(|c| {
            let mut f = CameraCapFlags::from_bits_truncate(c.flags);
            // Firmware that doesn't number its cameras zooms, focuses and
            // tracks with the first one, whichever is asked for.
            if c.by_lens
                && s.cameras
                    .iter()
                    .any(|x| x.comp == c.comp && x.device < c.device)
            {
                f.remove(
                    CameraCapFlags::CAMERA_CAP_FLAGS_HAS_BASIC_ZOOM
                        | CameraCapFlags::CAMERA_CAP_FLAGS_HAS_BASIC_FOCUS,
                );
                // Tracking started before the first camera was heard can
                // still be stopped.
                if c.track.requested.is_none() {
                    f.remove(
                        CameraCapFlags::CAMERA_CAP_FLAGS_HAS_TRACKING_POINT
                            | CameraCapFlags::CAMERA_CAP_FLAGS_HAS_TRACKING_RECTANGLE
                            | CameraCapFlags::CAMERA_CAP_FLAGS_HAS_TRACKING_GEO_STATUS,
                    );
                }
            }
            let elapsed = if c.recording {
                now.duration_since(c.status_at).as_millis() as u32
            } else {
                0
            };
            CameraView {
                comp: c.comp,
                device: c.device,
                protocol: Protocol::V2,
                name: c.name.clone(),
                can_photo: f.contains(CameraCapFlags::CAMERA_CAP_FLAGS_CAPTURE_IMAGE),
                can_video: f.contains(CameraCapFlags::CAMERA_CAP_FLAGS_CAPTURE_VIDEO),
                has_modes: f.contains(CameraCapFlags::CAMERA_CAP_FLAGS_HAS_MODES),
                can_zoom: f.contains(CameraCapFlags::CAMERA_CAP_FLAGS_HAS_BASIC_ZOOM),
                can_focus: f.contains(CameraCapFlags::CAMERA_CAP_FLAGS_HAS_BASIC_FOCUS),
                mode: c.mode.map(|m| match m {
                    CameraMode::CAMERA_MODE_IMAGE => "image",
                    CameraMode::CAMERA_MODE_VIDEO => "video",
                    _ => "survey",
                }),
                zoom: c.zoom,
                recording: c.recording,
                recording_ms: c.recording_ms.saturating_add(elapsed),
                images: c.images,
                settings: c.def.status_for(&c.uri),
                storage: c.def.storage.clone(),
                hfov: c.fov.or(c.lens_fov).map(|f| f.0),
                vfov: c.fov.or(c.lens_fov).map(|f| f.1),
                can_track_point: f.contains(CameraCapFlags::CAMERA_CAP_FLAGS_HAS_TRACKING_POINT),
                can_track_rect: f.contains(CameraCapFlags::CAMERA_CAP_FLAGS_HAS_TRACKING_RECTANGLE),
                can_track_geo: f.contains(CameraCapFlags::CAMERA_CAP_FLAGS_HAS_TRACKING_GEO_STATUS),
                tracking: c.track.view(now),
            }
        })
        .collect();
    if cameras.is_empty() && fb.trigger_v1() {
        cameras.push(CameraView {
            comp: fb.autopilot,
            device: 0,
            protocol: Protocol::V1,
            name: String::new(),
            can_photo: true,
            can_video: false,
            has_modes: false,
            can_zoom: false,
            can_focus: false,
            mode: None,
            zoom: None,
            recording: false,
            recording_ms: 0,
            images: -1,
            settings: Default::default(),
            storage: Vec::new(),
            hfov: None,
            vfov: None,
            can_track_point: false,
            can_track_rect: false,
            can_track_geo: false,
            tracking: Default::default(),
        });
    }
    PayloadView {
        sysid: s.sysid,
        search: s.search,
        gimbals,
        cameras,
    }
}

/// Yaw relative to the nose, -180..180.
fn nose_yaw(a: Attitude, heading: f32) -> f32 {
    let y = if a.earth { a.yaw - heading } else { a.yaw };
    wrap180(y)
}

/// A gimbal with only a tilt axis: the pitch that brings a spot `y` (-1..1,
/// down positive) to the picture's centre line.
pub(crate) fn tilt_from_image(pitch: f32, y: f32, vfov: f32) -> f32 {
    let b = y as f64 * (vfov.to_radians() as f64 / 2.0).tan();
    pitch - b.atan().to_degrees() as f32
}

/// Field of view from a sensor size and focal length (mm), degrees.
fn lens_fov(w: f32, h: f32, focal: f32) -> Option<(f32, f32)> {
    let ok = |v: f32| v.is_finite() && v > 0.0;
    if !ok(w) || !ok(h) || !ok(focal) {
        return None;
    }
    let f = |s: f32| 2.0 * (s / (2.0 * focal)).atan().to_degrees();
    Some((f(w), f(h)))
}

/// Where a gimbal must point so the spot at `x`, `y` in its picture (-1..1,
/// right and down positive) comes to the centre. It now points at `roll`,
/// `pitch` (up positive) and `yaw`, degrees. The ray through the spot is
/// turned with the camera's whole attitude and its pitch and yaw read back,
/// so it also holds looking straight down and past it, where adding angles
/// goes wrong.
pub(crate) fn aim_from_image(
    roll: f32,
    pitch: f32,
    yaw: f32,
    x: f32,
    y: f32,
    hfov: f32,
    vfov: f32,
) -> (f32, f32) {
    let (p, w) = (pitch.to_radians() as f64, yaw.to_radians() as f64);
    let a = x as f64 * (hfov.to_radians() as f64 / 2.0).tan();
    let b = y as f64 * (vfov.to_radians() as f64 / 2.0).tan();
    // The camera's forward, right and down axes (turned by yaw, pitch, then
    // roll) in a north-east-down frame turned with the vehicle's yaw.
    let rl = roll.to_radians() as f64;
    let (sr, cr) = (rl.sin(), rl.cos());
    let (sp, cp, sw, cw) = (p.sin(), p.cos(), w.sin(), w.cos());
    let fwd = [cp * cw, cp * sw, -sp];
    let right = [sr * sp * cw - cr * sw, sr * sp * sw + cr * cw, sr * cp];
    let down = [cr * sp * cw + sr * sw, cr * sp * sw - sr * cw, cr * cp];
    let r: Vec<f64> = (0..3)
        .map(|i| fwd[i] + a * right[i] + b * down[i])
        .collect();
    let flat = r[0].hypot(r[1]);
    let new_pitch = (-r[2]).atan2(flat).to_degrees() as f32;
    // Straight up or down, the yaw is free: keep it.
    let new_yaw = if flat < 1e-6 {
        yaw
    } else {
        wrap180(r[1].atan2(r[0]).to_degrees() as f32)
    };
    (new_pitch, new_yaw)
}

pub(crate) fn wrap180(d: f32) -> f32 {
    let r = (d + 180.0).rem_euclid(360.0) - 180.0;
    if r == -180.0 {
        180.0
    } else {
        r
    }
}

/// Radians from the vehicle to degrees, or `default` when not given.
fn deg_or(rad: f32, default: f32) -> f32 {
    if rad.is_finite() {
        (rad.to_degrees() * 10.0).round() / 10.0
    } else {
        default
    }
}

/// Pitch and yaw in degrees from an attitude quaternion (w, x, y, z).
#[cfg(test)]
pub(crate) fn pitch_yaw(q: [f32; 4]) -> Option<(f32, f32)> {
    euler(q).map(|(_, p, y)| (p, y))
}

/// Roll, pitch and yaw in degrees from a quaternion (w, x, y, z).
pub(crate) fn euler(q: [f32; 4]) -> Option<(f32, f32, f32)> {
    if q.iter().any(|v| !v.is_finite()) || q.iter().all(|v| *v == 0.0) {
        return None;
    }
    let [w, x, y, z] = q;
    let roll = (2.0 * (w * x + y * z)).atan2(1.0 - 2.0 * (x * x + y * y));
    let pitch = (2.0 * (w * y - z * x)).clamp(-1.0, 1.0).asin();
    let yaw = (2.0 * (w * z + x * y)).atan2(1.0 - 2.0 * (y * y + z * z));
    Some((roll.to_degrees(), pitch.to_degrees(), yaw.to_degrees()))
}

/// The quaternion (w, x, y, z) of a pitch and yaw in degrees, level in roll.
fn quat(pitch: f32, yaw: f32) -> [f32; 4] {
    let (p, y) = (pitch.to_radians() / 2.0, yaw.to_radians() / 2.0);
    [
        p.cos() * y.cos(),
        -p.sin() * y.sin(),
        p.sin() * y.cos(),
        p.cos() * y.sin(),
    ]
}

fn text(b: &[u8]) -> String {
    let end = b.iter().position(|c| *c == 0).unwrap_or(b.len());
    String::from_utf8_lossy(&b[..end]).trim().to_string()
}

impl Gcs {
    pub(crate) fn payload_on_message(&self, hdr: &MavHeader, msg: &MavMessage) {
        if !matches!(
            msg,
            MavMessage::GIMBAL_MANAGER_INFORMATION(_)
                | MavMessage::GIMBAL_MANAGER_STATUS(_)
                | MavMessage::GIMBAL_DEVICE_ATTITUDE_STATUS(_)
                | MavMessage::MOUNT_STATUS(_)
                | MavMessage::CAMERA_INFORMATION(_)
                | MavMessage::CAMERA_SETTINGS(_)
                | MavMessage::CAMERA_CAPTURE_STATUS(_)
                | MavMessage::CAMERA_FOV_STATUS(_)
                | MavMessage::CAMERA_TRACKING_IMAGE_STATUS(_)
                | MavMessage::CAMERA_TRACKING_GEO_STATUS(_)
                | MavMessage::PARAM_EXT_VALUE(_)
                | MavMessage::PARAM_EXT_ACK(_)
                | MavMessage::STORAGE_INFORMATION(_)
        ) {
            return;
        }
        let mut s = self.inner.payload.lock().unwrap();
        s.for_vehicle(hdr.system_id as u8);
        s.apply(hdr, msg, Instant::now());
    }

    fn fallback(&self) -> Fallback {
        let fw = self.firmware();
        let p = |n: &str| self.param(n);
        let (mount, trigger, pitch, yaw) = match fw {
            Firmware::ArduPilot => {
                let pair = |a: &str, b: &str, scale: f64| {
                    Some(((p(a)? * scale) as f32, (p(b)? * scale) as f32))
                };
                let new = p("MNT1_TYPE").is_some();
                (
                    p("MNT1_TYPE").or_else(|| p("MNT_TYPE")),
                    p("CAM1_TYPE"),
                    if new {
                        pair("MNT1_PITCH_MIN", "MNT1_PITCH_MAX", 1.0)
                    } else {
                        pair("MNT_ANGMIN_TIL", "MNT_ANGMAX_TIL", 0.01)
                    },
                    if new {
                        pair("MNT1_YAW_MIN", "MNT1_YAW_MAX", 1.0)
                    } else {
                        pair("MNT_ANGMIN_PAN", "MNT_ANGMAX_PAN", 0.01)
                    },
                )
            }
            Firmware::Px4 => (p("MNT_MODE_IN"), p("TRIG_MODE"), None, None),
            _ => (None, None, None, None),
        };
        Fallback {
            firmware: fw,
            autopilot: self.target().1,
            mount,
            trigger,
            pitch: pitch.filter(|(a, b)| b > a),
            yaw: yaw.filter(|(a, b)| b > a),
        }
    }

    /// The active vehicle's gimbals and cameras. The first call for a vehicle
    /// starts looking for them.
    pub fn payload(&self) -> PayloadView {
        let (sys, _) = self.target();
        if sys == 0 {
            return PayloadView::default();
        }
        let start = {
            let mut s = self.inner.payload.lock().unwrap();
            s.for_vehicle(sys);
            s.search == Search::Idle
        };
        if start && !self.is_replaying() {
            self.payload_search();
        }
        self.keep_capture_status();
        self.load_camera_definitions();
        let fb = self.fallback();
        let heading = self.telemetry().heading;
        let s = self.inner.payload.lock().unwrap();
        view(&s, &fb, heading, Instant::now())
    }

    /// Look (again) for gimbal managers and cameras on the active vehicle.
    pub fn payload_search(&self) {
        let (sys, _) = self.target();
        if sys == 0 || self.is_replaying() {
            return;
        }
        let begun = {
            let mut s = self.inner.payload.lock().unwrap();
            s.for_vehicle(sys);
            s.begin_search()
        };
        let Some((id, rounds)) = begun else {
            return;
        };
        let me = self.clone();
        thread::spawn(move || {
            for round in 0..rounds {
                if me.target().0 != sys {
                    return;
                }
                // Every component: target component 0.
                me.request_message(0, MSG_GIMBAL_MANAGER_INFORMATION);
                me.request_message(0, MSG_CAMERA_INFORMATION);
                thread::sleep(SEARCH_WAIT);
                let s = me.inner.payload.lock().unwrap();
                if s.sysid != sys || s.search_id != id {
                    return;
                }
                let any = !s.gimbals.is_empty() || !s.cameras.is_empty();
                if round > 0 && any && rounds == SEARCH_ROUNDS {
                    break;
                }
            }
            let (gimbals, cameras) = {
                let mut s = me.inner.payload.lock().unwrap();
                if s.sysid != sys || s.search_id != id {
                    return;
                }
                s.search = Search::Done;
                (
                    s.gimbals.iter().map(|g| g.comp).collect::<Vec<_>>(),
                    s.cameras.iter().map(|c| c.comp).collect::<Vec<_>>(),
                )
            };
            // Where the gimbals point, at a rate fit for the sliders.
            let v1_mount = me.fallback().wants_mount_status(gimbals.len());
            for comp in gimbals {
                me.message_interval(comp, MSG_GIMBAL_DEVICE_ATTITUDE_STATUS, 100_000.0);
                me.message_interval(comp, MSG_GIMBAL_MANAGER_STATUS, 1_000_000.0);
            }
            // Only for a mount without a gimbal manager: ArduPilot 4.6 and later no
            // longer send MOUNT_STATUS and answer the request with a
            // "No ap_message for mavlink id (158)" message the user sees.
            if v1_mount {
                me.message_interval(me.target().1, MSG_MOUNT_STATUS, 200_000.0);
            }
            for comp in cameras {
                me.request_message(comp, MSG_CAMERA_SETTINGS);
                me.request_message(comp, MSG_CAMERA_CAPTURE_STATUS);
                me.request_message(comp, MSG_CAMERA_FOV_STATUS);
                me.request_storage(comp);
            }
        });
    }

    /// While a camera records, ask for its status now and then.
    fn keep_capture_status(&self) {
        let comps: Vec<u8> = {
            let mut s = self.inner.payload.lock().unwrap();
            let due = s
                .last_status_ask
                .is_none_or(|t| t.elapsed() > Duration::from_secs(2));
            if !due || !s.cameras.iter().any(|c| c.recording) {
                return;
            }
            s.last_status_ask = Some(Instant::now());
            s.cameras
                .iter()
                .filter(|c| c.recording)
                .map(|c| c.comp)
                .collect()
        };
        for c in comps {
            self.request_message(c, MSG_CAMERA_CAPTURE_STATUS);
        }
    }

    pub(crate) fn request_message(&self, comp: u8, id: f32) {
        let _ = self.command_nowait(
            comp,
            MavCmd::MAV_CMD_REQUEST_MESSAGE,
            [id, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0],
        );
    }

    pub(crate) fn message_interval(&self, comp: u8, id: f32, us: f32) {
        let _ = self.command_nowait(
            comp,
            MavCmd::MAV_CMD_SET_MESSAGE_INTERVAL,
            [id, us, 0.0, 0.0, 0.0, 0.0, 0.0],
        );
    }

    /// COMMAND_LONG without waiting for the answer: for streams of aiming
    /// commands and requests sent to every component.
    pub(crate) fn command_nowait(&self, comp: u8, cmd: MavCmd, p: [f32; 7]) -> Result<(), Error> {
        let (sys, _) = self.require_vehicle()?;
        if !crate::autopilot::safe_without_kind(cmd, p[0]) {
            self.require_kind()?;
        }
        self.send(&command_msg(sys, comp, cmd, p))
    }

    /// Remember how to stop what is about to start, or (`None`) that it stopped.
    fn note_running(&self, what: Running, stop: Option<MavMessage>) {
        let mut s = self.inner.payload.lock().unwrap();
        s.running.retain(|r| r.0 != what);
        s.running.extend(stop.map(|m| (what, m)));
    }

    /// Another vehicle became active: a gimbal still turning, or a camera
    /// still zooming or focusing, on the vehicle before it (`old`) is told to
    /// stop. Whoever holds the button can't any more: what they send goes to
    /// the active vehicle.
    pub(crate) fn payload_let_go(&self, old: u8) {
        let running = std::mem::take(&mut self.inner.payload.lock().unwrap().running);
        for (_, stop) in running {
            if stop.target_system_id() == Some(old) {
                // Not answered or not checked: more than one, in case it is lost.
                for _ in 0..3 {
                    let _ = self.send_to_vehicle(old, &stop);
                }
            }
        }
    }

    fn find_gimbal(&self, r: PartRef) -> Result<GimbalView, Error> {
        self.require_vehicle()?;
        self.require_kind()?;
        self.payload()
            .gimbals
            .into_iter()
            .find(|g| g.comp == r.comp && g.device == r.device)
            .ok_or_else(|| Error::NotForVehicle("gimbal".into()))
    }

    pub(crate) fn find_camera(&self, r: PartRef) -> Result<CameraView, Error> {
        self.require_vehicle()?;
        self.require_kind()?;
        self.payload()
            .cameras
            .into_iter()
            .find(|c| c.comp == r.comp && c.device == r.device)
            .ok_or_else(|| Error::NotForVehicle("camera".into()))
    }

    /// Gimbal protocol v2: ask to be the gimbal's primary controller, once per
    /// vehicle (or again with `force`, to take it from another station).
    fn gimbal_control(&self, g: &GimbalView, force: bool) {
        {
            let mut s = self.inner.payload.lock().unwrap();
            if s.in_control && !force {
                return;
            }
            s.in_control = true;
        }
        let _ = self.command_long_to(
            Some(g.comp),
            MavCmd::MAV_CMD_DO_GIMBAL_MANAGER_CONFIGURE,
            [
                our_sysid() as f32,
                GCS_COMPID as f32,
                -1.0,
                -1.0,
                0.0,
                0.0,
                g.device as f32,
            ],
        );
    }

    /// Take control of a gimbal another station controls.
    pub fn gimbal_take_control(&self, r: PartRef) -> Result<(), Error> {
        let g = self.find_gimbal(r)?;
        if g.protocol == Protocol::V2 {
            self.gimbal_control(&g, true);
        }
        Ok(())
    }

    fn manager_flags(&self, lock: bool) -> f32 {
        if lock {
            GimbalManagerFlags::GIMBAL_MANAGER_FLAGS_YAW_LOCK.bits() as f32
        } else {
            0.0
        }
    }

    /// Aim a gimbal: pitch (down negative) and yaw in degrees. Yaw is relative
    /// to the nose, or to north with `lock`. `wait`: confirm with the vehicle
    /// (a button); otherwise send at once without waiting (a slider being
    /// dragged), at most every 80 ms.
    pub fn gimbal_point(
        &self,
        r: PartRef,
        pitch: f32,
        yaw: f32,
        lock: bool,
        wait: bool,
    ) -> Result<(), Error> {
        let me = self.aiming();
        let g = me.find_gimbal(r)?;
        me.note_running(Running::Gimbal, None);
        if !pitch.is_finite() || !yaw.is_finite() {
            return Err(Error::Rejected("out of range".into()));
        }
        if lock && !g.can_lock {
            return Err(Error::NotForVehicle("yaw lock".into()));
        }
        let pitch = pitch.clamp(g.pitch_min, g.pitch_max);
        let yaw = if lock {
            wrap180(yaw)
        } else {
            yaw.clamp(g.yaw_min, g.yaw_max)
        };
        if !wait && !me.stream_due() {
            return Ok(());
        }
        match g.protocol {
            Protocol::V2 => {
                me.gimbal_control(&g, false);
                {
                    let mut s = me.inner.payload.lock().unwrap();
                    s.lock = lock;
                    s.px4_target = None;
                }
                if wait {
                    let r = me.command_long_to(
                        Some(g.comp),
                        MavCmd::MAV_CMD_DO_GIMBAL_MANAGER_PITCHYAW,
                        [
                            pitch,
                            yaw,
                            f32::NAN,
                            f32::NAN,
                            me.manager_flags(lock),
                            0.0,
                            g.device as f32,
                        ],
                    );
                    // Its lock and retract state, at once.
                    me.request_message(g.comp, MSG_GIMBAL_MANAGER_STATUS);
                    r
                } else if me.px4_manages(&g) {
                    me.set_attitude(&g, pitch, yaw, lock)
                } else {
                    me.set_pitchyaw(&g, pitch, yaw, f32::NAN, f32::NAN, lock)
                }
            }
            Protocol::V1 => {
                me.inner.payload.lock().unwrap().v1_target = Some((pitch, yaw));
                me.mount_control(&g, pitch, yaw, 2.0, wait)
            }
        }
    }

    /// Point a gimbal at a spot in its camera's picture: `x` and `y` from -1
    /// (left, top) to 1 (right, bottom), the centre 0, 0. `hfov` and `vfov`
    /// are the camera's field of view in degrees. The new pitch and yaw come
    /// from where the gimbal points now; it keeps its yaw lock.
    pub fn gimbal_aim_image(
        &self,
        r: PartRef,
        x: f32,
        y: f32,
        hfov: f32,
        vfov: f32,
    ) -> Result<(), Error> {
        let me = self.aiming();
        let g = me.find_gimbal(r)?;
        me.note_running(Running::Gimbal, None);
        let spot = |v: f32| v.is_finite() && (-1.0..=1.0).contains(&v);
        // Any real field of view; 0° and 180° have no tangent.
        let fov = |v: f32| v.is_finite() && v > 0.0 && v < 180.0;
        if !spot(x) || !spot(y) || !fov(hfov) || !fov(vfov) {
            return Err(Error::Rejected("out of range".into()));
        }
        // Where it points now, roll included (the view's yaw is already
        // relative to the nose); with the mount protocol and no
        // MOUNT_STATUS, where it was last sent.
        let (roll, v1) = {
            let s = me.inner.payload.lock().unwrap();
            let id = if g.protocol == Protocol::V1 {
                1
            } else {
                g.device
            };
            (
                s.attitude(id, Instant::now()).map_or(0.0, |a| a.roll),
                s.v1_target,
            )
        };
        let (pitch, yaw) = match (g.pitch, g.yaw) {
            (Some(p), y) => (p, y.unwrap_or(0.0)),
            _ => match v1 {
                Some(t) if g.protocol == Protocol::V1 => t,
                _ => return Err(Error::Rejected("gimbal attitude unknown".into())),
            },
        };
        let (p, y) = if g.has_yaw {
            aim_from_image(roll, pitch, yaw, x, y, hfov, vfov)
        } else {
            // Tilt only: the yaw can't follow, so only the up-down offset counts.
            (tilt_from_image(pitch, y, vfov), yaw)
        };
        if g.locked {
            let heading = me.telemetry().heading;
            me.gimbal_point(r, p, wrap180(y + heading), true, true)
        } else {
            me.gimbal_point(r, p, y, false, true)
        }
    }

    /// Move a gimbal at a rate, degrees per second (pitch up and yaw right
    /// positive); 0, 0 stops it. Sent at most every 80 ms, so a joystick can
    /// call it every tick. The mount protocol and PX4 have no rates: the target
    /// angle moves instead.
    pub fn gimbal_rate(&self, r: PartRef, pitch_rate: f32, yaw_rate: f32) -> Result<(), Error> {
        // Letting go of the stick aims nothing.
        let stop = pitch_rate == 0.0 && yaw_rate == 0.0;
        let me = if stop { self.clone() } else { self.aiming() };
        let g = me.find_gimbal(r)?;
        if !pitch_rate.is_finite() || !yaw_rate.is_finite() {
            return Err(Error::Rejected("out of range".into()));
        }
        let dt = {
            let mut s = me.inner.payload.lock().unwrap();
            let since = s.last_stream.map(|t| t.elapsed());
            if since.is_none_or(|d| d > STICK_QUIET) {
                s.px4_target = None;
            }
            since.map(|d| d.as_secs_f32().min(0.25)).unwrap_or(0.0)
        };
        // A stop always goes out, so a gimbal never keeps turning.
        if !stop && !me.stream_due() {
            return Ok(());
        }
        if stop {
            me.inner.payload.lock().unwrap().last_stream = Some(Instant::now());
        }
        match g.protocol {
            Protocol::V2 if me.px4_manages(&g) => {
                if stop {
                    // It holds the last angle.
                    me.inner.payload.lock().unwrap().px4_target = None;
                    return Ok(());
                }
                me.gimbal_control(&g, false);
                let heading = me.telemetry().heading;
                let (pitch, yaw) = {
                    let mut s = me.inner.payload.lock().unwrap();
                    let (from, dt) = match s.px4_target.filter(|t| t.2 == g.locked) {
                        Some((p, y, _)) => ((p, y), dt),
                        // The stick just moved: go on from where it points.
                        None => {
                            let y = g.yaw.unwrap_or(0.0);
                            let y = if g.locked { wrap180(y + heading) } else { y };
                            ((g.pitch.unwrap_or(0.0), y), STREAM_PERIOD.as_secs_f32())
                        }
                    };
                    let p = (from.0 + pitch_rate * dt).clamp(g.pitch_min, g.pitch_max);
                    let y = from.1 + yaw_rate * dt;
                    // A gimbal that turns all the way round goes on past the back.
                    let y = if g.locked || g.yaw_max - g.yaw_min >= 360.0 {
                        wrap180(y)
                    } else {
                        y.clamp(g.yaw_min, g.yaw_max)
                    };
                    s.px4_target = Some((p, y, g.locked));
                    (p, y)
                };
                me.set_attitude(&g, pitch, yaw, g.locked)
            }
            Protocol::V2 => {
                me.gimbal_control(&g, false);
                let rates = |pitch: f32, yaw: f32| {
                    let (p, y) = (pitch.to_radians(), yaw.to_radians());
                    me.pitchyaw_msg(&g, f32::NAN, f32::NAN, p, y, g.locked)
                };
                let end = if stop { None } else { Some(rates(0.0, 0.0)?) };
                me.note_running(Running::Gimbal, end);
                me.send(&rates(pitch_rate, yaw_rate)?)
            }
            Protocol::V1 => {
                if stop {
                    return Ok(());
                }
                let (p0, y0) = {
                    let s = me.inner.payload.lock().unwrap();
                    s.v1_target
                        .or_else(|| g.pitch.zip(g.yaw))
                        .unwrap_or((0.0, 0.0))
                };
                let pitch = (p0 + pitch_rate * dt).clamp(g.pitch_min, g.pitch_max);
                let yaw = (y0 + yaw_rate * dt).clamp(g.yaw_min, g.yaw_max);
                me.inner.payload.lock().unwrap().v1_target = Some((pitch, yaw));
                me.mount_control(&g, pitch, yaw, 2.0, false)
            }
        }
    }

    /// Retract or go to the neutral position.
    pub fn gimbal_mode(&self, r: PartRef, mode: GimbalMode) -> Result<(), Error> {
        let me = self.aiming();
        let g = me.find_gimbal(r)?;
        me.note_running(Running::Gimbal, None);
        let ok = match mode {
            GimbalMode::Retract => g.can_retract,
            GimbalMode::Neutral => g.can_neutral,
        };
        if !ok {
            return Err(Error::NotForVehicle(format!("{mode:?}").to_lowercase()));
        }
        match g.protocol {
            Protocol::V2 => {
                me.gimbal_control(&g, false);
                me.inner.payload.lock().unwrap().px4_target = None;
                let flag = match mode {
                    GimbalMode::Retract => GimbalManagerFlags::GIMBAL_MANAGER_FLAGS_RETRACT,
                    GimbalMode::Neutral => GimbalManagerFlags::GIMBAL_MANAGER_FLAGS_NEUTRAL,
                };
                let r = me.command_long_to(
                    Some(g.comp),
                    MavCmd::MAV_CMD_DO_GIMBAL_MANAGER_PITCHYAW,
                    [
                        f32::NAN,
                        f32::NAN,
                        f32::NAN,
                        f32::NAN,
                        flag.bits() as f32,
                        0.0,
                        g.device as f32,
                    ],
                );
                me.request_message(g.comp, MSG_GIMBAL_MANAGER_STATUS);
                r
            }
            Protocol::V1 => {
                me.inner.payload.lock().unwrap().v1_target = None;
                let m = match mode {
                    GimbalMode::Retract => MavMountMode::MAV_MOUNT_MODE_RETRACT,
                    GimbalMode::Neutral => MavMountMode::MAV_MOUNT_MODE_NEUTRAL,
                };
                me.mount_control(&g, 0.0, 0.0, m as u32 as f32, true)
            }
        }
    }

    fn stream_due(&self) -> bool {
        let mut s = self.inner.payload.lock().unwrap();
        let due = s.last_stream.is_none_or(|t| t.elapsed() >= STREAM_PERIOD);
        if due {
            s.last_stream = Some(Instant::now());
        }
        due
    }

    /// Whether PX4 itself is the gimbal's manager (not a gimbal or companion
    /// computer that is its own). It takes no GIMBAL_MANAGER_SET_PITCHYAW, and
    /// turns servo gimbals by angle only.
    fn px4_manages(&self, g: &GimbalView) -> bool {
        self.firmware() == Firmware::Px4 && g.comp == self.target().1
    }

    /// Aim a gimbal PX4 manages, without waiting for an answer (degrees; the
    /// yaw is a bearing with `lock`).
    fn set_attitude(&self, g: &GimbalView, pitch: f32, yaw: f32, lock: bool) -> Result<(), Error> {
        let (sys, _) = self.require_vehicle()?;
        self.send(&MavMessage::GIMBAL_MANAGER_SET_ATTITUDE(
            GIMBAL_MANAGER_SET_ATTITUDE_DATA {
                flags: if lock {
                    GimbalManagerFlags::GIMBAL_MANAGER_FLAGS_YAW_LOCK
                } else {
                    GimbalManagerFlags::empty()
                },
                q: quat(pitch, yaw),
                angular_velocity_x: f32::NAN,
                angular_velocity_y: f32::NAN,
                angular_velocity_z: f32::NAN,
                target_system: sys,
                target_component: g.comp,
                gimbal_device_id: g.device,
            },
        ))
    }

    fn set_pitchyaw(
        &self,
        g: &GimbalView,
        pitch: f32,
        yaw: f32,
        pitch_rate: f32,
        yaw_rate: f32,
        lock: bool,
    ) -> Result<(), Error> {
        self.send(&self.pitchyaw_msg(g, pitch, yaw, pitch_rate, yaw_rate, lock)?)
    }

    fn pitchyaw_msg(
        &self,
        g: &GimbalView,
        pitch: f32,
        yaw: f32,
        pitch_rate: f32,
        yaw_rate: f32,
        lock: bool,
    ) -> Result<MavMessage, Error> {
        let (sys, _) = self.require_vehicle()?;
        let flags = if lock {
            GimbalManagerFlags::GIMBAL_MANAGER_FLAGS_YAW_LOCK
        } else {
            GimbalManagerFlags::empty()
        };
        Ok(MavMessage::GIMBAL_MANAGER_SET_PITCHYAW(
            GIMBAL_MANAGER_SET_PITCHYAW_DATA {
                flags,
                pitch: pitch.to_radians(),
                yaw: yaw.to_radians(),
                pitch_rate,
                yaw_rate,
                target_system: sys,
                target_component: g.comp,
                gimbal_device_id: g.device,
            },
        ))
    }

    /// MAV_CMD_DO_MOUNT_CONTROL: pitch, roll 0, yaw, and the mount mode.
    fn mount_control(
        &self,
        g: &GimbalView,
        pitch: f32,
        yaw: f32,
        mode: f32,
        wait: bool,
    ) -> Result<(), Error> {
        let p = [pitch, 0.0, yaw, 0.0, 0.0, 0.0, mode];
        if wait {
            self.command_long_to(Some(g.comp), MavCmd::MAV_CMD_DO_MOUNT_CONTROL, p)
        } else {
            self.command_nowait(g.comp, MavCmd::MAV_CMD_DO_MOUNT_CONTROL, p)
        }
    }

    /// After a camera command: ask for its settings and capture status.
    fn camera_refresh(&self, c: &CameraView) {
        if c.protocol == Protocol::V2 {
            self.request_message(c.comp, MSG_CAMERA_SETTINGS);
            self.request_message(c.comp, MSG_CAMERA_CAPTURE_STATUS);
            // Zoom changes the field of view.
            if c.can_zoom {
                self.request_message(c.comp, MSG_CAMERA_FOV_STATUS);
            }
        }
    }

    /// The camera id of a command to `c`, see [`Store::command_number`].
    pub(crate) fn camera_command_number(&self, c: &CameraView) -> f32 {
        let s = self.inner.payload.lock().unwrap();
        s.command_number(c.comp, c.device) as f32
    }

    /// Take one picture.
    pub fn camera_photo(&self, r: PartRef) -> Result<(), Error> {
        let c = self.find_camera(r)?;
        if !c.can_photo {
            return Err(Error::NotForVehicle("photo".into()));
        }
        let number = self.camera_command_number(&c);
        let res = match c.protocol {
            // Camera id, no interval, one picture, no sequence number.
            Protocol::V2 => self.command_long_to(
                Some(c.comp),
                MavCmd::MAV_CMD_IMAGE_START_CAPTURE,
                [number, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0],
            ),
            // DIGICAM_CONTROL param5 = 1: shoot.
            Protocol::V1 => self.command_long_to(
                Some(c.comp),
                MavCmd::MAV_CMD_DO_DIGICAM_CONTROL,
                [0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0],
            ),
        };
        self.camera_refresh(&c);
        res
    }

    /// Start or stop recording video.
    pub fn camera_video(&self, r: PartRef, start: bool) -> Result<(), Error> {
        let c = self.find_camera(r)?;
        if !c.can_video {
            return Err(Error::NotForVehicle("video".into()));
        }
        // All streams. ArduPilot reads the stream as the number of the camera
        // and takes 0 for the first one (AP_Camera::handle_command).
        let stream = if c.comp == AUTOPILOT && self.firmware() == Firmware::ArduPilot {
            self.camera_command_number(&c)
        } else {
            0.0
        };
        let res = if start {
            // Capture status once a second.
            self.command_long_to(
                Some(c.comp),
                MavCmd::MAV_CMD_VIDEO_START_CAPTURE,
                [stream, 1.0, 0.0, 0.0, 0.0, 0.0, 0.0],
            )
        } else {
            self.command_long_to(
                Some(c.comp),
                MavCmd::MAV_CMD_VIDEO_STOP_CAPTURE,
                [stream, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0],
            )
        };
        if res.is_ok() {
            let mut s = self.inner.payload.lock().unwrap();
            if let Some(x) = s
                .cameras
                .iter_mut()
                .find(|x| x.comp == c.comp && x.device == c.device)
            {
                x.recording = start;
                x.recording_ms = 0;
                x.status_at = Instant::now();
            }
        }
        self.camera_refresh(&c);
        res
    }

    pub fn camera_zoom(&self, r: PartRef, zoom: Zoom) -> Result<(), Error> {
        let c = self.find_camera(r)?;
        if !c.can_zoom {
            return Err(Error::NotForVehicle("zoom".into()));
        }
        let (kind, v) = match zoom {
            Zoom::Step(d) => (CameraZoomType::ZOOM_TYPE_CONTINUOUS, d.signum() as f32),
            Zoom::Level(l) if l.is_finite() => {
                (CameraZoomType::ZOOM_TYPE_RANGE, l.clamp(0.0, 100.0))
            }
            Zoom::Level(_) => return Err(Error::Rejected("out of range".into())),
        };
        let number = self.camera_command_number(&c);
        let p = |v: f32| [kind as u32 as f32, v, number, 0.0, 0.0, 0.0, 0.0];
        let cmd = MavCmd::MAV_CMD_SET_CAMERA_ZOOM;
        let on = matches!(zoom, Zoom::Step(d) if d != 0);
        let sys = self.require_vehicle()?.0;
        self.note_running(
            Running::Zoom,
            on.then(|| command_msg(sys, c.comp, cmd, p(0.0))),
        );
        let res = self.command_long_to(Some(c.comp), cmd, p(v));
        if matches!(zoom, Zoom::Level(_) | Zoom::Step(0)) {
            self.camera_refresh(&c);
        }
        res
    }

    pub fn camera_focus(&self, r: PartRef, focus: Focus) -> Result<(), Error> {
        let c = self.find_camera(r)?;
        if !c.can_focus {
            return Err(Error::NotForVehicle("focus".into()));
        }
        let (kind, v) = match focus {
            Focus::Step(d) => (SetFocusType::FOCUS_TYPE_CONTINUOUS, d.signum() as f32),
            Focus::Auto => (SetFocusType::FOCUS_TYPE_AUTO, 0.0),
        };
        let number = self.camera_command_number(&c);
        let p = |v: f32| [kind as u32 as f32, v, number, 0.0, 0.0, 0.0, 0.0];
        let cmd = MavCmd::MAV_CMD_SET_CAMERA_FOCUS;
        let on = matches!(focus, Focus::Step(d) if d != 0);
        let sys = self.require_vehicle()?.0;
        self.note_running(
            Running::Focus,
            on.then(|| command_msg(sys, c.comp, cmd, p(0.0))),
        );
        self.command_long_to(Some(c.comp), cmd, p(v))
    }

    pub fn camera_mode(&self, r: PartRef, mode: CameraModeName) -> Result<(), Error> {
        let c = self.find_camera(r)?;
        if !c.has_modes {
            return Err(Error::NotForVehicle("camera mode".into()));
        }
        let m = match mode {
            CameraModeName::Image => CameraMode::CAMERA_MODE_IMAGE,
            CameraModeName::Video => CameraMode::CAMERA_MODE_VIDEO,
        };
        let res = self.command_long_to(
            Some(c.comp),
            MavCmd::MAV_CMD_SET_CAMERA_MODE,
            [
                self.camera_command_number(&c),
                m as u32 as f32,
                0.0,
                0.0,
                0.0,
                0.0,
                0.0,
            ],
        );
        self.camera_refresh(&c);
        res
    }

    /// The first gimbal, for a joystick that drives "the" gimbal.
    pub fn first_gimbal(&self) -> Option<PartRef> {
        self.payload().gimbals.first().map(|g| PartRef {
            comp: g.comp,
            device: g.device,
        })
    }

    /// The first camera that does `what` ("photo" or "video").
    pub fn first_camera(&self, video: bool) -> Option<(PartRef, bool)> {
        self.payload()
            .cameras
            .into_iter()
            .find(|c| if video { c.can_video } else { c.can_photo })
            .map(|c| {
                (
                    PartRef {
                        comp: c.comp,
                        device: c.device,
                    },
                    c.recording,
                )
            })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hdr(comp: u8) -> MavHeader {
        MavHeader {
            system_id: 1,
            component_id: comp,
            sequence: 0,
        }
    }

    fn no_fallback() -> Fallback {
        Fallback {
            firmware: Firmware::ArduPilot,
            autopilot: 1,
            mount: None,
            trigger: None,
            pitch: None,
            yaw: None,
        }
    }

    fn store() -> Store {
        let mut s = Store::default();
        s.for_vehicle(1);
        s
    }

    fn manager(_comp: u8, device: u8, caps: GimbalManagerCapFlags) -> MavMessage {
        MavMessage::GIMBAL_MANAGER_INFORMATION(GIMBAL_MANAGER_INFORMATION_DATA {
            cap_flags: caps,
            pitch_min: (-90f32).to_radians(),
            pitch_max: 20f32.to_radians(),
            yaw_min: (-160f32).to_radians(),
            yaw_max: 160f32.to_radians(),
            gimbal_device_id: device,
            ..Default::default()
        })
    }

    /// Quaternion for pitch then yaw, degrees.
    #[test]
    fn nothing_found_means_nothing_shown() {
        let v = view(&store(), &no_fallback(), 0.0, Instant::now());
        assert!(v.gimbals.is_empty() && v.cameras.is_empty());
        // Another firmware's parameters never make up a gimbal.
        let fb = Fallback {
            firmware: Firmware::Generic,
            mount: Some(1.0),
            trigger: Some(1.0),
            ..no_fallback()
        };
        let v = view(&store(), &fb, 0.0, Instant::now());
        assert!(v.gimbals.is_empty() && v.cameras.is_empty());
    }

    #[test]
    fn a_gimbal_manager_is_protocol_v2_with_its_limits_and_abilities() {
        let mut s = store();
        let caps = GimbalManagerCapFlags::GIMBAL_MANAGER_CAP_FLAGS_HAS_PITCH_AXIS
            | GimbalManagerCapFlags::GIMBAL_MANAGER_CAP_FLAGS_HAS_YAW_AXIS
            | GimbalManagerCapFlags::GIMBAL_MANAGER_CAP_FLAGS_HAS_YAW_LOCK
            | GimbalManagerCapFlags::GIMBAL_MANAGER_CAP_FLAGS_HAS_RETRACT;
        s.apply(&hdr(1), &manager(1, 1, caps), Instant::now());
        // The same answer twice is still one gimbal.
        s.apply(&hdr(1), &manager(1, 1, caps), Instant::now());
        let v = view(&s, &no_fallback(), 0.0, Instant::now());
        assert_eq!(v.gimbals.len(), 1);
        let g = &v.gimbals[0];
        assert_eq!((g.protocol, g.comp, g.device), (Protocol::V2, 1, 1));
        assert!((g.pitch_min + 90.0).abs() < 0.01 && (g.yaw_max - 160.0).abs() < 0.01);
        assert!(g.has_pitch && g.has_yaw && g.can_lock && g.can_retract && !g.can_neutral);
        assert_eq!(g.pitch, None, "no attitude reported yet");
    }

    #[test]
    fn attitude_is_shown_relative_to_the_nose() {
        let mut s = store();
        s.apply(
            &hdr(1),
            &manager(1, 1, GimbalManagerCapFlags::empty()),
            Instant::now(),
        );
        let att = |yaw: f32, flags: GimbalDeviceFlags| {
            MavMessage::GIMBAL_DEVICE_ATTITUDE_STATUS(GIMBAL_DEVICE_ATTITUDE_STATUS_DATA {
                q: quat(-30.0, yaw),
                flags,
                gimbal_device_id: 1,
                ..Default::default()
            })
        };
        s.apply(
            &hdr(1),
            &att(
                20.0,
                GimbalDeviceFlags::GIMBAL_DEVICE_FLAGS_YAW_IN_VEHICLE_FRAME,
            ),
            Instant::now(),
        );
        let g = view(&s, &no_fallback(), 90.0, Instant::now()).gimbals[0].clone();
        assert!((g.pitch.unwrap() + 30.0).abs() < 0.1, "{:?}", g.pitch);
        assert!((g.yaw.unwrap() - 20.0).abs() < 0.1, "{:?}", g.yaw);
        // Earth frame: 100° true with the vehicle heading 90° is 10° right of the nose.
        s.apply(
            &hdr(1),
            &att(
                100.0,
                GimbalDeviceFlags::GIMBAL_DEVICE_FLAGS_YAW_IN_EARTH_FRAME,
            ),
            Instant::now(),
        );
        let g = view(&s, &no_fallback(), 90.0, Instant::now()).gimbals[0].clone();
        assert!((g.yaw.unwrap() - 10.0).abs() < 0.1, "{:?}", g.yaw);
        // Stale attitudes are not shown.
        let later = Instant::now() + ATTITUDE_STALE + Duration::from_millis(10);
        assert_eq!(view(&s, &no_fallback(), 90.0, later).gimbals[0].pitch, None);
    }

    #[test]
    fn retracted_from_the_device_status() {
        // ArduPilot sets RETRACT only in GIMBAL_DEVICE_ATTITUDE_STATUS, never in
        // GIMBAL_MANAGER_STATUS.
        let mut s = store();
        s.apply(
            &hdr(1),
            &manager(1, 1, GimbalManagerCapFlags::empty()),
            Instant::now(),
        );
        let att = |flags: GimbalDeviceFlags| {
            MavMessage::GIMBAL_DEVICE_ATTITUDE_STATUS(GIMBAL_DEVICE_ATTITUDE_STATUS_DATA {
                q: quat(0.0, 0.0),
                flags,
                gimbal_device_id: 1,
                ..Default::default()
            })
        };
        let vehicle = GimbalDeviceFlags::GIMBAL_DEVICE_FLAGS_YAW_IN_VEHICLE_FRAME;
        s.apply(
            &hdr(1),
            &att(vehicle | GimbalDeviceFlags::GIMBAL_DEVICE_FLAGS_RETRACT),
            Instant::now(),
        );
        assert!(view(&s, &no_fallback(), 0.0, Instant::now()).gimbals[0].retracted);
        // The legacy MOUNT_STATUS, interleaved with it, carries no retract
        // flag and must not clear it.
        s.apply(
            &hdr(1),
            &MavMessage::MOUNT_STATUS(MOUNT_STATUS_DATA::default()),
            Instant::now(),
        );
        assert!(view(&s, &no_fallback(), 0.0, Instant::now()).gimbals[0].retracted);
        s.apply(&hdr(1), &att(vehicle), Instant::now());
        assert!(!view(&s, &no_fallback(), 0.0, Instant::now()).gimbals[0].retracted);
    }

    #[test]
    fn mount_status_only_without_a_gimbal_manager() {
        let fb = Fallback {
            mount: Some(1.0),
            ..no_fallback()
        };
        assert!(fb.wants_mount_status(0));
        // ArduPilot 4.6 reports its mount as a gimbal manager and no longer sends
        // MOUNT_STATUS; asking for it gets "No ap_message for mavlink id (158)".
        assert!(!fb.wants_mount_status(1));
        assert!(!no_fallback().wants_mount_status(0));
    }

    #[test]
    fn mount_parameters_give_a_protocol_v1_gimbal() {
        let fb = Fallback {
            mount: Some(1.0),
            pitch: Some((-80.0, 10.0)),
            ..no_fallback()
        };
        let v = view(&store(), &fb, 0.0, Instant::now());
        assert_eq!(v.gimbals.len(), 1);
        let g = &v.gimbals[0];
        assert_eq!(g.protocol, Protocol::V1);
        assert!(!g.can_lock, "the mount protocol can't hold yaw to north");
        assert_eq!((g.pitch_min, g.pitch_max), (-80.0, 10.0));
        // MNT1_TYPE 0: no mount.
        let fb = Fallback {
            mount: Some(0.0),
            ..no_fallback()
        };
        assert!(view(&store(), &fb, 0.0, Instant::now()).gimbals.is_empty());
        // PX4: only the v1 input modes.
        for (mode, v1) in [
            (-1.0, false),
            (0.0, false),
            (1.0, false),
            (2.0, true),
            (3.0, true),
            (4.0, false),
        ] {
            let fb = Fallback {
                firmware: Firmware::Px4,
                mount: Some(mode),
                ..no_fallback()
            };
            assert_eq!(
                !view(&store(), &fb, 0.0, Instant::now()).gimbals.is_empty(),
                v1,
                "MNT_MODE_IN {mode}"
            );
        }
    }

    #[test]
    fn a_gimbal_manager_wins_over_mount_parameters() {
        let mut s = store();
        s.apply(
            &hdr(1),
            &manager(1, 1, GimbalManagerCapFlags::empty()),
            Instant::now(),
        );
        let fb = Fallback {
            mount: Some(1.0),
            ..no_fallback()
        };
        let v = view(&s, &fb, 0.0, Instant::now());
        assert_eq!(v.gimbals.len(), 1);
        assert_eq!(v.gimbals[0].protocol, Protocol::V2);
    }

    #[test]
    fn cameras_report_what_they_can_do_and_their_state() {
        let mut s = store();
        let mut vendor = [0u8; 32];
        vendor[..4].copy_from_slice(b"Acme");
        let mut model = [0u8; 32];
        model[..4].copy_from_slice(b"Z30 ");
        s.apply(
            &hdr(100),
            &MavMessage::CAMERA_INFORMATION(CAMERA_INFORMATION_DATA {
                flags: CameraCapFlags::CAMERA_CAP_FLAGS_CAPTURE_IMAGE
                    | CameraCapFlags::CAMERA_CAP_FLAGS_CAPTURE_VIDEO
                    | CameraCapFlags::CAMERA_CAP_FLAGS_HAS_BASIC_ZOOM,
                vendor_name: vendor,
                model_name: model,
                ..Default::default()
            }),
            Instant::now(),
        );
        s.apply(
            &hdr(100),
            &MavMessage::CAMERA_SETTINGS(CAMERA_SETTINGS_DATA {
                mode_id: CameraMode::CAMERA_MODE_VIDEO,
                zoomLevel: 40.0,
                focusLevel: f32::NAN,
                ..Default::default()
            }),
            Instant::now(),
        );
        s.apply(
            &hdr(100),
            &MavMessage::CAMERA_CAPTURE_STATUS(CAMERA_CAPTURE_STATUS_DATA {
                video_status: 1,
                recording_time_ms: 5000,
                image_count: 7,
                ..Default::default()
            }),
            Instant::now(),
        );
        let fb = Fallback {
            trigger: Some(1.0),
            ..no_fallback()
        };
        let v = view(&s, &fb, 0.0, Instant::now());
        assert_eq!(
            v.cameras.len(),
            1,
            "the trigger fallback is only for vehicles with no camera"
        );
        let c = &v.cameras[0];
        assert_eq!(
            (c.protocol, c.comp, c.name.as_str()),
            (Protocol::V2, 100, "Acme Z30")
        );
        assert!(c.can_photo && c.can_video && c.can_zoom && !c.can_focus && !c.has_modes);
        assert_eq!(
            (c.mode, c.zoom, c.recording, c.images),
            (Some("video"), Some(40.0), true, 7)
        );
        assert!(c.recording_ms >= 5000);
    }

    fn camera_info(device: u8, lens_id: u8, name: &str) -> MavMessage {
        let mut model = [0u8; 32];
        model[..name.len()].copy_from_slice(name.as_bytes());
        MavMessage::CAMERA_INFORMATION(CAMERA_INFORMATION_DATA {
            flags: CameraCapFlags::CAMERA_CAP_FLAGS_CAPTURE_IMAGE
                | CameraCapFlags::CAMERA_CAP_FLAGS_HAS_TRACKING_POINT
                | CameraCapFlags::CAMERA_CAP_FLAGS_CAPTURE_VIDEO
                | CameraCapFlags::CAMERA_CAP_FLAGS_HAS_BASIC_ZOOM,
            model_name: model,
            camera_device_id: device,
            lens_id,
            ..Default::default()
        })
    }

    #[test]
    fn an_autopilots_cameras_are_told_apart_by_lens_id() {
        let now = Instant::now();
        let mut s = store();
        s.apply(&hdr(1), &camera_info(0, 0, "Front"), now);
        assert_eq!(s.command_number(1, 0), 0);
        s.apply(&hdr(1), &camera_info(0, 1, "Belly"), now);
        s.apply(&hdr(1), &camera_info(0, 0, "Front"), now);
        let v = view(&s, &no_fallback(), 0.0, now);
        let got: Vec<_> = v
            .cameras
            .iter()
            .map(|c| {
                (
                    c.name.as_str(),
                    c.device,
                    c.can_photo,
                    c.can_video,
                    c.can_zoom,
                )
            })
            .collect();
        // Zoom would move the first camera, so the second has none.
        assert_eq!(
            got,
            [
                ("Front", 0, true, true, true),
                ("Belly", 2, true, true, false)
            ]
        );
        assert_eq!((s.command_number(1, 0), s.command_number(1, 2)), (1, 2));
        // Tracking started while only Belly was heard can still be stopped.
        s.track_of(1, 2)
            .unwrap()
            .started(crate::camera_track::TrackKind::Point);
        assert!(view(&s, &no_fallback(), 0.0, now).cameras[1].can_track_point);
        s.track_of(1, 2).unwrap().stopped();
        assert!(!view(&s, &no_fallback(), 0.0, now).cameras[1].can_track_point);
        // The status messages don't say which of them they are about.
        s.apply(
            &hdr(1),
            &MavMessage::CAMERA_CAPTURE_STATUS(CAMERA_CAPTURE_STATUS_DATA {
                image_count: 9,
                ..Default::default()
            }),
            now,
        );
        assert!(s.cameras.iter().all(|c| c.images == -1));
    }

    #[test]
    fn an_only_camera_is_commanded_as_before() {
        let now = Instant::now();
        // Passed on from a camera whose own lens number is 3.
        let mut s = store();
        s.apply(&hdr(1), &camera_info(0, 3, "Zoom"), now);
        assert_eq!(s.command_number(1, s.cameras[0].device), 0);
        assert!(view(&s, &no_fallback(), 0.0, now).cameras[0].can_zoom);
        // Firmware that numbers its cameras.
        let mut s = store();
        s.apply(&hdr(1), &camera_info(1, 0, "Front"), now);
        s.apply(&hdr(1), &camera_info(2, 1, "Belly"), now);
        assert_eq!((s.command_number(1, 1), s.command_number(1, 2)), (1, 2));
        assert!(view(&s, &no_fallback(), 0.0, now)
            .cameras
            .iter()
            .all(|c| c.can_zoom));
        // The lenses of a camera with its own component are not cameras.
        let mut s = store();
        s.apply(&hdr(100), &camera_info(0, 0, "Wide"), now);
        s.apply(&hdr(100), &camera_info(0, 1, "Tele"), now);
        assert_eq!((s.cameras.len(), s.command_number(100, 0)), (1, 0));
    }

    #[test]
    fn recording_on_an_autopilot_camera_can_be_stopped() {
        let info = || {
            MavMessage::CAMERA_INFORMATION(CAMERA_INFORMATION_DATA {
                flags: CameraCapFlags::CAMERA_CAP_FLAGS_CAPTURE_VIDEO,
                ..Default::default()
            })
        };
        let status = |video_status, recording_time_ms, image_count| {
            MavMessage::CAMERA_CAPTURE_STATUS(CAMERA_CAPTURE_STATUS_DATA {
                video_status,
                recording_time_ms,
                image_count,
                ..Default::default()
            })
        };
        let mut s = store();
        let t0 = Instant::now();
        // What `camera_video` notes once the camera took the command.
        let accepted = |s: &mut Store| {
            s.cameras[0].recording = true;
            s.cameras[0].status_at = t0;
        };
        s.apply(&hdr(1), &info(), t0);
        accepted(&mut s);
        // ArduPilot says "not recording" for these whatever they do.
        s.apply(&hdr(1), &status(0, 0, 4), t0 + Duration::from_secs(5));
        let v = view(&s, &no_fallback(), 0.0, t0 + Duration::from_secs(6));
        assert!(v.cameras[0].recording);
        assert_eq!((v.cameras[0].recording_ms, v.cameras[0].images), (6000, 4));
        // Still so after another vehicle was shown.
        s.for_vehicle(2);
        s.apply(&hdr(1), &info(), t0);
        assert!(!s.cameras[0].recording);
        s.for_vehicle(1);
        s.apply(&hdr(1), &info(), t0 + Duration::from_secs(8));
        let v = view(&s, &no_fallback(), 0.0, t0 + Duration::from_secs(9));
        assert_eq!(
            (v.cameras[0].recording, v.cameras[0].recording_ms),
            (true, 9000)
        );
        // After a restart nothing says that it stopped.
        s.restarted(1);
        assert!(!s.cameras[0].recording);
        // One that does report its recording is believed.
        s.apply(&hdr(1), &status(1, 900, 4), t0);
        assert_eq!(
            (s.cameras[0].recording, s.cameras[0].recording_ms),
            (true, 900)
        );
        s.apply(&hdr(1), &status(0, 0, 4), t0);
        assert!(!s.cameras[0].recording);

        // A camera that answers for itself is always believed.
        let mut s = store();
        s.apply(&hdr(100), &info(), t0);
        accepted(&mut s);
        s.apply(&hdr(100), &status(0, 0, 0), t0);
        assert!(!s.cameras[0].recording);
    }

    #[test]
    fn a_camera_trigger_parameter_gives_a_photo_only_camera() {
        let fb = Fallback {
            trigger: Some(1.0),
            ..no_fallback()
        };
        let v = view(&store(), &fb, 0.0, Instant::now());
        assert_eq!(v.cameras.len(), 1);
        let c = &v.cameras[0];
        assert_eq!(c.protocol, Protocol::V1);
        assert!(c.can_photo && !c.can_video && !c.can_zoom && !c.has_modes);
    }

    #[test]
    fn another_vehicle_starts_from_nothing() {
        let mut s = store();
        s.apply(
            &hdr(1),
            &manager(1, 1, GimbalManagerCapFlags::empty()),
            Instant::now(),
        );
        s.for_vehicle(2);
        assert!(view(&s, &no_fallback(), 0.0, Instant::now())
            .gimbals
            .is_empty());
    }

    fn tracking_camera_info(device: u8) -> MavMessage {
        MavMessage::CAMERA_INFORMATION(CAMERA_INFORMATION_DATA {
            flags: CameraCapFlags::CAMERA_CAP_FLAGS_HAS_TRACKING_RECTANGLE
                | CameraCapFlags::CAMERA_CAP_FLAGS_HAS_TRACKING_GEO_STATUS,
            camera_device_id: device,
            ..Default::default()
        })
    }

    #[test]
    fn tracking_we_started_survives_showing_another_vehicle() {
        use crate::camera_track::TrackKind;
        let mut s = store();
        s.apply(&hdr(1), &tracking_camera_info(0), Instant::now());
        s.track_of(1, 0).unwrap().started(TrackKind::Rectangle);
        s.for_vehicle(2);
        assert!(s.cameras.is_empty());
        // Vehicle 2 has a camera with the same ids: not ours.
        s.apply(&hdr(1), &tracking_camera_info(0), Instant::now());
        assert_eq!(s.track_of(1, 0).unwrap().requested, None);
        s.for_vehicle(1);
        s.apply(&hdr(1), &tracking_camera_info(0), Instant::now());
        assert_eq!(
            s.track_of(1, 0).unwrap().requested,
            Some(TrackKind::Rectangle)
        );
        assert!(s.kept_tracks.is_empty());
    }

    #[test]
    fn status_messages_stay_on_while_another_camera_of_the_component_tracks() {
        use crate::camera_track::TrackKind;
        let mut s = store();
        s.apply(&hdr(100), &tracking_camera_info(1), Instant::now());
        s.apply(&hdr(100), &tracking_camera_info(2), Instant::now());
        assert_eq!(s.tracking_on(100, 1), (false, false));
        s.track_of(100, 2).unwrap().started(TrackKind::Rectangle);
        assert_eq!(s.tracking_on(100, 1), (true, true));
        assert_eq!(s.tracking_on(100, 2), (false, false));
        assert_eq!(s.tracking_on(101, 1), (false, false));
    }

    #[test]
    fn another_station_in_control_is_named() {
        let mut s = store();
        s.apply(
            &hdr(1),
            &manager(1, 1, GimbalManagerCapFlags::empty()),
            Instant::now(),
        );
        let status = |sys: u8| {
            MavMessage::GIMBAL_MANAGER_STATUS(GIMBAL_MANAGER_STATUS_DATA {
                gimbal_device_id: 1,
                primary_control_sysid: sys,
                primary_control_compid: 190,
                ..Default::default()
            })
        };
        s.apply(&hdr(1), &status(200), Instant::now());
        assert_eq!(
            view(&s, &no_fallback(), 0.0, Instant::now()).gimbals[0].controller,
            Some(200)
        );
        // The vehicle itself (a mission) and nobody are not "another station".
        for sys in [0, 1, our_sysid()] {
            s.apply(&hdr(1), &status(sys), Instant::now());
            assert_eq!(
                view(&s, &no_fallback(), 0.0, Instant::now()).gimbals[0].controller,
                None
            );
        }
    }

    #[test]
    fn control_is_asked_for_again_once_the_gimbal_has_forgotten_it() {
        let mut s = store();
        s.apply(
            &hdr(1),
            &manager(1, 1, GimbalManagerCapFlags::empty()),
            Instant::now(),
        );
        let status = |sys: u8| {
            MavMessage::GIMBAL_MANAGER_STATUS(GIMBAL_MANAGER_STATUS_DATA {
                gimbal_device_id: 1,
                primary_control_sysid: sys,
                primary_control_compid: 190,
                ..Default::default()
            })
        };
        s.search = Search::Done;
        s.in_control = true;
        // Still "nobody" from before we asked; then ours, or another station's.
        for sys in [0, our_sysid(), 200] {
            s.apply(&hdr(1), &status(sys), Instant::now());
            assert!(s.in_control, "primary control {sys}");
        }
        s.apply(&hdr(1), &status(0), Instant::now());
        assert!(!s.in_control);
        // The vehicle restarted (not another one): asked again, and looked for
        // again, as the message rates are gone too.
        let sys = s.sysid;
        s.in_control = true;
        s.restarted(sys + 1);
        assert!(s.in_control && s.search == Search::Done);
        s.restarted(sys);
        assert!(!s.in_control && s.search == Search::Idle);
        assert_eq!(s.gimbals.len(), 1);
        // That search looks longer, and one still running from before stops.
        let (id, rounds) = s.begin_search().unwrap();
        assert_eq!(rounds, RESTART_ROUNDS);
        assert_eq!(s.begin_search(), None);
        s.restarted(sys);
        let (next, _) = s.begin_search().unwrap();
        assert_ne!(id, next);
        s.search = Search::Done;
        assert_eq!(s.begin_search().unwrap().1, SEARCH_ROUNDS);
    }

    #[test]
    fn angles_wrap_and_quaternions_convert() {
        assert_eq!(wrap180(190.0), -170.0);
        assert_eq!(wrap180(-190.0), 170.0);
        assert_eq!(wrap180(180.0), 180.0);
        let (p, y) = pitch_yaw(quat(-90.0, 0.0)).unwrap();
        assert!((p + 90.0).abs() < 0.1 && y.abs() < 1.0);
        assert_eq!(pitch_yaw([f32::NAN; 4]), None);
        assert_eq!(pitch_yaw([0.0; 4]), None);
    }

    fn near(a: (f32, f32), b: (f32, f32)) {
        assert!(
            (a.0 - b.0).abs() < 0.05 && (a.1 - b.1).abs() < 0.05,
            "{a:?} != {b:?}"
        );
    }

    #[test]
    fn aim_from_image_centre_stays() {
        near(
            aim_from_image(0.0, -20.0, 30.0, 0.0, 0.0, 60.0, 40.0),
            (-20.0, 30.0),
        );
    }

    #[test]
    fn aim_from_image_level_edges_are_half_the_fov() {
        // Level: the right edge is half the horizontal FOV to the right, the
        // top edge half the vertical FOV up.
        near(
            aim_from_image(0.0, 0.0, 0.0, 1.0, 0.0, 60.0, 40.0),
            (0.0, 30.0),
        );
        near(
            aim_from_image(0.0, 0.0, 0.0, 0.0, -1.0, 60.0, 40.0),
            (20.0, 0.0),
        );
        // Bottom-left corner of a 90° x 90° view: 45° left, down atan(1/√2).
        let down = (1.0f32 / 2f32.sqrt()).atan().to_degrees();
        near(
            aim_from_image(0.0, 0.0, 10.0, -1.0, 1.0, 90.0, 90.0),
            (-down, -35.0),
        );
    }

    #[test]
    fn aim_from_image_looking_down() {
        // Straight down, a spot towards the top of the picture is ahead.
        near(
            aim_from_image(0.0, -90.0, 0.0, 0.0, -1.0, 60.0, 40.0),
            (-70.0, 0.0),
        );
        // Below the centre is behind: the gimbal turns round.
        near(
            aim_from_image(0.0, -90.0, 0.0, 0.0, 1.0, 60.0, 40.0),
            (-70.0, 180.0),
        );
        // To the right is to the right.
        let (p, y) = aim_from_image(0.0, -90.0, 0.0, 1.0, 0.0, 60.0, 40.0);
        near((p, y), (-60.0, 90.0));
    }

    #[test]
    fn aim_from_image_past_nadir_keeps_the_picture_upright() {
        // Pitched to -100° the gimbal reports pitch -80°, yaw 180°, roll 180°:
        // the top of the picture still looks ahead. A tap there comes forward.
        let q = quat_rpy(0.0, -100.0, 0.0);
        let (r, p, y) = euler(q).unwrap();
        assert!((p + 80.0).abs() < 0.1 && r.abs() > 179.0 && y.abs() > 179.0);
        near(aim_from_image(r, p, y, 0.0, -1.0, 60.0, 40.0), (-80.0, 0.0));
        // Without the roll it would turn the wrong way.
        let wrong = aim_from_image(0.0, p, y, 0.0, -1.0, 60.0, 40.0);
        assert!((wrong.0 + 60.0).abs() < 0.5, "{wrong:?}");
    }

    #[test]
    fn tilt_only_gimbals_tilt_by_the_vertical_offset() {
        // Straight down, a tap below the centre asks for more than -90°
        // (the limits clamp it); above the centre tilts up.
        assert!((tilt_from_image(-90.0, 1.0, 40.0) + 110.0).abs() < 0.05);
        assert!((tilt_from_image(-90.0, -1.0, 40.0) + 70.0).abs() < 0.05);
        assert!((tilt_from_image(-30.0, 0.0, 40.0) + 30.0).abs() < 0.05);
    }

    /// A quaternion (w, x, y, z) from roll, pitch and yaw in degrees.
    fn quat_rpy(roll: f32, pitch: f32, yaw: f32) -> [f32; 4] {
        let (r, p, y) = (
            roll.to_radians() / 2.0,
            pitch.to_radians() / 2.0,
            yaw.to_radians() / 2.0,
        );
        let (sr, cr, sp, cp, sy, cy) = (r.sin(), r.cos(), p.sin(), p.cos(), y.sin(), y.cos());
        [
            cr * cp * cy + sr * sp * sy,
            sr * cp * cy - cr * sp * sy,
            cr * sp * cy + sr * cp * sy,
            cr * cp * sy - sr * sp * cy,
        ]
    }

    #[test]
    fn aim_from_image_wraps_yaw() {
        let (_, y) = aim_from_image(0.0, 0.0, 170.0, 1.0, 0.0, 60.0, 40.0);
        assert!((y - -160.0).abs() < 0.05, "{y}");
    }

    #[test]
    fn lens_fov_from_sensor() {
        // 6.17 x 4.55 mm sensor (1/2.3") behind a 4.5 mm lens.
        let (h, v) = lens_fov(6.17, 4.55, 4.5).unwrap();
        assert!((h - 68.9).abs() < 0.2 && (v - 53.6).abs() < 0.2, "{h} {v}");
        assert!(lens_fov(0.0, 4.0, 4.0).is_none());
        assert!(lens_fov(f32::NAN, 4.0, 4.0).is_none());
    }
}
