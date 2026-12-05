//! RTK corrections the ground station sends (`GPS_RTCM_DATA`), put back
//! together the way ArduPilot does, so tests can check what arrived.

use std::time::Instant;

const CHUNK: usize = 180;
/// Blocks kept for tests to look at.
const KEEP: usize = 2000;

/// What arrived.
#[derive(Default)]
pub struct Corrections {
    /// Whole blocks (RTCM frames), oldest first; the last 2000.
    pub blocks: Vec<Vec<u8>>,
    /// `GPS_RTCM_DATA` messages received.
    pub messages: u64,
    /// Bytes in whole blocks.
    pub bytes: u64,
    pub last: Option<Instant>,
    parts: [Option<Vec<u8>>; 4],
    seq: Option<u8>,
    total_frags: Option<u8>,
}

impl Corrections {
    pub fn push(&mut self, flags: u8, data: &[u8]) {
        self.messages += 1;
        if flags & 1 == 0 {
            self.done(data.to_vec());
            return;
        }
        let idx = ((flags >> 1) & 3) as usize;
        let seq = flags >> 3;
        if self.seq != Some(seq) || self.parts[idx].is_some() {
            self.parts = Default::default();
            self.total_frags = None;
        }
        self.seq = Some(seq);
        self.parts[idx] = Some(data.to_vec());
        if data.len() < CHUNK {
            self.total_frags = Some(idx as u8 + 1);
        } else if self.parts.iter().all(|p| p.is_some()) {
            self.total_frags = Some(4);
        }
        if let Some(n) = self.total_frags {
            let n = n as usize;
            if self.parts[..n].iter().all(|p| p.is_some()) {
                let block = self.parts[..n]
                    .iter_mut()
                    .flat_map(|p| p.take().unwrap())
                    .collect();
                self.parts = Default::default();
                self.total_frags = None;
                self.seq = None;
                self.done(block);
            }
        }
    }

    fn done(&mut self, block: Vec<u8>) {
        self.bytes += block.len() as u64;
        self.last = Some(Instant::now());
        if self.blocks.len() >= KEEP {
            self.blocks.remove(0);
        }
        self.blocks.push(block);
    }
}
