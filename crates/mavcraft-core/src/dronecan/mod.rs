//! DroneCAN through the autopilot: ArduPilot forwards one CAN bus to the GCS
//! as MAVLink `CAN_FRAME`s (`MAV_CMD_CAN_FORWARD`), and puts the GCS's own
//! `CAN_FRAME`s on the bus. Over that, the GCS acts as a DroneCAN node: it
//! lists the nodes from their `NodeStatus`, asks each for its info, reads and
//! writes node parameters, restarts nodes and serves firmware files.
//!
//! `Bus` is the protocol state with no I/O, so it can be tested frame by
//! frame; `gcs/dronecan.rs` runs it on a thread against the link.

pub mod codec;
pub mod sim;
pub mod transport;
pub mod types;

use std::collections::{BTreeMap, HashMap, VecDeque};
use std::sync::mpsc::Sender;
use std::time::{Duration, Instant};

use serde::Serialize;

use codec::{dtid, service_signature, sig, NodeInfo, NodeStatus};
use transport::{Header, Kind, Reassembler, Transfer, PRIORITY};

/// The node id the GCS uses on the bus unless a node already has it.
pub const DEFAULT_NODE_ID: u8 = 127;
/// NodeStatus comes at least once a second; a node silent this long is offline.
const OFFLINE_AFTER: Duration = Duration::from_secs(3);
/// Traffic rows kept for the inspector.
const TRAFFIC_CAP: usize = 600;
/// A firmware update with no file read for this long has failed.
const FW_STALL: Duration = Duration::from_secs(20);

/// A frame for the bus (`bus` is 0-based, like `CAN_FRAME.bus`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct OutFrame {
    pub bus: u8,
    pub id: u32,
    pub data: Vec<u8>,
}

/// What a node does, from the messages it broadcasts.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Role {
    Autopilot,
    Gnss,
    Compass,
    Baro,
    Airspeed,
    Esc,
    Servo,
    Battery,
    Rangefinder,
    Flow,
    Imu,
    Led,
    Safety,
    Buzzer,
    Adsb,
    Rc,
    Efi,
    Gimbal,
}

/// The role a broadcast type shows, by its DSDL name.
pub fn role_of(type_name: &str) -> Option<Role> {
    let n = type_name;
    Some(
        if n.ends_with("esc.RawCommand")
            || n.ends_with("esc.RPMCommand")
            || n.ends_with("actuator.ArrayCommand")
            || n.ends_with("safety.ArmingStatus")
            || n.ends_with("indication.SafetyState")
        {
            Role::Autopilot
        } else if n.ends_with("esc.GetEscID") || n.ends_with("gnss.RTCMStream") {
            return None; // ArduPilot asks every ESC and feeds every GPS with these
        } else if n.contains(".gnss.") {
            Role::Gnss
        } else if n.contains("MagneticFieldStrength") {
            Role::Compass
        } else if n.ends_with("StaticPressure") {
            Role::Baro
        } else if n.ends_with("RawAirData")
            || n.ends_with("IndicatedAirspeed")
            || n.ends_with("TrueAirspeed")
        {
            Role::Airspeed
        } else if n.contains(".esc.") {
            Role::Esc
        } else if n.ends_with("actuator.Status") {
            Role::Servo
        } else if n.contains(".power.") {
            Role::Battery
        } else if n.contains("range_sensor") {
            Role::Rangefinder
        } else if n.contains("flow") {
            Role::Flow
        } else if n.contains("ahrs.RawIMU") {
            Role::Imu
        } else if n.contains("indication.LightsCommand") || n.contains("indication.NotifyState") {
            return None; // sent by the autopilot to LEDs, says nothing about the sender
        } else if n.contains("indication.Button") {
            Role::Safety
        } else if n.contains("adsb") || n.contains("TrafficReport") {
            Role::Adsb
        } else if n.contains(".rc.") || n.contains("RCInput") {
            Role::Rc
        } else if n.contains(".ice.") || n.contains("efi") {
            Role::Efi
        } else if n.contains("camera_gimbal") || n.contains("gimbal") {
            Role::Gimbal
        } else {
            return None;
        },
    )
}

pub fn message_name(id: u16) -> Option<&'static str> {
    types::MESSAGES
        .binary_search_by_key(&id, |m| m.0)
        .ok()
        .map(|i| types::MESSAGES[i].1)
}

pub fn service_name(id: u8) -> Option<&'static str> {
    types::SERVICES
        .binary_search_by_key(&id, |m| m.0)
        .ok()
        .map(|i| types::SERVICES[i].1)
}

#[derive(Clone, Debug, Serialize)]
pub struct NodeView {
    pub bus: u8,
    pub id: u8,
    pub status: NodeStatus,
    pub info: Option<NodeInfo>,
    pub online: bool,
    /// Milliseconds since the node was last heard.
    pub age_ms: u64,
    pub roles: Vec<Role>,
    /// Frames per second from the node, over the last couple of seconds.
    pub rate: f32,
}

struct Node {
    status: NodeStatus,
    info: Option<NodeInfo>,
    info_asked: Option<Instant>,
    info_tries: u8,
    last_seen: Instant,
    online: bool,
    roles: Vec<Role>,
    frames: u32,
    rate: f32,
}

#[derive(Clone, Debug, Serialize)]
pub struct TrafficRow {
    pub seq: u64,
    /// Milliseconds since the bus was opened.
    pub t_ms: u64,
    pub bus: u8,
    pub source: u8,
    /// For services: the node it was sent to.
    pub dest: Option<u8>,
    /// "msg", "req" or "resp".
    pub kind: &'static str,
    pub type_id: u16,
    pub name: Option<&'static str>,
    pub frames: u16,
    pub data: String,
}

#[derive(Clone, Debug, Default, Serialize, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum FwState {
    #[default]
    Idle,
    /// BeginFirmwareUpdate sent, waiting for the node to answer.
    Starting,
    /// The node accepted; waiting for its bootloader to ask for the file.
    Waiting,
    Sending,
    /// The whole file was read; waiting for the node to come back.
    Finishing,
    Done,
    Failed,
}

#[derive(Clone, Debug, Default, Serialize)]
pub struct FwStatus {
    pub state: FwState,
    pub bus: u8,
    pub node: u8,
    pub sent: u64,
    pub size: u64,
    /// Why it failed (the node's own message, or a short code).
    pub error: Option<String>,
}

struct FwJob {
    bus: u8,
    node: u8,
    path: String,
    image: Vec<u8>,
    status: FwStatus,
    last_read: Instant,
}

/// The result of a request: the response payload, or `None` on timeout.
pub type Reply = Sender<Option<Vec<u8>>>;

struct Pending {
    bus: u8,
    dest: u8,
    service: u8,
    tid: u8,
    signature: u64,
    payload: Vec<u8>,
    deadline: Instant,
    timeout: Duration,
    tries_left: u8,
    reply: Option<Reply>,
}

pub struct Bus {
    pub our_node: u8,
    nodes: BTreeMap<(u8, u8), Node>,
    reasm: HashMap<u8, Reassembler>,
    next_tid: HashMap<(u8, u8), u8>,
    pending: Vec<Pending>,
    out: VecDeque<OutFrame>,
    traffic: VecDeque<TrafficRow>,
    seq: u64,
    /// Keep decoded traffic for the inspector.
    pub capture: bool,
    opened: Instant,
    fw: Option<FwJob>,
    /// Frames per bus, and when the rates were last worked out.
    bus_frames: HashMap<u8, u32>,
    bus_rate: HashMap<u8, f32>,
    rate_at: Instant,
}

impl Bus {
    pub fn new(now: Instant) -> Self {
        Self {
            our_node: DEFAULT_NODE_ID,
            nodes: BTreeMap::new(),
            reasm: HashMap::new(),
            next_tid: HashMap::new(),
            pending: Vec::new(),
            out: VecDeque::new(),
            traffic: VecDeque::new(),
            seq: 0,
            capture: false,
            opened: now,
            fw: None,
            bus_frames: HashMap::new(),
            bus_rate: HashMap::new(),
            rate_at: now,
        }
    }

    /// Frames waiting to go out.
    pub fn take_out(&mut self) -> Vec<OutFrame> {
        self.out.drain(..).collect()
    }

    /// One frame heard on `bus`.
    pub fn on_frame(&mut self, bus: u8, id: u32, data: &[u8], now: Instant) {
        *self.bus_frames.entry(bus).or_default() += 1;
        let hdr = Header::parse(id);
        if hdr.source != 0 {
            if let Some(n) = self.nodes.get_mut(&(bus, hdr.source)) {
                n.frames += 1;
            }
        }
        // The GCS's own frames come back too when the autopilot forwards
        // what it puts on the bus; they're still traffic, but not news.
        let t = self
            .reasm
            .entry(bus)
            .or_default()
            .push(id, data, now, |k| match k {
                Kind::Service { type_id, .. } => service_signature(*type_id),
                Kind::Message { type_id } if *type_id == dtid::NODE_STATUS => {
                    Some(sig::NODE_STATUS)
                }
                _ => None,
            });
        if let Some(t) = t {
            self.on_transfer(bus, t, now);
        }
    }

    fn on_transfer(&mut self, bus: u8, t: Transfer, now: Instant) {
        if self.capture {
            self.record(bus, &t, now);
        }
        let src = t.header.source;
        match t.header.kind {
            Kind::Message { type_id } => {
                if src == self.our_node && type_id == dtid::NODE_STATUS {
                    // Another node has our id: move to a free one.
                    self.our_node = (1..=DEFAULT_NODE_ID)
                        .rev()
                        .find(|id| !self.nodes.keys().any(|k| k.1 == *id) && *id != src)
                        .unwrap_or(DEFAULT_NODE_ID);
                }
                if type_id == dtid::NODE_STATUS {
                    if let Some(s) = NodeStatus::decode(&mut codec::Reader::new(&t.payload)) {
                        self.on_status(bus, src, s, now);
                    }
                } else if let Some(role) = message_name(type_id).and_then(role_of) {
                    if let Some(n) = self.nodes.get_mut(&(bus, src)) {
                        // The autopilot also passes on its GPS and battery data.
                        if role == Role::Autopilot {
                            n.roles = vec![role];
                        } else if !n.roles.contains(&role)
                            && !n.roles.contains(&Role::Autopilot)
                            && n.roles.len() < 8
                        {
                            n.roles.push(role);
                            n.roles.sort();
                        }
                    }
                }
            }
            Kind::Service {
                type_id,
                request,
                dest,
            } if dest == self.our_node => {
                if request {
                    if type_id == dtid::FILE_READ {
                        self.serve_read(bus, src, t.transfer_id, &t.payload, now);
                    }
                } else if let Some(i) = self.pending.iter().position(|p| {
                    p.bus == bus && p.dest == src && p.service == type_id && p.tid == t.transfer_id
                }) {
                    let p = self.pending.remove(i);
                    if type_id == dtid::GET_NODE_INFO {
                        if let (Some(info), Some(n)) = (
                            NodeInfo::decode(&t.payload),
                            self.nodes.get_mut(&(bus, src)),
                        ) {
                            n.info = Some(info);
                        }
                    }
                    if type_id == dtid::BEGIN_FW_UPDATE {
                        self.on_begin_fw(bus, src, &t.payload);
                    }
                    if let Some(r) = p.reply {
                        let _ = r.send(Some(t.payload));
                    }
                }
            }
            _ => {}
        }
    }

    fn on_status(&mut self, bus: u8, src: u8, s: NodeStatus, now: Instant) {
        let n = self.nodes.entry((bus, src)).or_insert_with(|| Node {
            status: s,
            info: None,
            info_asked: None,
            info_tries: 0,
            last_seen: now,
            online: true,
            roles: Vec::new(),
            frames: 0,
            rate: 0.0,
        });
        // A node that restarted may run new firmware: ask again.
        if s.uptime_sec < n.status.uptime_sec {
            n.info = None;
            n.info_tries = 0;
        }
        n.status = s;
        n.last_seen = now;
        n.online = true;
        // The node came back after its update.
        if let Some(fw) = &mut self.fw {
            if fw.bus == bus
                && fw.node == src
                && fw.status.state == FwState::Finishing
                && s.mode == 0
            {
                fw.status.state = FwState::Done;
            }
        }
    }

    fn record(&mut self, bus: u8, t: &Transfer, now: Instant) {
        let (kind, type_id, dest, name) = match t.header.kind {
            Kind::Message { type_id } | Kind::Anonymous { type_id } => {
                ("msg", type_id, None, message_name(type_id))
            }
            Kind::Service {
                type_id,
                request,
                dest,
            } => (
                if request { "req" } else { "resp" },
                type_id as u16,
                Some(dest),
                service_name(type_id),
            ),
        };
        self.seq += 1;
        let data: String = t
            .payload
            .iter()
            .take(32)
            .map(|b| format!("{b:02x} "))
            .collect();
        self.traffic.push_back(TrafficRow {
            seq: self.seq,
            t_ms: now.duration_since(self.opened).as_millis() as u64,
            bus,
            source: t.header.source,
            dest,
            kind,
            type_id,
            name,
            frames: t.frames,
            data: data.trim_end().to_string(),
        });
        while self.traffic.len() > TRAFFIC_CAP {
            self.traffic.pop_front();
        }
    }

    /// Traffic rows after `since` (a `seq`).
    pub fn traffic_since(&self, since: u64) -> Vec<TrafficRow> {
        let start = self.traffic.partition_point(|r| r.seq <= since);
        self.traffic.iter().skip(start).cloned().collect()
    }

    fn tid(&mut self, service: u8, dest: u8) -> u8 {
        let t = self.next_tid.entry((service, dest)).or_insert(0);
        let v = *t;
        *t = (*t + 1) & 0x1f;
        v
    }

    fn push_frames(&mut self, bus: u8, hdr: Header, signature: u64, payload: &[u8], tid: u8) {
        let id = hdr.id();
        for data in transport::split(signature, payload, tid) {
            self.out.push_back(OutFrame { bus, id, data });
        }
    }

    /// Call a service on a node. The reply gets the response payload, or
    /// `None` after `tries` timeouts.
    #[allow(clippy::too_many_arguments)]
    pub fn request(
        &mut self,
        bus: u8,
        dest: u8,
        service: u8,
        payload: Vec<u8>,
        timeout: Duration,
        tries: u8,
        reply: Option<Reply>,
        now: Instant,
    ) {
        let Some(signature) = service_signature(service) else {
            if let Some(r) = reply {
                let _ = r.send(None);
            }
            return;
        };
        let tid = self.tid(service, dest);
        let hdr = Header {
            priority: PRIORITY,
            kind: Kind::Service {
                type_id: service,
                request: true,
                dest,
            },
            source: self.our_node,
        };
        self.push_frames(bus, hdr, signature, &payload, tid);
        self.pending.push(Pending {
            bus,
            dest,
            service,
            tid,
            signature,
            payload,
            deadline: now + timeout,
            timeout,
            tries_left: tries.saturating_sub(1),
            reply,
        });
    }

    /// Timeouts, retries, node info requests, offline nodes and rates.
    /// `watched`: the bus being forwarded now, and since when.
    pub fn tick(&mut self, now: Instant, watched: Option<(u8, Instant)>) {
        // Retries and timeouts.
        let mut retry = Vec::new();
        let mut i = 0;
        while i < self.pending.len() {
            if now >= self.pending[i].deadline {
                let mut p = self.pending.remove(i);
                if p.tries_left > 0 {
                    p.tries_left -= 1;
                    retry.push(p);
                } else {
                    if p.service == dtid::BEGIN_FW_UPDATE {
                        self.fw_fail("no_answer");
                    }
                    if let Some(r) = p.reply.take() {
                        let _ = r.send(None);
                    }
                }
            } else {
                i += 1;
            }
        }
        for mut p in retry {
            p.tid = self.tid(p.service, p.dest);
            let hdr = Header {
                priority: PRIORITY,
                kind: Kind::Service {
                    type_id: p.service,
                    request: true,
                    dest: p.dest,
                },
                source: self.our_node,
            };
            self.push_frames(p.bus, hdr, p.signature, &p.payload.clone(), p.tid);
            p.deadline = now + p.timeout;
            self.pending.push(p);
        }

        // Node info for nodes we haven't asked yet (one request each at a time).
        let ask: Vec<(u8, u8)> = self
            .nodes
            .iter_mut()
            .filter(|(k, n)| {
                n.online
                    && n.info.is_none()
                    && n.info_tries < 4
                    && watched.is_some_and(|w| w.0 == k.0)
                    && n.info_asked
                        .is_none_or(|t| now.duration_since(t) > Duration::from_secs(3))
            })
            .map(|(k, n)| {
                n.info_asked = Some(now);
                n.info_tries += 1;
                *k
            })
            .collect();
        for (bus, id) in ask {
            self.request(
                bus,
                id,
                dtid::GET_NODE_INFO,
                Vec::new(),
                Duration::from_secs(2),
                1,
                None,
                now,
            );
        }

        // Offline: only judged on the bus being watched, after it has had time to talk.
        if let Some((bus, since)) = watched {
            if now.duration_since(since) > OFFLINE_AFTER {
                for ((b, _), n) in self.nodes.iter_mut() {
                    if *b == bus && now.duration_since(n.last_seen) > OFFLINE_AFTER {
                        n.online = false;
                    }
                }
            }
        }

        // Rates every second.
        let dt = now.duration_since(self.rate_at).as_secs_f32();
        if dt >= 1.0 {
            for n in self.nodes.values_mut() {
                n.rate = n.frames as f32 / dt;
                n.frames = 0;
            }
            self.bus_rate = self
                .bus_frames
                .drain()
                .map(|(b, f)| (b, f as f32 / dt))
                .collect();
            self.rate_at = now;
        }

        for r in self.reasm.values_mut() {
            r.expire(now);
        }

        if let Some(fw) = &self.fw {
            let stalled = matches!(
                fw.status.state,
                FwState::Waiting | FwState::Sending | FwState::Finishing
            ) && now.duration_since(fw.last_read) > FW_STALL;
            if stalled {
                // The last read of a file that ends on a 256-byte boundary is an
                // empty one, so Finishing with no reboot report is still done.
                if fw.status.state == FwState::Finishing {
                    if let Some(fw) = &mut self.fw {
                        fw.status.state = FwState::Done;
                    }
                } else {
                    self.fw_fail("stalled");
                }
            }
        }
    }

    pub fn nodes(&self, now: Instant) -> Vec<NodeView> {
        self.nodes
            .iter()
            .map(|(&(bus, id), n)| NodeView {
                bus,
                id,
                status: n.status,
                info: n.info.clone(),
                online: n.online,
                age_ms: now.duration_since(n.last_seen).as_millis() as u64,
                roles: n.roles.clone(),
                rate: n.rate,
            })
            .collect()
    }

    pub fn bus_rate(&self, bus: u8) -> f32 {
        self.bus_rate.get(&bus).copied().unwrap_or(0.0)
    }

    /// Forget every node (a new vehicle, or the bus settings changed).
    pub fn clear(&mut self) {
        self.nodes.clear();
        self.traffic.clear();
    }

    // ------------------------------------------------------------- firmware

    /// Start updating `node` with `image`. The node's bootloader then reads
    /// the file from us at `path`.
    pub fn firmware(&mut self, bus: u8, node: u8, image: Vec<u8>, now: Instant) {
        let path = "fw.bin".to_string();
        let size = image.len() as u64;
        self.fw = Some(FwJob {
            bus,
            node,
            path: path.clone(),
            image,
            status: FwStatus {
                state: FwState::Starting,
                bus,
                node,
                sent: 0,
                size,
                error: None,
            },
            last_read: now,
        });
        let payload = codec::begin_fw_request(self.our_node, &path);
        self.request(
            bus,
            node,
            dtid::BEGIN_FW_UPDATE,
            payload,
            Duration::from_secs(2),
            3,
            None,
            now,
        );
    }

    pub fn firmware_status(&self) -> FwStatus {
        self.fw
            .as_ref()
            .map(|f| f.status.clone())
            .unwrap_or_default()
    }

    pub fn firmware_cancel(&mut self) {
        self.fw = None;
    }

    fn fw_fail(&mut self, why: &str) {
        if let Some(fw) = &mut self.fw {
            if !matches!(fw.status.state, FwState::Done | FwState::Failed) {
                fw.status.state = FwState::Failed;
                fw.status.error = Some(why.to_string());
            }
        }
    }

    fn on_begin_fw(&mut self, bus: u8, src: u8, payload: &[u8]) {
        let Some(fw) = &mut self.fw else { return };
        if fw.bus != bus || fw.node != src || fw.status.state != FwState::Starting {
            return;
        }
        match codec::decode_begin_fw_response(payload) {
            // 2: already in progress, i.e. the bootloader is waiting for us.
            Some((0, _)) | Some((2, _)) => fw.status.state = FwState::Waiting,
            Some((code, msg)) => {
                fw.status.state = FwState::Failed;
                fw.status.error = Some(if msg.is_empty() {
                    format!("error {code}")
                } else {
                    msg
                });
            }
            None => {}
        }
    }

    fn serve_read(&mut self, bus: u8, src: u8, tid: u8, payload: &[u8], now: Instant) {
        let Some((offset, path)) = codec::decode_read_request(payload) else {
            return;
        };
        let resp = match &mut self.fw {
            // After a reboot the bootloader may use another node id; serve
            // whoever asks for the file on this bus.
            Some(fw) if fw.bus == bus && path == fw.path => {
                let start = (offset as usize).min(fw.image.len());
                let end = (start + 256).min(fw.image.len());
                fw.last_read = now;
                fw.status.sent = fw.status.sent.max(end as u64);
                if matches!(fw.status.state, FwState::Starting | FwState::Waiting) {
                    fw.status.state = FwState::Sending;
                }
                if end - start < 256 {
                    fw.status.state = FwState::Finishing;
                }
                codec::read_response(0, &fw.image[start..end])
            }
            // 2: not found.
            _ => codec::read_response(2, &[]),
        };
        let hdr = Header {
            priority: PRIORITY,
            kind: Kind::Service {
                type_id: dtid::FILE_READ,
                request: false,
                dest: src,
            },
            source: self.our_node,
        };
        self.push_frames(bus, hdr, sig::FILE_READ, &resp, tid);
    }
}

/// The ids to forward when only node management is needed (`CAN_FILTER_MODIFY`):
/// NodeStatus and the services the GCS uses. Filtering keeps a busy bus
/// (ESC commands at 400 Hz) from flooding a slow telemetry link.
pub const MANAGEMENT_IDS: [u16; 7] = [
    dtid::NODE_STATUS,
    dtid::GET_NODE_INFO as u16,
    dtid::RESTART_NODE as u16,
    dtid::PARAM_OPCODE as u16,
    dtid::PARAM_GETSET as u16,
    dtid::BEGIN_FW_UPDATE as u16,
    dtid::FILE_READ as u16,
];

#[cfg(test)]
mod tests;
