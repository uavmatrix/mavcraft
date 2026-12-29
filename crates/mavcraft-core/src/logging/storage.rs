//! The space logs take on this computer: marking logs to keep, deleting
//! several with a way back, and the size limit on recorded logs.
//!
//! Kept logs are listed by file name in `.kept-logs.json` in their folder, so
//! the mark follows the folder. Deleted logs wait in `.deleted-logs/<batch>`
//! next to where they were until [`purge`] removes them for good.

use std::collections::BTreeSet;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::Serialize;

use super::oplog::ops_path;
use super::LogKind;

const KEPT: &str = ".kept-logs.json";
const DELETED: &str = ".deleted-logs";

/// One change of a kept list at a time.
static KEPT_LOCK: Mutex<()> = Mutex::new(());

/// The operator log and CSV that belong to a `.tlog`, where they exist.
fn side_files(log: &Path) -> Vec<PathBuf> {
    if LogKind::of(log) != Some(LogKind::Tlog) {
        return Vec::new();
    }
    [ops_path(log), log.with_extension("csv")]
        .into_iter()
        .filter(|p| p.is_file())
        .collect()
}

/// Bytes of the files that go with a log (its operator log and CSV).
pub fn side_bytes(log: &Path) -> u64 {
    side_files(log)
        .iter()
        .filter_map(|p| std::fs::metadata(p).ok())
        .map(|m| m.len())
        .sum()
}

/// Remove a log and its side files for good.
pub(super) fn remove(log: &Path) -> io::Result<()> {
    let side = side_files(log);
    std::fs::remove_file(log)?;
    for p in side {
        let _ = std::fs::remove_file(p);
    }
    Ok(())
}

// ------------------------------------------------------------------- keeping

/// File names of the logs in `dir` marked to keep. An error means the list is
/// there but can't be read: then nothing may be deleted automatically.
pub fn kept(dir: &Path) -> io::Result<BTreeSet<String>> {
    match std::fs::read(dir.join(KEPT)) {
        Ok(b) => serde_json::from_slice(&b).map_err(io::Error::from),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(BTreeSet::new()),
        Err(e) => Err(e),
    }
}

fn file_name(p: &Path) -> Option<String> {
    Some(p.file_name()?.to_string_lossy().into_owned())
}

/// Mark logs to keep, or take the mark off. Names of logs that are gone leave
/// the list.
pub fn set_kept(logs: &[PathBuf], keep: bool) -> io::Result<()> {
    let _one = KEPT_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let dirs: BTreeSet<&Path> = logs.iter().filter_map(|p| p.parent()).collect();
    for dir in dirs {
        let mut names = kept(dir)?;
        for n in logs
            .iter()
            .filter(|p| p.parent() == Some(dir))
            .filter_map(|p| file_name(p))
        {
            if keep {
                names.insert(n);
            } else {
                names.remove(&n);
            }
        }
        names.retain(|n| dir.join(n).is_file());
        // Written aside first: a full disk must not empty the list.
        let tmp = dir.join(format!("{KEPT}.tmp"));
        std::fs::write(&tmp, serde_json::to_vec_pretty(&names)?)?;
        std::fs::rename(&tmp, dir.join(KEPT))?;
    }
    Ok(())
}

// ------------------------------------------------------------------ deleting

/// Why a log was left where it is.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase", tag = "reason", content = "detail")]
pub enum NotDeleted {
    /// It is being recorded right now.
    Recording,
    /// It is marked to keep.
    Kept,
    /// The file couldn't be moved (open in another program, read-only…).
    Failed(String),
}

#[derive(Debug, Clone, Serialize)]
pub struct LeftLog {
    pub path: String,
    #[serde(flatten)]
    pub why: NotDeleted,
}

/// Logs taken out of their folders, until undone or purged.
#[derive(Debug, Clone, Default, Serialize)]
pub struct DeletedLogs {
    pub batch: String,
    /// The logs that went.
    pub deleted: usize,
    /// Space they and their side files take.
    pub bytes: u64,
    pub left: Vec<LeftLog>,
    /// The folders they came from.
    #[serde(skip)]
    pub dirs: Vec<PathBuf>,
}

/// Take `logs` out of their folders, with their side files. They stay on disk
/// under `batch` until [`purge`], so [`restore`] can bring them back.
/// `recording` (the log being written) and kept logs are left.
pub fn delete(logs: &[PathBuf], recording: Option<&Path>, batch: &str) -> DeletedLogs {
    let canon = |p: &Path| std::fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
    let recording = recording.map(canon);
    let mut out = DeletedLogs {
        batch: batch.to_string(),
        ..DeletedLogs::default()
    };
    for log in logs {
        let (Some(dir), Some(name)) = (log.parent(), file_name(log)) else {
            continue;
        };
        let why = if recording.is_some() && recording == Some(canon(log)) {
            Some(NotDeleted::Recording)
        } else {
            match kept(dir) {
                Ok(k) if k.contains(&name) => Some(NotDeleted::Kept),
                Ok(_) => None,
                Err(e) => Some(NotDeleted::Failed(e.to_string())),
            }
        };
        let moved = match why {
            Some(w) => Err(w),
            None => set_aside(log, &dir.join(DELETED).join(batch))
                .map_err(|e| NotDeleted::Failed(e.to_string())),
        };
        match moved {
            Ok(bytes) => {
                out.deleted += 1;
                out.bytes += bytes;
                if !out.dirs.iter().any(|d| d == dir) {
                    out.dirs.push(dir.to_path_buf());
                }
            }
            Err(why) => out.left.push(LeftLog {
                path: log.display().to_string(),
                why,
            }),
        }
    }
    out
}

/// Move a log and its side files into `to`. Returns their size.
fn set_aside(log: &Path, to: &Path) -> io::Result<u64> {
    std::fs::create_dir_all(to)?;
    let into = |p: &Path| to.join(p.file_name().unwrap_or_default());
    let side = side_files(log);
    let mut bytes = std::fs::metadata(log)?.len();
    std::fs::rename(log, into(log))?;
    for p in side {
        let len = std::fs::metadata(&p).map(|m| m.len()).unwrap_or(0);
        if std::fs::rename(&p, into(&p)).is_ok() {
            bytes += len;
        }
    }
    Ok(bytes)
}

/// Put the logs of a deleted batch back, under a free name where theirs has
/// been taken since. Returns how many logs came back.
pub fn restore(batch: &DeletedLogs) -> io::Result<usize> {
    let mut n = 0;
    let mut failed = None;
    for dir in &batch.dirs {
        let from = dir.join(DELETED).join(&batch.batch);
        if let Err(e) = put_back(&from, dir, &mut n) {
            failed = Some(e);
            // Out of reach of `purge_leftovers`: the user asked for these back.
            let _ = std::fs::rename(
                &from,
                dir.join(DELETED).join(format!("undo-{}", batch.batch)),
            );
        }
        // Only when empty.
        let _ = std::fs::remove_dir(&from);
        let _ = std::fs::remove_dir(dir.join(DELETED));
    }
    failed.map_or(Ok(n), Err)
}

/// Move everything in `from` to `dir`, as much as will go, and add the logs
/// among it to `n`. The error is the last file's that stayed.
fn put_back(from: &Path, dir: &Path, n: &mut usize) -> io::Result<()> {
    let mut failed = None;
    for e in std::fs::read_dir(from)? {
        let p = e?.path();
        let Some(name) = file_name(&p) else { continue };
        let back = free_name(dir, &name);
        match std::fs::rename(&p, &back) {
            Ok(()) => *n += usize::from(LogKind::of(&back).is_some()),
            Err(e) => failed = Some(e),
        }
    }
    failed.map_or(Ok(()), Err)
}

/// `name` in `dir`, or `name` with `2-`, `3-`… in front when it is taken.
fn free_name(dir: &Path, name: &str) -> PathBuf {
    let mut p = dir.join(name);
    let mut n = 2;
    while p.exists() {
        p = dir.join(format!("{n}-{name}"));
        n += 1;
    }
    p
}

/// Remove a deleted batch from the disk for good.
pub fn purge(batch: &DeletedLogs) {
    for dir in &batch.dirs {
        let _ = std::fs::remove_dir_all(dir.join(DELETED).join(&batch.batch));
        let _ = std::fs::remove_dir(dir.join(DELETED));
    }
}

/// Remove batches deleted in an earlier run, when the app closed before their
/// time was up: those older than `started_us`, when this run began (a batch is
/// named by the time it was deleted, in µs).
pub fn purge_leftovers(dir: &Path, started_us: u64) {
    let Ok(rd) = std::fs::read_dir(dir.join(DELETED)) else {
        return;
    };
    for e in rd.filter_map(Result::ok) {
        let t = e.file_name().to_str().and_then(|n| n.parse::<u64>().ok());
        if t.is_some_and(|t| t < started_us) {
            let _ = std::fs::remove_dir_all(e.path());
        }
    }
    let _ = std::fs::remove_dir(dir.join(DELETED));
}

// ---------------------------------------------------------------- size limit

/// The recorded logs a size limit counts in `dir`: their total bytes with
/// side files, and the ones that may go, oldest first, as (bytes, path). Kept
/// logs and logs downloaded from a vehicle don't count and stay; so do
/// `current` (being written) and the newest finished log. `gone` are logs
/// already on their way out, which no longer count.
pub(super) fn size_candidates(
    dir: &Path,
    current: Option<&Path>,
    gone: &[PathBuf],
) -> (u64, Vec<(u64, PathBuf)>) {
    let (Ok(rd), Ok(kept)) = (std::fs::read_dir(dir), kept(dir)) else {
        return (0, Vec::new());
    };
    let mut logs: Vec<(std::time::SystemTime, u64, PathBuf)> = rd
        .filter_map(Result::ok)
        .map(|e| e.path())
        .filter(|p| LogKind::of(p) == Some(LogKind::Tlog))
        .filter(|p| file_name(p).is_some_and(|n| !kept.contains(&n)))
        .filter(|p| !gone.contains(p))
        .filter_map(|p| {
            let m = std::fs::metadata(&p).ok()?;
            Some((m.modified().ok()?, m.len() + side_bytes(&p), p))
        })
        .collect();
    logs.sort();
    let total = logs.iter().map(|l| l.1).sum();
    logs.retain(|l| Some(l.2.as_path()) != current);
    logs.pop();
    (
        total,
        logs.into_iter().map(|(_, len, p)| (len, p)).collect(),
    )
}

/// Delete the oldest `.tlog`s in `dir` until the recorded logs take at most
/// `max_bytes`, with their side files. Kept logs and logs downloaded from a
/// vehicle don't count and stay; so do `current` (being written) and the
/// newest finished log. Returns how many logs went.
pub fn prune_size(dir: &Path, max_bytes: u64, current: Option<&Path>) -> usize {
    let (mut total, logs) = size_candidates(dir, current, &[]);
    let mut n = 0;
    for (len, p) in logs {
        if total <= max_bytes {
            break;
        }
        if remove(&p).is_ok() {
            total -= len;
            n += 1;
        }
    }
    n
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{Duration, SystemTime};

    fn tmp(name: &str) -> PathBuf {
        let d =
            std::env::temp_dir().join(format!("mavcraft-storage-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    /// A file of `len` bytes last written `age` hours ago.
    fn file(dir: &Path, name: &str, len: usize, age: u64) -> PathBuf {
        let p = dir.join(name);
        std::fs::write(&p, vec![b'x'; len]).unwrap();
        let f = std::fs::File::options().write(true).open(&p).unwrap();
        f.set_modified(SystemTime::now() - Duration::from_secs(age * 3600))
            .unwrap();
        p
    }

    fn names(dir: &Path) -> Vec<String> {
        let mut v: Vec<String> = std::fs::read_dir(dir)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        v.sort();
        v
    }

    #[test]
    fn several_logs_go_with_their_side_files_and_come_back() {
        let dir = tmp("undo");
        let a = file(&dir, "a.tlog", 10, 3);
        file(&dir, "a.ops.jsonl", 2, 3);
        file(&dir, "a.csv", 5, 3);
        let b = file(&dir, "b.bin", 20, 2);
        file(&dir, "b.csv", 7, 2); // not made from the .bin by us
        let live = file(&dir, "live.tlog", 30, 0);
        let k = file(&dir, "keep.tlog", 40, 9);
        set_kept(std::slice::from_ref(&k), true).unwrap();

        let gone = dir.join("gone.tlog");
        let r = delete(
            &[a.clone(), b, live.clone(), k.clone(), gone],
            Some(&live),
            "17",
        );
        assert_eq!((r.deleted, r.bytes), (2, 37));
        let left: Vec<_> = r
            .left
            .iter()
            .map(|l| {
                (
                    l.path.rsplit(['/', '\\']).next().unwrap(),
                    matches!(l.why, NotDeleted::Failed(_)),
                    &l.why,
                )
            })
            .map(|(n, failed, w)| (n, failed, *w == NotDeleted::Recording))
            .collect();
        assert_eq!(
            left,
            vec![
                ("live.tlog", false, true),
                ("keep.tlog", false, false),
                ("gone.tlog", true, false),
            ]
        );
        assert_eq!(
            names(&dir),
            [
                ".deleted-logs",
                ".kept-logs.json",
                "b.csv",
                "keep.tlog",
                "live.tlog"
            ]
        );

        // A new log took a name meanwhile: it isn't written over.
        std::fs::write(&a, b"new").unwrap();
        assert_eq!(restore(&r).unwrap(), 2);
        assert_eq!(std::fs::read(&a).unwrap(), b"new");
        assert_eq!(std::fs::read(dir.join("2-a.tlog")).unwrap(), b"xxxxxxxxxx");
        assert!(dir.join("b.bin").exists() && dir.join("a.ops.jsonl").exists());
        assert!(!dir.join(DELETED).exists());

        // Without an undo they go for good.
        let r = delete(&[a], None, "18");
        purge(&r);
        assert!(!dir.join(DELETED).exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn leftovers_of_an_earlier_run_go_but_not_what_can_still_be_undone() {
        let dir = tmp("left");
        let a = file(&dir, "a.tlog", 1, 1);
        let b = file(&dir, "b.tlog", 1, 1);
        let old = delete(&[a], None, "1");
        let now = delete(std::slice::from_ref(&b), None, "2");
        std::fs::create_dir_all(dir.join(DELETED).join("mine")).unwrap();
        purge_leftovers(&dir, 2);
        assert!(restore(&old).is_err());
        assert_eq!(restore(&now).unwrap(), 1);
        assert!(b.exists());
        assert!(dir.join(DELETED).join("mine").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn undo_brings_back_what_it_can_when_one_folder_fails() {
        let (one, two) = (tmp("fail1"), tmp("fail2"));
        let a = file(&one, "a.tlog", 1, 1);
        let b = file(&two, "b.bin", 1, 1);
        let r = delete(&[a, b.clone()], None, "5");
        std::fs::remove_dir_all(one.join(DELETED)).unwrap();
        assert!(restore(&r).is_err());
        assert!(b.exists() && !two.join(DELETED).exists());
        let _ = std::fs::remove_dir_all(&one);
        let _ = std::fs::remove_dir_all(&two);
    }

    #[test]
    fn the_size_limit_deletes_the_oldest_recorded_logs_only() {
        let dir = tmp("size");
        file(&dir, "crash.tlog", 100, 90);
        file(&dir, "old.tlog", 100, 80);
        file(&dir, "old.csv", 200, 80);
        file(&dir, "mid.tlog", 100, 70);
        file(&dir, "vehicle.bin", 5000, 99);
        let newest = file(&dir, "new.tlog", 100, 1);
        let live = file(&dir, "live.tlog", 100, 0);
        set_kept(&[dir.join("crash.tlog")], true).unwrap();
        // old (300 with its CSV), mid, new and live: 600.
        assert_eq!(prune_size(&dir, 600, Some(&live)), 0);
        assert_eq!(prune_size(&dir, 599, Some(&live)), 1);
        assert!(!dir.join("old.tlog").exists() && !dir.join("old.csv").exists());
        // Far under what is left: the newest and the live one still stay.
        assert_eq!(prune_size(&dir, 1, Some(&live)), 1);
        assert!(newest.exists() && live.exists());
        assert!(dir.join("crash.tlog").exists() && dir.join("vehicle.bin").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn an_unreadable_kept_list_stops_automatic_deletes() {
        let dir = tmp("badlist");
        let a = file(&dir, "a.tlog", 10, 5000);
        file(&dir, "b.tlog", 10, 1);
        std::fs::write(dir.join(KEPT), b"{oops").unwrap();
        assert_eq!(prune_size(&dir, 1, None), 0);
        assert_eq!(super::super::live::prune_old(&dir, 1, None), 0);
        assert!(set_kept(std::slice::from_ref(&a), true).is_err());
        assert_eq!(delete(&[a], None, "1").deleted, 0);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_kept_mark_can_be_taken_off() {
        let dir = tmp("mark");
        let a = file(&dir, "a.tlog", 10, 5000);
        set_kept(std::slice::from_ref(&a), true).unwrap();
        assert_eq!(super::super::live::prune_old(&dir, 1, None), 0);
        set_kept(std::slice::from_ref(&a), false).unwrap();
        assert!(kept(&dir).unwrap().is_empty());
        assert_eq!(super::super::live::prune_old(&dir, 1, None), 1);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
