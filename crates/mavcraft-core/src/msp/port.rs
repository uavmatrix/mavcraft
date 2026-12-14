//! Configuration requests from the rest of MavCraft to an MSP board.
//!
//! The bridge thread owns the board's port. Setup pages reach it through the
//! link's [`Mailbox`] (kept in the link's guard, so a request always goes to
//! the board on the link the vehicle was accepted on), and the bridge answers
//! queued requests between its polling rounds, so requests and telemetry
//! never interleave on the wire.

use std::sync::mpsc::{channel, Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// How long a queued request may wait for the bridge. Past this it is
/// dropped unsent, so nothing the caller gave up on reaches the board.
const QUEUE_LIMIT: Duration = Duration::from_secs(3);
/// The longest the bridge spends on one request once started (three tries
/// of 300 ms, plus the status check before a write), with room to spare.
const SERVE_LIMIT: Duration = Duration::from_secs(2);

/// The bridge's answer to a write while the board is armed.
pub(crate) const ARMED: &str = "can't change settings while armed";

/// One MSP request and where its answer goes: the payload, or why not.
pub(crate) struct Request {
    pub cmd: u16,
    pub payload: Vec<u8>,
    /// Changes the board: only sent while the board says it is disarmed.
    pub write: bool,
    /// When the caller asked.
    pub issued: Instant,
    /// Not sent after this (the caller stops waiting soon after).
    pub until: Instant,
    pub reply: Sender<Result<Vec<u8>, String>>,
}

/// Where requests for one link's board go. `None` while no board is
/// connected; replaced by every (re)connect, so requests queued for an
/// earlier board fail instead of reaching the new one.
#[derive(Clone, Default)]
pub(crate) struct Mailbox(Arc<Mutex<Option<Sender<Request>>>>);

/// The bridge's end of its [`Mailbox`].
pub(crate) struct Inbox {
    mailbox: Mailbox,
    rx: Option<Receiver<Request>>,
}

impl Inbox {
    pub fn new() -> (Inbox, Mailbox) {
        let mailbox = Mailbox::default();
        (
            Inbox {
                mailbox: mailbox.clone(),
                rx: None,
            },
            mailbox,
        )
    }

    /// Take requests for the board just connected. Anything still queued
    /// for an earlier connection is dropped, which fails its caller.
    pub fn open(&mut self) {
        let (tx, rx) = channel();
        *self.mailbox.0.lock().unwrap() = Some(tx);
        self.rx = Some(rx);
    }

    fn close(&mut self) {
        *self.mailbox.0.lock().unwrap() = None;
        self.rx = None;
    }

    /// The next queued request, if any.
    pub fn next(&self) -> Option<Request> {
        self.rx.as_ref()?.try_recv().ok()
    }
}

impl Drop for Inbox {
    fn drop(&mut self) {
        self.close();
    }
}

impl Mailbox {
    /// Queue one MSP request; wait for it with [`Pending::wait`]. `Err` when
    /// no board is connected on this link.
    pub fn send(&self, cmd: u16, payload: &[u8], write: bool) -> Result<Pending, String> {
        let tx = self
            .0
            .lock()
            .unwrap()
            .clone()
            .ok_or("the MSP board isn't connected")?;
        let (reply, rx) = channel();
        tx.send(Request {
            cmd,
            payload: payload.to_vec(),
            write,
            issued: Instant::now(),
            until: Instant::now() + QUEUE_LIMIT,
            reply,
        })
        .map_err(|_| "the MSP link closed")?;
        Ok(Pending(rx))
    }
}

/// A queued request's answer.
pub(crate) struct Pending(Receiver<Result<Vec<u8>, String>>);

impl Pending {
    /// Wait for the answer: the payload, or why not (the board refused with
    /// an MSP error frame, didn't answer, or the link closed). Waits past
    /// the request's queue limit, so a request the bridge started is always
    /// heard back.
    pub fn wait(self) -> Result<Vec<u8>, String> {
        match self.0.recv_timeout(QUEUE_LIMIT + SERVE_LIMIT) {
            Ok(r) => r,
            Err(RecvTimeoutError::Timeout) => Err("no answer from the board".into()),
            Err(RecvTimeoutError::Disconnected) => Err("the MSP link closed".into()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn closed_until_opened() {
        let (mut inbox, mb) = Inbox::new();
        assert!(mb.send(1, &[], false).is_err());
        inbox.open();
        let p = mb.send(1, &[2], false).unwrap();
        let r = inbox.next().unwrap();
        assert_eq!((r.cmd, r.payload.clone()), (1, vec![2]));
        r.reply.send(Ok(vec![3])).unwrap();
        assert_eq!(p.wait(), Ok(vec![3]));
    }

    #[test]
    fn reopen_fails_queued_requests() {
        let (mut inbox, mb) = Inbox::new();
        inbox.open();
        let p = mb.send(1, &[], true).unwrap();
        inbox.open();
        assert!(inbox.next().is_none());
        assert_eq!(p.wait(), Err("the MSP link closed".into()));
    }

    #[test]
    fn drop_closes() {
        let (mut inbox, mb) = Inbox::new();
        inbox.open();
        drop(inbox);
        assert!(mb.send(1, &[], false).is_err());
    }
}
