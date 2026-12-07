//! Xbox-type controllers on Windows, read through XInput.
//!
//! gilrs reads Windows controllers through Windows.Gaming.Input. That lists an
//! Xbox controller but can hand out no readings to MavCraft, whose focused
//! window belongs to the WebView2 process: the pad showed up and every stick
//! and button stayed at zero. XInput reads the same pads with no focus rule, so
//! on Windows those pads come from here and gilrs keeps the other joysticks.
//!
//! The decoding is plain code so it is tested on every platform. Input ids and
//! labels are the ones gilrs gave the same pad, so saved profiles keep working.

use crate::input::{RawDevice, RawInput};
use crate::profile::GamepadSticks;

/// One XInput reading (`XINPUT_GAMEPAD`).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct PadState {
    pub buttons: u16,
    pub left_trigger: u8,
    pub right_trigger: u8,
    pub thumb_lx: i16,
    pub thumb_ly: i16,
    pub thumb_rx: i16,
    pub thumb_ry: i16,
}

// XINPUT_GAMEPAD_* button bits.
pub const DPAD_UP: u16 = 0x0001;
pub const DPAD_DOWN: u16 = 0x0002;
pub const DPAD_LEFT: u16 = 0x0004;
pub const DPAD_RIGHT: u16 = 0x0008;
pub const START: u16 = 0x0010;
pub const BACK: u16 = 0x0020;
pub const LEFT_THUMB: u16 = 0x0040;
pub const RIGHT_THUMB: u16 = 0x0080;
pub const LEFT_SHOULDER: u16 = 0x0100;
pub const RIGHT_SHOULDER: u16 = 0x0200;
pub const A: u16 = 0x1000;
pub const B: u16 = 0x2000;
pub const X: u16 = 0x4000;
pub const Y: u16 = 0x8000;

/// Name used when Windows didn't tell us one.
pub const DEFAULT_NAME: &str = "Xbox Controller";

// gilrs' Windows codes for a gamepad: (kind << 16) | index, kind 0 button, 1 axis.
const AXIS: u32 = 1 << 16;
const LEFT_X: u32 = AXIS;
const LEFT_Y: u32 = AXIS + 1;
const RIGHT_X: u32 = AXIS + 2;
const LEFT_TRIGGER2: u32 = AXIS + 3;
const RIGHT_TRIGGER2: u32 = AXIS + 4;
const RIGHT_Y: u32 = AXIS + 5;

const BUTTONS: [(u32, &str, u16); 14] = [
    (0, "West", X),
    (1, "South", A),
    (2, "East", B),
    (3, "North", Y),
    (4, "LeftTrigger", LEFT_SHOULDER),
    (5, "RightTrigger", RIGHT_SHOULDER),
    (8, "Select", BACK),
    (9, "Start", START),
    (10, "LeftThumb", LEFT_THUMB),
    (11, "RightThumb", RIGHT_THUMB),
    (u32::MAX - 3, "DPadUp", DPAD_UP),
    (u32::MAX - 2, "DPadRight", DPAD_RIGHT),
    (u32::MAX - 1, "DPadDown", DPAD_DOWN),
    (u32::MAX, "DPadLeft", DPAD_LEFT),
];

fn aid(c: u32) -> String {
    format!("a{c}")
}
fn bid(c: u32) -> String {
    format!("b{c}")
}

/// -32768..32767 to -1..1, stick up and right positive (as gilrs reports it).
fn stick(v: i16) -> f32 {
    (v as f32 / 32767.0).clamp(-1.0, 1.0)
}

/// A pad as the rest of the crate sees it. `key` and `name` come from the caller.
pub fn device(key: String, name: String, s: &PadState) -> RawDevice {
    let axis = |c: u32, label: &str, v: i16| RawInput {
        id: aid(c),
        label: label.into(),
        value: stick(v),
    };
    let axes = vec![
        axis(LEFT_X, "LeftStickX", s.thumb_lx),
        axis(LEFT_Y, "LeftStickY", s.thumb_ly),
        axis(RIGHT_X, "RightStickX", s.thumb_rx),
        axis(RIGHT_Y, "RightStickY", s.thumb_ry),
    ];
    let mut buttons: Vec<RawInput> = BUTTONS
        .iter()
        .map(|&(c, label, bit)| RawInput {
            id: bid(c),
            label: label.into(),
            value: if s.buttons & bit != 0 { 1.0 } else { 0.0 },
        })
        .collect();
    // The analog triggers, as gilrs maps them: buttons with a 0..1 value.
    for (c, label, v) in [
        (LEFT_TRIGGER2, "LeftTrigger2", s.left_trigger),
        (RIGHT_TRIGGER2, "RightTrigger2", s.right_trigger),
    ] {
        buttons.push(RawInput {
            id: bid(c),
            label: label.into(),
            value: v as f32 / 255.0,
        });
    }
    let code = |i: &RawInput| i.id[1..].parse::<u32>().unwrap_or(u32::MAX);
    buttons.sort_by_key(code);
    RawDevice {
        key,
        name,
        axes,
        buttons,
        gamepad: Some(GamepadSticks {
            left_x: Some(aid(LEFT_X)),
            left_y: Some(aid(LEFT_Y)),
            right_x: Some(aid(RIGHT_X)),
            right_y: Some(aid(RIGHT_Y)),
        }),
        needs_focus: false,
    }
}

/// A device before it gets its final key.
pub struct Found {
    pub base_key: String,
    pub device: RawDevice,
}

/// Put the system's devices together.
///
/// * `others`: every other device (HID joysticks, gilrs devices).
/// * `wgi_pads`: the pads Windows.Gaming.Input lists as Xbox-type, in order.
/// * `pads`: the connected XInput pads, by slot.
///
/// Each XInput pad stands in for the next Xbox-type pad and takes its name
/// (Windows lists both in the order they were plugged in). Should XInput see
/// fewer pads than Windows.Gaming.Input, the rest stay as they were, so no
/// device disappears. Keys are `name:<name>`, numbered `#2`, `#3` for a second
/// or third of the same, exactly as before, so a saved profile still finds its pad.
pub fn merge(others: Vec<Found>, wgi_pads: Vec<Found>, pads: &[PadState]) -> Vec<RawDevice> {
    let mut all = others;
    let mut wgi = wgi_pads.into_iter();
    for s in pads {
        let name = wgi
            .next()
            .map(|f| f.device.name)
            .unwrap_or_else(|| DEFAULT_NAME.to_string());
        all.push(Found {
            base_key: format!("name:{name}"),
            device: device(String::new(), name, s),
        });
    }
    all.extend(wgi);
    number(all)
}

/// Give every device a unique key: two of the same model get `#2`, `#3`.
pub fn number(found: Vec<Found>) -> Vec<RawDevice> {
    let mut out: Vec<RawDevice> = Vec::with_capacity(found.len());
    for f in found {
        let mut key = f.base_key.clone();
        let mut n = 2;
        while out.iter().any(|d| d.key == key) {
            key = format!("{}#{n}", f.base_key);
            n += 1;
        }
        out.push(RawDevice { key, ..f.device });
    }
    out
}

// ---------------------------------------------------------------- system

/// The XInput pads (Windows). Elsewhere `open` gives `None`.
pub struct XInput {
    /// Connected pads by slot (0..4).
    slots: [Option<PadState>; 4],
    pads: Vec<PadState>,
    /// Empty slots are slow to ask, so they are checked once a second.
    empty_at: Option<std::time::Instant>,
}

impl XInput {
    #[cfg(windows)]
    pub fn open() -> Option<Self> {
        Some(XInput {
            slots: [None; 4],
            pads: Vec::new(),
            empty_at: None,
        })
    }

    #[cfg(not(windows))]
    pub fn open() -> Option<Self> {
        None
    }

    /// Read every pad.
    pub fn poll(&mut self) {
        let empty_due = self
            .empty_at
            .is_none_or(|t| t.elapsed() >= std::time::Duration::from_secs(1));
        if empty_due {
            self.empty_at = Some(std::time::Instant::now());
        }
        for (i, slot) in self.slots.iter_mut().enumerate() {
            if slot.is_some() || empty_due {
                *slot = read(i as u32);
            }
        }
        self.pads = self.slots.iter().flatten().copied().collect();
    }

    /// The connected pads, in slot order.
    pub fn pads(&self) -> &[PadState] {
        &self.pads
    }
}

#[cfg(windows)]
fn read(slot: u32) -> Option<PadState> {
    use windows_sys::Win32::UI::Input::XboxController::{XInputGetState, XINPUT_STATE};
    // SAFETY: XInputGetState writes one XINPUT_STATE, which we own.
    let mut st: XINPUT_STATE = unsafe { std::mem::zeroed() };
    let r = unsafe { XInputGetState(slot, &mut st) };
    if r != 0 {
        return None;
    }
    let g = st.Gamepad;
    Some(PadState {
        buttons: g.wButtons,
        left_trigger: g.bLeftTrigger,
        right_trigger: g.bRightTrigger,
        thumb_lx: g.sThumbLX,
        thumb_ly: g.sThumbLY,
        thumb_rx: g.sThumbRX,
        thumb_ry: g.sThumbRY,
    })
}

#[cfg(not(windows))]
fn read(_slot: u32) -> Option<PadState> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A pad as Windows.Gaming.Input lists it.
    fn wgi(name: &str) -> Found {
        Found {
            base_key: format!("name:{name}"),
            device: RawDevice {
                name: name.into(),
                needs_focus: true,
                ..Default::default()
            },
        }
    }

    fn value(list: &[RawInput], id: &str) -> f32 {
        list.iter().find(|i| i.id == id).unwrap().value
    }

    #[test]
    fn sticks_and_buttons_read_through() {
        let s = PadState {
            buttons: A | DPAD_LEFT | RIGHT_SHOULDER,
            left_trigger: 255,
            right_trigger: 0,
            thumb_lx: 32767,
            thumb_ly: -32768,
            thumb_rx: 0,
            thumb_ry: 16384,
        };
        let d = device("k".into(), "Pad".into(), &s);
        assert_eq!(value(&d.axes, "a65536"), 1.0);
        assert_eq!(value(&d.axes, "a65537"), -1.0);
        assert_eq!(value(&d.axes, "a65538"), 0.0);
        assert!((value(&d.axes, "a65541") - 0.5).abs() < 0.001);
        assert_eq!(value(&d.buttons, "b1"), 1.0); // South (A)
        assert_eq!(value(&d.buttons, "b0"), 0.0); // West (X)
        assert_eq!(value(&d.buttons, "b5"), 1.0); // RightTrigger (RB)
        assert_eq!(value(&d.buttons, "b4294967295"), 1.0); // DPadLeft
        assert_eq!(value(&d.buttons, "b65539"), 1.0); // LeftTrigger2
        assert_eq!(value(&d.buttons, "b65540"), 0.0);
    }

    #[test]
    fn same_ids_and_order_as_gilrs_gave_the_pad() {
        // What the Joystick page listed for an Xbox 360 pad through gilrs.
        let d = device("k".into(), "Pad".into(), &PadState::default());
        let labels: Vec<&str> = d.buttons.iter().map(|b| b.label.as_str()).collect();
        assert_eq!(
            labels,
            [
                "West",
                "South",
                "East",
                "North",
                "LeftTrigger",
                "RightTrigger",
                "Select",
                "Start",
                "LeftThumb",
                "RightThumb",
                "LeftTrigger2",
                "RightTrigger2",
                "DPadUp",
                "DPadRight",
                "DPadDown",
                "DPadLeft"
            ]
        );
        let axes: Vec<(&str, &str)> = d
            .axes
            .iter()
            .map(|a| (a.id.as_str(), a.label.as_str()))
            .collect();
        assert_eq!(
            axes,
            [
                ("a65536", "LeftStickX"),
                ("a65537", "LeftStickY"),
                ("a65538", "RightStickX"),
                ("a65541", "RightStickY")
            ]
        );
        let g = d.gamepad.unwrap();
        assert_eq!(g.left_y.as_deref(), Some("a65537"));
        assert_eq!(g.right_y.as_deref(), Some("a65541"));
    }

    #[test]
    fn merge_keeps_the_old_keys() {
        let other = Found {
            base_key: "0300abcd".into(),
            device: RawDevice {
                name: "RadioMaster TX16S".into(),
                ..Default::default()
            },
        };
        let pads = [PadState::default(), PadState::default()];
        let d = merge(
            vec![other],
            vec![wgi("Xbox 360 Controller for Windows")],
            &pads,
        );
        let keys: Vec<&str> = d.iter().map(|d| d.key.as_str()).collect();
        assert_eq!(
            keys,
            [
                "0300abcd",
                "name:Xbox 360 Controller for Windows",
                "name:Xbox Controller"
            ]
        );
        assert_eq!(d[1].name, "Xbox 360 Controller for Windows");
        assert!(d.iter().all(|d| !d.needs_focus));
    }

    #[test]
    fn pads_xinput_does_not_see_stay_listed() {
        let d = merge(Vec::new(), vec![wgi("A"), wgi("B")], &[PadState::default()]);
        assert_eq!(d.len(), 2);
        assert_eq!(d[0].key, "name:A");
        assert!(!d[0].needs_focus);
        assert_eq!(d[1].key, "name:B");
        assert!(d[1].needs_focus);
    }

    #[test]
    fn two_of_the_same_are_numbered() {
        let d = merge(
            Vec::new(),
            vec![wgi("Pad"), wgi("Pad")],
            &[PadState::default(); 2],
        );
        assert_eq!(d[0].key, "name:Pad");
        assert_eq!(d[1].key, "name:Pad#2");
    }
}
