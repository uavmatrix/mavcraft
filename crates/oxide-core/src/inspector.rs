//! MAVLink inspector: per-message rates and the latest value of each message
//! from the vehicle, plus a few vehicle tools (board identity, bootloader).

use std::collections::BTreeMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use mavlink::dialects::ardupilotmega::*;
use mavlink::Message;
use serde::Serialize;

use crate::gcs::{wait_for, Gcs};
use crate::Error;

/// One message type as the inspector shows it.
#[derive(Debug, Clone, Serialize)]
pub struct MsgStat {
    pub id: u32,
    pub name: String,
    pub count: u64,
    /// Messages per second over the last couple of seconds.
    pub hz: f32,
    /// Milliseconds since the last one arrived.
    pub age_ms: u64,
    /// The latest message's fields, only for the ids asked for (to keep it cheap).
    pub fields: Option<serde_json::Value>,
}

struct Entry {
    name: &'static str,
    count: u64,
    window: u32,
    hz: f32,
    last: Instant,
    msg: MavMessage,
}

/// A running inspector. Stops when dropped.
pub struct Inspector {
    stop: Arc<AtomicBool>,
    table: Arc<Mutex<BTreeMap<u32, Entry>>>,
}

impl Drop for Inspector {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
    }
}

impl Inspector {
    /// Start counting the vehicle's messages.
    pub fn start(gcs: &Gcs) -> Inspector {
        let sub = gcs.subscribe();
        let stop = Arc::new(AtomicBool::new(false));
        let table: Arc<Mutex<BTreeMap<u32, Entry>>> = Arc::default();
        let (st, tb) = (stop.clone(), table.clone());
        thread::Builder::new()
            .name("mav-inspector".into())
            .spawn(move || {
                let mut tick = Instant::now();
                while !st.load(Ordering::SeqCst) {
                    match sub.0.recv_timeout(Duration::from_millis(200)) {
                        Ok(m) => {
                            let id = m.message_id();
                            let mut t = tb.lock().unwrap();
                            let e = t.entry(id).or_insert_with(|| Entry {
                                name: m.message_name(),
                                count: 0,
                                window: 0,
                                hz: 0.0,
                                last: Instant::now(),
                                msg: m.clone(),
                            });
                            e.count += 1;
                            e.window += 1;
                            e.last = Instant::now();
                            e.msg = m;
                        }
                        Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
                        Err(_) => break,
                    }
                    let dt = tick.elapsed().as_secs_f32();
                    if dt >= 1.0 {
                        tick = Instant::now();
                        for e in tb.lock().unwrap().values_mut() {
                            // Smooth a little so the numbers don't flicker.
                            let now = e.window as f32 / dt;
                            e.hz = if e.hz == 0.0 {
                                now
                            } else {
                                e.hz * 0.5 + now * 0.5
                            };
                            e.window = 0;
                        }
                    }
                }
            })
            .expect("inspector thread");
        Inspector { stop, table }
    }

    /// The table, sorted by name. `detail` lists ids whose fields to include.
    pub fn snapshot(&self, detail: &[u32]) -> Vec<MsgStat> {
        let t = self.table.lock().unwrap();
        let mut out: Vec<MsgStat> = t
            .iter()
            .map(|(id, e)| MsgStat {
                id: *id,
                name: e.name.to_string(),
                count: e.count,
                hz: if e.last.elapsed() > Duration::from_secs(3) {
                    0.0
                } else {
                    e.hz
                },
                age_ms: e.last.elapsed().as_millis() as u64,
                fields: detail
                    .contains(id)
                    .then(|| serde_json::to_value(&e.msg).ok())
                    .flatten(),
            })
            .collect();
        out.sort_by(|a, b| a.name.cmp(&b.name));
        out
    }
}

/// What the autopilot says about itself (AUTOPILOT_VERSION).
#[derive(Debug, Clone, Serialize)]
pub struct BoardInfo {
    /// Bootloader board id (upper 16 bits of board_version on ArduPilot and PX4).
    pub board_id: u32,
    pub board_version: u32,
    /// e.g. "4.5.7".
    pub version: String,
    /// 0 dev, 64 alpha, 128 beta, 192 rc, 255 official.
    pub version_type: u8,
    pub git: String,
    pub vendor_id: u16,
    pub product_id: u16,
    pub uid: u64,
    /// The board name the running firmware reports (ArduPilot's banner line,
    /// e.g. "CubeBlack"), which is also the name of its firmware target.
    pub board_name: Option<String>,
}

impl BoardInfo {
    pub fn from_msg(v: &AUTOPILOT_VERSION_DATA) -> BoardInfo {
        let f = v.flight_sw_version;
        let git: String = v
            .flight_custom_version
            .iter()
            .take_while(|b| **b != 0)
            .map(|b| *b as char)
            .collect();
        BoardInfo {
            board_id: v.board_version >> 16,
            board_version: v.board_version,
            version: format!("{}.{}.{}", f >> 24, (f >> 16) & 0xff, (f >> 8) & 0xff),
            version_type: (f & 0xff) as u8,
            git,
            vendor_id: v.vendor_id,
            product_id: v.product_id,
            uid: v.uid,
            board_name: None,
        }
    }
}

/// The board name in ArduPilot's banner line "CubeBlack 003A0030 3436510D 31373232"
/// (board target name, then the MCU's unique id as three 8-digit hex words).
pub fn banner_board_name(text: &str) -> Option<String> {
    let mut words = text.split_whitespace();
    let name = words.next()?;
    let ids: Vec<&str> = words.collect();
    let hex = |w: &&str| w.len() == 8 && w.chars().all(|c| c.is_ascii_hexdigit());
    (ids.len() == 3 && ids.iter().all(hex) && !name.chars().all(|c| c.is_ascii_hexdigit()))
        .then(|| name.to_string())
}

impl Gcs {
    /// Ask for AUTOPILOT_VERSION.
    pub fn board_info(&self) -> Result<BoardInfo, Error> {
        let (sys, comp) = self.require_vehicle()?;
        let sub = self.subscribe();
        for _ in 0..3 {
            self.send(&MavMessage::COMMAND_LONG(COMMAND_LONG_DATA {
                param1: 148.0, // AUTOPILOT_VERSION
                param2: 0.0,
                param3: 0.0,
                param4: 0.0,
                param5: 0.0,
                param6: 0.0,
                param7: 0.0,
                command: MavCmd::MAV_CMD_REQUEST_MESSAGE,
                target_system: sys,
                target_component: comp,
                confirmation: 0,
            }))?;
            if let Some(v) = wait_for(&sub, Duration::from_millis(1200), |m| match m {
                MavMessage::AUTOPILOT_VERSION(v) => Some(v.clone()),
                _ => None,
            }) {
                let mut info = BoardInfo::from_msg(&v);
                info.board_name = self.banner_board(&sub);
                return Ok(info);
            }
        }
        Err(Error::Timeout("autopilot version"))
    }

    /// The board name from ArduPilot's banner: from the messages already
    /// received, else ask for the banner again (MAV_CMD_DO_SEND_BANNER).
    fn banner_board(&self, sub: &crate::gcs::Sub) -> Option<String> {
        let seen = self.status_messages();
        if let Some(n) = seen.iter().rev().find_map(|m| banner_board_name(&m.text)) {
            return Some(n);
        }
        if self.firmware() != crate::autopilot::Firmware::ArduPilot {
            return None;
        }
        let (sys, comp) = self.require_vehicle().ok()?;
        self.send(&MavMessage::COMMAND_LONG(COMMAND_LONG_DATA {
            param1: 0.0,
            param2: 0.0,
            param3: 0.0,
            param4: 0.0,
            param5: 0.0,
            param6: 0.0,
            param7: 0.0,
            command: MavCmd::MAV_CMD_DO_SEND_BANNER,
            target_system: sys,
            target_component: comp,
            confirmation: 0,
        }))
        .ok()?;
        wait_for(sub, Duration::from_millis(1500), |m| match m {
            MavMessage::STATUSTEXT(s) => {
                banner_board_name(s.text.to_str().unwrap_or("").trim_end_matches('\0'))
            }
            _ => None,
        })
    }

    /// Reboot into the bootloader so new firmware can be flashed over USB.
    /// The vehicle drops off the link; the caller should disconnect.
    pub fn reboot_to_bootloader(&self) -> Result<(), Error> {
        let (sys, comp) = self.require_vehicle()?;
        self.require_disarmed()?;
        // No ACK is guaranteed (the board is already gone), so send it twice.
        for _ in 0..2 {
            self.send(&MavMessage::COMMAND_LONG(COMMAND_LONG_DATA {
                param1: 3.0,
                param2: 0.0,
                param3: 0.0,
                param4: 0.0,
                param5: 0.0,
                param6: 0.0,
                param7: 0.0,
                command: MavCmd::MAV_CMD_PREFLIGHT_REBOOT_SHUTDOWN,
                target_system: sys,
                target_component: comp,
                confirmation: 0,
            }))?;
            thread::sleep(Duration::from_millis(100));
        }
        Ok(())
    }

    /// Turn the hardware safety switch on (outputs blocked) or off.
    pub fn set_safety(&self, safety_on: bool) -> Result<(), Error> {
        self.command_long(
            MavCmd::MAV_CMD_DO_SET_SAFETY_SWITCH_STATE,
            [safety_on as u8 as f32, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0],
        )
    }
}

#[cfg(test)]
mod banner_tests {
    use super::banner_board_name;

    #[test]
    fn board_from_banner() {
        assert_eq!(
            banner_board_name("CubeBlack 003A0030 3436510D 31373232").as_deref(),
            Some("CubeBlack")
        );
        assert_eq!(
            banner_board_name("fmuv3 00350036 3436510D 31373232").as_deref(),
            Some("fmuv3")
        );
        assert_eq!(banner_board_name("ArduCopter V4.6.3 (92b0cd78)"), None);
        assert_eq!(banner_board_name("ChibiOS: 6a85082c"), None);
        assert_eq!(banner_board_name("Frame: QUAD/X"), None);
    }
}
