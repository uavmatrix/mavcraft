//! MAVLink shell and serial passthrough over `SERIAL_CONTROL`.
//!
//! PX4 runs its NSH shell on device `SHELL`. ArduPilot has no shell over
//! MAVLink; it passes bytes through to one of its serial ports instead
//! (TELEM1/2, GPS1/2, SERIAL0..9), which lets the operator talk to a GPS or
//! radio behind the autopilot.
//!
//! A session sends what the operator types, polls for output (ArduPilot only
//! replies to a request) and releases the device when it closes. Passthrough
//! locks the port away from the autopilot's own driver, so it is refused
//! while armed and closes itself if the vehicle arms.

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{channel, Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use mavlink::dialects::ardupilotmega::*;
use serde::{Deserialize, Serialize};

use crate::autopilot::Firmware;
use crate::gcs::{Gcs, Sub};
use crate::Error;

/// Bytes one `SERIAL_CONTROL` carries.
pub const CHUNK: usize = 70;

/// Where the bytes go.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", content = "n", rename_all = "camelCase")]
pub enum Device {
    /// PX4's NSH shell.
    Shell,
    Telem1,
    Telem2,
    Gps1,
    Gps2,
    /// ArduPilot `SERIALn` (0 to 9).
    Serial(u8),
}

impl Device {
    pub fn code(self) -> SerialControlDev {
        use SerialControlDev::*;
        match self {
            Device::Shell => SERIAL_CONTROL_DEV_SHELL,
            Device::Telem1 => SERIAL_CONTROL_DEV_TELEM1,
            Device::Telem2 => SERIAL_CONTROL_DEV_TELEM2,
            Device::Gps1 => SERIAL_CONTROL_DEV_GPS1,
            Device::Gps2 => SERIAL_CONTROL_DEV_GPS2,
            Device::Serial(n) => match n {
                0 => SERIAL_CONTROL_SERIAL0,
                1 => SERIAL_CONTROL_SERIAL1,
                2 => SERIAL_CONTROL_SERIAL2,
                3 => SERIAL_CONTROL_SERIAL3,
                4 => SERIAL_CONTROL_SERIAL4,
                5 => SERIAL_CONTROL_SERIAL5,
                6 => SERIAL_CONTROL_SERIAL6,
                7 => SERIAL_CONTROL_SERIAL7,
                8 => SERIAL_CONTROL_SERIAL8,
                _ => SERIAL_CONTROL_SERIAL9,
            },
        }
    }

    /// A passthrough to a serial port, as opposed to a shell.
    pub fn is_port(self) -> bool {
        self != Device::Shell
    }
}

/// The devices a firmware offers, shell first.
pub fn devices(fw: Firmware) -> Vec<Device> {
    let ports = [Device::Gps1, Device::Gps2, Device::Telem1, Device::Telem2];
    match fw {
        Firmware::Px4 => vec![Device::Shell],
        Firmware::ArduPilot => ports
            .into_iter()
            .chain((0..10).map(Device::Serial))
            .collect(),
        Firmware::Generic | Firmware::Inav | Firmware::Betaflight => Vec::new(),
    }
}

/// ArduPilot's `SERIALn_PROTOCOL` values that are MAVLink (1, 2, and 43
/// high latency). A passthrough on such a port locks its MAVLink channel.
pub fn is_mavlink_protocol(p: f64) -> bool {
    matches!(p as i32, 1 | 2 | 43)
}

/// The `SERIALn` behind a device, where there is a fixed one (GPS1 is
/// SERIAL3, GPS2 SERIAL4). TELEM1/2 are MAVLink channels 1 and 2, whatever
/// port those are.
pub fn serial_index(d: Device) -> Option<u8> {
    match d {
        Device::Serial(n) => Some(n),
        Device::Gps1 => Some(3),
        Device::Gps2 => Some(4),
        _ => None,
    }
}

/// Why a device can't be opened, or None. `protocol(n)` is `SERIALn_PROTOCOL`
/// when known. Passthrough on a MAVLink port makes ArduPilot stop MAVLink on
/// it; if that is the ground station's own link, the release can't get
/// through and the autopilot stays silent until it restarts. So: TELEM1/2
/// (always MAVLink channels), SERIAL0 (USB, whatever its protocol says) and
/// any port set to MAVLink are refused, and so is a port whose protocol
/// isn't known yet ("params": the parameters haven't arrived).
pub fn blocked(d: Device, protocol: impl Fn(u8) -> Option<f64>) -> Option<&'static str> {
    match d {
        Device::Shell => None,
        Device::Telem1 | Device::Telem2 | Device::Serial(0) => Some("mavlink"),
        _ => match serial_index(d).and_then(&protocol) {
            None => Some("params"),
            Some(p) if is_mavlink_protocol(p) => Some("mavlink"),
            Some(_) => None,
        },
    }
}

/// A device the vehicle offers, and why it can't be opened, if it can't.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct DeviceInfo {
    pub device: Device,
    /// `SERIALn_PROTOCOL` of the port behind it, when known.
    pub protocol: Option<i32>,
    /// "mavlink" when the port carries MAVLink, "params" while its protocol
    /// isn't known.
    pub blocked: Option<&'static str>,
}

/// What a session reports.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum ShellEvent {
    /// Bytes from the device.
    Data { data: Vec<u8> },
    /// The session ended: `reason` is a code the UI translates
    /// ("closed", "armed", "vehicle", "link", "silent": the vehicle stopped
    /// answering while a port was open).
    Closed { reason: &'static str },
}

pub type ShellSink = Arc<dyn Fn(u64, ShellEvent) + Send + Sync>;

/// Build one `SERIAL_CONTROL` request.
pub fn packet(
    dev: Device,
    target: (u8, u8),
    flags: SerialControlFlag,
    baud: u32,
    data: &[u8],
) -> MavMessage {
    let mut buf = [0u8; CHUNK];
    let n = data.len().min(CHUNK);
    buf[..n].copy_from_slice(&data[..n]);
    MavMessage::SERIAL_CONTROL(SERIAL_CONTROL_DATA {
        baudrate: baud,
        timeout: 0,
        device: dev.code(),
        flags,
        count: n as u8,
        data: buf,
        target_system: target.0,
        target_component: target.1,
    })
}

/// The flags of an open session: reply to us, keep the device to ourselves,
/// and (ArduPilot) send everything waiting, not just one packet.
fn open_flags() -> SerialControlFlag {
    SerialControlFlag::SERIAL_CONTROL_FLAG_RESPOND
        | SerialControlFlag::SERIAL_CONTROL_FLAG_EXCLUSIVE
        | SerialControlFlag::SERIAL_CONTROL_FLAG_MULTI
}

/// The data of a reply from `dev`, if `msg` is one.
pub fn reply_data(msg: &MavMessage, dev: Device) -> Option<&[u8]> {
    let MavMessage::SERIAL_CONTROL(s) = msg else {
        return None;
    };
    if s.device != dev.code()
        || !s
            .flags
            .contains(SerialControlFlag::SERIAL_CONTROL_FLAG_REPLY)
    {
        return None;
    }
    if s.target_system != 0 && s.target_system != crate::gcs::our_sysid() {
        return None;
    }
    Some(&s.data[..(s.count as usize).min(CHUNK)])
}

/// How often to ask for output: quickly while bytes flow, slowly when idle,
/// so a radio link isn't flooded with polls.
pub fn poll_interval(idle_for: Duration) -> Duration {
    if idle_for < Duration::from_secs(2) {
        Duration::from_millis(50)
    } else if idle_for < Duration::from_secs(10) {
        Duration::from_millis(150)
    } else {
        Duration::from_millis(400)
    }
}

/// How long the vehicle may be silent with a port open before the session
/// gives up (its heartbeat comes once a second).
const SILENT: Duration = Duration::from_millis(3500);

static SESSION_SEQ: AtomicU64 = AtomicU64::new(1);

/// An open shell or passthrough. Closes (and releases the device) on drop.
pub struct Session {
    pub id: u64,
    pub device: Device,
    input: Sender<Vec<u8>>,
    stop: Arc<AtomicBool>,
    thread: Option<JoinHandle<()>>,
}

impl Session {
    /// Send bytes as typed (a line ends with `\n`).
    pub fn write(&self, data: &[u8]) -> Result<(), Error> {
        self.input
            .send(data.to_vec())
            .map_err(|_| Error::NotConnected)
    }

    pub fn is_open(&self) -> bool {
        self.thread.as_ref().is_some_and(|t| !t.is_finished())
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
    }
}

impl Gcs {
    fn is_armed(&self) -> bool {
        self.inner.state.lock().unwrap().telemetry.armed
    }

    fn heartbeat_age(&self) -> Duration {
        Duration::from_millis(self.inner.state.lock().unwrap().snapshot().heartbeat_age_ms)
    }

    fn serial_protocol(&self, n: u8) -> Option<f64> {
        self.param(&format!("SERIAL{n}_PROTOCOL"))
    }

    /// The devices the active vehicle offers, each with why it can't be
    /// opened (a port that carries MAVLink).
    pub fn shell_devices(&self) -> Vec<DeviceInfo> {
        devices(self.firmware())
            .into_iter()
            .map(|d| DeviceInfo {
                device: d,
                protocol: serial_index(d)
                    .and_then(|n| self.serial_protocol(n))
                    .map(|p| p as i32),
                blocked: blocked(d, |n| self.serial_protocol(n)),
            })
            .collect()
    }

    /// Open the shell or a passthrough on the active vehicle. `baud` 0 keeps
    /// the port's rate. Output and the end of the session go to `sink`.
    pub fn shell_open(&self, device: Device, baud: u32, sink: ShellSink) -> Result<Session, Error> {
        let target = self.require_vehicle()?;
        if device.is_port() && self.is_armed() {
            return Err(Error::Armed);
        }
        match blocked(device, |n| self.serial_protocol(n)) {
            Some("mavlink") => return Err(Error::MavlinkPort),
            Some(_) => {
                return Err(Error::UnknownParam(format!(
                    "SERIALn_PROTOCOL ({device:?})"
                )))
            }
            None => {}
        }
        let id = SESSION_SEQ.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = channel();
        let stop = Arc::new(AtomicBool::new(false));
        let sub = self.subscribe();
        // Open now, so a refusal (no link) shows at once. PX4 starts NSH on
        // the first exclusive request; an empty line brings up its prompt.
        let hello: &[u8] = if device.is_port() { b"" } else { b"\n" };
        self.send(&packet(device, target, open_flags(), baud, hello))?;
        let gcs = self.clone();
        let stop2 = stop.clone();
        let thread = thread::Builder::new()
            .name("mav-shell".into())
            .spawn(move || gcs.shell_loop(id, device, target, rx, sub, stop2, sink))
            .map_err(crate::view_only::io_err)?;
        Ok(Session {
            id,
            device,
            input: tx,
            stop,
            thread: Some(thread),
        })
    }

    #[allow(clippy::too_many_arguments)]
    fn shell_loop(
        &self,
        id: u64,
        dev: Device,
        target: (u8, u8),
        input: Receiver<Vec<u8>>,
        sub: Sub,
        stop: Arc<AtomicBool>,
        sink: ShellSink,
    ) {
        let flags = open_flags();
        let mut last_data = Instant::now();
        let mut last_poll = Instant::now();
        let mut out: Vec<u8> = Vec::new();
        let mut last_flush = Instant::now();
        let reason = loop {
            if stop.load(Ordering::SeqCst) {
                break "closed";
            }
            if self.target().0 != target.0 {
                break "vehicle";
            }
            if dev.is_port() && self.is_armed() {
                break "armed";
            }
            // The vehicle went quiet with a port open: most likely that port
            // carried this link after all.
            if dev.is_port() && self.heartbeat_age() > SILENT {
                break "silent";
            }
            // Typed input goes out in 70-byte packets.
            let mut sent = false;
            let mut failed = false;
            while let Ok(bytes) = input.try_recv() {
                for c in bytes.chunks(CHUNK) {
                    if self.send(&packet(dev, target, flags, 0, c)).is_err() {
                        failed = true;
                    }
                }
                sent = true;
            }
            if failed {
                break "link";
            }
            if sent {
                last_data = Instant::now();
                last_poll = Instant::now();
            } else if last_poll.elapsed() >= poll_interval(last_data.elapsed()) {
                if self.send(&packet(dev, target, flags, 0, &[])).is_err() {
                    break "link";
                }
                last_poll = Instant::now();
            }
            // Collect replies for a short while, then hand them on in one go.
            match sub.0.recv_timeout(Duration::from_millis(20)) {
                Ok(msg) => {
                    if let Some(d) = reply_data(&msg, dev) {
                        out.extend_from_slice(d);
                        if !d.is_empty() {
                            last_data = Instant::now();
                        }
                    }
                }
                Err(RecvTimeoutError::Timeout) => {}
                Err(RecvTimeoutError::Disconnected) => break "link",
            }
            if !out.is_empty()
                && (last_flush.elapsed() >= Duration::from_millis(30) || out.len() > 4096)
            {
                sink(
                    id,
                    ShellEvent::Data {
                        data: std::mem::take(&mut out),
                    },
                );
                last_flush = Instant::now();
            }
        };
        if !out.is_empty() {
            sink(id, ShellEvent::Data { data: out });
        }
        // Release the device: without RESPOND, PX4 closes NSH and ArduPilot
        // gives the port back to its driver. A port goes out on every link,
        // so another link can free the one this passthrough may have locked.
        if reason != "vehicle" {
            let release = packet(dev, target, SerialControlFlag::empty(), 0, &[]);
            if dev.is_port() {
                for _ in 0..3 {
                    self.rtk_send(std::slice::from_ref(&release));
                }
            } else {
                let _ = self.send(&release);
            }
        }
        sink(id, ShellEvent::Closed { reason });
    }
}

/// A session per GCS, for the app: open replaces the old one.
#[derive(Default)]
pub struct ShellSlot(Mutex<Option<Session>>);

impl ShellSlot {
    pub fn open(
        &self,
        gcs: &Gcs,
        device: Device,
        baud: u32,
        sink: ShellSink,
    ) -> Result<u64, Error> {
        let mut s = self.0.lock().unwrap();
        s.take(); // close the old one first: one device at a time
        let session = gcs.shell_open(device, baud, sink)?;
        let id = session.id;
        *s = Some(session);
        Ok(id)
    }

    pub fn write(&self, data: &[u8]) -> Result<(), Error> {
        match self.0.lock().unwrap().as_ref() {
            Some(s) if s.is_open() => s.write(data),
            _ => Err(Error::NotConnected),
        }
    }

    pub fn close(&self) {
        self.0.lock().unwrap().take();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn packet_carries_chunk_and_target() {
        let m = packet(Device::Gps1, (1, 1), open_flags(), 115200, b"hello");
        let MavMessage::SERIAL_CONTROL(s) = m else {
            panic!()
        };
        assert_eq!(s.count, 5);
        assert_eq!(&s.data[..5], b"hello");
        assert_eq!(s.device, SerialControlDev::SERIAL_CONTROL_DEV_GPS1);
        assert_eq!(s.baudrate, 115200);
        assert_eq!((s.target_system, s.target_component), (1, 1));
        assert!(s
            .flags
            .contains(SerialControlFlag::SERIAL_CONTROL_FLAG_EXCLUSIVE));
    }

    #[test]
    fn packet_truncates_to_70_bytes() {
        let m = packet(Device::Shell, (1, 1), open_flags(), 0, &[b'x'; 100]);
        let MavMessage::SERIAL_CONTROL(s) = m else {
            panic!()
        };
        assert_eq!(s.count as usize, CHUNK);
    }

    #[test]
    fn replies_are_filtered_by_device_and_flag() {
        let mut d = SERIAL_CONTROL_DATA {
            device: SerialControlDev::SERIAL_CONTROL_DEV_SHELL,
            flags: SerialControlFlag::SERIAL_CONTROL_FLAG_REPLY,
            count: 3,
            ..Default::default()
        };
        d.data[..3].copy_from_slice(b"ok\n");
        let m = MavMessage::SERIAL_CONTROL(d.clone());
        assert_eq!(reply_data(&m, Device::Shell), Some(&b"ok\n"[..]));
        assert_eq!(reply_data(&m, Device::Gps1), None);
        d.flags = SerialControlFlag::SERIAL_CONTROL_FLAG_RESPOND;
        assert_eq!(
            reply_data(&MavMessage::SERIAL_CONTROL(d), Device::Shell),
            None
        );
    }

    #[test]
    fn serial_ports_map_to_their_codes() {
        assert_eq!(
            Device::Serial(0).code(),
            SerialControlDev::SERIAL_CONTROL_SERIAL0
        );
        assert_eq!(
            Device::Serial(9).code(),
            SerialControlDev::SERIAL_CONTROL_SERIAL9
        );
        assert_eq!(
            Device::Serial(42).code(),
            SerialControlDev::SERIAL_CONTROL_SERIAL9
        );
    }

    #[test]
    fn devices_per_firmware() {
        assert_eq!(devices(Firmware::Px4), vec![Device::Shell]);
        let ap = devices(Firmware::ArduPilot);
        assert!(!ap.contains(&Device::Shell));
        assert_eq!(ap.len(), 14);
        assert!(devices(Firmware::Generic).is_empty());
    }

    #[test]
    fn mavlink_ports_are_blocked() {
        let proto = |n: u8| match n {
            0..=2 => Some(2.0),
            3 => Some(5.0),  // GPS
            5 => Some(1.0),  // MAVLink1
            6 => Some(43.0), // MAVLink high latency
            7 => Some(-1.0), // none
            _ => None,
        };
        let b = |d| blocked(d, proto);
        assert_eq!(b(Device::Shell), None);
        assert_eq!(b(Device::Serial(0)), Some("mavlink"));
        assert_eq!(b(Device::Telem1), Some("mavlink"));
        assert_eq!(b(Device::Telem2), Some("mavlink"));
        assert_eq!(b(Device::Serial(2)), Some("mavlink"));
        assert_eq!(b(Device::Serial(5)), Some("mavlink"));
        assert_eq!(b(Device::Serial(6)), Some("mavlink"));
        assert_eq!(b(Device::Serial(3)), None);
        assert_eq!(b(Device::Gps1), None);
        assert_eq!(b(Device::Serial(7)), None);
        assert_eq!(b(Device::Serial(9)), Some("params"));
        // SERIAL0 is the USB port even when its protocol isn't MAVLink.
        assert_eq!(blocked(Device::Serial(0), |_| Some(5.0)), Some("mavlink"));
        // A GPS port set to MAVLink is blocked too.
        assert_eq!(blocked(Device::Gps1, |_| Some(2.0)), Some("mavlink"));
    }

    #[test]
    fn polls_back_off_when_idle() {
        assert!(poll_interval(Duration::ZERO) < poll_interval(Duration::from_secs(5)));
        assert!(poll_interval(Duration::from_secs(5)) < poll_interval(Duration::from_secs(60)));
    }

    #[test]
    fn device_json_shape() {
        assert_eq!(
            serde_json::to_string(&Device::Shell).unwrap(),
            r#"{"kind":"shell"}"#
        );
        assert_eq!(
            serde_json::to_string(&Device::Serial(4)).unwrap(),
            r#"{"kind":"serial","n":4}"#
        );
        let d: Device = serde_json::from_str(r#"{"kind":"gps1"}"#).unwrap();
        assert_eq!(d, Device::Gps1);
    }
}
