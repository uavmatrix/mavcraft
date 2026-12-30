//! Camera object tracking (MAVLink camera protocol v2).
//!
//! A camera that can follow an object says so in CAMERA_INFORMATION:
//! `CAMERA_CAP_FLAGS_HAS_TRACKING_POINT` (click a spot) and
//! `CAMERA_CAP_FLAGS_HAS_TRACKING_RECTANGLE` (draw a box). Tracking starts
//! with MAV_CMD_CAMERA_TRACK_POINT or MAV_CMD_CAMERA_TRACK_RECTANGLE and ends
//! with MAV_CMD_CAMERA_STOP_TRACKING. Picture positions are 0..1 from the
//! top left corner.
//!
//! While it tracks, a camera may report where the object is in its picture
//! (CAMERA_TRACKING_IMAGE_STATUS) and on the ground
//! (CAMERA_TRACKING_GEO_STATUS, only when it sets
//! `CAMERA_CAP_FLAGS_HAS_TRACKING_GEO_STATUS`). Both are asked for with
//! MAV_CMD_SET_MESSAGE_INTERVAL, as the message definitions say, and turned
//! off again when tracking stops.
//!
//! ArduPilot (4.6) passes the commands to the primary camera, or to camera
//! instance `id` when the command names one (param4 of TRACK_POINT, param5 of
//! TRACK_RECTANGLE, param1 of STOP_TRACKING; `AP_Camera::command_camera_id`).
//! Only its ViewPro and Topotek gimbal drivers track; they set both flags,
//! draw the box in their own video and report tracking in STATUSTEXT, not in
//! CAMERA_TRACKING_IMAGE_STATUS. A MAVLink camera of its own (a camera
//! manager on a companion computer) gets the commands directly and may send
//! the status messages, which ArduPilot forwards.

use std::time::{Duration, Instant};

use mavlink::dialects::ardupilotmega::*;
use serde::{Deserialize, Serialize};

use crate::gcs::Gcs;
use crate::payload::{PartRef, Protocol};
use crate::Error;

pub(crate) const MSG_CAMERA_TRACKING_IMAGE_STATUS: f32 = 275.0;
pub(crate) const MSG_CAMERA_TRACKING_GEO_STATUS: f32 = 276.0;
/// How often the status messages are asked for while tracking (5 Hz).
const STATUS_INTERVAL_US: f32 = 200_000.0;
/// A status older than this is not shown: the messages are only sent while
/// tracking, so silence means it ended or the link is gone.
const STALE: Duration = Duration::from_secs(2);

/// Point (a click) or rectangle (a box).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TrackKind {
    Point,
    Rectangle,
}

/// What the camera says it tracks, in its picture.
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct TrackImage {
    /// CAMERA_TRACKING_STATUS_FLAGS_ACTIVE.
    pub active: bool,
    /// CAMERA_TRACKING_STATUS_FLAGS_ERROR.
    pub error: bool,
    /// CAMERA_TRACKING_STATUS_FLAGS_COASTING: the object is out of sight and
    /// its position is predicted.
    pub coasting: bool,
    pub mode: Option<TrackKind>,
    /// x, y and radius, 0..1, for a point.
    pub point: Option<[f32; 3]>,
    /// Top left x, y and bottom right x, y, 0..1, for a rectangle.
    pub rect: Option<[f32; 4]>,
    /// The camera also draws the object in its own video (target_data
    /// EMBEDDED or RENDERED).
    pub drawn_in_video: bool,
    pub age_ms: u32,
}

/// Where the camera says the object is on the ground.
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct TrackGeo {
    pub active: bool,
    pub lat: f64,
    pub lon: f64,
    /// Metres above sea level (WGS84).
    pub alt: f32,
    /// Horizontal accuracy and distance from the camera, metres, when known.
    pub h_acc: Option<f32>,
    pub dist: Option<f32>,
    pub age_ms: u32,
}

/// Tracking state of one camera, as the app shows it.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Default)]
pub struct TrackingView {
    /// Started from this ground station and not stopped since.
    pub requested: Option<TrackKind>,
    pub image: Option<TrackImage>,
    pub geo: Option<TrackGeo>,
}

/// Kept per camera in the payload store.
#[derive(Debug, Clone, Default)]
pub(crate) struct TrackState {
    pub requested: Option<TrackKind>,
    image: Option<(CAMERA_TRACKING_IMAGE_STATUS_DATA, Instant)>,
    geo: Option<(CAMERA_TRACKING_GEO_STATUS_DATA, Instant)>,
    /// A status said it was active since tracking was asked for.
    seen_active: bool,
}

const ACTIVE: u8 = 1;
const ERROR: u8 = 2;
const COASTING: u8 = 8;
const EMBEDDED: u8 = 1;
const RENDERED: u8 = 2;

fn unit(v: f32) -> Option<f32> {
    (v.is_finite() && (0.0..=1.0).contains(&v)).then_some(v)
}

fn flags(v: impl Into<u32>) -> u8 {
    v.into() as u8
}

impl TrackState {
    pub(crate) fn on_image(&mut self, m: &CAMERA_TRACKING_IMAGE_STATUS_DATA, now: Instant) {
        let active = flags(m.tracking_status.bits()) & ACTIVE != 0;
        // It stopped by itself (object lost, operator elsewhere): no longer ours.
        if !active && self.seen_active {
            self.requested = None;
            self.seen_active = false;
        }
        self.seen_active |= active;
        self.image = Some((m.clone(), now));
    }

    pub(crate) fn on_geo(&mut self, m: &CAMERA_TRACKING_GEO_STATUS_DATA, now: Instant) {
        self.geo = Some((m.clone(), now));
    }

    pub(crate) fn started(&mut self, kind: TrackKind) {
        self.requested = Some(kind);
        self.seen_active = false;
    }

    /// Tracking started here before another vehicle was shown. It was
    /// running then, so an idle status now means it has ended.
    pub(crate) fn resumed(&mut self, kind: TrackKind) {
        self.requested = Some(kind);
        self.seen_active = true;
    }

    pub(crate) fn stopped(&mut self) {
        *self = TrackState::default();
    }

    pub(crate) fn view(&self, now: Instant) -> TrackingView {
        let fresh = |at: Instant| now.duration_since(at) < STALE;
        let age = |at: Instant| now.duration_since(at).as_millis() as u32;
        let image = self
            .image
            .as_ref()
            .filter(|(_, at)| fresh(*at))
            .map(|(m, at)| {
                let st = flags(m.tracking_status.bits());
                let mode = match m.tracking_mode {
                    CameraTrackingMode::CAMERA_TRACKING_MODE_POINT => Some(TrackKind::Point),
                    CameraTrackingMode::CAMERA_TRACKING_MODE_RECTANGLE => {
                        Some(TrackKind::Rectangle)
                    }
                    _ => None,
                };
                let point = (mode == Some(TrackKind::Point))
                    .then(|| {
                        Some([
                            unit(m.point_x)?,
                            unit(m.point_y)?,
                            unit(m.radius).unwrap_or(0.0),
                        ])
                    })
                    .flatten();
                let rect = (mode == Some(TrackKind::Rectangle))
                    .then(|| {
                        let r = [
                            unit(m.rec_top_x)?,
                            unit(m.rec_top_y)?,
                            unit(m.rec_bottom_x)?,
                            unit(m.rec_bottom_y)?,
                        ];
                        (r[2] > r[0] && r[3] > r[1]).then_some(r)
                    })
                    .flatten();
                TrackImage {
                    active: st & ACTIVE != 0,
                    error: st & ERROR != 0,
                    coasting: st & COASTING != 0,
                    mode,
                    point,
                    rect,
                    drawn_in_video: flags(m.target_data.bits()) & (EMBEDDED | RENDERED) != 0,
                    age_ms: age(*at),
                }
            });
        let geo = self
            .geo
            .as_ref()
            .filter(|(_, at)| fresh(*at))
            .and_then(|(m, at)| {
                let ok = m.lat != 0 || m.lon != 0;
                let lat = m.lat as f64 / 1e7;
                let lon = m.lon as f64 / 1e7;
                (ok && lat.abs() <= 90.0 && lon.abs() <= 180.0 && m.alt.is_finite()).then(|| {
                    TrackGeo {
                        active: flags(m.tracking_status.bits()) & ACTIVE != 0,
                        lat,
                        lon,
                        alt: m.alt,
                        h_acc: m.h_acc.is_finite().then_some(m.h_acc),
                        dist: m.dist.is_finite().then_some(m.dist),
                        age_ms: age(*at),
                    }
                })
            });
        TrackingView {
            requested: self.requested,
            image,
            geo,
        }
    }
}

/// Check and order a rectangle: two corners in any order, 0..1, not empty.
pub(crate) fn rect_corners(x0: f32, y0: f32, x1: f32, y1: f32) -> Option<[f32; 4]> {
    let (a, b, c, d) = (unit(x0)?, unit(y0)?, unit(x1)?, unit(y1)?);
    let r = [a.min(c), b.min(d), a.max(c), b.max(d)];
    (r[2] > r[0] && r[3] > r[1]).then_some(r)
}

impl Gcs {
    fn tracking_camera(
        &self,
        r: PartRef,
        kind: Option<TrackKind>,
    ) -> Result<crate::payload::CameraView, Error> {
        let c = self.find_camera(r)?;
        let ok = c.protocol == Protocol::V2
            && match kind {
                Some(TrackKind::Point) => c.can_track_point,
                Some(TrackKind::Rectangle) => c.can_track_rect,
                None => c.can_track_point || c.can_track_rect,
            };
        if !ok {
            return Err(Error::NotForVehicle("tracking".into()));
        }
        Ok(c)
    }

    /// Ask for the status messages, or turn them off. The interval is per
    /// component, not per camera, so it stays on while another camera of
    /// the same component still tracks for us.
    fn tracking_status(&self, c: &crate::payload::CameraView, on: bool) {
        let (image, geo) = if on {
            (true, c.can_track_geo)
        } else {
            let s = self.inner.payload.lock().unwrap();
            let busy = s.tracking_on(c.comp, c.device);
            (!busy.0, c.can_track_geo && !busy.1)
        };
        let us = if on { STATUS_INTERVAL_US } else { -1.0 };
        if image {
            self.message_interval(c.comp, MSG_CAMERA_TRACKING_IMAGE_STATUS, us);
        }
        if geo {
            self.message_interval(c.comp, MSG_CAMERA_TRACKING_GEO_STATUS, us);
        }
    }

    fn set_requested(&self, c: &crate::payload::CameraView, kind: Option<TrackKind>) {
        let mut s = self.inner.payload.lock().unwrap();
        if let Some(t) = s.track_of(c.comp, c.device) {
            match kind {
                Some(k) => t.started(k),
                None => t.stopped(),
            }
        }
    }

    /// Track the object at `x`, `y` in the camera's picture (0..1 from the
    /// top left). `radius` is the size of the spot, 0..1 of the picture's
    /// width.
    pub fn camera_track_point(&self, r: PartRef, x: f32, y: f32, radius: f32) -> Result<(), Error> {
        let me = self.aiming();
        let (Some(x), Some(y), Some(radius)) = (unit(x), unit(y), unit(radius)) else {
            return Err(Error::Rejected("out of range".into()));
        };
        let c = me.tracking_camera(r, Some(TrackKind::Point))?;
        me.command_long_to(
            Some(c.comp),
            MavCmd::MAV_CMD_CAMERA_TRACK_POINT,
            [x, y, radius, me.camera_command_number(&c), 0.0, 0.0, 0.0],
        )?;
        me.set_requested(&c, Some(TrackKind::Point));
        me.tracking_status(&c, true);
        Ok(())
    }

    /// Track the object inside a box in the camera's picture: two opposite
    /// corners, 0..1 from the top left.
    pub fn camera_track_rect(
        &self,
        r: PartRef,
        x0: f32,
        y0: f32,
        x1: f32,
        y1: f32,
    ) -> Result<(), Error> {
        let me = self.aiming();
        let Some([a, b, c2, d]) = rect_corners(x0, y0, x1, y1) else {
            return Err(Error::Rejected("out of range".into()));
        };
        let c = me.tracking_camera(r, Some(TrackKind::Rectangle))?;
        me.command_long_to(
            Some(c.comp),
            MavCmd::MAV_CMD_CAMERA_TRACK_RECTANGLE,
            [a, b, c2, d, me.camera_command_number(&c), 0.0, 0.0],
        )?;
        me.set_requested(&c, Some(TrackKind::Rectangle));
        me.tracking_status(&c, true);
        Ok(())
    }

    /// Stop tracking, and the status messages that came with it.
    pub fn camera_stop_tracking(&self, r: PartRef) -> Result<(), Error> {
        let c = self.tracking_camera(r, None)?;
        let res = self.command_long_to(
            Some(c.comp),
            MavCmd::MAV_CMD_CAMERA_STOP_TRACKING,
            [self.camera_command_number(&c), 0.0, 0.0, 0.0, 0.0, 0.0, 0.0],
        );
        // A refused or unanswered stop may leave it tracking: keep the state
        // and the status messages, so Stop stays offered for another try.
        res?;
        self.set_requested(&c, None);
        self.tracking_status(&c, false);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn status(
        st: u8,
        mode: CameraTrackingMode,
        p: [f32; 3],
        r: [f32; 4],
    ) -> CAMERA_TRACKING_IMAGE_STATUS_DATA {
        CAMERA_TRACKING_IMAGE_STATUS_DATA {
            tracking_status: CameraTrackingStatusFlags::from_bits_truncate(st),
            tracking_mode: mode,
            target_data: CameraTrackingTargetData::CAMERA_TRACKING_TARGET_DATA_IN_STATUS,
            point_x: p[0],
            point_y: p[1],
            radius: p[2],
            rec_top_x: r[0],
            rec_top_y: r[1],
            rec_bottom_x: r[2],
            rec_bottom_y: r[3],
            camera_device_id: 0,
        }
    }

    const NAN4: [f32; 4] = [f32::NAN; 4];

    #[test]
    fn rectangle_status_is_shown_while_fresh() {
        let mut t = TrackState::default();
        let now = Instant::now();
        t.started(TrackKind::Rectangle);
        t.on_image(
            &status(
                1,
                CameraTrackingMode::CAMERA_TRACKING_MODE_RECTANGLE,
                [f32::NAN; 3],
                [0.4, 0.3, 0.6, 0.5],
            ),
            now,
        );
        let v = t.view(now);
        assert_eq!(v.requested, Some(TrackKind::Rectangle));
        let i = v.image.unwrap();
        assert!(i.active && !i.error && !i.coasting && !i.drawn_in_video);
        assert_eq!(i.rect, Some([0.4, 0.3, 0.6, 0.5]));
        assert_eq!(i.point, None);
        // Silence: the status goes, the request stays until stopped.
        let later = t.view(now + Duration::from_secs(3));
        assert!(later.image.is_none());
        assert_eq!(later.requested, Some(TrackKind::Rectangle));
    }

    #[test]
    fn point_status_keeps_unknown_radius_as_zero_and_rejects_bad_numbers() {
        let mut t = TrackState::default();
        let now = Instant::now();
        t.on_image(
            &status(
                9,
                CameraTrackingMode::CAMERA_TRACKING_MODE_POINT,
                [0.5, 0.5, f32::NAN],
                NAN4,
            ),
            now,
        );
        let i = t.view(now).image.unwrap();
        assert!(i.active && i.coasting);
        assert_eq!(i.point, Some([0.5, 0.5, 0.0]));
        t.on_image(
            &status(
                1,
                CameraTrackingMode::CAMERA_TRACKING_MODE_POINT,
                [1.5, 0.5, 0.1],
                NAN4,
            ),
            now,
        );
        assert_eq!(t.view(now).image.unwrap().point, None);
        // An upside-down rectangle is not drawn.
        t.on_image(
            &status(
                1,
                CameraTrackingMode::CAMERA_TRACKING_MODE_RECTANGLE,
                [f32::NAN; 3],
                [0.6, 0.5, 0.4, 0.3],
            ),
            now,
        );
        assert_eq!(t.view(now).image.unwrap().rect, None);
    }

    #[test]
    fn camera_ending_the_track_clears_the_request() {
        let mut t = TrackState::default();
        let now = Instant::now();
        t.started(TrackKind::Point);
        // Idle before it ever became active: still starting up, keep it.
        t.on_image(
            &status(
                0,
                CameraTrackingMode::CAMERA_TRACKING_MODE_NONE,
                [f32::NAN; 3],
                NAN4,
            ),
            now,
        );
        assert_eq!(t.view(now).requested, Some(TrackKind::Point));
        t.on_image(
            &status(
                1,
                CameraTrackingMode::CAMERA_TRACKING_MODE_POINT,
                [0.5, 0.5, 0.0],
                NAN4,
            ),
            now,
        );
        t.on_image(
            &status(
                0,
                CameraTrackingMode::CAMERA_TRACKING_MODE_NONE,
                [f32::NAN; 3],
                NAN4,
            ),
            now,
        );
        assert_eq!(t.view(now).requested, None);
    }

    #[test]
    fn geo_status_needs_a_real_position() {
        let mut t = TrackState::default();
        let now = Instant::now();
        let mut g = CAMERA_TRACKING_GEO_STATUS_DATA {
            tracking_status: CameraTrackingStatusFlags::CAMERA_TRACKING_STATUS_FLAGS_ACTIVE,
            lat: 0,
            lon: 0,
            alt: 100.0,
            h_acc: f32::NAN,
            v_acc: f32::NAN,
            vel_n: f32::NAN,
            vel_e: f32::NAN,
            vel_d: f32::NAN,
            vel_acc: f32::NAN,
            dist: f32::NAN,
            hdg: f32::NAN,
            hdg_acc: f32::NAN,
            camera_device_id: 0,
        };
        t.on_geo(&g, now);
        assert!(t.view(now).geo.is_none());
        g.lat = 593_000_000;
        g.lon = 105_000_000;
        g.dist = 250.0;
        t.on_geo(&g, now);
        let v = t.view(now).geo.unwrap();
        assert!(v.active);
        assert!((v.lat - 59.3).abs() < 1e-9 && (v.lon - 10.5).abs() < 1e-9);
        assert_eq!(v.dist, Some(250.0));
        assert_eq!(v.h_acc, None);
    }

    #[test]
    fn rectangle_corners_are_ordered_and_checked() {
        assert_eq!(rect_corners(0.6, 0.5, 0.4, 0.3), Some([0.4, 0.3, 0.6, 0.5]));
        assert_eq!(rect_corners(0.4, 0.3, 0.4, 0.5), None);
        assert_eq!(rect_corners(-0.1, 0.3, 0.4, 0.5), None);
        assert_eq!(rect_corners(f32::NAN, 0.3, 0.4, 0.5), None);
    }
}
