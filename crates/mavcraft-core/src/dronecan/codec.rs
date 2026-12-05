//! DroneCAN (UAVCAN v0) payload encoding for the few types the GCS speaks:
//! node status and info, parameters, opcodes, restart and the firmware
//! file server. Bit layout follows the DSDL v0 rules: whole bytes little
//! endian, a field's leftover bits packed from the most significant bit, and
//! the last dynamic byte array of a type sent without its length ("tail
//! array optimisation").

/// Signatures of the data types whose transfers can span several frames;
/// the transfer CRC starts from them.
pub mod sig {
    pub const NODE_STATUS: u64 = 0x0f08_68d0_c1a7_c6f1;
    pub const GET_NODE_INFO: u64 = 0xee46_8a81_21c4_6a9e;
    pub const PARAM_GETSET: u64 = 0xa7b6_22f9_39d1_a4d5;
    pub const PARAM_OPCODE: u64 = 0x3b13_1ac5_eb69_d2cd;
    pub const RESTART_NODE: u64 = 0x569e_0539_4a30_17f0;
    pub const BEGIN_FW_UPDATE: u64 = 0xb7d7_25df_7272_4126;
    pub const FILE_READ: u64 = 0x8dcd_ca93_9f33_f678;
}

/// Data type ids.
pub mod dtid {
    pub const NODE_STATUS: u16 = 341;
    pub const GET_NODE_INFO: u8 = 1;
    pub const RESTART_NODE: u8 = 5;
    pub const PARAM_OPCODE: u8 = 10;
    pub const PARAM_GETSET: u8 = 11;
    pub const BEGIN_FW_UPDATE: u8 = 40;
    pub const FILE_READ: u8 = 48;
}

/// Signature of a service we answer or call, by id.
pub fn service_signature(id: u8) -> Option<u64> {
    Some(match id {
        dtid::GET_NODE_INFO => sig::GET_NODE_INFO,
        dtid::RESTART_NODE => sig::RESTART_NODE,
        dtid::PARAM_OPCODE => sig::PARAM_OPCODE,
        dtid::PARAM_GETSET => sig::PARAM_GETSET,
        dtid::BEGIN_FW_UPDATE => sig::BEGIN_FW_UPDATE,
        dtid::FILE_READ => sig::FILE_READ,
        _ => return None,
    })
}

/// CRC-16-CCITT-FALSE, continued from `crc`.
pub fn crc16(mut crc: u16, bytes: &[u8]) -> u16 {
    for &b in bytes {
        crc ^= (b as u16) << 8;
        for _ in 0..8 {
            crc = if crc & 0x8000 != 0 {
                (crc << 1) ^ 0x1021
            } else {
                crc << 1
            };
        }
    }
    crc
}

/// The CRC of a multi-frame transfer: over the signature, then the payload.
pub fn transfer_crc(signature: u64, payload: &[u8]) -> u16 {
    crc16(crc16(0xffff, &signature.to_le_bytes()), payload)
}

#[derive(Default)]
pub struct Writer {
    buf: Vec<u8>,
    bit: usize,
}

impl Writer {
    fn push_bits(&mut self, v: u8, n: usize) {
        // `n` bits of `v` (its low bits), most significant first.
        for i in (0..n).rev() {
            if self.bit % 8 == 0 {
                self.buf.push(0);
            }
            if (v >> i) & 1 == 1 {
                let last = self.buf.len() - 1;
                self.buf[last] |= 0x80 >> (self.bit % 8);
            }
            self.bit += 1;
        }
    }

    /// An unsigned or two's-complement field of `bits` bits.
    pub fn uint(&mut self, v: u64, bits: usize) -> &mut Self {
        let mut v = v;
        let mut left = bits;
        while left >= 8 {
            self.push_bits(v as u8, 8);
            v >>= 8;
            left -= 8;
        }
        if left > 0 {
            self.push_bits(v as u8 & ((1u8 << left) - 1), left);
        }
        self
    }

    pub fn bytes(&mut self, b: &[u8]) -> &mut Self {
        for &x in b {
            self.uint(x as u64, 8);
        }
        self
    }

    pub fn finish(self) -> Vec<u8> {
        self.buf
    }
}

pub struct Reader<'a> {
    buf: &'a [u8],
    bit: usize,
}

impl<'a> Reader<'a> {
    pub fn new(buf: &'a [u8]) -> Self {
        Self { buf, bit: 0 }
    }

    fn take_bits(&mut self, n: usize) -> Option<u8> {
        let mut v = 0u8;
        for _ in 0..n {
            let byte = *self.buf.get(self.bit / 8)?;
            v = (v << 1) | ((byte >> (7 - self.bit % 8)) & 1);
            self.bit += 1;
        }
        Some(v)
    }

    pub fn uint(&mut self, bits: usize) -> Option<u64> {
        let mut v = 0u64;
        let mut shift = 0;
        let mut left = bits;
        while left >= 8 {
            v |= (self.take_bits(8)? as u64) << shift;
            shift += 8;
            left -= 8;
        }
        if left > 0 {
            v |= (self.take_bits(left)? as u64) << shift;
        }
        Some(v)
    }

    pub fn int(&mut self, bits: usize) -> Option<i64> {
        let v = self.uint(bits)?;
        let s = 64 - bits as u32;
        Some(((v << s) as i64) >> s)
    }

    pub fn skip(&mut self, bits: usize) -> Option<()> {
        for _ in 0..bits {
            self.take_bits(1)?;
        }
        Some(())
    }

    /// The rest of the payload as bytes (a tail array).
    pub fn tail(&mut self) -> Vec<u8> {
        let mut out = Vec::new();
        while self.bit + 8 <= self.buf.len() * 8 {
            out.push(self.take_bits(8).unwrap_or(0));
        }
        out
    }

    pub fn bytes(&mut self, n: usize) -> Option<Vec<u8>> {
        (0..n).map(|_| self.uint(8).map(|b| b as u8)).collect()
    }
}

fn text(b: &[u8]) -> String {
    String::from_utf8_lossy(b).into_owned()
}

// ------------------------------------------------------------- node status

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, serde::Serialize)]
pub struct NodeStatus {
    pub uptime_sec: u32,
    /// 0 OK, 1 warning, 2 error, 3 critical.
    pub health: u8,
    /// 0 operational, 1 initialisation, 2 maintenance, 3 software update, 7 offline.
    pub mode: u8,
    pub sub_mode: u8,
    pub vendor_status: u16,
}

impl NodeStatus {
    pub fn decode(r: &mut Reader) -> Option<Self> {
        Some(Self {
            uptime_sec: r.uint(32)? as u32,
            health: r.uint(2)? as u8,
            mode: r.uint(3)? as u8,
            sub_mode: r.uint(3)? as u8,
            vendor_status: r.uint(16)? as u16,
        })
    }

    pub fn encode(&self, w: &mut Writer) {
        w.uint(self.uptime_sec as u64, 32)
            .uint(self.health as u64, 2)
            .uint(self.mode as u64, 3)
            .uint(self.sub_mode as u64, 3)
            .uint(self.vendor_status as u64, 16);
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq, serde::Serialize)]
pub struct NodeInfo {
    pub status: NodeStatus,
    pub sw_major: u8,
    pub sw_minor: u8,
    /// `None` when the node doesn't report it.
    pub vcs_commit: Option<u32>,
    pub image_crc: Option<u64>,
    pub hw_major: u8,
    pub hw_minor: u8,
    /// 16 bytes, hex.
    pub unique_id: String,
    pub name: String,
}

impl NodeInfo {
    pub fn decode(b: &[u8]) -> Option<Self> {
        let mut r = Reader::new(b);
        let status = NodeStatus::decode(&mut r)?;
        let sw_major = r.uint(8)? as u8;
        let sw_minor = r.uint(8)? as u8;
        let flags = r.uint(8)?;
        let vcs = r.uint(32)? as u32;
        let crc = r.uint(64)?;
        let hw_major = r.uint(8)? as u8;
        let hw_minor = r.uint(8)? as u8;
        let uid = r.bytes(16)?;
        let cert_len = r.uint(8)? as usize;
        r.bytes(cert_len)?;
        let name = text(&r.tail());
        Some(Self {
            status,
            sw_major,
            sw_minor,
            vcs_commit: (flags & 1 != 0).then_some(vcs),
            image_crc: (flags & 2 != 0).then_some(crc),
            hw_major,
            hw_minor,
            unique_id: uid.iter().map(|b| format!("{b:02x}")).collect(),
            name,
        })
    }

    /// For the simulated nodes in tests and Demo mode.
    pub fn encode(&self) -> Vec<u8> {
        let mut w = Writer::default();
        self.status.encode(&mut w);
        let flags = self.vcs_commit.is_some() as u64 | (self.image_crc.is_some() as u64) << 1;
        w.uint(self.sw_major as u64, 8)
            .uint(self.sw_minor as u64, 8)
            .uint(flags, 8)
            .uint(self.vcs_commit.unwrap_or(0) as u64, 32)
            .uint(self.image_crc.unwrap_or(0), 64)
            .uint(self.hw_major as u64, 8)
            .uint(self.hw_minor as u64, 8);
        let mut uid = [0u8; 16];
        for (i, slot) in uid.iter_mut().enumerate() {
            *slot = self
                .unique_id
                .get(i * 2..i * 2 + 2)
                .and_then(|h| u8::from_str_radix(h, 16).ok())
                .unwrap_or(0);
        }
        w.bytes(&uid).uint(0, 8).bytes(self.name.as_bytes());
        w.finish()
    }
}

// ------------------------------------------------------------- parameters

#[derive(Clone, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(tag = "type", content = "value", rename_all = "snake_case")]
pub enum Value {
    Empty,
    Int(i64),
    Real(f32),
    Bool(bool),
    Text(String),
}

impl Value {
    fn encode(&self, w: &mut Writer) {
        match self {
            Value::Empty => {
                w.uint(0, 3);
            }
            Value::Int(v) => {
                w.uint(1, 3).uint(*v as u64, 64);
            }
            Value::Real(v) => {
                w.uint(2, 3).uint(v.to_bits() as u64, 32);
            }
            Value::Bool(v) => {
                w.uint(3, 3).uint(*v as u64, 8);
            }
            Value::Text(s) => {
                let b = &s.as_bytes()[..s.len().min(128)];
                w.uint(4, 3).uint(b.len() as u64, 8).bytes(b);
            }
        }
    }

    fn decode(r: &mut Reader) -> Option<Self> {
        Some(match r.uint(3)? {
            0 => Value::Empty,
            1 => Value::Int(r.int(64)?),
            2 => Value::Real(f32::from_bits(r.uint(32)? as u32)),
            3 => Value::Bool(r.uint(8)? != 0),
            4 => {
                let n = r.uint(8)? as usize;
                Value::Text(text(&r.bytes(n)?))
            }
            _ => return None,
        })
    }

    /// Numeric limits use a 2-bit tag: empty, integer, real.
    fn decode_numeric(r: &mut Reader) -> Option<Self> {
        Some(match r.uint(2)? {
            0 => Value::Empty,
            1 => Value::Int(r.int(64)?),
            2 => Value::Real(f32::from_bits(r.uint(32)? as u32)),
            _ => return None,
        })
    }

    fn encode_numeric(&self, w: &mut Writer) {
        match self {
            Value::Int(v) => {
                w.uint(1, 2).uint(*v as u64, 64);
            }
            Value::Real(v) => {
                w.uint(2, 2).uint(v.to_bits() as u64, 32);
            }
            _ => {
                w.uint(0, 2);
            }
        }
    }
}

/// A param.GetSet request: read by index (empty name), or read/write by name.
pub fn getset_request(index: u16, value: &Value, name: &str) -> Vec<u8> {
    let mut w = Writer::default();
    w.uint(index as u64, 13);
    value.encode(&mut w);
    w.bytes(&name.as_bytes()[..name.len().min(92)]);
    w.finish()
}

#[derive(Clone, Debug, PartialEq, serde::Serialize)]
pub struct NodeParam {
    pub name: String,
    pub value: Value,
    pub default: Value,
    pub max: Value,
    pub min: Value,
}

/// A param.GetSet response. `None` name: the index is past the last parameter.
pub fn decode_getset_response(b: &[u8]) -> Option<NodeParam> {
    let mut r = Reader::new(b);
    r.skip(5)?;
    let value = Value::decode(&mut r)?;
    r.skip(5)?;
    let default = Value::decode(&mut r)?;
    r.skip(6)?;
    let max = Value::decode_numeric(&mut r)?;
    r.skip(6)?;
    let min = Value::decode_numeric(&mut r)?;
    Some(NodeParam {
        name: text(&r.tail()),
        value,
        default,
        max,
        min,
    })
}

pub fn encode_getset_response(p: &NodeParam) -> Vec<u8> {
    let mut w = Writer::default();
    w.uint(0, 5);
    p.value.encode(&mut w);
    w.uint(0, 5);
    p.default.encode(&mut w);
    w.uint(0, 6);
    p.max.encode_numeric(&mut w);
    w.uint(0, 6);
    p.min.encode_numeric(&mut w);
    w.bytes(p.name.as_bytes());
    w.finish()
}

/// Opcode 0 saves the parameters to the node's flash, 1 erases them (factory reset).
pub fn opcode_request(opcode: u8) -> Vec<u8> {
    let mut w = Writer::default();
    w.uint(opcode as u64, 8).uint(0, 48);
    w.finish()
}

pub fn decode_opcode_response(b: &[u8]) -> Option<bool> {
    let mut r = Reader::new(b);
    r.skip(48)?;
    Some(r.uint(1)? == 1)
}

pub const RESTART_MAGIC: u64 = 0xAC_CE55_1B1E;

pub fn restart_request() -> Vec<u8> {
    let mut w = Writer::default();
    w.uint(RESTART_MAGIC, 40);
    w.finish()
}

// ------------------------------------------------------------- firmware

pub fn begin_fw_request(source_node: u8, path: &str) -> Vec<u8> {
    let mut w = Writer::default();
    w.uint(source_node as u64, 8).bytes(path.as_bytes());
    w.finish()
}

/// (error code, message). 0 OK, 1 invalid mode, 2 in progress, 255 unknown.
pub fn decode_begin_fw_response(b: &[u8]) -> Option<(u8, String)> {
    let mut r = Reader::new(b);
    let e = r.uint(8)? as u8;
    Some((e, text(&r.tail())))
}

/// file.Read request: (offset, path).
pub fn decode_read_request(b: &[u8]) -> Option<(u64, String)> {
    let mut r = Reader::new(b);
    let off = r.uint(40)?;
    Some((off, text(&r.tail())))
}

pub fn read_request(offset: u64, path: &str) -> Vec<u8> {
    let mut w = Writer::default();
    w.uint(offset, 40).bytes(path.as_bytes());
    w.finish()
}

/// file.Read response: error (0 OK, 2 not found, 5 I/O) and up to 256 bytes.
/// Fewer than 256 bytes tells the node the file ends here.
pub fn read_response(error: i16, data: &[u8]) -> Vec<u8> {
    let mut w = Writer::default();
    w.uint(error as u16 as u64, 16)
        .bytes(&data[..data.len().min(256)]);
    w.finish()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hex(b: &[u8]) -> String {
        b.iter().map(|x| format!("{x:02x}")).collect()
    }

    // Vectors from the reference Python implementation (pydronecan).
    #[test]
    fn node_status() {
        let mut w = Writer::default();
        NodeStatus {
            uptime_sec: 1234567,
            health: 1,
            mode: 0,
            sub_mode: 0,
            vendor_status: 0xbeef,
        }
        .encode(&mut w);
        let b = w.finish();
        assert_eq!(hex(&b), "87d6120040efbe");
        let s = NodeStatus::decode(&mut Reader::new(&b)).unwrap();
        assert_eq!(
            (s.uptime_sec, s.health, s.vendor_status),
            (1234567, 1, 0xbeef)
        );
    }

    #[test]
    fn getset_requests() {
        assert_eq!(hex(&getset_request(5, &Value::Empty, "")), "0500");
        assert_eq!(
            hex(&getset_request(0, &Value::Int(17), "GPS_TYPE")),
            "000111000000000000004750535f54595045"
        );
        assert_eq!(
            hex(&getset_request(0, &Value::Real(1.5), "X")),
            "00020000c03f58"
        );
    }

    #[test]
    fn getset_responses() {
        let b = "017d00000000000000010000000000000000017f0000000000000001000000000000000043414e5f4e4f4445";
        let b: Vec<u8> = (0..b.len())
            .step_by(2)
            .map(|i| u8::from_str_radix(&b[i..i + 2], 16).unwrap())
            .collect();
        let p = decode_getset_response(&b).unwrap();
        assert_eq!(p.name, "CAN_NODE");
        assert_eq!(p.value, Value::Int(125));
        assert_eq!(p.default, Value::Int(0));
        assert_eq!(p.max, Value::Int(127));
        assert_eq!(p.min, Value::Int(0));
        assert_eq!(hex(&encode_getset_response(&p)), hex(&b));
        let s = decode_getset_response(&[0x04, 0x02, 0x61, 0x62, 0, 0, 0, 0x53]).unwrap();
        assert_eq!((s.name.as_str(), s.value), ("S", Value::Text("ab".into())));
        let t = decode_getset_response(&[0x03, 0x01, 0, 0, 0, 0x42]).unwrap();
        assert_eq!(t.value, Value::Bool(true));
        let e = decode_getset_response(&[0, 0, 0, 0]).unwrap();
        assert_eq!((e.name.as_str(), e.value), ("", Value::Empty));
    }

    #[test]
    fn node_info() {
        let b = "4d000000000000010e03e2f3810a88776655443322110400000102030405060708090a0b0c0d0e0f00636f6d2e6375626570696c6f742e6865726534";
        let b: Vec<u8> = (0..b.len())
            .step_by(2)
            .map(|i| u8::from_str_radix(&b[i..i + 2], 16).unwrap())
            .collect();
        let n = NodeInfo::decode(&b).unwrap();
        assert_eq!(n.name, "com.cubepilot.here4");
        assert_eq!((n.sw_major, n.sw_minor, n.hw_major), (1, 14, 4));
        assert_eq!(n.vcs_commit, Some(0x0a81f3e2));
        assert_eq!(n.image_crc, Some(0x1122334455667788));
        assert_eq!(n.status.uptime_sec, 77);
        assert_eq!(n.unique_id, "000102030405060708090a0b0c0d0e0f");
        assert_eq!(hex(&n.encode()), hex(&b));
    }

    #[test]
    fn small_services() {
        assert_eq!(hex(&opcode_request(0)), "00000000000000");
        assert_eq!(
            decode_opcode_response(&[0, 0, 0, 0, 0, 0, 0x80]),
            Some(true)
        );
        assert_eq!(hex(&restart_request()), "1e1b55ceac");
        assert_eq!(hex(&begin_fw_request(127, "fw.bin")), "7f66772e62696e");
        assert_eq!(decode_begin_fw_response(&[0]), Some((0, String::new())));
        assert_eq!(
            hex(&read_request(0x0102030405, "fw.bin")),
            "050403020166772e62696e"
        );
        assert_eq!(
            decode_read_request(&read_request(7, "a")),
            Some((7, "a".into()))
        );
        let data: Vec<u8> = (0..20).collect();
        assert_eq!(
            hex(&read_response(0, &data)),
            "0000000102030405060708090a0b0c0d0e0f10111213"
        );
    }

    #[test]
    fn crc_matches_reference() {
        // First frame of the multi-frame GetSet "GPS_TYPE" request carries db13.
        let p = getset_request(0, &Value::Int(17), "GPS_TYPE");
        assert_eq!(transfer_crc(sig::PARAM_GETSET, &p), 0x13db);
    }
}
