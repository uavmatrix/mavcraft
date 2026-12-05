//! The operator log: what the operator did and what the vehicle did in
//! response, as one JSON object per line next to the `.tlog`
//! (`<name>.ops.jsonl`). Bookmarks live here too.

use std::fs::{File, OpenOptions};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::Error;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum OpKind {
    /// A link was opened or closed.
    Link { url: String, open: bool },
    /// A command we sent and how the vehicle answered ("accepted", "denied", "timeout"...).
    /// Unset (NaN) parameters are `null`.
    Command {
        command: String,
        params: Vec<Option<f32>>,
        result: String,
    },
    /// The flight mode changed (by us, the RC transmitter or a failsafe).
    Mode { from: String, to: String },
    /// The vehicle armed or disarmed.
    Armed { armed: bool },
    /// A parameter write.
    Param {
        name: String,
        old: Option<f64>,
        new: f64,
        ok: bool,
    },
    /// A mission upload, download or clear.
    Mission { op: String, count: usize, ok: bool },
    /// A point the operator marked (B key).
    Bookmark { label: String },
    /// The preflight checklist: completed, or armed with items not passed.
    /// `failed` names the items that were not passed (empty when complete).
    Checklist {
        profile: String,
        passed: usize,
        total: usize,
        #[serde(default)]
        failed: Vec<String>,
        #[serde(default)]
        complete: bool,
    },
    /// Joystick control started or stopped; `reason` says why it stopped
    /// ("user", "device_lost", "link_lost", "button", ...).
    Joystick { on: bool, reason: String },
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct OpEntry {
    /// Microseconds since the Unix epoch, same clock as the `.tlog`.
    pub t_us: u64,
    #[serde(flatten)]
    pub kind: OpKind,
}

/// `flight.tlog` → `flight.ops.jsonl`.
pub fn ops_path(tlog: &Path) -> PathBuf {
    tlog.with_extension("ops.jsonl")
}

pub struct OpWriter {
    f: File,
}

impl OpWriter {
    /// Append to the file, creating it if needed.
    pub fn open(path: &Path) -> Result<Self, Error> {
        let f = OpenOptions::new()
            .create(true)
            .append(true)
            .open(path)
            .map_err(|e| Error::Io(format!("{}: {e}", path.display())))?;
        Ok(Self { f })
    }

    /// Entries are rare and precious: write each one through.
    pub fn write(&mut self, e: &OpEntry) -> std::io::Result<()> {
        let mut line = serde_json::to_vec(e).map_err(std::io::Error::other)?;
        line.push(b'\n');
        self.f.write_all(&line)
    }
}

/// Read an operator log. Missing file: empty. Bad lines are skipped.
pub fn read(path: &Path) -> Vec<OpEntry> {
    let Ok(f) = File::open(path) else {
        return Vec::new();
    };
    let mut out: Vec<OpEntry> = BufReader::new(f)
        .lines()
        .map_while(Result::ok)
        .filter_map(|l| serde_json::from_str(&l).ok())
        .collect();
    out.sort_by_key(|e| e.t_us);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roundtrip() {
        let dir = std::env::temp_dir().join(format!("mavcraft-ops-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let p = ops_path(&dir.join("f.tlog"));
        assert!(p.to_string_lossy().ends_with("f.ops.jsonl"));
        let a = OpEntry {
            t_us: 2,
            kind: OpKind::Mode {
                from: "STABILIZE".into(),
                to: "GUIDED".into(),
            },
        };
        let b = OpEntry {
            t_us: 1,
            kind: OpKind::Bookmark { label: "x".into() },
        };
        {
            let mut w = OpWriter::open(&p).unwrap();
            w.write(&a).unwrap();
            w.write(&b).unwrap();
        }
        std::fs::OpenOptions::new()
            .append(true)
            .open(&p)
            .unwrap()
            .write_all(b"not json\n")
            .unwrap();
        assert_eq!(read(&p), vec![b, a]);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn checklist_json() {
        let e = OpEntry {
            t_us: 5,
            kind: OpKind::Checklist {
                profile: "copter".into(),
                passed: 12,
                total: 14,
                failed: vec!["GPS fix".into(), "Props secure".into()],
                complete: false,
            },
        };
        let j = serde_json::to_string(&e).unwrap();
        assert!(j.contains(r#""kind":"checklist""#));
        assert_eq!(serde_json::from_str::<OpEntry>(&j).unwrap(), e);
    }
}
