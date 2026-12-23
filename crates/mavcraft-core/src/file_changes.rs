//! A list of changes to the files on a vehicle, looked at first and then made
//! one after another over MAVFTP. Used for changes a plugin proposes
//! (`files.propose`): [`Gcs::file_changes_check`] says what each one would do
//! so the pilot can decide, [`Gcs::file_changes_apply`] does them.
//!
//! - Never while the vehicle is armed (arming stops a transfer), and never in ArduPilot's built-in
//!   folders ("@PARAM" would write parameters).
//! - A file is sent under another name (".new") first, checked with the
//!   vehicle's CRC, and only then takes its place: a link that drops halfway
//!   leaves the old file, and never half a script the autopilot would run.
//!   The old file is kept (".old") until the new one is in place.
//! - The files a list replaces, deletes or renames must be the ones the pilot
//!   saw: their size and CRC are compared before the first change.
//! - The first change that fails ends the list; the answer says which ones
//!   were made.

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};

use serde::Serialize;

use crate::ftp::{crc32, DirEntry, Listing};
use crate::gcs::Gcs;
use crate::Error;

/// Changes in one list, at most.
pub const MAX_CHANGES: usize = 50;
/// Longest path (a MAVFTP rename carries two in one packet).
pub const MAX_PATH: usize = 115;
/// Added to a file's name while it is on its way, and to the one it replaces
/// until it is there.
const PART: &str = ".new";
const OLD: &str = ".old";
/// Files up to this size are compared by content; the vehicle would take too
/// long to work out the CRC of a larger one (a flight log).
const MAX_CRC: u64 = 2 << 20;

#[derive(Debug, Clone, PartialEq)]
pub enum FileChange {
    /// Create `path`, or replace it.
    Write {
        path: String,
        data: Vec<u8>,
    },
    Delete {
        path: String,
    },
    Mkdir {
        path: String,
    },
    Rename {
        from: String,
        to: String,
    },
}

/// What one change would do, as the vehicle's folders are now.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ChangeInfo {
    /// The size of the file it replaces or deletes; None for a new one.
    pub replaces: Option<u64>,
    /// The file on the vehicle that it replaces, deletes or renames, as it is
    /// now (size and CRC). [`Gcs::file_changes_apply`] wants it back.
    pub seen: Option<String>,
}

/// How a list went.
#[derive(Debug, Serialize)]
pub struct Applied {
    /// Changes made, from the first one on.
    pub done: usize,
    /// Why the next one wasn't.
    pub error: Option<Error>,
}

fn bad(m: impl Into<String>) -> Error {
    Error::BadFile(m.into())
}

fn too_large(path: &str, max: u64) -> Error {
    bad(format!("{path} is larger than {} KB", max >> 10))
}

/// A full path to a file or folder on the vehicle's storage.
pub fn check_path(path: &str) -> Result<(), Error> {
    if path.len() > MAX_PATH {
        return Err(bad(format!("path too long: {path}")));
    }
    let Some(rest) = path.strip_prefix('/') else {
        return Err(bad(format!("not a full path (start with /): {path}")));
    };
    let ok = |s: &str| {
        !s.is_empty()
            && s != "."
            && s != ".."
            && s.trim() == s
            && !s.chars().any(|c| c.is_control() || c == '\\')
    };
    if !rest.split('/').all(ok) {
        return Err(bad(format!("not a usable path: {path}")));
    }
    if rest.split('/').any(|s| s.starts_with('@')) {
        return Err(bad(format!(
            "built-in folders can't be changed this way: {path}"
        )));
    }
    Ok(())
}

/// Folder and name; the folder of "/a" is "/".
fn split(path: &str) -> (&str, &str) {
    match path.rsplit_once('/') {
        Some(("", name)) => ("/", name),
        Some(p) => p,
        None => ("/", path),
    }
}

impl FileChange {
    fn check(&self) -> Result<(), Error> {
        match self {
            FileChange::Write { path, .. }
            | FileChange::Delete { path }
            | FileChange::Mkdir { path } => check_path(path),
            FileChange::Rename { from, to } => {
                check_path(from)?;
                check_path(to)
            }
        }
    }
}

/// The vehicle's folders as the list changes them. Names are compared without
/// case, as on the FAT file system of an SD card.
struct Folders<'a> {
    gcs: &'a Gcs,
    seen: HashMap<String, HashMap<String, DirEntry>>,
    /// Files the list itself puts there: the vehicle doesn't have them yet.
    made: HashSet<String>,
}

impl Folders<'_> {
    fn dir(&mut self, dir: &str) -> Result<&mut HashMap<String, DirEntry>, Error> {
        let key = dir.to_lowercase();
        if !self.seen.contains_key(&key) {
            let list = match self.gcs.ftp_list(dir) {
                Ok(l) => l,
                Err(Error::Rejected(_)) => {
                    return Err(bad(format!("there is no folder {dir}")));
                }
                Err(e) => return Err(e),
            };
            let list = list
                .into_iter()
                .map(|e| (e.name.to_lowercase(), e))
                .collect();
            self.seen.insert(key.clone(), list);
        }
        Ok(self.seen.get_mut(&key).expect("just listed"))
    }

    fn find(&mut self, path: &str) -> Result<Option<DirEntry>, Error> {
        let (dir, name) = split(path);
        Ok(self.dir(dir)?.get(&name.to_lowercase()).cloned())
    }

    fn put(&mut self, path: &str, dir: bool, size: u64) -> Result<(), Error> {
        let (parent, name) = split(path);
        let e = DirEntry {
            name: name.to_string(),
            dir,
            size,
        };
        self.dir(parent)?.insert(name.to_lowercase(), e);
        if dir {
            self.seen.insert(path.to_lowercase(), HashMap::new());
        } else {
            self.made.insert(path.to_lowercase());
        }
        Ok(())
    }

    fn take(&mut self, path: &str) -> Result<(), Error> {
        let (dir, name) = split(path);
        self.dir(dir)?.remove(&name.to_lowercase());
        Ok(())
    }

    /// Size and CRC of a file on the vehicle, to tell later whether it is
    /// still the same. None for one the list makes itself.
    fn print(&self, path: &str, e: &DirEntry) -> Result<Option<String>, Error> {
        if self.made.contains(&path.to_lowercase()) {
            return Ok(None);
        }
        if e.size > MAX_CRC {
            return Ok(Some(e.size.to_string()));
        }
        let (dir, _) = split(path);
        let real = format!("{}/{}", dir.trim_end_matches('/'), e.name);
        match self.gcs.ftp_crc32(&real) {
            Ok(crc) => Ok(Some(format!("{}:{crc:08x}", e.size))),
            // Firmware that can't work one out.
            Err(Error::Rejected(_)) => Ok(Some(e.size.to_string())),
            Err(e) => Err(e),
        }
    }

    /// A name the change needs for a moment is free.
    fn free(&mut self, path: String) -> Result<(), Error> {
        match self.find(&path)? {
            Some(_) => Err(bad(format!(
                "{path} is in the way: delete or rename it first"
            ))),
            None => Ok(()),
        }
    }

    /// What `c` would do after the changes before it.
    fn look(&mut self, c: &FileChange) -> Result<ChangeInfo, Error> {
        let mut replaces = None;
        let mut seen = None;
        match c {
            FileChange::Write { path, data } => {
                match self.find(path)? {
                    Some(e) if e.dir => return Err(bad(format!("{path} is a folder"))),
                    Some(e) => {
                        replaces = Some(e.size);
                        seen = self.print(path, &e)?;
                        self.free(format!("{path}{OLD}"))?;
                    }
                    None => {}
                }
                self.free(format!("{path}{PART}"))?;
                self.put(path, false, data.len() as u64)?;
            }
            FileChange::Delete { path } => {
                match self.find(path)? {
                    Some(e) if e.dir => return Err(bad(format!("{path} is a folder"))),
                    Some(e) => {
                        replaces = Some(e.size);
                        seen = self.print(path, &e)?;
                    }
                    None => return Err(bad(format!("there is no file {path}"))),
                }
                self.take(path)?;
            }
            FileChange::Mkdir { path } => {
                if self.find(path)?.is_some() {
                    return Err(bad(format!("{path} is already there")));
                }
                self.put(path, true, 0)?;
            }
            FileChange::Rename { from, to } => {
                let e = match self.find(from)? {
                    Some(e) if e.dir => return Err(bad(format!("{from} is a folder"))),
                    Some(e) => e,
                    None => return Err(bad(format!("there is no file {from}"))),
                };
                seen = self.print(from, &e)?;
                self.take(from)?;
                if self.find(to)?.is_some() {
                    return Err(bad(format!("{to} is already there")));
                }
                self.put(to, false, e.size)?;
            }
        }
        Ok(ChangeInfo { replaces, seen })
    }
}

impl Gcs {
    /// A folder's files, while the vehicle is disarmed.
    pub fn file_list_disarmed(&self, path: &str) -> Result<Listing, Error> {
        self.require_vehicle()?;
        self.require_disarmed()?;
        let l = self.ftp_browse(path)?;
        // It may have waited for another transfer.
        self.require_disarmed()?;
        Ok(l)
    }

    /// Read a file of at most `max` bytes, while the vehicle is disarmed.
    /// A larger one is given up as soon as that shows.
    pub fn file_read_small(&self, path: &str, max: u64) -> Result<Vec<u8>, Error> {
        self.require_vehicle()?;
        self.require_disarmed()?;
        // The folder says how large it is; built-in files ("@SYS") are only
        // known by reading them.
        let (dir, name) = split(path);
        if !path.trim_start_matches('/').starts_with('@') {
            let size = self
                .ftp_list(dir)?
                .into_iter()
                .find(|e| !e.dir && e.name.eq_ignore_ascii_case(name))
                .map(|e| e.size);
            if size.is_some_and(|s| s > max) {
                return Err(too_large(path, max));
            }
        }
        let stop = AtomicBool::new(false);
        let data = self.ftp_read(
            path,
            &|done, _| {
                if done > max {
                    stop.store(true, Ordering::Relaxed);
                }
            },
            &stop,
        );
        match data {
            _ if stop.load(Ordering::Relaxed) => Err(too_large(path, max)),
            Ok(d) if d.len() as u64 > max => Err(too_large(path, max)),
            r => r,
        }
    }

    /// What each change would do, or why the list can't be made. Only reads
    /// folders; nothing on the vehicle changes.
    pub fn file_changes_check(&self, changes: &[FileChange]) -> Result<Vec<ChangeInfo>, Error> {
        if changes.is_empty() || changes.len() > MAX_CHANGES {
            return Err(bad(format!("1 to {MAX_CHANGES} changes")));
        }
        for c in changes {
            c.check()?;
        }
        self.require_vehicle()?;
        self.require_disarmed()?;
        let mut folders = Folders {
            gcs: self,
            seen: HashMap::new(),
            made: HashSet::new(),
        };
        changes.iter().map(|c| folders.look(c)).collect()
    }

    /// Make the changes in order, stopping at the first that fails.
    /// `expected` is each change's [`ChangeInfo::seen`] when the pilot
    /// looked: when the files changed since, nothing is touched. `progress`
    /// gets the file being sent and how much of it is there.
    pub fn file_changes_apply(
        &self,
        changes: &[FileChange],
        expected: &[Option<String>],
        progress: &(dyn Fn(&str, u64, u64) + Sync),
        cancel: &AtomicBool,
    ) -> Result<Applied, Error> {
        let now = self.file_changes_check(changes)?;
        if !now.iter().map(|i| &i.seen).eq(expected.iter()) {
            return Err(bad("the files on the vehicle changed since"));
        }
        for (i, (c, info)) in changes.iter().zip(&now).enumerate() {
            let r = if cancel.load(Ordering::Relaxed) {
                Err(Error::Cancelled)
            } else {
                // Armed in the meantime: stop before the next one.
                self.require_disarmed()
                    .and_then(|_| self.make_change(c, info.replaces.is_some(), progress, cancel))
            };
            if let Err(e) = r {
                return Ok(Applied {
                    done: i,
                    error: Some(e),
                });
            }
        }
        Ok(Applied {
            done: changes.len(),
            error: None,
        })
    }

    fn make_change(
        &self,
        c: &FileChange,
        replaces: bool,
        progress: &(dyn Fn(&str, u64, u64) + Sync),
        cancel: &AtomicBool,
    ) -> Result<(), Error> {
        match c {
            FileChange::Write { path, data } => {
                let part = format!("{path}{PART}");
                // Arming stops the transfer, as does the pilot.
                let stop = AtomicBool::new(false);
                let watch = |done, total| {
                    if cancel.load(Ordering::Relaxed) || self.require_disarmed().is_err() {
                        stop.store(true, Ordering::Relaxed);
                    }
                    progress(path, done, total);
                };
                let sent = self
                    .ftp_write(&part, data, &watch, &stop)
                    .and_then(|_| self.check_written(&part, data, &stop));
                // Why it stopped, and never swap files once it is armed.
                let sent = self.require_disarmed().and_then(|_| {
                    if cancel.load(Ordering::Relaxed) {
                        Err(Error::Cancelled)
                    } else {
                        sent
                    }
                });
                let r = sent.and_then(|_| {
                    if replaces {
                        self.swap(&part, path)
                    } else {
                        self.ftp_rename(&part, path)
                    }
                });
                if r.is_err() && self.require_disarmed().is_ok() {
                    // Nothing half-written stays behind (if the link still works).
                    let _ = self.ftp_remove(&part);
                }
                r
            }
            FileChange::Delete { path } => self.ftp_remove(path),
            FileChange::Mkdir { path } => self.ftp_mkdir(path),
            FileChange::Rename { from, to } => self.ftp_rename(from, to),
        }
    }

    /// Put the file at `part` in the place of `path`. The old one steps aside
    /// first and comes back when that fails, so its contents are never lost.
    fn swap(&self, part: &str, path: &str) -> Result<(), Error> {
        let old = format!("{path}{OLD}");
        self.ftp_rename(path, &old)?;
        if let Err(e) = self.ftp_rename(part, path) {
            return Err(match self.ftp_rename(&old, path) {
                Ok(()) => e,
                Err(_) => bad(format!(
                    "{path} could not be replaced; the file that was there is now {old}"
                )),
            });
        }
        self.ftp_remove(&old).map_err(|_| {
            bad(format!(
                "{path} is replaced, but the old file is still there as {old}"
            ))
        })
    }

    /// The file on the vehicle is what was sent: by its CRC, or read back
    /// where the firmware can't work one out.
    fn check_written(&self, path: &str, data: &[u8], cancel: &AtomicBool) -> Result<(), Error> {
        let same = match self.ftp_crc32(path) {
            Ok(crc) => crc == crc32(data, 0),
            Err(Error::Rejected(_)) => self.ftp_read(path, &|_, _| {}, cancel)? == data,
            Err(e) => return Err(e),
        };
        if same {
            Ok(())
        } else {
            Err(bad(format!("{path} arrived damaged")))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn paths() {
        for p in ["/APM/scripts/a.lua", "/a", "/fs/microsd/etc/x y.txt"] {
            assert!(check_path(p).is_ok(), "{p}");
        }
        for p in [
            "",
            "/",
            "a.lua",
            "/a/",
            "/a//b",
            "/../a",
            "/a/./b",
            "/@PARAM/param.pck",
            "@SYS/x",
            "/a/@ROMFS/x",
            "/a\\b",
            "/a\n",
            "/a / b",
        ] {
            assert!(check_path(p).is_err(), "{p:?}");
        }
        assert!(check_path(&format!("/{}", "a".repeat(MAX_PATH))).is_err());
        assert_eq!(split("/a"), ("/", "a"));
        assert_eq!(split("/a/b"), ("/a", "b"));
    }
}
