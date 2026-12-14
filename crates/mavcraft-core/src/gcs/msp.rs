//! Setup of iNav and Betaflight boards over MSP (see `crate::msp::setup`).

use std::time::Duration;

use super::Gcs;
use crate::autopilot::Firmware;
use crate::msp::setup::{self as su, ModeRange, ModeSetup};
use crate::msp::Variant;
use crate::Error;

const WAIT: Duration = Duration::from_secs(3);

impl Gcs {
    fn msp_variant(&self) -> Result<Variant, Error> {
        self.check_expect()?;
        match self.firmware() {
            Firmware::Inav => Ok(Variant::Inav),
            Firmware::Betaflight => Ok(Variant::Betaflight),
            _ => Err(Error::NotForVehicle("MSP setup".into())),
        }
    }

    /// One MSP request to the active vehicle's board.
    fn msp_ask(&self, cmd: u16, payload: &[u8]) -> Result<Vec<u8>, Error> {
        let (sys, _) = self.target();
        crate::msp::port::request(sys, cmd, payload, WAIT).map_err(Error::Rejected)
    }

    /// A request that changes the board: refused in view only and while
    /// armed (configurators change nothing in flight).
    fn msp_write(&self, cmd: u16, payload: &[u8]) -> Result<Vec<u8>, Error> {
        if self.view_only() {
            return Err(Error::ViewOnly);
        }
        self.require_disarmed()?;
        self.msp_ask(cmd, payload)
    }

    /// The board's flight modes and every mode activation range.
    pub fn msp_modes(&self) -> Result<ModeSetup, Error> {
        let v = self.msp_variant()?;
        let (names, ids) = match v {
            Variant::Inav => (
                su::box_names(&self.msp_ask(su::cmd::BOXNAMES, &[])?),
                self.msp_ask(su::cmd::BOXIDS, &[])?,
            ),
            // Betaflight pages both lists, 32 modes a page (msp_box.c
            // serializeBoxReply).
            Variant::Betaflight => {
                let (mut names, mut ids) = (Vec::new(), Vec::new());
                for page in 0..4u8 {
                    let n = su::box_names(&self.msp_ask(su::cmd::BOXNAMES, &[page])?);
                    let i = self.msp_ask(su::cmd::BOXIDS, &[page])?;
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
        let ranges = su::mode_ranges(&self.msp_ask(su::cmd::MODE_RANGES, &[])?);
        if ranges.len() != su::mode_slots(v) {
            return Err(Error::Rejected(format!(
                "the board sent {} mode ranges, expected {}",
                ranges.len(),
                su::mode_slots(v)
            )));
        }
        Ok(ModeSetup {
            modes: su::modes(&names, &ids),
            ranges,
        })
    }

    /// Write mode range `slot` and read it back. Not saved until
    /// [`Gcs::msp_save`].
    pub fn msp_set_mode_range(&self, slot: u8, r: ModeRange) -> Result<(), Error> {
        let v = self.msp_variant()?;
        if slot as usize >= su::mode_slots(v) {
            return Err(Error::Rejected(format!("no mode range {slot}")));
        }
        self.msp_write(su::cmd::SET_MODE_RANGE, &su::set_mode_range(slot, &r))?;
        let back = su::mode_ranges(&self.msp_ask(su::cmd::MODE_RANGES, &[])?);
        let want = su::mode_ranges(&su::set_mode_range(slot, &r)[1..]);
        match back.get(slot as usize) {
            Some(b) if Some(b) == want.first() => Ok(()),
            // An unused slot reads back as whatever mode it names; only the
            // steps matter there.
            Some(b) if !r.used() && !b.used() => Ok(()),
            _ => Err(Error::Rejected(
                "the board didn't keep the mode range".into(),
            )),
        }
    }

    /// Save the board's settings to its flash (MSP_EEPROM_WRITE).
    pub fn msp_save(&self) -> Result<(), Error> {
        self.msp_variant()?;
        self.msp_write(su::cmd::EEPROM_WRITE, &[]).map(|_| ())
    }
}
