//! Where input comes from: the system's joysticks and gamepads (gilrs), or a
//! fake device for tests and headless runs.

use std::sync::{Arc, Mutex};
use std::time::Duration;

use crate::profile::{GamepadSticks, InputId};

/// One input and its current value: axes -1..1, buttons 0..1.
#[derive(Debug, Clone, PartialEq)]
pub struct RawInput {
    pub id: InputId,
    /// The system's name for it ("LeftStickX", "South"), or empty.
    pub label: String,
    pub value: f32,
}

/// A connected device and everything it reports.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct RawDevice {
    /// Stable across reconnects: the device's UUID, or its name when it has none.
    pub key: String,
    pub name: String,
    pub axes: Vec<RawInput>,
    pub buttons: Vec<RawInput>,
    /// Set when the system recognises it as a gamepad.
    pub gamepad: Option<GamepadSticks>,
}

pub trait Backend {
    /// Take in pending input, waiting up to `timeout` for more.
    fn pump(&mut self, timeout: Duration);
    /// The connected devices.
    fn devices(&self) -> Vec<RawDevice>;
    /// True where input stops while no window of the app has focus (Windows).
    fn needs_focus(&self) -> bool;
}

/// Creates the backend on the joystick thread (some systems want that).
pub type BackendFactory = Box<dyn FnOnce() -> Result<Box<dyn Backend>, String> + Send>;

// ---------------------------------------------------------------- fake

/// A device you set values on by hand. Clone the handle to change it from a test.
#[derive(Clone, Default)]
pub struct FakeDevices(pub Arc<Mutex<Vec<RawDevice>>>);

impl FakeDevices {
    pub fn plug(&self, d: RawDevice) {
        let mut v = self.0.lock().unwrap();
        v.retain(|x| x.key != d.key);
        v.push(d);
    }

    pub fn unplug(&self, key: &str) {
        self.0.lock().unwrap().retain(|x| x.key != key);
    }

    /// Set an input's value (adds it if new).
    pub fn set(&self, key: &str, id: &str, value: f32) {
        let mut v = self.0.lock().unwrap();
        if let Some(d) = v.iter_mut().find(|d| d.key == key) {
            let list = if id.starts_with('a') {
                &mut d.axes
            } else {
                &mut d.buttons
            };
            match list.iter_mut().find(|i| i.id == id) {
                Some(i) => i.value = value,
                None => list.push(RawInput {
                    id: id.into(),
                    label: String::new(),
                    value,
                }),
            }
        }
    }

    pub fn factory(&self, needs_focus: bool) -> BackendFactory {
        let me = self.clone();
        Box::new(move || Ok(Box::new(Fake { d: me, needs_focus }) as Box<dyn Backend>))
    }
}

struct Fake {
    d: FakeDevices,
    needs_focus: bool,
}

impl Backend for Fake {
    fn pump(&mut self, timeout: Duration) {
        std::thread::sleep(timeout);
    }
    fn devices(&self) -> Vec<RawDevice> {
        self.d.0.lock().unwrap().clone()
    }
    fn needs_focus(&self) -> bool {
        self.needs_focus
    }
}

// ---------------------------------------------------------------- gilrs

#[cfg(feature = "gilrs")]
pub use self::sys::factory as system;

#[cfg(feature = "gilrs")]
mod sys {
    use super::*;
    use gilrs::ev::{AxisOrBtn, Code};
    use gilrs::{Axis, Button, Gilrs, GilrsBuilder};
    use std::time::Instant;

    const AXES: [Axis; 8] = [
        Axis::LeftStickX,
        Axis::LeftStickY,
        Axis::LeftZ,
        Axis::RightStickX,
        Axis::RightStickY,
        Axis::RightZ,
        Axis::DPadX,
        Axis::DPadY,
    ];
    const BUTTONS: [Button; 19] = [
        Button::South,
        Button::East,
        Button::North,
        Button::West,
        Button::C,
        Button::Z,
        Button::LeftTrigger,
        Button::LeftTrigger2,
        Button::RightTrigger,
        Button::RightTrigger2,
        Button::Select,
        Button::Start,
        Button::Mode,
        Button::LeftThumb,
        Button::RightThumb,
        Button::DPadUp,
        Button::DPadDown,
        Button::DPadLeft,
        Button::DPadRight,
    ];

    /// The system's joysticks and gamepads. Raw values: no deadzone or other
    /// filtering by gilrs, the profile does that.
    pub fn factory() -> BackendFactory {
        Box::new(|| {
            let g = GilrsBuilder::new()
                .with_default_filters(false)
                .build()
                .map_err(|e| e.to_string())?;
            Ok(Box::new(Sys { g }) as Box<dyn Backend>)
        })
    }

    struct Sys {
        g: Gilrs,
    }

    fn label(name: Option<AxisOrBtn>) -> String {
        match name {
            Some(AxisOrBtn::Axis(Axis::Unknown)) | Some(AxisOrBtn::Btn(Button::Unknown)) | None => {
                String::new()
            }
            Some(AxisOrBtn::Axis(a)) => format!("{a:?}"),
            Some(AxisOrBtn::Btn(b)) => format!("{b:?}"),
        }
    }

    fn aid(c: Code) -> String {
        format!("a{}", c.into_u32())
    }
    fn bid(c: Code) -> String {
        format!("b{}", c.into_u32())
    }

    impl Backend for Sys {
        fn pump(&mut self, timeout: Duration) {
            let end = Instant::now() + timeout;
            // Events update gilrs' per-device state as they are taken.
            while let Some(left) = end.checked_duration_since(Instant::now()) {
                if self.g.next_event_blocking(Some(left)).is_none() {
                    break;
                }
            }
        }

        fn devices(&self) -> Vec<RawDevice> {
            let mut out: Vec<RawDevice> = Vec::new();
            for (_, gp) in self.g.gamepads() {
                let uuid = gp.uuid();
                let mut key = if uuid.iter().all(|b| *b == 0) {
                    format!("name:{}", gp.name())
                } else {
                    uuid.iter().map(|b| format!("{b:02x}")).collect()
                };
                // Two of the same model: number the second.
                let base = key.clone();
                let mut n = 2;
                while out.iter().any(|d| d.key == key) {
                    key = format!("{base}#{n}");
                    n += 1;
                }
                let st = gp.state();
                let mut axes: Vec<RawInput> = Vec::new();
                let mut buttons: Vec<RawInput> = Vec::new();
                let add = |list: &mut Vec<RawInput>, id: String, label: String, value: f32| {
                    if !list.iter().any(|i| i.id == id) {
                        list.push(RawInput { id, label, value });
                    }
                };
                // Known layout first (so a gamepad shows every input before it is touched)...
                for a in AXES {
                    if let Some(c) = gp.axis_code(a) {
                        add(&mut axes, aid(c), format!("{a:?}"), st.value(c));
                    }
                }
                for b in BUTTONS {
                    if let Some(c) = gp.button_code(b) {
                        let v = st.button_data(c).map(|d| d.value()).unwrap_or(0.0);
                        add(&mut buttons, bid(c), format!("{b:?}"), v);
                    }
                }
                // ...then everything else the device has reported.
                for (c, d) in st.axes() {
                    add(&mut axes, aid(c), label(gp.axis_or_btn_name(c)), d.value());
                }
                for (c, d) in st.buttons() {
                    add(
                        &mut buttons,
                        bid(c),
                        label(gp.axis_or_btn_name(c)),
                        d.value(),
                    );
                }
                let code = |i: &RawInput| i.id[1..].parse::<u32>().unwrap_or(u32::MAX);
                axes.sort_by_key(code);
                buttons.sort_by_key(code);
                let mapped = gp.mapping_source() != gilrs::MappingSource::None;
                let stick = |a: Axis| gp.axis_code(a).map(aid);
                out.push(RawDevice {
                    key,
                    name: gp.name().to_string(),
                    axes,
                    buttons,
                    gamepad: mapped.then(|| GamepadSticks {
                        left_x: stick(Axis::LeftStickX),
                        left_y: stick(Axis::LeftStickY),
                        right_x: stick(Axis::RightStickX),
                        right_y: stick(Axis::RightStickY),
                    }),
                });
            }
            out
        }

        fn needs_focus(&self) -> bool {
            cfg!(windows)
        }
    }
}
