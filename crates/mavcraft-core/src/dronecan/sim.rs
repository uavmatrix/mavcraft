//! A simulated DroneCAN node for tests and Demo mode: it sends NodeStatus,
//! answers node info, parameter, opcode and restart requests, and when told
//! to update it reads the whole firmware file from the requesting node.

use std::time::{Duration, Instant};

use super::codec::{self, dtid, sig, NodeInfo, NodeParam, NodeStatus, Value};
use super::transport::{self, Header, Kind, Reassembler, PRIORITY};
use super::OutFrame;

pub struct SimNode {
    pub bus: u8,
    pub id: u8,
    pub info: NodeInfo,
    pub params: Vec<NodeParam>,
    /// Saved values (what a restart brings back).
    saved: Vec<NodeParam>,
    booted: Instant,
    last_status: Option<Instant>,
    tid: u8,
    reasm: Reassembler,
    out: Vec<OutFrame>,
    /// Extra broadcast (type id, payload) sent with each status, to show a role.
    pub broadcast: Vec<(u16, Vec<u8>)>,
    /// The firmware being read: (server node, path, bytes so far, read in flight since).
    update: Option<(u8, String, Vec<u8>, Option<Instant>)>,
    /// The last image read in full.
    pub flashed: Option<Vec<u8>>,
    pub restarts: u32,
}

impl SimNode {
    pub fn new(bus: u8, id: u8, name: &str, params: Vec<NodeParam>, now: Instant) -> Self {
        Self {
            bus,
            id,
            info: NodeInfo {
                status: NodeStatus::default(),
                sw_major: 1,
                sw_minor: 6,
                vcs_commit: Some(0x77d0c19),
                image_crc: None,
                hw_major: 1,
                hw_minor: 0,
                unique_id: format!("{:032x}", 0x3a00_1c00_0951_3437u128 + id as u128),
                name: name.to_string(),
            },
            saved: params.clone(),
            params,
            booted: now,
            last_status: None,
            tid: 0,
            reasm: Reassembler::default(),
            out: Vec::new(),
            broadcast: Vec::new(),
            update: None,
            flashed: None,
            restarts: 0,
        }
    }

    pub fn int_param(name: &str, v: i64, default: i64, min: i64, max: i64) -> NodeParam {
        NodeParam {
            name: name.into(),
            value: Value::Int(v),
            default: Value::Int(default),
            min: Value::Int(min),
            max: Value::Int(max),
        }
    }

    pub fn real_param(name: &str, v: f32, default: f32) -> NodeParam {
        NodeParam {
            name: name.into(),
            value: Value::Real(v),
            default: Value::Real(default),
            min: Value::Empty,
            max: Value::Empty,
        }
    }

    fn status(&self, now: Instant) -> NodeStatus {
        NodeStatus {
            uptime_sec: now.duration_since(self.booted).as_secs() as u32,
            health: 0,
            mode: if self.update.is_some() { 3 } else { 0 },
            sub_mode: 0,
            vendor_status: 0,
        }
    }

    fn send(&mut self, kind: Kind, signature: u64, payload: &[u8], tid: u8) {
        let id = Header {
            priority: PRIORITY,
            kind,
            source: self.id,
        }
        .id();
        for data in transport::split(signature, payload, tid) {
            self.out.push(OutFrame {
                bus: self.bus,
                id,
                data,
            });
        }
    }

    fn next_tid(&mut self) -> u8 {
        self.tid = (self.tid + 1) & 0x1f;
        self.tid
    }

    /// Frames this node puts on the bus now.
    pub fn poll(&mut self, now: Instant) -> Vec<OutFrame> {
        if self
            .last_status
            .is_none_or(|t| now.duration_since(t) >= Duration::from_millis(500))
        {
            self.last_status = Some(now);
            let mut w = codec::Writer::default();
            self.status(now).encode(&mut w);
            let tid = self.next_tid();
            self.send(
                Kind::Message {
                    type_id: dtid::NODE_STATUS,
                },
                sig::NODE_STATUS,
                &w.finish(),
                tid,
            );
            for (t, p) in self.broadcast.clone() {
                self.send(Kind::Message { type_id: t }, 0, &p, tid);
            }
        }
        // Firmware: one read in flight at a time, re-asked after 1 s.
        if let Some((server, path, got, asked)) = &self.update {
            if asked.is_none_or(|t| now.duration_since(t) > Duration::from_secs(1)) {
                let (server, req) = (*server, codec::read_request(got.len() as u64, path));
                if let Some(u) = &mut self.update {
                    u.3 = Some(now);
                }
                let tid = self.next_tid();
                self.send(
                    Kind::Service {
                        type_id: dtid::FILE_READ,
                        request: true,
                        dest: server,
                    },
                    sig::FILE_READ,
                    &req,
                    tid,
                );
            }
        }
        std::mem::take(&mut self.out)
    }

    /// A frame from the bus.
    pub fn on_frame(&mut self, f: &OutFrame, now: Instant) {
        if f.bus != self.bus {
            return;
        }
        let Some(t) = self.reasm.push(f.id, &f.data, now, |k| match k {
            Kind::Service { type_id, .. } => codec::service_signature(*type_id),
            _ => None,
        }) else {
            return;
        };
        let Kind::Service {
            type_id,
            request,
            dest,
        } = t.header.kind
        else {
            return;
        };
        if dest != self.id {
            return;
        }
        let from = t.header.source;
        let tid = t.transfer_id;
        let reply = |type_id| Kind::Service {
            type_id,
            request: false,
            dest: from,
        };
        if !request {
            if type_id == dtid::FILE_READ {
                self.on_read(&t.payload);
            }
            return;
        }
        match type_id {
            dtid::GET_NODE_INFO => {
                let mut info = self.info.clone();
                info.status = self.status(now);
                self.send(reply(type_id), sig::GET_NODE_INFO, &info.encode(), tid);
            }
            dtid::PARAM_GETSET => {
                let mut r = codec::Reader::new(&t.payload);
                let index = r.uint(13).unwrap_or(0) as usize;
                // The request's value: reuse the response decoder's union reader.
                let value = decode_request_value(&t.payload);
                let name = request_name(&t.payload);
                let slot = if name.is_empty() {
                    (index < self.params.len()).then_some(index)
                } else {
                    self.params.iter().position(|p| p.name == name)
                };
                let resp = match slot {
                    Some(i) => {
                        if let Some(v) = value.filter(|v| *v != Value::Empty) {
                            let p = &mut self.params[i];
                            // Keep the parameter's own type.
                            p.value = match (&p.value, v) {
                                (Value::Int(_), Value::Real(f)) => Value::Int(f as i64),
                                (Value::Real(_), Value::Int(n)) => Value::Real(n as f32),
                                (_, v) => v,
                            };
                        }
                        codec::encode_getset_response(&self.params[i])
                    }
                    None => codec::encode_getset_response(&NodeParam {
                        name: String::new(),
                        value: Value::Empty,
                        default: Value::Empty,
                        min: Value::Empty,
                        max: Value::Empty,
                    }),
                };
                self.send(reply(type_id), sig::PARAM_GETSET, &resp, tid);
            }
            dtid::PARAM_OPCODE => {
                let op = t.payload.first().copied().unwrap_or(0);
                if op == 0 {
                    self.saved = self.params.clone();
                } else {
                    for p in &mut self.saved {
                        p.value = p.default.clone();
                    }
                }
                let mut w = codec::Writer::default();
                w.uint(0, 48).uint(1, 1);
                self.send(reply(type_id), sig::PARAM_OPCODE, &w.finish(), tid);
            }
            dtid::RESTART_NODE => {
                let mut w = codec::Writer::default();
                w.uint(1, 1);
                self.send(reply(type_id), sig::RESTART_NODE, &w.finish(), tid);
                self.restart(now);
            }
            dtid::BEGIN_FW_UPDATE => {
                let mut r = codec::Reader::new(&t.payload);
                let server = r.uint(8).unwrap_or(0) as u8;
                let path = String::from_utf8_lossy(&r.tail()).into_owned();
                self.send(reply(type_id), sig::BEGIN_FW_UPDATE, &[0], tid);
                self.update = Some((
                    if server == 0 { from } else { server },
                    path,
                    Vec::new(),
                    None,
                ));
            }
            _ => {}
        }
    }

    fn restart(&mut self, now: Instant) {
        self.params = self.saved.clone();
        self.booted = now;
        self.restarts += 1;
    }

    fn on_read(&mut self, payload: &[u8]) {
        let mut r = codec::Reader::new(payload);
        if r.int(16) != Some(0) {
            self.update = None;
            return;
        }
        let data = r.tail();
        let done = data.len() < 256;
        if let Some(u) = &mut self.update {
            u.2.extend_from_slice(&data);
            u.3 = None;
        }
        if done {
            if let Some((_, _, img, _)) = self.update.take() {
                self.flashed = Some(img);
                self.info.sw_minor += 1;
                self.restarts += 1;
                self.booted = Instant::now();
            }
        }
    }
}

fn decode_request_value(p: &[u8]) -> Option<Value> {
    // index u13, then the Value union, then the name.
    let mut r = codec::Reader::new(p);
    r.skip(13)?;
    Some(match r.uint(3)? {
        0 => Value::Empty,
        1 => Value::Int(r.int(64)?),
        2 => Value::Real(f32::from_bits(r.uint(32)? as u32)),
        3 => Value::Bool(r.uint(8)? != 0),
        4 => {
            let n = r.uint(8)? as usize;
            Value::Text(String::from_utf8_lossy(&r.bytes(n)?).into_owned())
        }
        _ => return None,
    })
}

fn request_name(p: &[u8]) -> String {
    let mut r = codec::Reader::new(p);
    let _ = r.skip(13);
    let skip = match r.uint(3) {
        Some(1) => 64,
        Some(2) => 32,
        Some(3) => 8,
        Some(4) => r.uint(8).unwrap_or(0) as usize * 8,
        _ => 0,
    };
    let _ = r.skip(skip);
    String::from_utf8_lossy(&r.tail()).into_owned()
}
