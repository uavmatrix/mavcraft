//! The audit trail: every agent request, refusal, command, contract event
//! and abort, one JSON object per line, so any agent flight can be explained
//! afterwards. Rotated at 10 MB (one older file kept).

use std::fs::{File, OpenOptions};
use std::io::Write;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

const MAX_BYTES: u64 = 10 * 1024 * 1024;

pub struct Audit {
    path: PathBuf,
    /// Shared by every [`Audit::tagged`] copy, so they write one file
    /// through one handle.
    file: Arc<Mutex<Option<File>>>,
    /// Fields added to every record (e.g. which plugin asked).
    tag: serde_json::Map<String, serde_json::Value>,
}

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

impl Audit {
    pub fn new(path: PathBuf) -> Audit {
        Audit {
            path,
            file: Arc::new(Mutex::new(None)),
            tag: serde_json::Map::new(),
        }
    }

    /// The same trail, with `key: value` added to every record this copy
    /// writes (a plugin's agent tags its lines with the plugin id).
    pub fn tagged(&self, key: &str, value: impl Into<serde_json::Value>) -> Audit {
        let mut tag = self.tag.clone();
        tag.insert(key.into(), value.into());
        Audit {
            path: self.path.clone(),
            file: self.file.clone(),
            tag,
        }
    }

    pub fn path(&self) -> &std::path::Path {
        &self.path
    }

    /// Append one record: `{"t": <unix ms>, "kind": <kind>, ...fields}`.
    /// Failures are logged, never raised: the audit must not stop a flight.
    pub fn record(&self, kind: &str, fields: serde_json::Value) {
        let mut obj = serde_json::Map::new();
        obj.insert("t".into(), now_ms().into());
        obj.insert("kind".into(), kind.into());
        if let serde_json::Value::Object(m) = fields {
            obj.extend(m);
        }
        // The tag last: a record can't pass itself off as another's.
        obj.extend(self.tag.clone());
        let mut line = serde_json::Value::Object(obj).to_string();
        line.push('\n');
        let mut f = self.file.lock().unwrap();
        if f.is_none() {
            if let Some(dir) = self.path.parent() {
                let _ = std::fs::create_dir_all(dir);
            }
            if std::fs::metadata(&self.path).is_ok_and(|m| m.len() > MAX_BYTES) {
                let _ = std::fs::rename(&self.path, self.path.with_extension("1.jsonl"));
            }
            match OpenOptions::new()
                .create(true)
                .append(true)
                .open(&self.path)
            {
                Ok(file) => *f = Some(file),
                Err(e) => {
                    log::warn!("agent audit {}: {e}", self.path.display());
                    return;
                }
            }
        }
        if let Some(file) = f.as_mut() {
            if let Err(e) = file.write_all(line.as_bytes()) {
                log::warn!("agent audit write: {e}");
                *f = None;
            } else if file.metadata().is_ok_and(|m| m.len() > MAX_BYTES) {
                *f = None;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn writes_one_json_object_per_line() {
        let dir = std::env::temp_dir().join(format!("mavcraft-audit-{}", std::process::id()));
        let path = dir.join("agent-audit.jsonl");
        let a = Audit::new(path.clone());
        a.record("request", serde_json::json!({"tool": "plan_run"}));
        a.record("refusal", serde_json::json!({"code": "agent_off"}));
        let text = std::fs::read_to_string(&path).unwrap();
        let lines: Vec<serde_json::Value> = text
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect();
        assert_eq!(lines.len(), 2);
        assert_eq!(lines[0]["kind"], "request");
        assert_eq!(lines[1]["code"], "agent_off");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn tagged_copies_share_the_file_and_add_their_tag() {
        let dir = std::env::temp_dir().join(format!("mavcraft-audit-tag-{}", std::process::id()));
        let path = dir.join("plugin-audit.jsonl");
        let a = Audit::new(path.clone());
        let p = a.tagged("plugin", "com.example.orbit");
        a.record("plain", serde_json::json!({}));
        p.record("plan", serde_json::json!({"ok": true}));
        let text = std::fs::read_to_string(&path).unwrap();
        let lines: Vec<serde_json::Value> = text
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect();
        assert_eq!(lines.len(), 2);
        assert!(lines[0].get("plugin").is_none());
        assert_eq!(lines[1]["plugin"], "com.example.orbit");
        assert_eq!(lines[1]["kind"], "plan");
        let _ = std::fs::remove_dir_all(dir);
    }
}
