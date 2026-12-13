// Which vehicle a Setup, Parameters or Tools action is for.
//
// Two guards keep such an action on the drone the operator picked:
//
// * A bound handle (`for_vehicle`): every message sent through it must be
//   addressed to that system id while it is the active vehicle. If the active
//   vehicle changed in the meantime (another window, a map click, the drone
//   dropping off), the action is refused with `WrongVehicle` and nothing goes
//   out. The check runs again at the wire (`tx`), so no path can slip past it.
// * The active lock: while a calibration or motor test runs, the active
//   vehicle can't be switched. The UI holds it as a lease it renews; a window
//   that closes or hangs lets it lapse within `LEASE`. If the locked vehicle
//   leaves the fleet, no other vehicle is made active in its place.
use std::sync::atomic::Ordering;
use std::time::{Duration, Instant};

use mavlink::dialects::ardupilotmega::MavMessage;
use mavlink::Message;

use super::Gcs;
use crate::Error;

/// How long a lock lasts without being renewed.
pub(crate) const LEASE: Duration = Duration::from_secs(6);

#[derive(Debug, Clone)]
pub(crate) struct ActiveLock {
    pub(crate) sysid: u8,
    /// What holds it, for the refusal ("accel", "motorTest", ...).
    pub(crate) what: String,
    pub(crate) until: Instant,
}

/// A held lock, as the UI sees it.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct ActiveLockInfo {
    pub sysid: u8,
    pub what: String,
}

impl Gcs {
    /// A handle bound to vehicle `sysid` (none for `None` or 0): whatever it
    /// sends is refused unless `sysid` is the active vehicle at that moment.
    pub fn for_vehicle(&self, sysid: Option<u8>) -> Gcs {
        Gcs {
            inner: self.inner.clone(),
            expect: sysid.filter(|s| *s != 0),
        }
    }

    /// The vehicle this handle is bound to, if any.
    pub fn expected_vehicle(&self) -> Option<u8> {
        self.expect
    }

    /// Refuse when this handle is bound to a vehicle that isn't the active one.
    pub(crate) fn check_expect(&self) -> Result<(), Error> {
        let Some(e) = self.expect else { return Ok(()) };
        let t = self.inner.target_sys.load(Ordering::SeqCst);
        if t == e {
            Ok(())
        } else {
            Err(Error::WrongVehicle(e))
        }
    }

    /// The last gate before the wire: a bound handle only sends messages
    /// addressed to its vehicle (or unaddressed ones while it is active).
    pub(crate) fn expect_allows(&self, msg: &MavMessage) -> bool {
        let Some(e) = self.expect else { return true };
        match msg.target_system_id().filter(|t| *t != 0) {
            Some(t) => t == e,
            None => self.inner.target_sys.load(Ordering::SeqCst) == e,
        }
    }

    /// Keep `sysid` the active vehicle for `LEASE` (call again to renew).
    /// Refused when another vehicle is active, or another vehicle holds it.
    pub fn lock_active(&self, sysid: u8, what: &str) -> Result<(), Error> {
        if sysid == 0 {
            return Err(Error::NoVehicle);
        }
        // Under tx_lock: a switch holds it while it swaps the target, so the
        // check and the lock can't fall either side of a switch.
        let _tx = self.inner.tx_lock.lock().unwrap();
        if self.inner.target_sys.load(Ordering::SeqCst) != sysid {
            return Err(Error::WrongVehicle(sysid));
        }
        let mut l = self.inner.active_lock.lock().unwrap();
        if let Some(old) = l.as_ref().filter(|o| o.until > Instant::now()) {
            if old.sysid != sysid {
                return Err(Error::ActiveLocked(old.sysid, old.what.clone()));
            }
        }
        *l = Some(ActiveLock {
            sysid,
            what: what.to_string(),
            until: Instant::now() + LEASE,
        });
        Ok(())
    }

    /// Let the active vehicle change again (only `sysid`'s lock is released).
    pub fn unlock_active(&self, sysid: u8) {
        let mut l = self.inner.active_lock.lock().unwrap();
        if l.as_ref().is_some_and(|o| o.sysid == sysid) {
            *l = None;
        }
    }

    /// The lock held now, if any.
    pub fn active_lock(&self) -> Option<ActiveLockInfo> {
        self.live_lock().map(|l| ActiveLockInfo {
            sysid: l.sysid,
            what: l.what,
        })
    }

    pub(crate) fn live_lock(&self) -> Option<ActiveLock> {
        let mut l = self.inner.active_lock.lock().unwrap();
        if l.as_ref().is_some_and(|o| o.until <= Instant::now()) {
            *l = None;
        }
        l.clone()
    }

    /// Refuse switching to `to` while another vehicle is locked.
    pub(crate) fn check_switch(&self, to: u8) -> Result<(), Error> {
        // A lock only holds while its vehicle is the active one (a closed
        // link or a lost vehicle already ended what it guarded).
        let active = self.inner.target_sys.load(Ordering::SeqCst);
        match self.live_lock() {
            Some(l) if l.sysid != to && l.sysid == active => {
                Err(Error::ActiveLocked(l.sysid, l.what))
            }
            _ => Ok(()),
        }
    }

    /// The vehicle `sysid` left: drop its lock. True when it was locked, so
    /// no other vehicle should be made active in its place.
    pub(crate) fn drop_lock_of(&self, sysid: u8) -> bool {
        let mut l = self.inner.active_lock.lock().unwrap();
        let held = l
            .as_ref()
            .is_some_and(|o| o.sysid == sysid && o.until > Instant::now());
        if l.as_ref().is_some_and(|o| o.sysid == sysid) {
            *l = None;
        }
        held
    }
}

const WRONG: &str = "not the vehicle it was meant for";

/// The write error `tx` gives for a message to the wrong vehicle.
pub(crate) fn wrong_vehicle_write() -> mavlink::error::MessageWriteError {
    mavlink::error::MessageWriteError::Io(std::io::Error::new(
        std::io::ErrorKind::PermissionDenied,
        WRONG,
    ))
}

/// True for the error `wrong_vehicle_write` makes.
pub(crate) fn is_wrong_vehicle(e: &impl std::fmt::Display) -> bool {
    e.to_string().contains(WRONG)
}

#[cfg(test)]
mod tests {
    use super::*;
    use mavlink::dialects::ardupilotmega::{COMMAND_LONG_DATA, PARAM_SET_DATA};
    use std::sync::Arc;

    fn param_set(to: u8) -> MavMessage {
        MavMessage::PARAM_SET(PARAM_SET_DATA {
            target_system: to,
            ..Default::default()
        })
    }

    fn broadcast() -> MavMessage {
        MavMessage::COMMAND_LONG(COMMAND_LONG_DATA::default())
    }

    #[test]
    fn the_wire_gate_only_lets_the_bound_drones_messages_out() {
        let g = Gcs::new(Arc::new(|_| {}));
        g.inner.target_sys.store(3, Ordering::SeqCst);
        let b = g.for_vehicle(Some(3));
        assert!(b.expect_allows(&param_set(3)));
        assert!(!b.expect_allows(&param_set(4)));
        assert!(b.expect_allows(&broadcast()));
        assert!(b.check_expect().is_ok());
        // Another drone became active: an unaddressed message isn't for it either.
        g.inner.target_sys.store(4, Ordering::SeqCst);
        assert!(!b.expect_allows(&broadcast()));
        assert!(!b.expect_allows(&param_set(4)));
        assert!(matches!(b.check_expect(), Err(Error::WrongVehicle(3))));
        // An unbound handle is not affected.
        assert!(g.expect_allows(&param_set(4)));
        // The wire error maps back to WrongVehicle.
        assert!(matches!(
            crate::view_only::io_err(wrong_vehicle_write()),
            Error::WrongVehicle(0)
        ));
    }
}
