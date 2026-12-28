//! A simulated gimbal and camera, answered by the autopilot component the
//! way ArduPilot 4.5+ does: gimbal protocol v2 (a gimbal manager) and camera
//! protocol v2 (a camera with zoom, focus, photo and video modes).

use mavlink::dialects::ardupilotmega::*;

/// How fast the simulated gimbal slews to a target, degrees per second.
const SLEW: f32 = 120.0;
const PITCH: (f32, f32) = (-90.0, 30.0);
const YAW: (f32, f32) = (-160.0, 160.0);

#[derive(Debug, Clone)]
pub(crate) struct Payload {
    /// Where the gimbal points, degrees; yaw relative to the nose.
    pub pitch: f32,
    pub yaw: f32,
    /// Target angles, or rates (degrees per second) when `rate` is set.
    target: (f32, f32),
    rate: Option<(f32, f32)>,
    /// Yaw held relative to north (the bearing it holds).
    lock: Option<f32>,
    retracted: bool,
    /// System and component of the primary controller.
    primary: (u8, u8),
    pub zoom: f32,
    zoom_dir: f32,
    video_mode: bool,
    /// Simulated clock time recording started.
    recording: Option<f32>,
    images: i32,
    since_status: f32,
    since_manager: f32,
    /// Object tracking: what it follows, while it does.
    track: Option<Track>,
    since_track: f32,
    /// Tracking ended by aiming by hand: say so once in the next tick.
    track_ended: bool,
}

/// A tracked object. The gimbal turns to bring it to the centre, as a
/// tracking camera does; its spot in the picture follows from where the
/// gimbal points now. Point mode keeps a radius, rectangle mode a size.
#[derive(Debug, Clone, Copy)]
struct Track {
    rect: bool,
    /// Gimbal pitch and yaw that put the object in the centre.
    at: (f32, f32),
    /// Width and height (rectangle) or radius (point), 0..1.
    size: (f32, f32),
}

impl Default for Payload {
    fn default() -> Self {
        Self {
            pitch: -20.0,
            yaw: 0.0,
            target: (-20.0, 0.0),
            rate: None,
            lock: None,
            retracted: false,
            primary: (0, 0),
            zoom: 0.0,
            zoom_dir: 0.0,
            video_mode: false,
            recording: None,
            images: 0,
            since_status: 0.0,
            since_manager: 0.0,
            track: None,
            since_track: 0.0,
            track_ended: false,
        }
    }
}

fn wrap180(d: f32) -> f32 {
    (d + 180.0).rem_euclid(360.0) - 180.0
}

fn approach(from: f32, to: f32, step: f32) -> f32 {
    if (to - from).abs() <= step {
        to
    } else {
        from + step * (to - from).signum()
    }
}

impl Payload {
    /// Advance by `dt` seconds; `heading` is the vehicle's, degrees.
    /// Returns the messages to send now.
    pub fn tick(&mut self, dt: f32, heading: f32, clock: f32) -> Vec<MavMessage> {
        let mut out = Vec::new();
        if let Some((pr, yr)) = self.rate {
            self.target.0 = (self.target.0 + pr * dt).clamp(PITCH.0, PITCH.1);
            if let Some(l) = self.lock.as_mut() {
                *l = wrap180(*l + yr * dt);
            } else {
                self.target.1 = (self.target.1 + yr * dt).clamp(YAW.0, YAW.1);
            }
        }
        // A locked gimbal holds its bearing as the vehicle turns.
        if let Some(bearing) = self.lock {
            self.target.1 = wrap180(bearing - heading).clamp(YAW.0, YAW.1);
        }
        let (tp, ty) = if self.retracted {
            (0.0, 0.0)
        } else {
            self.target
        };
        self.pitch = approach(self.pitch, tp, SLEW * dt);
        self.yaw = approach(self.yaw, ty, SLEW * dt);
        if self.zoom_dir != 0.0 {
            self.zoom = (self.zoom + self.zoom_dir * 25.0 * dt).clamp(0.0, 100.0);
        }
        self.since_status += dt;
        self.since_manager += dt;
        if std::mem::take(&mut self.track_ended) && self.track.is_none() {
            out.push(self.tracking_status());
        }
        if self.track.is_some() {
            self.since_track += dt;
            if self.since_track >= 0.2 {
                self.since_track = 0.0;
                out.push(self.tracking_status());
            }
        }
        if self.since_manager >= 1.0 {
            self.since_manager = 0.0;
            out.push(self.manager_status());
        }
        if self.since_status >= 0.1 {
            self.since_status = 0.0;
            out.push(self.attitude());
            if self.recording.is_some() && (clock * 10.0).round() as i64 % 10 == 0 {
                out.push(self.capture_status(clock));
            }
        }
        out
    }

    fn attitude(&self) -> MavMessage {
        let (p, y) = (self.pitch.to_radians() / 2.0, self.yaw.to_radians() / 2.0);
        let mut flags = GimbalDeviceFlags::GIMBAL_DEVICE_FLAGS_YAW_IN_VEHICLE_FRAME
            | GimbalDeviceFlags::GIMBAL_DEVICE_FLAGS_ROLL_LOCK
            | GimbalDeviceFlags::GIMBAL_DEVICE_FLAGS_PITCH_LOCK;
        if self.lock.is_some() {
            flags |= GimbalDeviceFlags::GIMBAL_DEVICE_FLAGS_YAW_LOCK;
        }
        if self.retracted {
            flags |= GimbalDeviceFlags::GIMBAL_DEVICE_FLAGS_RETRACT;
        }
        MavMessage::GIMBAL_DEVICE_ATTITUDE_STATUS(GIMBAL_DEVICE_ATTITUDE_STATUS_DATA {
            q: [
                p.cos() * y.cos(),
                -p.sin() * y.sin(),
                p.sin() * y.cos(),
                p.cos() * y.sin(),
            ],
            angular_velocity_x: f32::NAN,
            angular_velocity_y: f32::NAN,
            angular_velocity_z: f32::NAN,
            flags,
            failure_flags: GimbalDeviceErrorFlags::empty(),
            delta_yaw: f32::NAN,
            delta_yaw_velocity: f32::NAN,
            gimbal_device_id: 1,
            ..Default::default()
        })
    }

    fn manager_info(&self) -> MavMessage {
        use GimbalManagerCapFlags as F;
        MavMessage::GIMBAL_MANAGER_INFORMATION(GIMBAL_MANAGER_INFORMATION_DATA {
            cap_flags: F::GIMBAL_MANAGER_CAP_FLAGS_HAS_RETRACT
                | F::GIMBAL_MANAGER_CAP_FLAGS_HAS_NEUTRAL
                | F::GIMBAL_MANAGER_CAP_FLAGS_HAS_PITCH_AXIS
                | F::GIMBAL_MANAGER_CAP_FLAGS_HAS_PITCH_LOCK
                | F::GIMBAL_MANAGER_CAP_FLAGS_HAS_YAW_AXIS
                | F::GIMBAL_MANAGER_CAP_FLAGS_HAS_YAW_FOLLOW
                | F::GIMBAL_MANAGER_CAP_FLAGS_HAS_YAW_LOCK
                | F::GIMBAL_MANAGER_CAP_FLAGS_CAN_POINT_LOCATION_GLOBAL,
            roll_min: 0.0,
            roll_max: 0.0,
            pitch_min: PITCH.0.to_radians(),
            pitch_max: PITCH.1.to_radians(),
            yaw_min: YAW.0.to_radians(),
            yaw_max: YAW.1.to_radians(),
            gimbal_device_id: 1,
            ..Default::default()
        })
    }

    fn manager_status(&self) -> MavMessage {
        let mut flags = GimbalManagerFlags::GIMBAL_MANAGER_FLAGS_PITCH_LOCK;
        if self.lock.is_some() {
            flags |= GimbalManagerFlags::GIMBAL_MANAGER_FLAGS_YAW_LOCK;
        }
        if self.retracted {
            flags |= GimbalManagerFlags::GIMBAL_MANAGER_FLAGS_RETRACT;
        }
        MavMessage::GIMBAL_MANAGER_STATUS(GIMBAL_MANAGER_STATUS_DATA {
            flags,
            gimbal_device_id: 1,
            primary_control_sysid: self.primary.0,
            primary_control_compid: self.primary.1,
            ..Default::default()
        })
    }

    fn camera_info(&self) -> MavMessage {
        use CameraCapFlags as F;
        let mut vendor = [0u8; 32];
        vendor[..8].copy_from_slice(b"MavCraft");
        let mut model = [0u8; 32];
        model[..9].copy_from_slice(b"Sim EO-30");
        MavMessage::CAMERA_INFORMATION(CAMERA_INFORMATION_DATA {
            flags: F::CAMERA_CAP_FLAGS_CAPTURE_IMAGE
                | F::CAMERA_CAP_FLAGS_CAPTURE_VIDEO
                | F::CAMERA_CAP_FLAGS_HAS_MODES
                | F::CAMERA_CAP_FLAGS_CAN_CAPTURE_IMAGE_IN_VIDEO_MODE
                | F::CAMERA_CAP_FLAGS_HAS_BASIC_ZOOM
                | F::CAMERA_CAP_FLAGS_HAS_BASIC_FOCUS
                | F::CAMERA_CAP_FLAGS_HAS_TRACKING_POINT
                | F::CAMERA_CAP_FLAGS_HAS_TRACKING_RECTANGLE,
            vendor_name: vendor,
            model_name: model,
            focal_length: 4.3,
            sensor_size_h: 6.17,
            sensor_size_v: 4.55,
            resolution_h: 1920,
            resolution_v: 1080,
            gimbal_device_id: 1,
            camera_device_id: 1,
            ..Default::default()
        })
    }

    /// Field of view, degrees (horizontal, vertical), of a 16:9 picture from
    /// the 4.3 mm lens, narrowed by zoom (0..100 % is 1x..10x).
    fn fov(&self) -> (f32, f32) {
        let mag = 1.0 + 9.0 * self.zoom.clamp(0.0, 100.0) / 100.0;
        let fov = |half_mm: f32| 2.0 * (half_mm / (4.3 * mag)).atan().to_degrees();
        (fov(6.17 / 2.0), fov(6.17 * 9.0 / 16.0 / 2.0))
    }

    /// Start tracking the object at picture spot `x`, `y` (0..1).
    fn start_track(&mut self, x: f32, y: f32, rect: bool, size: (f32, f32)) {
        let (h, v) = self.fov();
        // Angle off the centre through a flat picture of that field of view.
        let off = |u: f32, fov: f32| {
            ((u * 2.0 - 1.0) * (fov.to_radians() / 2.0).tan())
                .atan()
                .to_degrees()
        };
        let at = (
            (self.pitch - off(y, v)).clamp(PITCH.0, PITCH.1),
            (self.yaw + off(x, h)).clamp(YAW.0, YAW.1),
        );
        self.retracted = false;
        self.rate = None;
        self.lock = None;
        self.target = at;
        self.track = Some(Track { rect, at, size });
        self.since_track = 0.0;
    }

    /// CAMERA_TRACKING_IMAGE_STATUS: where the tracked object is in the picture.
    fn tracking_status(&self) -> MavMessage {
        use CameraTrackingMode as M;
        let mut m = CAMERA_TRACKING_IMAGE_STATUS_DATA {
            tracking_status: CameraTrackingStatusFlags::CAMERA_TRACKING_STATUS_FLAGS_IDLE,
            tracking_mode: M::CAMERA_TRACKING_MODE_NONE,
            target_data: CameraTrackingTargetData::CAMERA_TRACKING_TARGET_DATA_IN_STATUS,
            point_x: f32::NAN,
            point_y: f32::NAN,
            radius: f32::NAN,
            rec_top_x: f32::NAN,
            rec_top_y: f32::NAN,
            rec_bottom_x: f32::NAN,
            rec_bottom_y: f32::NAN,
            camera_device_id: 1,
        };
        let Some(t) = self.track else {
            return MavMessage::CAMERA_TRACKING_IMAGE_STATUS(m);
        };
        let (h, v) = self.fov();
        let spot = |deg: f32, fov: f32| {
            0.5 + deg.to_radians().tan() / (fov.to_radians() / 2.0).tan() / 2.0
        };
        let x = spot(wrap180(t.at.1 - self.yaw), h);
        let y = spot(self.pitch - t.at.0, v);
        m.tracking_status = CameraTrackingStatusFlags::CAMERA_TRACKING_STATUS_FLAGS_ACTIVE;
        if t.rect {
            m.tracking_mode = M::CAMERA_TRACKING_MODE_RECTANGLE;
            let (w, hh) = (t.size.0 / 2.0, t.size.1 / 2.0);
            m.rec_top_x = (x - w).clamp(0.0, 1.0);
            m.rec_top_y = (y - hh).clamp(0.0, 1.0);
            m.rec_bottom_x = (x + w).clamp(0.0, 1.0);
            m.rec_bottom_y = (y + hh).clamp(0.0, 1.0);
        } else {
            m.tracking_mode = M::CAMERA_TRACKING_MODE_POINT;
            m.point_x = x.clamp(0.0, 1.0);
            m.point_y = y.clamp(0.0, 1.0);
            m.radius = t.size.0;
        }
        MavMessage::CAMERA_TRACKING_IMAGE_STATUS(m)
    }

    fn fov_status(&self) -> MavMessage {
        let (hfov, vfov) = self.fov();
        MavMessage::CAMERA_FOV_STATUS(CAMERA_FOV_STATUS_DATA {
            lat_camera: i32::MAX,
            lon_camera: i32::MAX,
            alt_camera: i32::MAX,
            lat_image: i32::MAX,
            lon_image: i32::MAX,
            alt_image: i32::MAX,
            q: [f32::NAN; 4],
            hfov,
            vfov,
            camera_device_id: 1,
            ..Default::default()
        })
    }

    fn settings(&self) -> MavMessage {
        MavMessage::CAMERA_SETTINGS(CAMERA_SETTINGS_DATA {
            mode_id: if self.video_mode {
                CameraMode::CAMERA_MODE_VIDEO
            } else {
                CameraMode::CAMERA_MODE_IMAGE
            },
            zoomLevel: self.zoom,
            focusLevel: f32::NAN,
            camera_device_id: 1,
            ..Default::default()
        })
    }

    fn capture_status(&self, clock: f32) -> MavMessage {
        MavMessage::CAMERA_CAPTURE_STATUS(CAMERA_CAPTURE_STATUS_DATA {
            video_status: self.recording.is_some() as u8,
            recording_time_ms: self
                .recording
                .map(|t0| ((clock - t0).max(0.0) * 1000.0) as u32)
                .unwrap_or(0),
            available_capacity: 64_000.0,
            image_count: self.images,
            camera_device_id: 1,
            ..Default::default()
        })
    }

    /// Point at a location: aim down at it from `alt` metres up, `dn`/`de`
    /// metres north and east away.
    pub fn point_at(&mut self, dn: f32, de: f32, alt: f32, heading: f32) {
        self.end_track();
        let dist = (dn * dn + de * de).sqrt();
        self.retracted = false;
        self.rate = None;
        self.lock = None;
        self.target = (
            (-(alt.max(0.0)).atan2(dist.max(0.1)).to_degrees()).clamp(PITCH.0, PITCH.1),
            wrap180(de.atan2(dn).to_degrees() - heading).clamp(YAW.0, YAW.1),
        );
    }

    /// End tracking without a STOP command; one idle status follows.
    fn end_track(&mut self) {
        self.track_ended |= self.track.take().is_some();
    }

    fn aim(&mut self, pitch: f32, yaw: f32, pr: f32, yr: f32, flags: u32, heading: f32) {
        use GimbalManagerFlags as F;
        // Moving the gimbal by hand ends tracking, as on a real tracking camera.
        self.end_track();
        if flags & F::GIMBAL_MANAGER_FLAGS_RETRACT.bits() != 0 {
            self.retracted = true;
            self.rate = None;
            return;
        }
        self.retracted = false;
        if flags & F::GIMBAL_MANAGER_FLAGS_NEUTRAL.bits() != 0 {
            self.rate = None;
            self.lock = None;
            self.target = (0.0, 0.0);
            return;
        }
        let lock = flags & F::GIMBAL_MANAGER_FLAGS_YAW_LOCK.bits() != 0;
        if pitch.is_finite() || yaw.is_finite() {
            self.rate = None;
            if pitch.is_finite() {
                self.target.0 = pitch.clamp(PITCH.0, PITCH.1);
            }
            if yaw.is_finite() {
                if lock {
                    self.lock = Some(wrap180(yaw));
                } else {
                    self.target.1 = yaw.clamp(YAW.0, YAW.1);
                }
            }
        } else if pr.is_finite() || yr.is_finite() {
            let rate = |v: f32| {
                if v.is_finite() {
                    v.clamp(-360.0, 360.0)
                } else {
                    0.0
                }
            };
            let r = (rate(pr), rate(yr));
            self.rate = (r != (0.0, 0.0)).then_some(r);
        }
        match (lock, self.lock) {
            (true, None) => self.lock = Some(wrap180(self.yaw + heading)),
            (false, Some(_)) => {
                self.lock = None;
                self.target.1 = self.yaw;
            }
            _ => {}
        }
    }

    /// GIMBAL_MANAGER_SET_PITCHYAW: angles in radians, rates in rad/s.
    pub fn set_pitchyaw(&mut self, m: &GIMBAL_MANAGER_SET_PITCHYAW_DATA, heading: f32) {
        self.aim(
            m.pitch.to_degrees(),
            m.yaw.to_degrees(),
            m.pitch_rate.to_degrees(),
            m.yaw_rate.to_degrees(),
            m.flags.bits(),
            heading,
        );
    }

    /// GIMBAL_MANAGER_SET_ATTITUDE. Only its angles: PX4 doesn't turn a servo
    /// gimbal at a rate.
    pub fn set_attitude(&mut self, m: &GIMBAL_MANAGER_SET_ATTITUDE_DATA, heading: f32) {
        let [w, x, y, z] = m.q;
        if m.q.iter().any(|v| !v.is_finite()) {
            return;
        }
        let pitch = (2.0 * (w * y - z * x)).clamp(-1.0, 1.0).asin();
        let yaw = (2.0 * (w * z + x * y)).atan2(1.0 - 2.0 * (y * y + z * z));
        self.aim(
            pitch.to_degrees(),
            yaw.to_degrees(),
            f32::NAN,
            f32::NAN,
            m.flags.bits(),
            heading,
        );
    }

    /// A payload command. `None` when it isn't one; otherwise the result and
    /// any status text, with answers queued in `out`.
    pub fn command(
        &mut self,
        c: &COMMAND_LONG_DATA,
        sender: (u8, u8),
        heading: f32,
        clock: f32,
        out: &mut Vec<MavMessage>,
    ) -> Option<(MavResult, Option<&'static str>)> {
        use MavResult::*;
        let ok = Some((MAV_RESULT_ACCEPTED, None));
        match c.command {
            MavCmd::MAV_CMD_REQUEST_MESSAGE => {
                let m = match c.param1 as u32 {
                    280 => self.manager_info(),
                    281 => self.manager_status(),
                    259 => self.camera_info(),
                    260 => self.settings(),
                    262 => self.capture_status(clock),
                    271 => self.fov_status(),
                    275 => self.tracking_status(),
                    _ => return None,
                };
                out.push(m);
                ok
            }
            MavCmd::MAV_CMD_DO_GIMBAL_MANAGER_CONFIGURE => {
                let (s, comp) = (c.param1, c.param2);
                self.primary = if s == -3.0 {
                    (0, 0)
                } else if s == -2.0 {
                    sender
                } else if s >= 0.0 {
                    (s as u8, comp.max(0.0) as u8)
                } else {
                    self.primary
                };
                out.push(self.manager_status());
                ok
            }
            MavCmd::MAV_CMD_DO_GIMBAL_MANAGER_PITCHYAW => {
                self.aim(
                    c.param1,
                    c.param2,
                    c.param3,
                    c.param4,
                    c.param5 as u32,
                    heading,
                );
                ok
            }
            MavCmd::MAV_CMD_DO_MOUNT_CONTROL => {
                match c.param7 as u32 {
                    0 => self.retracted = true,
                    1 => {
                        self.retracted = false;
                        self.target = (0.0, 0.0);
                    }
                    _ => {
                        self.retracted = false;
                        self.lock = None;
                        self.rate = None;
                        self.target = (
                            c.param1.clamp(PITCH.0, PITCH.1),
                            c.param3.clamp(YAW.0, YAW.1),
                        );
                    }
                }
                ok
            }
            MavCmd::MAV_CMD_IMAGE_START_CAPTURE | MavCmd::MAV_CMD_DO_DIGICAM_CONTROL => {
                self.images += 1;
                out.push(self.capture_status(clock));
                Some((MAV_RESULT_ACCEPTED, Some("Camera: picture taken")))
            }
            MavCmd::MAV_CMD_VIDEO_START_CAPTURE => {
                if self.recording.is_some() {
                    return Some((MAV_RESULT_TEMPORARILY_REJECTED, None));
                }
                self.recording = Some(clock);
                out.push(self.capture_status(clock));
                Some((MAV_RESULT_ACCEPTED, Some("Camera: recording")))
            }
            MavCmd::MAV_CMD_VIDEO_STOP_CAPTURE => {
                self.recording = None;
                out.push(self.capture_status(clock));
                Some((MAV_RESULT_ACCEPTED, Some("Camera: recording stopped")))
            }
            MavCmd::MAV_CMD_SET_CAMERA_ZOOM => {
                match c.param1 as u32 {
                    1 => self.zoom_dir = c.param2.signum() * (c.param2 != 0.0) as u8 as f32,
                    2 if c.param2.is_finite() => {
                        self.zoom_dir = 0.0;
                        self.zoom = c.param2.clamp(0.0, 100.0);
                    }
                    _ => return Some((MAV_RESULT_UNSUPPORTED, None)),
                }
                out.push(self.settings());
                ok
            }
            MavCmd::MAV_CMD_SET_CAMERA_FOCUS => ok,
            // The camera id is param4 (point) or param5 (rectangle); 0 is all.
            MavCmd::MAV_CMD_CAMERA_TRACK_POINT => {
                let unit = |v: f32| v.is_finite() && (0.0..=1.0).contains(&v);
                if !unit(c.param1) || !unit(c.param2) || ![0.0, 1.0].contains(&c.param4) {
                    return Some((MAV_RESULT_DENIED, None));
                }
                let r = if unit(c.param3) { c.param3 } else { 0.0 };
                self.start_track(c.param1, c.param2, false, (r, r));
                out.push(self.tracking_status());
                Some((MAV_RESULT_ACCEPTED, Some("Camera: tracking point")))
            }
            MavCmd::MAV_CMD_CAMERA_TRACK_RECTANGLE => {
                let unit = |v: f32| v.is_finite() && (0.0..=1.0).contains(&v);
                let p = [c.param1, c.param2, c.param3, c.param4];
                if !p.iter().all(|v| unit(*v))
                    || p[2] <= p[0]
                    || p[3] <= p[1]
                    || ![0.0, 1.0].contains(&c.param5)
                {
                    return Some((MAV_RESULT_DENIED, None));
                }
                self.start_track(
                    (p[0] + p[2]) / 2.0,
                    (p[1] + p[3]) / 2.0,
                    true,
                    (p[2] - p[0], p[3] - p[1]),
                );
                out.push(self.tracking_status());
                Some((MAV_RESULT_ACCEPTED, Some("Camera: tracking box")))
            }
            MavCmd::MAV_CMD_CAMERA_STOP_TRACKING => {
                if self.track.take().is_some() {
                    out.push(self.tracking_status());
                }
                ok
            }
            MavCmd::MAV_CMD_SET_CAMERA_MODE => {
                match c.param2 as u32 {
                    0 => self.video_mode = false,
                    1 => self.video_mode = true,
                    _ => return Some((MAV_RESULT_UNSUPPORTED, None)),
                }
                out.push(self.settings());
                ok
            }
            _ => None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cmd(command: MavCmd, p: [f32; 7]) -> COMMAND_LONG_DATA {
        COMMAND_LONG_DATA {
            command,
            param1: p[0],
            param2: p[1],
            param3: p[2],
            param4: p[3],
            param5: p[4],
            param6: p[5],
            param7: p[6],
            ..Default::default()
        }
    }

    fn track_status(out: &[MavMessage]) -> Option<CAMERA_TRACKING_IMAGE_STATUS_DATA> {
        out.iter().rev().find_map(|m| match m {
            MavMessage::CAMERA_TRACKING_IMAGE_STATUS(s) => Some(s.clone()),
            _ => None,
        })
    }

    #[test]
    fn tracking_brings_the_object_to_the_centre_and_stops() {
        let mut p = Payload::default();
        let mut out = Vec::new();
        let r = p.command(
            &cmd(
                MavCmd::MAV_CMD_CAMERA_TRACK_RECTANGLE,
                [0.7, 0.2, 0.9, 0.4, 1.0, 0.0, 0.0],
            ),
            (255, 190),
            0.0,
            0.0,
            &mut out,
        );
        assert_eq!(r.unwrap().0, MavResult::MAV_RESULT_ACCEPTED);
        let s = track_status(&out).unwrap();
        assert_eq!(
            s.tracking_mode,
            CameraTrackingMode::CAMERA_TRACKING_MODE_RECTANGLE
        );
        assert!((s.rec_top_x - 0.7).abs() < 0.01 && (s.rec_bottom_y - 0.4).abs() < 0.01);
        // Right and up of centre: the gimbal turns right and up.
        let mut last = Vec::new();
        for _ in 0..30 {
            last = p.tick(0.1, 0.0, 0.0);
        }
        assert!(p.yaw > 5.0 && p.pitch > -20.0);
        let s = track_status(&last).unwrap();
        let cx = (s.rec_top_x + s.rec_bottom_x) / 2.0;
        let cy = (s.rec_top_y + s.rec_bottom_y) / 2.0;
        assert!(
            (cx - 0.5).abs() < 0.01 && (cy - 0.5).abs() < 0.01,
            "{cx} {cy}"
        );
        assert!((s.rec_bottom_x - s.rec_top_x - 0.2).abs() < 0.01);
        // Bad boxes are refused; stop ends with one idle status.
        let bad = cmd(
            MavCmd::MAV_CMD_CAMERA_TRACK_RECTANGLE,
            [0.5, 0.5, 0.4, 0.6, 0.0, 0.0, 0.0],
        );
        assert_eq!(
            p.command(&bad, (255, 190), 0.0, 0.0, &mut out).unwrap().0,
            MavResult::MAV_RESULT_DENIED
        );
        let mut out = Vec::new();
        p.command(
            &cmd(
                MavCmd::MAV_CMD_CAMERA_STOP_TRACKING,
                [1.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0],
            ),
            (255, 190),
            0.0,
            0.0,
            &mut out,
        );
        let s = track_status(&out).unwrap();
        assert_eq!(
            s.tracking_status,
            CameraTrackingStatusFlags::CAMERA_TRACKING_STATUS_FLAGS_IDLE
        );
        assert!(track_status(&p.tick(1.0, 0.0, 0.0)).is_none());
    }

    #[test]
    fn aiming_by_hand_ends_tracking_with_one_idle_status() {
        let mut p = Payload::default();
        let mut out = Vec::new();
        p.command(
            &cmd(
                MavCmd::MAV_CMD_CAMERA_TRACK_POINT,
                [0.5, 0.5, 0.03, 0.0, 0.0, 0.0, 0.0],
            ),
            (255, 190),
            0.0,
            0.0,
            &mut out,
        );
        p.point_at(10.0, 0.0, 20.0, 0.0);
        let s = track_status(&p.tick(0.05, 0.0, 0.0)).unwrap();
        assert_eq!(
            s.tracking_status,
            CameraTrackingStatusFlags::CAMERA_TRACKING_STATUS_FLAGS_IDLE
        );
        assert!(track_status(&p.tick(1.0, 0.0, 0.0)).is_none());
    }

    #[test]
    fn point_tracking_keeps_its_radius() {
        let mut p = Payload::default();
        let mut out = Vec::new();
        p.command(
            &cmd(
                MavCmd::MAV_CMD_CAMERA_TRACK_POINT,
                [0.5, 0.5, 0.03, 0.0, 0.0, 0.0, 0.0],
            ),
            (255, 190),
            0.0,
            0.0,
            &mut out,
        );
        let s = track_status(&out).unwrap();
        assert_eq!(
            s.tracking_mode,
            CameraTrackingMode::CAMERA_TRACKING_MODE_POINT
        );
        assert!((s.point_x - 0.5).abs() < 1e-4 && (s.radius - 0.03).abs() < 1e-6);
    }

    fn run(p: &mut Payload, secs: f32, heading: f32) {
        for i in 0..(secs / 0.04) as u32 {
            p.tick(0.04, heading, i as f32 * 0.04);
        }
    }

    #[test]
    fn slews_to_a_target_and_holds_a_bearing_when_locked() {
        let mut p = Payload::default();
        let mut out = Vec::new();
        let nan = f32::NAN;
        p.command(
            &cmd(
                MavCmd::MAV_CMD_DO_GIMBAL_MANAGER_PITCHYAW,
                [-60.0, 30.0, nan, nan, 0.0, 0.0, 1.0],
            ),
            (255, 190),
            0.0,
            0.0,
            &mut out,
        );
        run(&mut p, 2.0, 0.0);
        assert_eq!((p.pitch, p.yaw), (-60.0, 30.0));
        // Locked to bearing 30 (north + 30), the vehicle turns to 20: 10° right of the nose.
        p.command(
            &cmd(
                MavCmd::MAV_CMD_DO_GIMBAL_MANAGER_PITCHYAW,
                [-60.0, 30.0, nan, nan, 16.0, 0.0, 1.0],
            ),
            (255, 190),
            0.0,
            0.0,
            &mut out,
        );
        run(&mut p, 1.0, 20.0);
        assert!((p.yaw - 10.0).abs() < 0.01, "{}", p.yaw);
    }

    #[test]
    fn rates_move_until_stopped_and_retract_parks() {
        let mut p = Payload::default();
        let m = |pr: f32| GIMBAL_MANAGER_SET_PITCHYAW_DATA {
            pitch: f32::NAN,
            yaw: f32::NAN,
            pitch_rate: pr.to_radians(),
            yaw_rate: 0.0,
            flags: GimbalManagerFlags::empty(),
            ..Default::default()
        };
        p.set_pitchyaw(&m(-20.0), 0.0);
        run(&mut p, 1.0, 0.0);
        assert!(p.pitch < -35.0, "{}", p.pitch);
        p.set_pitchyaw(&m(0.0), 0.0);
        let held = p.target.0;
        run(&mut p, 1.0, 0.0);
        assert_eq!(p.target.0, held);
        let mut out = Vec::new();
        p.command(
            &cmd(
                MavCmd::MAV_CMD_DO_MOUNT_CONTROL,
                [0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0],
            ),
            (255, 190),
            0.0,
            0.0,
            &mut out,
        );
        assert!(p.retracted);
    }

    #[test]
    fn answers_requests_and_counts_pictures() {
        let mut p = Payload::default();
        let mut out = Vec::new();
        for id in [280.0, 259.0, 260.0, 262.0] {
            assert!(p
                .command(
                    &cmd(
                        MavCmd::MAV_CMD_REQUEST_MESSAGE,
                        [id, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0]
                    ),
                    (255, 190),
                    0.0,
                    0.0,
                    &mut out
                )
                .is_some());
        }
        assert_eq!(out.len(), 4);
        // Other messages are the autopilot's to answer.
        assert!(p
            .command(
                &cmd(
                    MavCmd::MAV_CMD_REQUEST_MESSAGE,
                    [242.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0]
                ),
                (255, 190),
                0.0,
                0.0,
                &mut out
            )
            .is_none());
        p.command(
            &cmd(
                MavCmd::MAV_CMD_IMAGE_START_CAPTURE,
                [0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0],
            ),
            (255, 190),
            0.0,
            0.0,
            &mut out,
        );
        assert_eq!(p.images, 1);
        let r = p.command(
            &cmd(MavCmd::MAV_CMD_VIDEO_START_CAPTURE, [0.0; 7]),
            (255, 190),
            0.0,
            1.0,
            &mut out,
        );
        assert_eq!(r.unwrap().0, MavResult::MAV_RESULT_ACCEPTED);
        let r = p.command(
            &cmd(MavCmd::MAV_CMD_VIDEO_START_CAPTURE, [0.0; 7]),
            (255, 190),
            0.0,
            1.0,
            &mut out,
        );
        assert_eq!(r.unwrap().0, MavResult::MAV_RESULT_TEMPORARILY_REJECTED);
    }
}
