//! Pure maths: raw input → shaped channel value → PWM or MANUAL_CONTROL, and the
//! MAVLink messages that carry them. No threads, no devices, easy to test.

use std::collections::HashMap;

use mavcraft_core::mavlink::dialects::ardupilotmega::{
    GimbalManagerFlags, MavCmd, MavMessage, COMMAND_LONG_DATA, GIMBAL_MANAGER_SET_PITCHYAW_DATA,
    MANUAL_CONTROL_DATA, RC_CHANNELS_OVERRIDE_DATA,
};

use crate::profile::{AxisCal, ChannelMap, Profile, Source, CHANNELS};

/// Current input values of one device: axes -1..1, buttons 0..1.
pub type Values = HashMap<String, f32>;

/// A button press threshold for analog buttons and axis directions.
const PRESS: f32 = 0.5;

/// Raw axis value to -1..1 using its calibration (centre maps to 0).
pub fn normalize(raw: f32, cal: &AxisCal) -> f32 {
    let v = if raw >= cal.center {
        let span = cal.max - cal.center;
        if span <= f32::EPSILON {
            0.0
        } else {
            (raw - cal.center) / span
        }
    } else {
        let span = cal.center - cal.min;
        if span <= f32::EPSILON {
            0.0
        } else {
            (raw - cal.center) / span
        }
    };
    v.clamp(-1.0, 1.0)
}

/// Deadzone, expo and reverse.
pub fn shape(v: f32, ch: &ChannelMap) -> f32 {
    let mut v = v.clamp(-1.0, 1.0);
    let dz = ch.deadzone.clamp(0.0, 0.5);
    v = if v.abs() <= dz {
        0.0
    } else {
        v.signum() * (v.abs() - dz) / (1.0 - dz)
    };
    let e = ch.expo.clamp(0.0, 1.0);
    v = (1.0 - e) * v + e * v * v * v;
    if ch.reverse {
        -v
    } else {
        v
    }
}

/// -1..1 to PWM in `min..max`: 0 gives `centre`, or the midpoint when `None`
/// or not between the ends.
pub fn pwm(v: f32, min: u16, max: u16, centre: Option<u16>) -> u16 {
    let centre = centre.filter(|c| min < *c && *c < max);
    let (min, max) = (min as f32, max as f32);
    let mid = centre.map_or((min + max) / 2.0, f32::from);
    let v = v.clamp(-1.0, 1.0);
    let half = if v < 0.0 { mid - min } else { max - mid };
    (mid + v * half).round() as u16
}

/// Where a centred stick goes, per channel: the vehicle's RCn_TRIM on the
/// channels whose trim is its "no input" (roll, pitch and yaw, and a ground
/// vehicle's throttle), so a centred stick asks for nothing. The other
/// channels stay `None`: a throttle's middle is the midpoint (its trim is
/// often the low end), and a switch channel's trim says nothing.
/// `roles`: the roll, pitch, throttle and yaw channels.
pub fn centres(
    trims: &[Option<u16>; CHANNELS],
    roles: [usize; 4],
    throttle_reverses: bool,
) -> [Option<u16>; CHANNELS] {
    let mut out = [None; CHANNELS];
    let [roll, pitch, throttle, yaw] = roles;
    for i in [roll, pitch, yaw]
        .into_iter()
        .chain(throttle_reverses.then_some(throttle))
    {
        out[i] = trims[i];
    }
    out
}

/// Is a button (or an axis direction `a12+` / `a12-`) pressed?
pub fn pressed(values: &Values, id: &str) -> bool {
    if let Some(axis) = id.strip_suffix('+') {
        return values.get(axis).is_some_and(|v| *v > PRESS);
    }
    if let Some(axis) = id.strip_suffix('-') {
        return values.get(axis).is_some_and(|v| *v < -PRESS);
    }
    values.get(id).is_some_and(|v| v.abs() > PRESS)
}

/// Memory for button-driven channels (latching and edges).
#[derive(Debug, Clone)]
pub struct ButtonChannels {
    pos: [f32; CHANNELS],
    prev: [(bool, bool); CHANNELS],
}

impl Default for ButtonChannels {
    fn default() -> Self {
        Self {
            pos: [-1.0; CHANNELS],
            prev: [(false, false); CHANNELS],
        }
    }
}

/// Every mapped channel's value, -1..1 after shaping; `None` where unmapped.
pub fn channels(p: &Profile, values: &Values, mem: &mut ButtonChannels) -> [Option<f32>; CHANNELS] {
    let mut out = [None; CHANNELS];
    for (i, ch) in p.channels.iter().enumerate().take(CHANNELS) {
        out[i] = match &ch.source {
            Source::None => None,
            Source::Axis { input } => {
                let raw = values.get(input).copied().unwrap_or(0.0);
                let n = if input.starts_with('a') {
                    normalize(raw, &p.cal.get(input).copied().unwrap_or_default())
                } else {
                    // Analog button (trigger): 0..1 → -1..1.
                    raw.clamp(0.0, 1.0) * 2.0 - 1.0
                };
                Some(shape(n, ch))
            }
            Source::Buttons { up, down, latch } => {
                let u = up.as_deref().is_some_and(|id| pressed(values, id));
                let d = down.as_deref().is_some_and(|id| pressed(values, id));
                let (pu, pd) = mem.prev[i];
                mem.prev[i] = (u, d);
                let v = match (down.is_some(), *latch) {
                    // One button, momentary: pressed high, released low.
                    (false, false) => {
                        if u {
                            1.0
                        } else {
                            -1.0
                        }
                    }
                    // One button, latching: each press toggles.
                    (false, true) => {
                        if u && !pu {
                            mem.pos[i] = if mem.pos[i] > 0.0 { -1.0 } else { 1.0 };
                        }
                        mem.pos[i]
                    }
                    // Two buttons, momentary: up high, down low, neither centre.
                    (true, false) => match (u, d) {
                        (true, false) => 1.0,
                        (false, true) => -1.0,
                        _ => 0.0,
                    },
                    // Two buttons, latching: the last one pressed wins.
                    (true, true) => {
                        if u && !pu {
                            mem.pos[i] = 1.0;
                        } else if d && !pd {
                            mem.pos[i] = -1.0;
                        }
                        mem.pos[i]
                    }
                };
                Some(if ch.reverse { -v } else { v })
            }
        };
    }
    if p.elevons {
        if let (Some(roll), Some(pitch)) = (out[0], out[1]) {
            out[0] = Some((pitch + roll).clamp(-1.0, 1.0));
            out[1] = Some((pitch - roll).clamp(-1.0, 1.0));
        }
    }
    out
}

/// The PWM range used for a channel: the vehicle's radio calibration when
/// wanted and known, otherwise the profile's.
pub fn range(ch: &ChannelMap, vehicle: Option<(u16, u16)>) -> (u16, u16) {
    match vehicle {
        Some((lo, hi)) if ch.vehicle_range && hi > lo + 100 => (lo, hi),
        _ => (ch.min, ch.max),
    }
}

/// RC_CHANNELS_OVERRIDE. Unmapped channels are 0: hand back channels 1 to 8
/// to the radio, leave 9 to 18 as they are (see [`release`] for those).
pub fn rc_override(pwm: &[Option<u16>; CHANNELS], sys: u8, comp: u8) -> MavMessage {
    let c = |i: usize| pwm[i].unwrap_or(0);
    MavMessage::RC_CHANNELS_OVERRIDE(RC_CHANNELS_OVERRIDE_DATA {
        target_system: sys,
        target_component: comp,
        chan1_raw: c(0),
        chan2_raw: c(1),
        chan3_raw: c(2),
        chan4_raw: c(3),
        chan5_raw: c(4),
        chan6_raw: c(5),
        chan7_raw: c(6),
        chan8_raw: c(7),
        chan9_raw: c(8),
        chan10_raw: c(9),
        chan11_raw: c(10),
        chan12_raw: c(11),
        chan13_raw: c(12),
        chan14_raw: c(13),
        chan15_raw: c(14),
        chan16_raw: c(15),
        chan17_raw: c(16),
        chan18_raw: c(17),
    })
}

/// "Back to the radio" on channels 9 to 18, where 0 means "ignore".
const RELEASE_HIGH: u16 = u16::MAX - 1;

/// RC_CHANNELS_OVERRIDE that hands every channel back to the radio.
pub fn release(sys: u8, comp: u8) -> MavMessage {
    let pwm = std::array::from_fn(|i| Some(if i < 8 { 0 } else { RELEASE_HIGH }));
    rc_override(&pwm, sys, comp)
}

/// Set a servo of a vehicle that is no longer the active one.
pub fn set_servo(sys: u8, comp: u8, servo: u8, pwm: u16) -> MavMessage {
    MavMessage::COMMAND_LONG(COMMAND_LONG_DATA {
        param1: servo as f32,
        param2: pwm as f32,
        param3: 0.0,
        param4: 0.0,
        param5: 0.0,
        param6: 0.0,
        param7: 0.0,
        command: MavCmd::MAV_CMD_DO_SET_SERVO,
        target_system: sys,
        target_component: comp,
        confirmation: 0,
    })
}

/// Stop every gimbal of a vehicle's gimbal manager (the autopilot) turning:
/// rates zero, no angle. For a vehicle that is no longer the active one,
/// whose gimbals the payload code no longer tracks.
pub fn gimbal_stop(sys: u8, comp: u8) -> MavMessage {
    MavMessage::GIMBAL_MANAGER_SET_PITCHYAW(GIMBAL_MANAGER_SET_PITCHYAW_DATA {
        flags: GimbalManagerFlags::empty(),
        pitch: f32::NAN,
        yaw: f32::NAN,
        pitch_rate: 0.0,
        yaw_rate: 0.0,
        target_system: sys,
        target_component: comp,
        gimbal_device_id: 0,
    })
}

/// MANUAL_CONTROL from channel values (RC order: 1 roll, 2 pitch, 3 throttle,
/// 4 yaw; 5 and 6 go in the pitch/roll extensions s and t, 7-12 in aux1-6).
/// Pitch is negated: channel 2 high is pitch back, MANUAL_CONTROL x is forward.
/// Throttle goes 0..1000. `buttons` bit n is the n-th button of the profile.
pub fn manual_control(n: &[Option<f32>; CHANNELS], buttons: u32, target: u8) -> MavMessage {
    let k = |v: Option<f32>| (v.unwrap_or(0.0).clamp(-1.0, 1.0) * 1000.0).round() as i16;
    let mut ext = 0u8;
    let mut e = |i: usize, bit: u8| {
        if n[i].is_some() {
            ext |= 1 << bit;
        }
        k(n[i])
    };
    let s = e(4, 0);
    let t = e(5, 1);
    let aux = [e(6, 2), e(7, 3), e(8, 4), e(9, 5), e(10, 6), e(11, 7)];
    let z = n[2]
        .map(|v| ((v.clamp(-1.0, 1.0) + 1.0) * 500.0).round() as i16)
        .unwrap_or(i16::MAX);
    let axis = |v: Option<f32>, neg: bool| match v {
        Some(v) => k(Some(if neg { -v } else { v })),
        None => i16::MAX, // "this axis is invalid"
    };
    MavMessage::MANUAL_CONTROL(MANUAL_CONTROL_DATA {
        target,
        x: axis(n[1], true),
        y: axis(n[0], false),
        z,
        r: axis(n[3], false),
        buttons: (buttons & 0xFFFF) as u16,
        buttons2: (buttons >> 16) as u16,
        enabled_extensions: ext,
        s,
        t,
        aux1: aux[0],
        aux2: aux[1],
        aux3: aux[2],
        aux4: aux[3],
        aux5: aux[4],
        aux6: aux[5],
    })
}

/// Gimbal rates (pitch, yaw) in degrees per second from the profile's gimbal
/// axes. (0, 0) when centred or not set.
pub fn gimbal_rates(p: &Profile, values: &Values) -> (f32, f32) {
    let g = &p.gimbal;
    let axis = |id: &Option<crate::profile::InputId>, reverse: bool| -> f32 {
        let Some(id) = id else { return 0.0 };
        let Some(raw) = values.get(id) else {
            return 0.0;
        };
        let cal = p.cal.get(id).copied().unwrap_or_default();
        let v = shape(
            normalize(*raw, &cal),
            &ChannelMap {
                deadzone: g.deadzone,
                reverse,
                ..Default::default()
            },
        );
        v * g.rate
    };
    (axis(&g.pitch, g.reverse_pitch), axis(&g.yaw, g.reverse_yaw))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::profile::Profile;

    fn ch() -> ChannelMap {
        ChannelMap::default()
    }

    #[test]
    fn normalize_uses_calibration() {
        let cal = AxisCal {
            min: -0.8,
            center: 0.1,
            max: 0.9,
        };
        assert_eq!(normalize(0.1, &cal), 0.0);
        assert!((normalize(0.9, &cal) - 1.0).abs() < 1e-6);
        assert!((normalize(-0.8, &cal) + 1.0).abs() < 1e-6);
        assert!((normalize(0.5, &cal) - 0.5).abs() < 1e-6);
        assert_eq!(normalize(5.0, &cal), 1.0);
    }

    #[test]
    fn deadzone_expo_reverse() {
        let mut c = ch();
        c.deadzone = 0.1;
        assert_eq!(shape(0.05, &c), 0.0);
        assert_eq!(shape(-0.1, &c), 0.0);
        assert!((shape(1.0, &c) - 1.0).abs() < 1e-6);
        assert!(
            (shape(0.55, &c) - 0.5).abs() < 1e-6,
            "rescaled past the deadzone"
        );
        c.deadzone = 0.0;
        c.expo = 1.0;
        assert!((shape(0.5, &c) - 0.125).abs() < 1e-6);
        assert!((shape(1.0, &c) - 1.0).abs() < 1e-6);
        c.reverse = true;
        assert!((shape(1.0, &c) + 1.0).abs() < 1e-6);
    }

    #[test]
    fn pwm_range() {
        assert_eq!(pwm(0.0, 1100, 1900, None), 1500);
        assert_eq!(pwm(1.0, 1100, 1900, None), 1900);
        assert_eq!(pwm(-1.0, 1100, 1900, None), 1100);
        assert_eq!(pwm(-7.0, 1000, 2000, None), 1000);
        // The vehicle's trim is off the midpoint: centre there, ends stay.
        for (v, out) in [(0.0, 1550), (1.0, 1900), (-1.0, 1100), (-0.5, 1325)] {
            assert_eq!(pwm(v, 1100, 1900, Some(1550)), out);
        }
        // A trim at an end or outside says nothing about the middle.
        for trim in [1100, 1900, 0] {
            assert_eq!(pwm(0.0, 1100, 1900, Some(trim)), 1500);
        }
    }

    #[test]
    fn vehicle_range_wins_when_known() {
        let c = ch();
        assert_eq!(range(&c, Some((982, 2006))), (982, 2006));
        assert_eq!(range(&c, None), (1100, 1900));
        let mut own = ch();
        own.vehicle_range = false;
        assert_eq!(range(&own, Some((982, 2006))), (1100, 1900));
    }

    fn vals(kv: &[(&str, f32)]) -> Values {
        kv.iter().map(|(k, v)| (k.to_string(), *v)).collect()
    }

    #[test]
    fn axis_directions_as_buttons() {
        let v = vals(&[("a16", 1.0), ("b3", 1.0), ("b4", 0.2)]);
        assert!(pressed(&v, "a16+"));
        assert!(!pressed(&v, "a16-"));
        assert!(pressed(&v, "b3"));
        assert!(!pressed(&v, "b4"));
        assert!(!pressed(&v, "b9"));
    }

    #[test]
    fn button_channels() {
        let mut p = Profile::default();
        p.channels[5].source = Source::Buttons {
            up: Some("b1".into()),
            down: None,
            latch: true,
        };
        p.channels[6].source = Source::Buttons {
            up: Some("b2".into()),
            down: Some("b3".into()),
            latch: false,
        };
        p.channels[7].source = Source::Buttons {
            up: Some("b4".into()),
            down: None,
            latch: false,
        };
        let mut mem = ButtonChannels::default();
        let out = channels(&p, &vals(&[]), &mut mem);
        assert_eq!(out[5], Some(-1.0));
        assert_eq!(out[6], Some(0.0));
        assert_eq!(out[7], Some(-1.0));
        assert_eq!(out[0], None);
        // Press b1: toggles high; still held: stays; release and press again: low.
        let on = vals(&[("b1", 1.0), ("b2", 1.0), ("b4", 1.0)]);
        let out = channels(&p, &on, &mut mem);
        assert_eq!((out[5], out[6], out[7]), (Some(1.0), Some(1.0), Some(1.0)));
        assert_eq!(channels(&p, &on, &mut mem)[5], Some(1.0));
        channels(&p, &vals(&[]), &mut mem);
        assert_eq!(channels(&p, &on, &mut mem)[5], Some(-1.0));
    }

    #[test]
    fn elevon_mix() {
        let mut p = Profile::default();
        p.channels[0].source = Source::Axis { input: "a0".into() };
        p.channels[1].source = Source::Axis { input: "a1".into() };
        p.elevons = true;
        let out = channels(
            &p,
            &vals(&[("a0", 0.5), ("a1", 0.25)]),
            &mut Default::default(),
        );
        assert_eq!(out[0], Some(0.75));
        assert_eq!(out[1], Some(-0.25));
    }

    #[test]
    fn manual_control_axes() {
        let mut n = [None; CHANNELS];
        n[0] = Some(0.5); // roll right
        n[1] = Some(-1.0); // pitch channel low = forward
        n[2] = Some(-1.0); // throttle bottom
        n[3] = Some(0.25);
        n[6] = Some(1.0);
        let MavMessage::MANUAL_CONTROL(m) = manual_control(&n, 0b101 | 1 << 17, 1) else {
            panic!()
        };
        assert_eq!((m.x, m.y, m.z, m.r), (1000, 500, 0, 250));
        assert_eq!(m.buttons, 0b101);
        assert_eq!(m.buttons2, 0b10);
        assert_eq!(m.enabled_extensions, 0b100);
        assert_eq!(m.aux1, 1000);
        let MavMessage::MANUAL_CONTROL(m) = manual_control(&[None; CHANNELS], 0, 1) else {
            panic!()
        };
        assert_eq!((m.x, m.z), (i16::MAX, i16::MAX));
    }

    #[test]
    fn trims_centre_the_sticks_only() {
        // RCMAP: roll 1, pitch 2, throttle 3, yaw 4; channel 5 is a switch.
        let mut trims = [None; CHANNELS];
        for (i, t) in [1550, 1480, 1100, 1510, 1000].into_iter().enumerate() {
            trims[i] = Some(t);
        }
        let c = centres(&trims, [0, 1, 2, 3], false);
        assert_eq!(c[..5], [Some(1550), Some(1480), None, Some(1510), None]);
        // A rover's throttle goes both ways around its trim.
        assert_eq!(centres(&trims, [0, 1, 2, 3], true)[2], Some(1100));
        // Other channel map: throttle on 1, roll on 3.
        assert_eq!(centres(&trims, [2, 1, 0, 3], false)[0], None);
    }

    #[test]
    fn override_and_release() {
        let mut pwm = [None; CHANNELS];
        pwm[2] = Some(1100);
        pwm[17] = Some(1900);
        let MavMessage::RC_CHANNELS_OVERRIDE(m) = rc_override(&pwm, 1, 1) else {
            panic!()
        };
        assert_eq!((m.chan1_raw, m.chan3_raw, m.chan18_raw), (0, 1100, 1900));
        let MavMessage::RC_CHANNELS_OVERRIDE(m) = release(1, 1) else {
            panic!()
        };
        // Channels 9 to 18 ignore a 0; 65534 hands them back.
        assert_eq!((m.chan3_raw, m.chan8_raw), (0, 0));
        assert_eq!((m.chan9_raw, m.chan18_raw), (65534, 65534));
    }

    #[test]
    fn gimbal_axes_give_rates_with_deadzone_and_reverse() {
        let mut p = Profile::default();
        p.gimbal.pitch = Some("a3".into());
        p.gimbal.yaw = Some("a2".into());
        p.gimbal.reverse_yaw = true;
        p.gimbal.rate = 100.0;
        let mut v = Values::new();
        v.insert("a3".into(), 1.0);
        v.insert("a2".into(), 0.05);
        let (pr, yr) = gimbal_rates(&p, &v);
        assert_eq!(pr, 100.0);
        assert_eq!(yr, 0.0, "inside the deadzone");
        v.insert("a2".into(), 1.0);
        assert_eq!(gimbal_rates(&p, &v).1, -100.0);
        // Not set, or the device lacks the axis: no movement.
        assert_eq!(gimbal_rates(&Profile::default(), &v), (0.0, 0.0));
        v.clear();
        assert_eq!(gimbal_rates(&p, &v), (0.0, 0.0));
    }
}
