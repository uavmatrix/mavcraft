//! mavcraft-joystick: fly with a joystick or gamepad, like a transmitter.
//!
//! * [`profile`]: per-device mapping (axes to RC channels, shaping, buttons to actions).
//! * [`mix`]: the pure maths and the MAVLink messages.
//! * [`input`]: the system's devices (gilrs) or a fake one for tests.
//! * [`xinput`]: Xbox-type pads on Windows, read without needing focus.
//! * [`hid`]: every other joystick on Windows, read as raw HID.
//! * [`engine`]: the thread that reads, shapes and sends at a steady rate, with
//!   the safety rules described there.

pub mod engine;
pub mod hid;
pub mod input;
pub mod mix;
pub mod profile;
pub mod xinput;

pub use engine::{JoyError, JoyEvent, JoySink, Joystick, Live, Status, StopReason, VIRTUAL_KEY};
pub use profile::{Action, Profile};
