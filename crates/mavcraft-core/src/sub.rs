//! ArduSub: what an ROV pilot needs beyond the usual telemetry (depth,
//! water, distance to the bottom, lights, camera tilt, pilot gain, tether
//! turns, the leak alarm), and pressing the sub's joystick-button functions
//! (lights, gain, camera centre) from on-screen controls.
//!
//! ArduSub reports its lights, camera tilt, pilot gain and tether turns as
//! NAMED_VALUE_FLOAT ("Lights1", "CamTilt", "PilotGain", "TetherTrn"...).
//! Lights and gain have no MAVLink command: ArduSub changes them only when a
//! button mapped to that function (BTNn_FUNCTION) is pressed in
//! MANUAL_CONTROL. So a screen button finds the button number the sub maps to
//! that function and presses it, inside the joystick's own MANUAL_CONTROL
//! stream when one is running (so the sticks are not interrupted), or as a
//! press and a release on its own.

use std::sync::Mutex;
use std::time::{Duration, Instant};

use mavlink::dialects::ardupilotmega::{MavMessage, MANUAL_CONTROL_DATA};
use serde::{Deserialize, Serialize};

use crate::autopilot::{Firmware, VehicleClass};
use crate::gcs::Gcs;
use crate::Error;

/// The ArduSub part of [`crate::state::Telemetry`]. Units: m, °C, bar; the
/// lights, tilt and gain as fractions 0..1, the way ArduSub sends them.
#[derive(Debug, Clone, Serialize, Default, PartialEq)]
pub struct SubTelemetry {
    /// Depth below the surface, m (positive down), from the depth sensor
    /// through the relative altitude.
    pub depth: f32,
    pub has_depth: bool,
    /// The depth the autopilot holds (Depth hold, Pos hold, Surftrak), m.
    pub target_depth: f32,
    pub has_target: bool,
    /// Distance to the bottom from a downward rangefinder, m.
    pub bottom: f32,
    pub has_bottom: bool,
    /// The rangefinder's maximum, m (0 = not reported).
    pub bottom_max: f32,
    /// Surftrak's range to hold above the bottom, m (0 = none set).
    pub rf_target: f32,
    /// Water temperature, °C, and absolute pressure, bar (Bar30 or a
    /// separate temperature probe).
    pub water_temp: f32,
    pub water_pressure: f32,
    pub has_water: bool,
    /// Temperature inside the hull (the flight controller's barometer), °C.
    pub inside_temp: f32,
    pub has_inside: bool,
    /// ArduSub's NAMED_VALUE_FLOAT set has been heard.
    pub has_info: bool,
    /// Camera tilt servo output, 0..1, 0.5 = centred (ArduSub "CamTilt";
    /// only meaningful for a plain servo mount).
    pub cam_tilt: f32,
    /// Camera tilt in degrees (down negative) from the camera mount's own
    /// attitude report (GIMBAL_DEVICE_ATTITUDE_STATUS, or MOUNT_STATUS).
    pub cam_pitch: f32,
    pub has_cam_pitch: bool,
    /// Lights 1 and 2, 0..1.
    pub lights1: f32,
    pub lights2: f32,
    /// Lights 1 drive an output. ArduSub reports the output of its lights
    /// function (RCIN9) even when no servo has it: then the value is out of
    /// 0..1 (-1.375) and the Brighter and Dimmer buttons change nothing.
    /// None until "Lights1" itself has been heard.
    pub has_lights1: Option<bool>,
    /// Pilot gain, 0..1.
    pub pilot_gain: f32,
    /// Tether turns since arming (whole turns, signed).
    pub tether_turns: f32,
    /// Input hold is engaged (sticks trimmed to where they were).
    pub input_hold: bool,
    /// A leak probe reported water ("Leak Detected"). Stays set while the
    /// sub keeps repeating it (every 20 s), and for [`LEAK_HOLD_MS`] after.
    pub leak: bool,
    /// When the leak was first and last reported, ms since the link opened.
    pub leak_since_ms: u64,
    pub leak_last_ms: u64,
    /// Time since the probe last reported water, ms (set with the snapshot).
    pub leak_age_ms: u64,
    /// When a separate water temperature probe last reported (0 = never).
    #[serde(skip)]
    water_probe_ms: u64,
    /// Height above the EKF origin, m (LOCAL_POSITION_NED), which is the
    /// frame Depth hold's target is set in.
    #[serde(skip)]
    local_up: Option<f32>,
}

/// Whether ArduSub's "Lights1"/"Lights2" value is a lights output's level
/// (0..1). With no servo on the lights function it sends an out-of-range
/// value made from an output of 0 µs (-1.375).
fn lights_output(x: f32) -> bool {
    (-0.01..=1.01).contains(&x)
}

/// ArduSub repeats "Leak Detected" every 20 s while a probe is wet. Without
/// a repeat for this long the leak is taken as gone.
pub const LEAK_HOLD_MS: u64 = 45_000;

/// The leak text ArduSub sends (AP_LeakDetector failsafe).
pub fn is_leak_text(text: &str) -> bool {
    text.trim().eq_ignore_ascii_case("leak detected")
}

impl SubTelemetry {
    /// Apply one message. `class` says whether the vehicle is a sub at all;
    /// `now_ms` is the link clock.
    pub(crate) fn apply(&mut self, class: Option<VehicleClass>, now_ms: u64, msg: &MavMessage) {
        if class != Some(VehicleClass::Sub) {
            return;
        }
        match msg {
            MavMessage::GLOBAL_POSITION_INT(p) => {
                self.depth = -(p.relative_alt as f32) / 1000.0;
                self.has_depth = true;
            }
            MavMessage::LOCAL_POSITION_NED(l) if l.z.is_finite() => {
                self.local_up = Some(-l.z);
            }
            MavMessage::NAV_CONTROLLER_OUTPUT(n) => {
                // alt_error is the target height minus the height, so the
                // target depth is the depth minus it.
                if n.alt_error.is_finite() {
                    self.target_depth = self.depth - n.alt_error;
                }
            }
            MavMessage::DISTANCE_SENSOR(d)
                if d.orientation
                    == mavlink::dialects::ardupilotmega::MavSensorOrientation::MAV_SENSOR_ROTATION_PITCH_270 =>
            {
                let max = d.max_distance as f32 / 100.0;
                let cur = d.current_distance as f32 / 100.0;
                self.bottom_max = max;
                // ArduPilot sends max+ when out of range; that is "no bottom".
                self.has_bottom = d.current_distance > 0 && (max <= 0.0 || cur < max);
                if self.has_bottom {
                    self.bottom = cur;
                }
            }
            // The external depth sensor (Bar30) is the second barometer.
            MavMessage::SCALED_PRESSURE2(p) => {
                self.water_pressure = p.press_abs / 1000.0;
                if !self.has_water_probe() {
                    self.water_temp = p.temperature as f32 / 100.0;
                }
                self.has_water = p.press_abs > 0.0;
            }
            // ArduSub sends a separate water temperature probe (TSYS01) here,
            // with no pressure; a third barometer's report is not the water.
            MavMessage::SCALED_PRESSURE3(p) if p.press_abs == 0.0 && p.temperature != 0 => {
                self.water_temp = p.temperature as f32 / 100.0;
                self.water_probe_ms = now_ms.max(1);
            }
            MavMessage::SCALED_PRESSURE(p) => {
                self.inside_temp = p.temperature as f32 / 100.0;
                self.has_inside = true;
            }
            MavMessage::GIMBAL_DEVICE_ATTITUDE_STATUS(g) => {
                if let Some((_, pitch, _)) = crate::payload::euler(g.q) {
                    self.cam_pitch = pitch;
                    self.has_cam_pitch = true;
                }
            }
            MavMessage::MOUNT_STATUS(m) => {
                self.cam_pitch = m.pointing_a as f32 / 100.0;
                self.has_cam_pitch = true;
            }
            MavMessage::NAMED_VALUE_FLOAT(v) => {
                let name = name_of(v.name.as_ref());
                let x = if v.value.is_finite() { v.value } else { 0.0 };
                let known = match name.as_str() {
                    "CamTilt" => {
                        self.cam_tilt = x;
                        true
                    }
                    "Lights1" => {
                        self.has_lights1 = Some(lights_output(x));
                        self.lights1 = x.clamp(0.0, 1.0);
                        true
                    }
                    "Lights2" => {
                        self.lights2 = x;
                        true
                    }
                    "PilotGain" => {
                        self.pilot_gain = x;
                        true
                    }
                    "TetherTrn" => {
                        self.tether_turns = x;
                        true
                    }
                    "InputHold" => {
                        self.input_hold = x != 0.0;
                        true
                    }
                    "RFTarget" => {
                        self.rf_target = x;
                        true
                    }
                    _ => false,
                };
                self.has_info |= known;
            }
            MavMessage::STATUSTEXT(s) => {
                let text = name_of(s.text.as_ref());
                if is_leak_text(&text) {
                    // A report after a quiet spell is a new leak (the stored
                    // flag only lapses in tick() on a snapshot's copy).
                    let lapsed = now_ms.saturating_sub(self.leak_last_ms) > LEAK_HOLD_MS;
                    if !self.leak || lapsed {
                        self.leak_since_ms = now_ms;
                    }
                    self.leak = true;
                    self.leak_last_ms = now_ms;
                }
            }
            _ => {}
        }
    }

    /// Refresh time-dependent parts: the leak lapses without a repeat, and
    /// the target depth only means something in a depth-holding mode.
    pub(crate) fn tick(&mut self, mode: &str, has_nav: bool, now_ms: u64) {
        self.leak_age_ms = now_ms.saturating_sub(self.leak_last_ms);
        if self.leak && self.leak_age_ms > LEAK_HOLD_MS {
            self.leak = false;
        }
        self.has_target = has_nav && holds_depth(mode);
        for v in [
            &mut self.depth,
            &mut self.target_depth,
            &mut self.bottom,
            &mut self.bottom_max,
            &mut self.rf_target,
            &mut self.water_temp,
            &mut self.water_pressure,
            &mut self.inside_temp,
            &mut self.cam_tilt,
            &mut self.cam_pitch,
            &mut self.lights1,
            &mut self.lights2,
            &mut self.pilot_gain,
            &mut self.tether_turns,
        ] {
            if !v.is_finite() {
                *v = 0.0;
            }
        }
    }

    fn has_water_probe(&self) -> bool {
        self.water_probe_ms != 0
    }

    /// The Depth hold target for `depth` m, as the height above the EKF
    /// origin ArduSub's position controller uses (None until the sub has
    /// sent its depth).
    pub fn hold_height_for(&self, depth: f32) -> Option<f32> {
        // Without a local position (no position estimate underwater), the
        // origin is where home is: ArduSub sets home at the EKF origin.
        let up = self.local_up.unwrap_or(-self.depth);
        self.has_depth.then_some(up - (depth - self.depth))
    }
}

/// Deepest target depth a screen control may set, m. ArduSub's own depth
/// limit (FS_... / the hull) still applies on the vehicle.
pub const MAX_TARGET_DEPTH: f32 = 300.0;

/// Modes in which ArduSub holds a depth (its NAV_CONTROLLER_OUTPUT alt_error
/// is then the error to that depth).
pub fn holds_depth(mode: &str) -> bool {
    matches!(
        mode,
        "ALT_HOLD" | "POSHOLD" | "SURFTRAK" | "GUIDED" | "AUTO" | "CIRCLE"
    )
}

pub(crate) fn name_of(b: &[u8]) -> String {
    let end = b.iter().position(|&c| c == 0).unwrap_or(b.len());
    String::from_utf8_lossy(&b[..end]).trim().to_string()
}

/// A joystick-button function ArduSub has (AP_JSButton) that a screen
/// control can press.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SubButton {
    Lights1Brighter,
    Lights1Dimmer,
    Lights2Brighter,
    Lights2Dimmer,
    GainInc,
    GainDec,
    MountCenter,
    InputHoldSet,
}

impl SubButton {
    pub const ALL: [SubButton; 8] = [
        SubButton::Lights1Brighter,
        SubButton::Lights1Dimmer,
        SubButton::Lights2Brighter,
        SubButton::Lights2Dimmer,
        SubButton::GainInc,
        SubButton::GainDec,
        SubButton::MountCenter,
        SubButton::InputHoldSet,
    ];

    /// BTNn_FUNCTION value (ArduSub AP_JSButton.h).
    pub fn function(self) -> u8 {
        match self {
            SubButton::MountCenter => 21,
            SubButton::Lights1Brighter => 32,
            SubButton::Lights1Dimmer => 33,
            SubButton::Lights2Brighter => 35,
            SubButton::Lights2Dimmer => 36,
            SubButton::GainInc => 42,
            SubButton::GainDec => 43,
            SubButton::InputHoldSet => 48,
        }
    }
}

/// Buttons ArduSub reads: 16 in `buttons`, 16 more in `buttons2` (4.5+).
pub const SUB_BUTTONS: u8 = 32;

/// The button number the sub maps `b` to (unshifted), lowest first.
/// `param` looks up a parameter by name.
pub fn find_button(b: SubButton, param: impl Fn(&str) -> Option<f64>) -> Option<u8> {
    (0..SUB_BUTTONS).find(|n| {
        param(&format!("BTN{n}_FUNCTION")).map(|v| v.round() as i64) == Some(b.function() as i64)
    })
}

/// Free button numbers (function 0 and no shift function), highest first:
/// where screen controls can be mapped without taking a gamepad's buttons.
pub fn free_buttons(param: impl Fn(&str) -> Option<f64>) -> Vec<u8> {
    (0..SUB_BUTTONS)
        .rev()
        .filter(|n| {
            param(&format!("BTN{n}_FUNCTION")) == Some(0.0)
                && param(&format!("BTN{n}_SFUNCTION")).unwrap_or(0.0) == 0.0
        })
        .collect()
}

/// For each screen control without a button, a free button to map it to
/// (button number, function). Controls already mapped are left alone.
pub fn mapping_plan(param: impl Fn(&str) -> Option<f64>) -> Vec<(u8, SubButton)> {
    let mut free = free_buttons(&param).into_iter();
    SubButton::ALL
        .iter()
        .filter(|b| find_button(**b, &param).is_none())
        .filter_map(|b| free.next().map(|n| (n, *b)))
        .collect()
}

/// Buttons pressed from the screen, merged into the joystick's
/// MANUAL_CONTROL while it is sending.
#[derive(Default)]
pub(crate) struct Buttons {
    inner: Mutex<ButtonState>,
}

#[derive(Default)]
struct ButtonState {
    /// Bits to send once in the joystick's next MANUAL_CONTROL.
    pending: u32,
    /// The vehicle the pending bits are for.
    pending_sys: u8,
    /// The joystick last asked for pending buttons (it is streaming).
    joystick_at: Option<Instant>,
    /// The joystick's Shift button was held at its last frame.
    shift_held: bool,
}

/// The joystick counts as streaming if it asked this recently.
const JOYSTICK_FRESH: Duration = Duration::from_millis(400);
/// How long a press queued for the joystick may wait for its next frame.
const QUEUE_WAIT: Duration = Duration::from_millis(300);
/// ArduSub's "shift" button function: while held, buttons do BTNn_SFUNCTION.
const SHIFT_FUNCTION: f64 = 1.0;

impl Gcs {
    /// Press ArduSub's button for `b` once (press, then release). Fails when
    /// the vehicle is not an ArduSub, no button is mapped to `b`, or the sub
    /// takes MANUAL_CONTROL only from another ground station id.
    pub fn sub_button(&self, b: SubButton) -> Result<u8, Error> {
        let (sys, _) = self.require_vehicle()?;
        let k = self.vehicle_kind();
        if k.firmware != Firmware::ArduPilot || k.class != VehicleClass::Sub {
            return Err(Error::NotForVehicle("sub buttons".into()));
        }
        let n = find_button(b, |p| self.param(p)).ok_or_else(|| {
            Error::Rejected(format!(
                "no button is set to {b:?} (BTNn_FUNCTION {})",
                b.function()
            ))
        })?;
        if let Some(my) = self.param("SYSID_MYGCS") {
            let ours = crate::gcs::our_sysid();
            if my.round() as i64 != ours as i64 {
                return Err(Error::Rejected(format!(
                    "the sub takes control only from ground station id {my} (SYSID_MYGCS), this is {ours}"
                )));
            }
        }
        let bit = 1u32 << n;
        let buttons = &self.inner.sub_buttons.inner;
        // In the joystick's stream when it is sending: its next frame takes
        // the bit (two senders would fight over the button state).
        let queued = {
            let mut s = buttons.lock().unwrap();
            let streaming = s.joystick_at.is_some_and(|t| t.elapsed() < JOYSTICK_FRESH);
            if streaming {
                if s.pending_sys != sys {
                    s.pending = 0;
                }
                s.pending |= bit;
                s.pending_sys = sys;
            }
            streaming
        };
        if queued {
            let t = Instant::now();
            while t.elapsed() < QUEUE_WAIT {
                std::thread::sleep(Duration::from_millis(10));
                if buttons.lock().unwrap().pending & bit == 0 {
                    return Ok(n);
                }
            }
            // Not taken: the joystick stopped, or Shift is held (the press
            // would do the button's shifted function instead).
            let mut s = buttons.lock().unwrap();
            if s.pending & bit == 0 {
                return Ok(n);
            }
            s.pending &= !bit;
            if s.shift_held && s.joystick_at.is_some_and(|t| t.elapsed() < JOYSTICK_FRESH) {
                return Err(Error::Rejected(
                    "release the joystick's Shift button first".into(),
                ));
            }
        }
        // On its own: a press, then a release (ArduSub acts on the press
        // and ignores a button held over several messages).
        self.send(&neutral_manual_control(sys, bit))?;
        std::thread::sleep(Duration::from_millis(120));
        self.send(&neutral_manual_control(sys, 0))?;
        Ok(n)
    }

    /// For the joystick: screen button presses to add to the MANUAL_CONTROL
    /// it is about to send to `target` with its own buttons `held` (each
    /// press is sent once). Calling this also tells the sub buttons that the
    /// joystick is streaming. While the joystick holds ArduSub's Shift
    /// button, presses wait: ArduSub would run their shifted function.
    pub fn take_sub_buttons(&self, target: u8, held: u32) -> u32 {
        let pending = {
            let mut s = self.inner.sub_buttons.inner.lock().unwrap();
            s.joystick_at = Some(Instant::now());
            if s.pending != 0 && s.pending_sys != target {
                s.pending = 0;
            }
            s.pending
        };
        // Shift is looked up only when there is something to send.
        let shift = if pending != 0 && held != 0 {
            (0..SUB_BUTTONS)
                .filter(|n| held & (1 << n) != 0)
                .any(|n| self.param(&format!("BTN{n}_FUNCTION")) == Some(SHIFT_FUNCTION))
        } else {
            false
        };
        let mut s = self.inner.sub_buttons.inner.lock().unwrap();
        s.shift_held = shift;
        if shift {
            return 0;
        }
        // Only what was seen above: a press queued meanwhile waits a frame.
        let take = s.pending & pending;
        s.pending &= !take;
        take
    }

    /// The joystick stopped sending MANUAL_CONTROL: new presses go on their
    /// own, and one still queued is sent by its sub_button call once its
    /// wait is over (a queued bit never outlives that call).
    pub fn joystick_stopped(&self) {
        let mut s = self.inner.sub_buttons.inner.lock().unwrap();
        s.joystick_at = None;
        s.shift_held = false;
    }

    /// Set the depth Depth hold holds, m below the surface. ArduSub takes it
    /// only in ALT_HOLD (SET_POSITION_TARGET_GLOBAL_INT with only Z).
    pub fn sub_set_depth(&self, depth: f32) -> Result<(), Error> {
        let (sys, comp) = self.require_vehicle()?;
        let k = self.vehicle_kind();
        if k.firmware != Firmware::ArduPilot || k.class != VehicleClass::Sub {
            return Err(Error::NotForVehicle("target depth".into()));
        }
        if !depth.is_finite() || !(0.0..=MAX_TARGET_DEPTH).contains(&depth) {
            return Err(Error::Rejected("depth out of range".into()));
        }
        let t = self.telemetry();
        if t.mode != "ALT_HOLD" {
            return Err(Error::Rejected(
                "the target depth can be set in Depth hold (ALT_HOLD) only".into(),
            ));
        }
        let up = t
            .sub
            .hold_height_for(depth)
            .ok_or_else(|| Error::Rejected("no depth from the sub yet".into()))?;
        use mavlink::dialects::ardupilotmega::{
            MavFrame, PositionTargetTypemask as M, SET_POSITION_TARGET_GLOBAL_INT_DATA,
        };
        // Everything but Z ignored: ArduSub then sets only the depth target.
        let mask = M::all() & !M::POSITION_TARGET_TYPEMASK_Z_IGNORE;
        self.send(&MavMessage::SET_POSITION_TARGET_GLOBAL_INT(
            SET_POSITION_TARGET_GLOBAL_INT_DATA {
                target_system: sys,
                target_component: comp,
                coordinate_frame: MavFrame::MAV_FRAME_GLOBAL_RELATIVE_ALT_INT,
                type_mask: mask,
                alt: up,
                ..Default::default()
            },
        ))
    }

    /// Which screen controls the sub has a button for, by function.
    pub fn sub_button_map(&self) -> Vec<(SubButton, Option<u8>)> {
        SubButton::ALL
            .iter()
            .map(|b| (*b, find_button(*b, |p| self.param(p))))
            .collect()
    }

    /// Map every screen control the sub has no button for to a free button
    /// (highest numbers first, which gamepads don't have). Returns what was
    /// written.
    pub fn sub_map_buttons(&self) -> Result<Vec<(u8, SubButton)>, Error> {
        let k = self.vehicle_kind();
        if k.firmware != Firmware::ArduPilot || k.class != VehicleClass::Sub {
            return Err(Error::NotForVehicle("sub buttons".into()));
        }
        let plan = mapping_plan(|p| self.param(p));
        for (n, b) in &plan {
            self.set_param(&format!("BTN{n}_FUNCTION"), b.function() as f64)?;
        }
        Ok(plan)
    }
}

/// MANUAL_CONTROL with the sticks centred (throttle 500 is neutral for
/// ArduSub) and `buttons` down.
pub fn neutral_manual_control(target: u8, buttons: u32) -> MavMessage {
    MavMessage::MANUAL_CONTROL(MANUAL_CONTROL_DATA {
        target,
        x: 0,
        y: 0,
        z: 500,
        r: 0,
        buttons: (buttons & 0xFFFF) as u16,
        buttons2: (buttons >> 16) as u16,
        ..Default::default()
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use mavlink::dialects::ardupilotmega::*;
    use std::collections::HashMap;

    fn nvf(name: &str, value: f32) -> MavMessage {
        let mut n = [0u8; 10];
        n[..name.len()].copy_from_slice(name.as_bytes());
        MavMessage::NAMED_VALUE_FLOAT(NAMED_VALUE_FLOAT_DATA {
            time_boot_ms: 0,
            value,
            name: n.into(),
        })
    }

    fn text(t: &str) -> MavMessage {
        let mut b = [0u8; 50];
        b[..t.len()].copy_from_slice(t.as_bytes());
        MavMessage::STATUSTEXT(STATUSTEXT_DATA {
            severity: MavSeverity::MAV_SEVERITY_CRITICAL,
            text: b.into(),
            ..Default::default()
        })
    }

    const SUB: Option<VehicleClass> = Some(VehicleClass::Sub);

    #[test]
    fn named_values_fill_the_sub_state() {
        let mut s = SubTelemetry::default();
        // Other values first: whether the lights drive an output is still unknown.
        s.apply(SUB, 0, &nvf("CamTilt", 0.5));
        assert!(s.has_info);
        assert_eq!(s.has_lights1, None);
        for (n, v) in [
            ("Lights1", 0.6),
            ("CamTilt", 0.25),
            ("PilotGain", 0.5),
            ("TetherTrn", 1.0),
            ("RFTarget", 1.5),
        ] {
            s.apply(SUB, 0, &nvf(n, v));
        }
        assert!(s.has_info);
        assert_eq!(
            (
                s.lights1,
                s.cam_tilt,
                s.pilot_gain,
                s.tether_turns,
                s.rf_target
            ),
            (0.6, 0.25, 0.5, 1.0, 1.5)
        );
        assert_eq!(s.has_lights1, Some(true));
        // No servo on the lights function: ArduSub's value is out of range.
        let mut dark = SubTelemetry::default();
        dark.apply(SUB, 0, &nvf("Lights1", -1.375));
        assert_eq!(dark.has_lights1, Some(false));
        assert_eq!(dark.lights1, 0.0);
        // Someone else's script values are not the sub's.
        let mut o = SubTelemetry::default();
        o.apply(SUB, 0, &nvf("batt_temp", 3.0));
        assert!(!o.has_info);
        // Nor anything from a copter.
        o.apply(Some(VehicleClass::Copter), 0, &nvf("Lights1", 1.0));
        assert_eq!(o.lights1, 0.0);
    }

    #[test]
    fn depth_target_bottom_and_water() {
        let mut s = SubTelemetry::default();
        s.apply(
            SUB,
            0,
            &MavMessage::GLOBAL_POSITION_INT(GLOBAL_POSITION_INT_DATA {
                relative_alt: -23_400,
                ..Default::default()
            }),
        );
        assert!(s.has_depth);
        assert!((s.depth - 23.4).abs() < 1e-4);
        // 0.1 m below the 23.5 m target: alt_error is +0.1 (target is higher).
        s.apply(
            SUB,
            0,
            &MavMessage::NAV_CONTROLLER_OUTPUT(NAV_CONTROLLER_OUTPUT_DATA {
                alt_error: -0.1,
                ..Default::default()
            }),
        );
        assert!((s.target_depth - 23.5).abs() < 1e-4);
        s.tick("ALT_HOLD", true, 0);
        assert!(s.has_target);
        s.tick("MANUAL", true, 0);
        assert!(!s.has_target);

        let ds = |cm: u16| {
            MavMessage::DISTANCE_SENSOR(DISTANCE_SENSOR_DATA {
                current_distance: cm,
                max_distance: 3000,
                orientation: MavSensorOrientation::MAV_SENSOR_ROTATION_PITCH_270,
                ..Default::default()
            })
        };
        s.apply(SUB, 0, &ds(180));
        assert!(s.has_bottom && (s.bottom - 1.8).abs() < 1e-4);
        s.apply(SUB, 0, &ds(3001));
        assert!(!s.has_bottom, "out of range is no bottom");
        // A forward-facing sensor is not the bottom.
        let mut f = SubTelemetry::default();
        f.apply(
            SUB,
            0,
            &MavMessage::DISTANCE_SENSOR(DISTANCE_SENSOR_DATA {
                current_distance: 100,
                max_distance: 3000,
                orientation: MavSensorOrientation::MAV_SENSOR_ROTATION_NONE,
                ..Default::default()
            }),
        );
        assert!(!f.has_bottom);

        s.apply(
            SUB,
            0,
            &MavMessage::SCALED_PRESSURE2(SCALED_PRESSURE2_DATA {
                press_abs: 3360.0,
                temperature: 860,
                ..Default::default()
            }),
        );
        assert!(s.has_water);
        assert!((s.water_pressure - 3.36).abs() < 1e-4 && (s.water_temp - 8.6).abs() < 1e-4);
        // A separate temperature probe wins over the pressure sensor's.
        s.apply(
            SUB,
            5,
            &MavMessage::SCALED_PRESSURE3(SCALED_PRESSURE3_DATA {
                temperature: 790,
                ..Default::default()
            }),
        );
        // A third barometer (with pressure) is not the water probe.
        s.apply(
            SUB,
            6,
            &MavMessage::SCALED_PRESSURE3(SCALED_PRESSURE3_DATA {
                press_abs: 1013.0,
                temperature: 4000,
                ..Default::default()
            }),
        );
        s.apply(
            SUB,
            6,
            &MavMessage::SCALED_PRESSURE2(SCALED_PRESSURE2_DATA {
                press_abs: 3360.0,
                temperature: 860,
                ..Default::default()
            }),
        );
        assert!((s.water_temp - 7.9).abs() < 1e-4);
        s.apply(
            SUB,
            0,
            &MavMessage::SCALED_PRESSURE(SCALED_PRESSURE_DATA {
                temperature: 3100,
                ..Default::default()
            }),
        );
        assert!(s.has_inside && (s.inside_temp - 31.0).abs() < 1e-4);
    }

    #[test]
    fn hold_height_follows_the_origin_frame() {
        let mut s = SubTelemetry::default();
        assert_eq!(s.hold_height_for(10.0), None);
        s.apply(
            SUB,
            0,
            &MavMessage::GLOBAL_POSITION_INT(GLOBAL_POSITION_INT_DATA {
                relative_alt: -5_000,
                ..Default::default()
            }),
        );
        // No local position: home is the origin.
        assert!((s.hold_height_for(7.0).unwrap() + 7.0).abs() < 1e-4);
        // The origin is 0.4 m above home here: 5 m deep is 5.4 m below it.
        s.apply(
            SUB,
            0,
            &MavMessage::LOCAL_POSITION_NED(LOCAL_POSITION_NED_DATA {
                z: 5.4,
                ..Default::default()
            }),
        );
        let h = s.hold_height_for(7.0).unwrap();
        assert!((h + 7.4).abs() < 1e-4, "{h}");
    }

    #[test]
    fn leak_latches_and_lapses() {
        let mut s = SubTelemetry::default();
        s.apply(SUB, 1000, &text("Leak Detected"));
        assert!(s.leak);
        assert_eq!(s.leak_since_ms, 1000);
        // ArduSub repeats it every 20 s while wet.
        s.apply(SUB, 21_000, &text("Leak Detected"));
        s.tick("MANUAL", false, 60_000);
        assert!(s.leak, "45 s after the last report it still counts");
        assert_eq!(s.leak_age_ms, 39_000);
        assert_eq!(s.leak_since_ms, 1000);
        s.tick("MANUAL", false, 21_000 + LEAK_HOLD_MS + 1);
        assert!(!s.leak);
        s.apply(SUB, 0, &text("Leak sensor check"));
        assert!(!s.leak);
    }

    #[test]
    fn a_leak_after_a_quiet_spell_is_a_new_one() {
        // The stored state is never ticked (snapshots tick a copy), so the
        // flag is still set when the next leak is reported.
        let mut s = SubTelemetry::default();
        s.apply(SUB, 1000, &text("Leak Detected"));
        s.apply(SUB, 21_000, &text("Leak Detected"));
        assert_eq!(s.leak_since_ms, 1000);
        let later = 21_000 + LEAK_HOLD_MS + 5_000;
        s.apply(SUB, later, &text("Leak Detected"));
        assert!(s.leak);
        assert_eq!(
            s.leak_since_ms, later,
            "a muted old leak must not mute this one"
        );
    }

    #[test]
    fn buttons_are_found_and_mapped() {
        // ArduSub's defaults: lights on 13/14, gain on 11/12, mount centre on 7.
        let mut p: HashMap<String, f64> = (0..32)
            .flat_map(|n| {
                [
                    (format!("BTN{n}_FUNCTION"), 0.0),
                    (format!("BTN{n}_SFUNCTION"), 0.0),
                ]
            })
            .collect();
        for (n, f) in [(7, 21), (11, 42), (12, 43), (13, 33), (14, 32), (5, 1)] {
            p.insert(format!("BTN{n}_FUNCTION"), f as f64);
        }
        p.insert("BTN15_SFUNCTION".into(), 44.0);
        let get = |k: &str| p.get(k).copied();
        assert_eq!(find_button(SubButton::Lights1Brighter, get), Some(14));
        assert_eq!(find_button(SubButton::GainDec, get), Some(12));
        assert_eq!(find_button(SubButton::Lights2Brighter, get), None);
        let plan = mapping_plan(get);
        // Lights 2 and input hold get the highest free buttons; 15 has a shift function.
        assert_eq!(
            plan,
            vec![
                (31, SubButton::Lights2Brighter),
                (30, SubButton::Lights2Dimmer),
                (29, SubButton::InputHoldSet)
            ]
        );
        assert!(!free_buttons(get).contains(&15));
        // A 16-button ArduSub (older) has no BTN16+: those are not free.
        let old = |k: &str| {
            let n: u8 = k
                .trim_start_matches("BTN")
                .split('_')
                .next()
                .unwrap()
                .parse()
                .unwrap();
            if n < 16 {
                get(k)
            } else {
                None
            }
        };
        assert!(free_buttons(old).iter().all(|&n| n < 16));
    }

    #[test]
    fn neutral_control_splits_the_buttons() {
        let MavMessage::MANUAL_CONTROL(m) = neutral_manual_control(1, 1 << 20 | 1 << 3) else {
            panic!()
        };
        assert_eq!((m.target, m.x, m.y, m.z, m.r), (1, 0, 0, 500, 0));
        assert_eq!((m.buttons, m.buttons2), (1 << 3, 1 << 4));
    }
}
