//! Configuration requests from the rest of MavCraft to an MSP board.
//!
//! The bridge thread owns the board's port. Setup pages reach it through
//! [`request`]: each bridge registers a queue under its vehicle's system id,
//! and answers queued requests between its polling rounds, so requests and
//! telemetry never interleave on the wire.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{channel, Receiver, RecvTimeoutError, Sender};
use std::sync::{LazyLock, Mutex};
use std::time::Duration;

/// One MSP request and where its answer goes: the payload, or why not.
pub(crate) struct Request {
    pub cmd: u16,
    pub payload: Vec<u8>,
    pub reply: Sender<Result<Vec<u8>, String>>,
}

/// (bridge id, queue) per system id.
type Queues = HashMap<u8, (u64, Sender<Request>)>;
static QUEUES: LazyLock<Mutex<Queues>> = LazyLock::new(|| Mutex::new(HashMap::new()));
static NEXT_ID: AtomicU64 = AtomicU64::new(1);

/// A bridge's queue, registered under its vehicle's system id while it lives.
pub(crate) struct Inbox {
    id: u64,
    sysid: Option<u8>,
    tx: Sender<Request>,
    pub rx: Receiver<Request>,
}

impl Inbox {
    pub fn new() -> Self {
        let (tx, rx) = channel();
        Inbox {
            id: NEXT_ID.fetch_add(1, Ordering::SeqCst),
            sysid: None,
            tx,
            rx,
        }
    }

    /// Serve requests for `sysid` (again after a reconnect, which may have
    /// found another board).
    pub fn register(&mut self, sysid: u8) {
        self.unregister();
        QUEUES
            .lock()
            .unwrap()
            .insert(sysid, (self.id, self.tx.clone()));
        self.sysid = Some(sysid);
    }

    fn unregister(&mut self) {
        if let Some(s) = self.sysid.take() {
            let mut q = QUEUES.lock().unwrap();
            if q.get(&s).is_some_and(|(id, _)| *id == self.id) {
                q.remove(&s);
            }
        }
    }
}

impl Drop for Inbox {
    fn drop(&mut self) {
        self.unregister();
    }
}

/// Send one MSP request to the board of vehicle `sysid` and wait for its
/// answer. `Err` says why: no such board, it refused (an MSP error frame),
/// or no answer.
pub(crate) fn request(
    sysid: u8,
    cmd: u16,
    payload: &[u8],
    wait: Duration,
) -> Result<Vec<u8>, String> {
    let tx = QUEUES
        .lock()
        .unwrap()
        .get(&sysid)
        .map(|(_, tx)| tx.clone())
        .ok_or("no MSP board for this vehicle")?;
    let (reply, rx) = channel();
    tx.send(Request {
        cmd,
        payload: payload.to_vec(),
        reply,
    })
    .map_err(|_| "the MSP link closed")?;
    match rx.recv_timeout(wait) {
        Ok(r) => r,
        Err(RecvTimeoutError::Timeout) => Err("no answer from the board".into()),
        Err(RecvTimeoutError::Disconnected) => Err("the MSP link closed".into()),
    }
}
