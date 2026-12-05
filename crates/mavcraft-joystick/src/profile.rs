//! Per-device joystick profiles: which input drives which RC channel, how it is
//! shaped, and what each button does. Saved as JSON, one profile per device.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

/// RC channels a profile can drive (RC_CHANNELS_OVERRIDE carries 18).
pub const CHANNELS: usize = 18;

/// An input on a device, as a short id: `a<code>` for an axis, `b<code>` for a
/// button. Button bindings may also use `a<code>+` / `a<code>-` to treat an
/// axis direction (a hat switch, say) as a button.
pub type InputId = String;

/// How stick positions are sent to the vehicle.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum OutputMode {
    /// RC_CHANNELS_OVERRIDE for ArduPilot (except Sub), MANUAL_CONTROL for PX4 and ArduSub.
    #[default]
    Auto,
    /// RC_CHANNELS_OVERRIDE: PWM per channel, up to 18 channels.
    RcOverride,
    /// MANUAL_CONTROL: four axes (plus extensions) and a button bitmask.
    ManualControl,
}

/// What drives one RC channel.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Source {
    #[default]
    None,
    /// An axis (or an analog button such as a trigger).
    Axis { input: InputId },
    /// Buttons: `up` drives the channel high, `down` low. With only `up`,
    /// pressed is high and released is low. `latch` keeps the last position
    /// (with only `up`, each press toggles).
    Buttons {
        up: Option<InputId>,
        down: Option<InputId>,
        #[serde(default)]
        latch: bool,
    },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct ChannelMap {
    pub source: Source,
    pub reverse: bool,
    /// 0 = linear, 1 = fully cubic.
    pub expo: f32,
    /// Fraction of travel around centre that reads as centre, 0..0.5.
    pub deadzone: f32,
    /// Output PWM range, µs. Used when `vehicle_range` is off or the vehicle
    /// doesn't report RCn_MIN/RCn_MAX.
    pub min: u16,
    pub max: u16,
    /// Use the vehicle's radio calibration (RCn_MIN/RCn_MAX) when known.
    pub vehicle_range: bool,
}

impl Default for ChannelMap {
    fn default() -> Self {
        Self {
            source: Source::None,
            reverse: false,
            expo: 0.0,
            deadzone: 0.0,
            min: 1100,
            max: 1900,
            vehicle_range: true,
        }
    }
}

/// Raw travel of one axis, from calibration. Raw values are -1..1.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct AxisCal {
    pub min: f32,
    pub center: f32,
    pub max: f32,
}

impl Default for AxisCal {
    fn default() -> Self {
        Self {
            min: -1.0,
            center: 0.0,
            max: 1.0,
        }
    }
}

/// What a button does on the vehicle.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Action {
    #[default]
    None,
    /// Change flight mode, by the name the core uses (e.g. "LOITER").
    Mode {
        mode: String,
    },
    Arm,
    Disarm,
    Rtl,
    Land,
    StartMission,
    /// MAV_CMD_DO_SET_RELAY. `relay` is the relay number as the vehicle counts it (0-based on ArduPilot).
    Relay {
        relay: u8,
        on: bool,
    },
    /// Flip the relay each press.
    RelayToggle {
        relay: u8,
    },
    /// MAV_CMD_DO_REPEAT_RELAY.
    RelayRepeat {
        relay: u8,
        count: u16,
        period_s: f32,
    },
    /// MAV_CMD_DO_SET_SERVO.
    Servo {
        servo: u8,
        pwm: u16,
    },
    /// Servo at `pwm` while held, `release_pwm` on release (grippers, drops).
    ServoHold {
        servo: u8,
        pwm: u16,
        release_pwm: u16,
    },
    /// MAV_CMD_DO_REPEAT_SERVO: toggles between `pwm` and the servo's trim.
    ServoRepeat {
        servo: u8,
        pwm: u16,
        count: u16,
        period_s: f32,
    },
    /// MAV_CMD_DO_DIGICAM_CONTROL: take a picture.
    CameraTrigger,
    /// MAV_CMD_DO_MOUNT_CONFIGURE: 0 retract, 1 neutral, 2 MAVLink targeting, 3 RC targeting, 4 GPS point.
    GimbalMode {
        mode: u8,
    },
    /// Stop sending joystick input (hands back to the RC transmitter). A kill switch on the stick.
    DisableJoystick,
    /// Point the gimbal straight ahead (pitch 0, yaw 0).
    GimbalCenter,
    /// Point the gimbal straight down.
    GimbalNadir,
    GimbalRetract,
    /// Start recording video, or stop it.
    VideoToggle,
    /// Zoom in or out while held.
    ZoomIn,
    ZoomOut,
    /// Internal: gimbal rates from the profile's gimbal axes, degrees per
    /// second. Never in a profile.
    #[serde(skip)]
    GimbalRate {
        pitch: f32,
        yaw: f32,
    },
    /// Internal: stop zooming (a zoom button released).
    #[serde(skip)]
    ZoomStop,
}

impl Action {
    /// Actions that must be held before they fire, by default.
    pub fn default_hold_ms(&self) -> u32 {
        match self {
            Action::Arm | Action::Disarm => 1000,
            _ => 0,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(default)]
pub struct ButtonBinding {
    pub input: InputId,
    pub action: Action,
    /// Hold this long before the action fires (0 = on press).
    pub hold_ms: u32,
}

/// Gimbal control from two axes: the stick moves the gimbal at a rate
/// (full deflection = `rate` degrees per second) and leaves it where it is
/// when centred. Axes used here should not also drive an RC channel.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct GimbalSticks {
    /// Tilts the gimbal: up (positive) raises it.
    pub pitch: Option<InputId>,
    /// Pans the gimbal: right (positive) turns it right.
    pub yaw: Option<InputId>,
    pub reverse_pitch: bool,
    pub reverse_yaw: bool,
    /// Degrees per second at full deflection, 5..=180.
    pub rate: f32,
    /// Fraction of travel around centre that reads as centre, 0..0.5.
    pub deadzone: f32,
}

impl Default for GimbalSticks {
    fn default() -> Self {
        Self {
            pitch: None,
            yaw: None,
            reverse_pitch: false,
            reverse_yaw: false,
            rate: 60.0,
            deadzone: 0.08,
        }
    }
}

impl GimbalSticks {
    pub fn active(&self) -> bool {
        self.pitch.is_some() || self.yaw.is_some()
    }
}

/// What to send while no window of the app has focus, on systems where the
/// joystick can't be read then (Windows).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum FocusPolicy {
    /// Sticks centred, throttle and other channels held where they were.
    #[default]
    Neutral,
    /// Hold every channel where it was.
    Hold,
    /// Stop overriding: the RC transmitter (or its failsafe) takes over.
    Release,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct Profile {
    /// The device's name, for showing saved profiles of unplugged devices.
    pub name: String,
    pub output: OutputMode,
    /// Messages per second, 10..=50.
    pub rate_hz: u8,
    /// Index 0 is RC channel 1.
    pub channels: Vec<ChannelMap>,
    /// Per axis input id.
    pub cal: BTreeMap<InputId, AxisCal>,
    pub buttons: Vec<ButtonBinding>,
    /// Mix channels 1 and 2 for elevons (flying wings without onboard mixing).
    pub elevons: bool,
    pub focus: FocusPolicy,
    /// Switch to this mode if the joystick is unplugged while in use ("" = only release).
    pub loss_mode: String,
    /// Inputs seen on this device, in the order they were found.
    pub axes: Vec<InputId>,
    pub button_ids: Vec<InputId>,
    /// Gimbal pitch and yaw from axes.
    pub gimbal: GimbalSticks,
}

impl Default for Profile {
    fn default() -> Self {
        Self {
            name: String::new(),
            output: OutputMode::Auto,
            rate_hz: 25,
            channels: vec![ChannelMap::default(); CHANNELS],
            cal: BTreeMap::new(),
            buttons: Vec::new(),
            elevons: false,
            focus: FocusPolicy::Neutral,
            loss_mode: String::new(),
            axes: Vec::new(),
            button_ids: Vec::new(),
            gimbal: GimbalSticks::default(),
        }
    }
}

impl Profile {
    /// Clamp everything to sane ranges (profiles come from the UI and from disk).
    pub fn sanitize(&mut self) {
        self.rate_hz = self.rate_hz.clamp(10, 50);
        self.channels.resize(CHANNELS, ChannelMap::default());
        for c in &mut self.channels {
            c.expo = c.expo.clamp(0.0, 1.0);
            c.deadzone = c.deadzone.clamp(0.0, 0.5);
            c.min = c.min.clamp(800, 2200);
            c.max = c.max.clamp(800, 2200);
            if c.max <= c.min {
                c.max = (c.min + 1).min(2200);
                c.min = c.max - 1;
            }
        }
        let g = &mut self.gimbal;
        g.rate = if g.rate.is_finite() {
            g.rate.clamp(5.0, 180.0)
        } else {
            60.0
        };
        g.deadzone = if g.deadzone.is_finite() {
            g.deadzone.clamp(0.0, 0.5)
        } else {
            0.08
        };
        for cal in self.cal.values_mut() {
            let ok = cal.min.is_finite() && cal.max.is_finite() && cal.center.is_finite();
            if !ok || cal.max - cal.min < 0.05 {
                *cal = AxisCal::default();
            }
            cal.center = cal.center.clamp(cal.min, cal.max);
        }
    }

    /// A starting profile for a device the system recognises as a gamepad:
    /// mode 2 (left stick throttle and yaw, right stick roll and pitch).
    pub fn gamepad_default(name: &str, sticks: &GamepadSticks) -> Self {
        let mut p = Profile {
            name: name.into(),
            ..Default::default()
        };
        let mut set = |ch: usize, input: &Option<InputId>, reverse: bool| {
            if let Some(i) = input {
                p.channels[ch].source = Source::Axis { input: i.clone() };
                p.channels[ch].reverse = reverse;
                p.channels[ch].deadzone = 0.05;
            }
        };
        set(0, &sticks.right_x, false);
        // Stick forward reads +1; ArduPilot pitch forward is low PWM.
        set(1, &sticks.right_y, true);
        set(2, &sticks.left_y, false);
        set(3, &sticks.left_x, false);
        p.channels[2].deadzone = 0.0;
        p
    }
}

/// The standard stick axes of a recognised gamepad, as input ids.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct GamepadSticks {
    pub left_x: Option<InputId>,
    pub left_y: Option<InputId>,
    pub right_x: Option<InputId>,
    pub right_y: Option<InputId>,
}

/// Everything saved: profiles by device key and the last chosen device.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(default)]
pub struct Store {
    pub selected: Option<String>,
    pub profiles: BTreeMap<String, Profile>,
}
