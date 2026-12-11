//! ArduPilot's MAVLink log backend (LOG_BACKEND_TYPE bit 1): after the ground
//! station sends REMOTE_LOG_BLOCK_STATUS with seqno START, the vehicle streams
//! its DataFlash log as REMOTE_LOG_DATA_BLOCK, 200 bytes each, and resends
//! blocks the ground station NACKs. STOP ends it.
//!
//! The simulator streams a fixed log whose byte at offset n is `n % 251`, so
//! tests can check every byte, and drops block 3 the first time it is sent so
//! the ground station has to ask for it again.

use mavlink::dialects::ardupilotmega::*;
use mavlink::{MavHeader, MavlinkVersion, MessageData};

pub const BLOCK: usize = 200;
const START: u32 = 2_147_483_646;
const STOP: u32 = 2_147_483_645;
/// Blocks in the simulated log.
pub const BLOCKS: u32 = 60;
/// Blocks sent per simulator tick.
const PER_TICK: u32 = 8;

#[derive(Default)]
pub struct RemoteLog {
    pub sending: bool,
    next: u32,
    dropped: bool,
    resend: Vec<u32>,
    /// Blocks the ground station acknowledged.
    pub acked: u32,
}

impl RemoteLog {
    /// A REMOTE_LOG_BLOCK_STATUS from the ground station.
    pub fn status(&mut self, d: &REMOTE_LOG_BLOCK_STATUS_DATA) {
        let ack = d.status == MavRemoteLogDataBlockStatuses::MAV_REMOTE_LOG_DATA_BLOCK_ACK;
        match d.seqno {
            START if ack && !self.sending => {
                *self = Self {
                    sending: true,
                    ..Default::default()
                };
            }
            STOP if ack => self.sending = false,
            n if n < BLOCKS && self.sending => {
                if ack {
                    self.acked += 1;
                } else if !self.resend.contains(&n) {
                    self.resend.push(n);
                }
            }
            _ => {}
        }
    }

    /// The blocks to send this tick.
    pub fn tick(&mut self) -> Vec<Block> {
        if !self.sending {
            return Vec::new();
        }
        let mut out: Vec<Block> = self.resend.drain(..).map(block).collect();
        for _ in 0..PER_TICK {
            if self.next >= BLOCKS {
                break;
            }
            let n = self.next;
            self.next += 1;
            if n == 3 && !self.dropped {
                self.dropped = true;
                continue;
            }
            out.push(block(n));
        }
        out
    }
}

fn block(seqno: u32) -> Block {
    let mut data = [0u8; BLOCK];
    for (i, b) in data.iter_mut().enumerate() {
        *b = ((seqno as usize * BLOCK + i) % 251) as u8;
    }
    Block { seqno, data }
}

/// REMOTE_LOG_DATA_BLOCK with any sequence number. The generated message
/// types its seqno as the START/STOP enum, so it can't carry a real block
/// number; this writes the same bytes.
pub struct Block {
    pub seqno: u32,
    pub data: [u8; BLOCK],
}

impl MessageData for Block {
    type Message = MavMessage;
    const ID: u32 = REMOTE_LOG_DATA_BLOCK_DATA::ID;
    const NAME: &'static str = "REMOTE_LOG_DATA_BLOCK";
    const EXTRA_CRC: u8 = REMOTE_LOG_DATA_BLOCK_DATA::EXTRA_CRC;
    const ENCODED_LEN: usize = REMOTE_LOG_DATA_BLOCK_DATA::ENCODED_LEN;

    fn ser(&self, _version: MavlinkVersion, payload: &mut [u8]) -> usize {
        payload[..4].copy_from_slice(&self.seqno.to_le_bytes());
        payload[4] = 255; // target system: the ground station
        payload[5] = 190; // target component
        payload[6..6 + BLOCK].copy_from_slice(&self.data);
        Self::ENCODED_LEN
    }

    fn deser(
        _version: MavlinkVersion,
        _payload: &[u8],
    ) -> Result<Self, mavlink::error::ParserError> {
        Err(mavlink::error::ParserError::UnknownMessage { id: Self::ID })
    }
}

/// The block as a raw MAVLink 2 frame from `header`.
pub fn frame(header: MavHeader, b: &Block) -> mavlink::MAVLinkMessageRaw {
    let mut raw = mavlink::MAVLinkV2MessageRaw::new();
    raw.serialize_message_data(header, b);
    mavlink::MAVLinkMessageRaw::V2(raw)
}
