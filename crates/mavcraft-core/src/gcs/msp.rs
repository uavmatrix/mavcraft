//! Setup of iNav and Betaflight boards over MSP (see `crate::msp::setup`).

use super::Gcs;
use crate::autopilot::Firmware;
use crate::link::LinkGuard;
use crate::msp::port::{self, Mailbox};
use crate::msp::setup::{self as su, ModeRange, ModeSetup};
use crate::msp::Variant;
use crate::Error;

/// The board a Setup operation talks to, pinned when it starts: the active
/// vehicle's board, on the link that vehicle was accepted on.
struct Board {
    sys: u8,
    variant: Variant,
    mailbox: Mailbox,
}

impl Gcs {
    fn msp_board(&self) -> Result<Board, Error> {
        let (sys, _) = self.require_vehicle()?;
        let variant = match self.firmware() {
            Firmware::Inav => Variant::Inav,
            Firmware::Betaflight => Variant::Betaflight,
            _ => return Err(Error::NotForVehicle("MSP setup".into())),
        };
        let link = self
            .inner
            .fleet
            .lock()
            .unwrap()
            .link_of(sys)
            .ok_or(Error::NoVehicle)?;
        let mailbox = self
            .msp_mailbox(link)
            .ok_or_else(|| Error::NotForVehicle("MSP setup".into()))?;
        Ok(Board {
            sys,
            variant,
            mailbox,
        })
    }

    /// The MSP bridge's mailbox of link `id`, if that is an MSP link.
    fn msp_mailbox(&self, id: u32) -> Option<Mailbox> {
        let pick = |l: &super::ActiveLink| match &l._guard {
            Some(LinkGuard::Msp(g)) if l.id == id => Some(g.mailbox.clone()),
            _ => None,
        };
        if let Some(m) = self.inner.link.lock().unwrap().as_ref().and_then(pick) {
            return Some(m);
        }
        self.inner.extra_links.lock().unwrap().iter().find_map(pick)
    }

    /// One MSP request to `b`, only while it is still the active vehicle
    /// (and the one this handle is bound to): checked under the lock a
    /// vehicle switch takes, so a request never reaches another board.
    fn msp_ask(&self, b: &Board, cmd: u16, payload: &[u8], write: bool) -> Result<Vec<u8>, Error> {
        let pending = {
            let _tx = self.inner.tx_lock.lock().unwrap();
            self.check_expect()?;
            if self.target().0 != b.sys {
                return Err(Error::WrongVehicle(b.sys));
            }
            b.mailbox
                .send(cmd, payload, write)
                .map_err(Error::Rejected)?
        };
        pending.wait().map_err(|e| {
            if e == port::ARMED {
                Error::Armed
            } else {
                Error::Rejected(e)
            }
        })
    }

    /// A request that changes the board: refused in view only and while
    /// armed (configurators change nothing in flight). The bridge checks
    /// the board's armed state again right before sending it.
    fn msp_write(&self, b: &Board, cmd: u16, payload: &[u8]) -> Result<Vec<u8>, Error> {
        if self.view_only() {
            return Err(Error::ViewOnly);
        }
        self.require_disarmed()?;
        self.msp_ask(b, cmd, payload, true)
    }

    /// The board's flight modes and every mode activation range.
    pub fn msp_modes(&self) -> Result<ModeSetup, Error> {
        let b = self.msp_board()?;
        let v = b.variant;
        let (names, ids) = match v {
            Variant::Inav => (
                su::box_names(&self.msp_ask(&b, su::cmd::BOXNAMES, &[], false)?),
                self.msp_ask(&b, su::cmd::BOXIDS, &[], false)?,
            ),
            // Betaflight pages both lists, 32 modes a page (msp_box.c
            // serializeBoxReply).
            Variant::Betaflight => {
                let (mut names, mut ids) = (Vec::new(), Vec::new());
                for page in 0..4u8 {
                    let n = su::box_names(&self.msp_ask(&b, su::cmd::BOXNAMES, &[page], false)?);
                    let i = self.msp_ask(&b, su::cmd::BOXIDS, &[page], false)?;
                    let full = i.len() == 32;
                    names.extend(n);
                    ids.extend(i);
                    if !full {
                        break;
                    }
                }
                (names, ids)
            }
        };
        let ranges = self.msp_ranges(&b)?;
        Ok(ModeSetup {
            modes: su::modes(&names, &ids),
            ranges,
        })
    }

    /// Every mode range slot; on Betaflight with its links.
    fn msp_ranges(&self, b: &Board) -> Result<Vec<ModeRange>, Error> {
        let mut ranges = su::mode_ranges(&self.msp_ask(b, su::cmd::MODE_RANGES, &[], false)?);
        if ranges.len() != su::mode_slots(b.variant) {
            return Err(Error::Rejected(format!(
                "the board sent {} mode ranges, expected {}",
                ranges.len(),
                su::mode_slots(b.variant)
            )));
        }
        if b.variant == Variant::Betaflight {
            let extra = self.msp_ask(b, su::cmd::MODE_RANGES_EXTRA, &[], false)?;
            su::apply_ranges_extra(&mut ranges, &extra);
        }
        Ok(ranges)
    }

    /// Write mode range `slot` and read it back. Not saved until
    /// [`Gcs::msp_save`].
    pub fn msp_set_mode_range(&self, slot: u8, r: ModeRange) -> Result<(), Error> {
        let b = self.msp_board()?;
        let v = b.variant;
        if slot as usize >= su::mode_slots(v) {
            return Err(Error::Rejected(format!("no mode range {slot}")));
        }
        // A linked slot (Betaflight) keeps its link through a 5-byte write,
        // so writing it would change a range MavCraft doesn't show.
        if self.msp_ranges(&b)?[slot as usize].linked.is_some() {
            return Err(Error::Rejected(
                "can't change a linked mode range here: use Betaflight Configurator".into(),
            ));
        }
        self.msp_write(&b, su::cmd::SET_MODE_RANGE, &su::set_mode_range(slot, &r))?;
        let back = self.msp_ranges(&b)?;
        let want = su::mode_ranges(&su::set_mode_range(slot, &r)[1..]);
        match (back.get(slot as usize), want.first()) {
            (Some(b), Some(w)) if b.same_range(w) => Ok(()),
            // An unused slot reads back as whatever mode it names; only the
            // steps matter there.
            (Some(b), _) if !r.used() && !b.used() => Ok(()),
            _ => Err(Error::Rejected(
                "the board didn't keep the mode range".into(),
            )),
        }
    }

    /// Save the board's settings to its flash (MSP_EEPROM_WRITE).
    pub fn msp_save(&self) -> Result<(), Error> {
        let b = self.msp_board()?;
        self.msp_write(&b, su::cmd::EEPROM_WRITE, &[]).map(|_| ())
    }
}
