//! MAVLink inspector: per-message rates and the latest value of each message
//! heard on every link, grouped by sender (system, component and link), plus
//! the messages this ground station sends itself. Also a few vehicle tools
//! (board identity, bootloader).

use std::collections::{BTreeMap, HashMap};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{channel, Sender};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use mavlink::dialects::ardupilotmega::*;
use mavlink::Message;
use serde::Serialize;

use crate::gcs::{our_sysid, wait_for, Gcs, GCS_COMPID};
use crate::link::Connection;
use crate::Error;

/// One message seen by the tap: who sent it, on which link, and which way.
#[derive(Clone)]
pub(crate) struct Tapped {
    out: bool,
    sysid: u8,
    compid: u8,
    /// The connection's address, which names the link (see `Tap::names`).
    link: usize,
    msg: MavMessage,
}

/// Copies every message received or sent to the running inspectors. Costs one
/// atomic load per message while no inspector is open.
#[derive(Default)]
pub(crate) struct Tap {
    on: AtomicBool,
    subs: Mutex<Vec<Sender<Tapped>>>,
    /// Link names by connection address, learnt from received messages.
    names: Mutex<HashMap<usize, String>>,
}

pub(crate) fn conn_key(conn: &Connection) -> usize {
    conn as *const Connection as usize
}

impl Tap {
    fn add(&self) -> std::sync::mpsc::Receiver<Tapped> {
        let (tx, rx) = channel();
        let mut subs = self.subs.lock().unwrap();
        subs.push(tx);
        self.on.store(true, Ordering::SeqCst);
        rx
    }

    fn send(&self, t: Tapped) {
        let mut subs = self.subs.lock().unwrap();
        subs.retain(|s| {
            s.send(Tapped {
                msg: t.msg.clone(),
                ..t
            })
            .is_ok()
        });
        if subs.is_empty() {
            self.on.store(false, Ordering::SeqCst);
        }
    }

    /// A message received on the link named `url` (`None` when replaying).
    pub(crate) fn rx(
        &self,
        link: Option<(&Connection, &str)>,
        sysid: u8,
        compid: u8,
        msg: &MavMessage,
    ) {
        if !self.on.load(Ordering::Relaxed) {
            return;
        }
        let key = link.map(|(c, _)| conn_key(c)).unwrap_or(0);
        if let Some((_, url)) = link {
            self.names
                .lock()
                .unwrap()
                .entry(key)
                .or_insert_with(|| url.to_string());
        }
        self.send(Tapped {
            out: false,
            sysid,
            compid,
            link: key,
            msg: msg.clone(),
        });
    }

    /// A message this ground station sent on `conn`.
    pub(crate) fn tx(&self, conn: &Connection, msg: &MavMessage) {
        if !self.on.load(Ordering::Relaxed) {
            return;
        }
        self.send(Tapped {
            out: true,
            sysid: our_sysid(),
            compid: GCS_COMPID,
            link: conn_key(conn),
            msg: msg.clone(),
        });
    }

    fn name(&self, link: usize) -> String {
        if link == 0 {
            return "replay".into();
        }
        self.names
            .lock()
            .unwrap()
            .get(&link)
            .cloned()
            .unwrap_or_default()
    }
}

/// What kind of thing a sender is, from its HEARTBEAT type, else from its
/// component id. A key the UI translates.
pub fn component_kind(compid: u8, heartbeat: Option<(MavType, MavAutopilot)>) -> &'static str {
    use MavType::*;
    if let Some((t, ap)) = heartbeat {
        match t {
            MAV_TYPE_GCS => return "gcs",
            MAV_TYPE_GIMBAL => return "gimbal",
            MAV_TYPE_CAMERA => return "camera",
            MAV_TYPE_ONBOARD_CONTROLLER => return "companion",
            MAV_TYPE_ADSB => return "adsb",
            MAV_TYPE_ODID => return "remoteId",
            MAV_TYPE_FLARM => return "adsb",
            MAV_TYPE_SERVO => return "servo",
            MAV_TYPE_BATTERY => return "battery",
            MAV_TYPE_GPS => return "gps",
            MAV_TYPE_LOG => return "logger",
            MAV_TYPE_IMU => return "imu",
            MAV_TYPE_OSD => return "osd",
            MAV_TYPE_ANTENNA_TRACKER => return "tracker",
            _ if ap != MavAutopilot::MAV_AUTOPILOT_INVALID => return "autopilot",
            _ => {}
        }
    }
    match compid {
        1 => "autopilot",
        68 => "radio",
        100..=105 => "camera",
        154 | 171..=175 => "gimbal",
        156 => "adsb",
        158 => "peripheral",
        190 => "gcs",
        191..=194 | 196 | 197 => "companion",
        220 => "gps",
        236..=238 => "remoteId",
        240..=242 => "bridge",
        _ => "other",
    }
}

/// One message type as the inspector shows it.
#[derive(Debug, Clone, Serialize)]
pub struct MsgStat {
    /// Unique across groups: the group key and the message id.
    pub key: String,
    pub id: u32,
    pub name: String,
    pub count: u64,
    /// Messages per second over the last couple of seconds.
    pub hz: f32,
    /// Milliseconds since the last one arrived (or was sent).
    pub age_ms: u64,
    /// The latest message's fields, only for the keys asked for (to keep it cheap).
    pub fields: Option<serde_json::Value>,
}

/// Everything one sender sent on one link, or everything we sent on it.
#[derive(Debug, Clone, Serialize)]
pub struct MsgGroup {
    pub key: String,
    /// Sent by this ground station.
    pub out: bool,
    pub sysid: u8,
    pub compid: u8,
    /// The link's URL ("replay" for a log being replayed).
    pub link: String,
    /// See `component_kind`.
    pub kind: &'static str,
    /// From its HEARTBEAT, e.g. "MAV_TYPE_QUADROTOR".
    pub mav_type: Option<String>,
    /// From its HEARTBEAT, e.g. "MAV_AUTOPILOT_ARDUPILOTMEGA".
    pub autopilot: Option<String>,
    pub messages: Vec<MsgStat>,
}

/// The inspector's view of the links.
#[derive(Debug, Clone, Serialize)]
pub struct InspectorSnapshot {
    pub groups: Vec<MsgGroup>,
    /// The active vehicle's system id (0 for none): its autopilot takes rate requests.
    pub active_sysid: u8,
    pub active_compid: u8,
}

struct Entry {
    name: &'static str,
    count: u64,
    window: u32,
    hz: f32,
    last: Instant,
    msg: MavMessage,
}

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
struct GroupKey {
    sysid: u8,
    compid: u8,
    out: bool,
    link: usize,
}

impl GroupKey {
    fn text(&self) -> String {
        format!(
            "{}:{}:{}:{:x}",
            if self.out { "tx" } else { "rx" },
            self.sysid,
            self.compid,
            self.link
        )
    }
}

#[derive(Default)]
struct Group {
    heartbeat: Option<(MavType, MavAutopilot)>,
    msgs: BTreeMap<u32, Entry>,
}

type Table = BTreeMap<GroupKey, Group>;

/// A running inspector. Stops when dropped.
pub struct Inspector {
    stop: Arc<AtomicBool>,
    table: Arc<Mutex<Table>>,
    gcs: Gcs,
}

impl Drop for Inspector {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
    }
}

impl Inspector {
    /// Start counting every message received and sent.
    pub fn start(gcs: &Gcs) -> Inspector {
        let rx = gcs.inner.tap.add();
        let stop = Arc::new(AtomicBool::new(false));
        let table: Arc<Mutex<Table>> = Arc::default();
        let (st, tb) = (stop.clone(), table.clone());
        thread::Builder::new()
            .name("mav-inspector".into())
            .spawn(move || {
                let mut tick = Instant::now();
                while !st.load(Ordering::SeqCst) {
                    match rx.recv_timeout(Duration::from_millis(200)) {
                        Ok(m) => {
                            let key = GroupKey {
                                sysid: m.sysid,
                                compid: m.compid,
                                out: m.out,
                                link: m.link,
                            };
                            let mut t = tb.lock().unwrap();
                            let g = t.entry(key).or_default();
                            if let MavMessage::HEARTBEAT(h) = &m.msg {
                                g.heartbeat = Some((h.mavtype, h.autopilot));
                            }
                            let id = m.msg.message_id();
                            let e = g.msgs.entry(id).or_insert_with(|| Entry {
                                name: m.msg.message_name(),
                                count: 0,
                                window: 0,
                                hz: 0.0,
                                last: Instant::now(),
                                msg: m.msg.clone(),
                            });
                            e.count += 1;
                            e.window += 1;
                            e.last = Instant::now();
                            e.msg = m.msg;
                        }
                        Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
                        Err(_) => break,
                    }
                    let dt = tick.elapsed().as_secs_f32();
                    if dt >= 1.0 {
                        tick = Instant::now();
                        for g in tb.lock().unwrap().values_mut() {
                            for e in g.msgs.values_mut() {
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
                }
            })
            .expect("inspector thread");
        Inspector {
            stop,
            table,
            gcs: gcs.clone(),
        }
    }

    /// Every sender, by system then component id, each with its messages
    /// sorted by name. `detail` lists message keys whose fields to include.
    pub fn snapshot(&self, detail: &[String]) -> InspectorSnapshot {
        let tap = &self.gcs.inner.tap;
        let t = self.table.lock().unwrap();
        let groups = t
            .iter()
            .map(|(k, g)| {
                let gkey = k.text();
                let mut messages: Vec<MsgStat> = g
                    .msgs
                    .iter()
                    .map(|(id, e)| {
                        let key = format!("{gkey}:{id}");
                        MsgStat {
                            fields: detail
                                .contains(&key)
                                .then(|| serde_json::to_value(&e.msg).ok())
                                .flatten(),
                            key,
                            id: *id,
                            name: e.name.to_string(),
                            count: e.count,
                            hz: if e.last.elapsed() > Duration::from_secs(3) {
                                0.0
                            } else {
                                e.hz
                            },
                            age_ms: e.last.elapsed().as_millis() as u64,
                        }
                    })
                    .collect();
                messages.sort_by(|a, b| a.name.cmp(&b.name));
                MsgGroup {
                    key: gkey,
                    out: k.out,
                    sysid: k.sysid,
                    compid: k.compid,
                    link: tap.name(k.link),
                    kind: if k.out {
                        "gcs"
                    } else {
                        component_kind(k.compid, g.heartbeat)
                    },
                    mav_type: g.heartbeat.map(|h| format!("{:?}", h.0)),
                    autopilot: g.heartbeat.map(|h| format!("{:?}", h.1)),
                    messages,
                }
            })
            .collect();
        let (active_sysid, active_compid) = self.gcs.target();
        InspectorSnapshot {
            groups,
            active_sysid,
            active_compid,
        }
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

/// "major.minor.patch" from AUTOPILOT_VERSION. Betaflight numbers its
/// releases by year since 2025.12 (2026.12.2; 4.5.x before); the MSP bridge
/// sends the year less 2000 to fit the major byte, so a major of 25 or more
/// gets the 2000 back here.
pub fn version_text(v: &AUTOPILOT_VERSION_DATA) -> String {
    let f = v.flight_sw_version;
    let mut major = f >> 24;
    if crate::autopilot::Firmware::from_msp_variant(&v.middleware_custom_version)
        == Some(crate::autopilot::Firmware::Betaflight)
        && major >= 25
    {
        major += 2000;
    }
    format!("{major}.{}.{}", (f >> 16) & 0xff, (f >> 8) & 0xff)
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
            version: version_text(v),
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

#[cfg(test)]
mod kind_tests {
    use super::component_kind;
    use mavlink::dialects::ardupilotmega::{MavAutopilot, MavType};

    #[test]
    fn kind_from_heartbeat_then_component_id() {
        let ap = MavAutopilot::MAV_AUTOPILOT_ARDUPILOTMEGA;
        let none = MavAutopilot::MAV_AUTOPILOT_INVALID;
        assert_eq!(
            component_kind(1, Some((MavType::MAV_TYPE_QUADROTOR, ap))),
            "autopilot"
        );
        assert_eq!(
            component_kind(255, Some((MavType::MAV_TYPE_GCS, none))),
            "gcs"
        );
        assert_eq!(
            component_kind(191, Some((MavType::MAV_TYPE_ONBOARD_CONTROLLER, none))),
            "companion"
        );
        assert_eq!(
            component_kind(154, Some((MavType::MAV_TYPE_GIMBAL, none))),
            "gimbal"
        );
        // No heartbeat: guess from the component id.
        assert_eq!(component_kind(100, None), "camera");
        assert_eq!(component_kind(68, None), "radio");
        assert_eq!(component_kind(156, None), "adsb");
        assert_eq!(component_kind(1, None), "autopilot");
        assert_eq!(component_kind(42, None), "other");
    }
}
