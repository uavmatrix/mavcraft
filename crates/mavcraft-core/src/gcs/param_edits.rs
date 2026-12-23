//! Which parameters this MavCraft changed on each drone, when, and what they
//! were before. The vehicle only stores the value, not who set it, so this is
//! kept here, in a file, under the flight controller's serial number: many
//! drones share a system id, and one drone's changes must never show on
//! another. A vehicle without a serial (and a simulator, which shares one with
//! every other on this computer) keeps its list only while it stays connected.

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::atomic::Ordering;

use serde::{Deserialize, Serialize};

use super::logbook::now_ms;
use super::{CoreEvent, Gcs};

/// One parameter changed from here.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ParamEdit {
    /// Before the first change from here (or since something else changed it).
    pub old: f64,
    /// As last written from here. When the vehicle holds another value now,
    /// something else changed it since.
    pub value: f64,
    pub at_ms: i64,
    /// Written by a calibration, not picked by the user.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub calibration: bool,
}

type Edits = BTreeMap<String, ParamEdit>;

/// The active vehicle's changes, by the names it uses now.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ParamEditsView {
    pub sysid: u8,
    pub edits: Edits,
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct File {
    /// By flight controller serial (hex).
    #[serde(default)]
    drones: BTreeMap<String, Edits>,
}

/// Whose list a change goes on.
#[derive(Debug, Clone, PartialEq)]
struct Owner {
    /// The flight controller's serial, once it is sure.
    serial: Option<String>,
    /// This stay of the vehicle on its system id (see `FcSerial::visit`).
    visit: u64,
}

#[derive(Debug, Default)]
pub(crate) struct ParamEditsState {
    path: Option<PathBuf>,
    file: File,
    /// Changes on vehicles whose serial isn't known (yet), by visit.
    visits: BTreeMap<u64, Edits>,
    unsaved: bool,
    /// Whose list the UI was last told to read.
    told: Option<(u8, Owner)>,
}

/// Equal within what an f32 carries.
fn same(a: f64, b: f64) -> bool {
    (a - b).abs() <= 1e-6 * a.abs().max(b.abs())
}

/// Add a change to a drone's list. Going back to the value it had before the
/// first change takes it off the list again.
fn add(edits: &mut Edits, name: &str, mut e: ParamEdit) {
    if !e.old.is_finite() || !e.value.is_finite() || same(e.old, e.value) {
        return;
    }
    if let Some(before) = edits.get(name).filter(|b| same(b.value, e.old)) {
        e.old = before.old;
    }
    if same(e.old, e.value) {
        edits.remove(name);
    } else {
        edits.insert(name.to_string(), e);
    }
}

impl ParamEditsState {
    fn of(&mut self, owner: &Owner) -> &mut Edits {
        let Some(serial) = &owner.serial else {
            return self.visits.entry(owner.visit).or_default();
        };
        let kept = self.file.drones.entry(serial.clone()).or_default();
        // Written before the vehicle had said which one it is.
        if let Some(early) = self.visits.remove(&owner.visit) {
            for (name, e) in early {
                add(kept, &name, e);
                self.unsaved = true;
            }
        }
        kept
    }

    fn save(&mut self) {
        if !std::mem::take(&mut self.unsaved) {
            return;
        }
        let Some(path) = &self.path else { return };
        self.file.drones.retain(|_, e| !e.is_empty());
        let r = (|| -> std::io::Result<()> {
            if let Some(dir) = path.parent() {
                std::fs::create_dir_all(dir)?;
            }
            // A temporary file next to it, renamed over it once it is whole.
            let tmp = path.with_extension("json.tmp");
            let text = serde_json::to_vec(&self.file).map_err(std::io::Error::other)?;
            {
                use std::io::Write;
                let mut f = std::fs::File::create(&tmp)?;
                f.write_all(&text)?;
                f.sync_all()?;
            }
            std::fs::rename(&tmp, path)
        })();
        if let Err(e) = r {
            log::warn!("parameter changes not saved: {e}");
        }
    }
}

impl Gcs {
    /// Read the file with the changes of earlier sessions (once, at startup).
    /// Until then they are remembered but not saved.
    pub fn open_param_edits(&self, path: PathBuf) {
        let file = match std::fs::read(&path) {
            Ok(bytes) => match serde_json::from_slice::<File>(&bytes) {
                Ok(f) => f,
                Err(e) => {
                    let aside = path.with_extension(format!("json.bad-{}", now_ms()));
                    log::warn!("parameter changes unreadable ({e}): starting a new list");
                    if let Err(e) = std::fs::rename(&path, &aside) {
                        // Never write over what couldn't be kept aside.
                        log::warn!("parameter changes not saved from now on: {e}");
                        return;
                    }
                    File::default()
                }
            },
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => File::default(),
            Err(e) => {
                log::warn!("parameter changes not read, and not saved from now on: {e}");
                return;
            }
        };
        let mut s = self.inner.param_edits.lock().unwrap();
        s.file = file;
        s.path = Some(path);
    }

    /// Save what the last tick hasn't yet (the app is closing).
    pub fn close_param_edits(&self) {
        self.inner.param_edits.lock().unwrap().save();
    }

    /// None in a replay, and for a vehicle that isn't here.
    fn param_edits_owner(&self, sysid: u8) -> Option<Owner> {
        let f = self.inner.fleet.lock().unwrap();
        let e = f.vehicles.get(&sysid)?;
        if e.link_url.starts_with("replay:") {
            return None;
        }
        let sim = e.simulated || f.is_sim_link(&e.link_url);
        Some(Owner {
            serial: e.fc.sure_serial().filter(|_| !sim).map(str::to_string),
            visit: e.fc.visit(),
        })
    }

    /// Vehicle `sysid` stored `value` for a parameter written from here;
    /// `name` and both values as the vehicle has them.
    pub(crate) fn note_param_edit(
        &self,
        sysid: u8,
        name: &str,
        old: f64,
        value: f64,
        calibration: bool,
    ) {
        let Some(owner) = self.param_edits_owner(sysid) else {
            return;
        };
        let edit = ParamEdit {
            old,
            value,
            at_ms: now_ms(),
            calibration,
        };
        {
            let mut s = self.inner.param_edits.lock().unwrap();
            add(s.of(&owner), name, edit);
            s.unsaved |= owner.serial.is_some();
        }
        if self.inner.target_sys.load(Ordering::SeqCst) == sysid {
            self.emit(CoreEvent::ParamEdits);
        }
    }

    /// What was changed from here on the active vehicle. A name from the other
    /// ArduPilot release (the firmware was updated since) becomes the one the
    /// vehicle has now, with its values in that unit.
    pub fn param_edits(&self) -> ParamEditsView {
        let sysid = self.inner.target_sys.load(Ordering::SeqCst);
        let Some(owner) = self.param_edits_owner(sysid) else {
            return ParamEditsView {
                sysid,
                ..Default::default()
            };
        };
        let kept = self.inner.param_edits.lock().unwrap().of(&owner).clone();
        let params = self.inner.params.lock().unwrap();
        let mut edits = Edits::new();
        for (name, e) in &kept {
            match params.resolve(name) {
                Some((p, Some(a))) => {
                    if !kept.contains_key(&p.name) {
                        let e = ParamEdit {
                            old: a.to_partner.apply(e.old),
                            value: a.to_partner.apply(e.value),
                            ..*e
                        };
                        edits.insert(p.name.clone(), e);
                    }
                }
                _ => {
                    edits.insert(name.clone(), *e);
                }
            }
        }
        ParamEditsView { sysid, edits }
    }

    /// Save new changes, and tell the UI when the active vehicle turns out to
    /// be another one (its serial arrived, or it was quiet and may be swapped).
    pub(crate) fn param_edits_tick(&self) {
        let sysid = self.inner.target_sys.load(Ordering::SeqCst);
        let now = self.param_edits_owner(sysid).map(|o| (sysid, o));
        let news = {
            let mut s = self.inner.param_edits.lock().unwrap();
            if let Some((_, owner)) = &now {
                s.of(owner);
            }
            s.save();
            let news = s.told != now;
            s.told = now;
            news
        };
        if news {
            self.emit(CoreEvent::ParamEdits);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn edit(old: f64, value: f64, at_ms: i64) -> ParamEdit {
        ParamEdit {
            old,
            value,
            at_ms,
            calibration: false,
        }
    }

    #[test]
    fn keeps_the_value_from_before_the_first_change() {
        let mut e = Edits::new();
        add(&mut e, "A", edit(1.0, 2.0, 10));
        add(&mut e, "A", edit(2.0, 3.0, 20));
        assert_eq!(e["A"], edit(1.0, 3.0, 20));
        // Writing the same value again is no change.
        add(&mut e, "A", edit(3.0, 3.0, 30));
        assert_eq!(e["A"].at_ms, 20);
        // Back where it was: nothing left to show.
        add(&mut e, "A", edit(3.0, 1.0, 40));
        assert!(e.is_empty());
    }

    #[test]
    fn a_change_from_elsewhere_in_between_is_the_new_start() {
        let mut e = Edits::new();
        add(&mut e, "A", edit(1.0, 2.0, 10));
        add(&mut e, "A", edit(7.0, 8.0, 20));
        assert_eq!(e["A"], edit(7.0, 8.0, 20));
        // No number can't be saved.
        add(&mut e, "B", edit(f64::NAN, 1.0, 20));
        assert!(!e.contains_key("B"));
    }

    #[test]
    fn early_changes_join_the_drone_once_its_serial_is_known() {
        let mut s = ParamEditsState::default();
        let known = |serial: &str, visit| Owner {
            serial: Some(serial.into()),
            visit,
        };
        add(s.of(&known("aa", 1)), "A", edit(1.0, 2.0, 10));
        let unknown = Owner {
            serial: None,
            visit: 2,
        };
        add(s.of(&unknown), "A", edit(2.0, 5.0, 20));
        assert_eq!(s.of(&known("bb", 3)).len(), 0);
        assert_eq!(s.of(&known("aa", 2))["A"], edit(1.0, 5.0, 20));
        assert!(s.unsaved && s.visits.is_empty());
    }
}
