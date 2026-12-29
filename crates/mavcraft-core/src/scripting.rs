//! ArduPilot Lua scripting: the scripts folder over MAVFTP, restarting the
//! scripting engine, reading its STATUSTEXT errors, and the applets that
//! ArduPilot publishes in its repository (`libraries/AP_Scripting/applets`).
//!
//! Flight controllers keep scripts in `/APM/scripts` on the SD card. SITL and
//! Linux boards use `./scripts`, which MAVFTP shows as `/scripts`.

use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;
use std::time::{Duration, SystemTime};

use mavlink::dialects::ardupilotmega::MavCmd;
use serde::{Deserialize, Serialize};

use crate::ftp::DirEntry;
use crate::param_docs::Fetched;
use crate::{Error, Gcs};

/// Where scripts live, in the order they are tried.
pub const SCRIPT_DIRS: [&str; 2] = ["/APM/scripts", "/scripts"];

/// SCRIPTING_CMD_STOP_AND_RESTART for MAV_CMD_SCRIPTING.
const STOP_AND_RESTART: f32 = 3.0;

/// The scripts folder and the `.lua` files in it.
#[derive(Debug, Clone, Serialize)]
pub struct ScriptsListing {
    /// The folder the vehicle runs scripts from.
    pub dir: String,
    /// False when the folder isn't there yet (scripting never enabled, no SD card).
    pub exists: bool,
    pub scripts: Vec<DirEntry>,
    /// Other files and folders in it (modules, data files), for completeness.
    pub other: Vec<DirEntry>,
}

/// A Lua error the vehicle reported, tied to a script when the text names one.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct LuaError {
    /// The script's file name ("mount-poi.lua"), when the text names one.
    pub script: Option<String>,
    /// 1-based line, when the text has one.
    pub line: Option<u32>,
    /// The message without the "Lua: " prefix and the path.
    pub message: String,
}

/// True for text the scripting engine itself sends ("Lua: ...", "Scripting: ...").
pub fn is_engine_message(text: &str) -> bool {
    text.starts_with("Lua: ") || text.starts_with("Scripting: ") || text.starts_with("AP_Scripting")
}

/// Engine messages that are not errors.
fn is_engine_info(rest: &str) -> bool {
    const INFO: [&str; 5] = [
        "State memory usage",
        "Time: ",
        "Running ",
        "No scripts to run",
        "restarted",
    ];
    INFO.iter().any(|p| rest.starts_with(p))
}

/// Parse a scripting error such as
/// "Lua: /APM/scripts/mount-poi.lua:42: attempt to index a nil value" or
/// "Lua: ./scripts/foo.lua exceeded time limit". ArduPilot cuts STATUSTEXT at
/// 50 characters, so the message can end early.
pub fn parse_error(text: &str) -> Option<LuaError> {
    let rest = text.strip_prefix("Lua: ")?;
    if is_engine_info(rest) {
        return None;
    }
    let rest = rest.strip_prefix("Error: ").unwrap_or(rest);
    let Some(at) = rest.find(".lua") else {
        return Some(LuaError {
            script: None,
            line: None,
            message: rest.trim().to_string(),
        });
    };
    let head = &rest[..at];
    // The path starts after the last space before its first '/': folder and
    // file names can have spaces ("my script (1).lua"). A bare name
    // ("Insufficent memory loading x.lua") runs back to a space.
    let slash = head.find('/');
    let token = slash
        .map_or(head, |i| &head[..i])
        .rfind(' ')
        .map_or(0, |i| i + 1);
    let start = match slash {
        Some(_) => head.rfind('/').map_or(0, |i| i + 1),
        None => token,
    };
    let name = format!("{}.lua", &head[start..]);
    let prefix = rest[..token].trim();
    let mut tail = &rest[at + 4..];
    let mut line = None;
    if let Some(t) = tail.strip_prefix(':') {
        let digits: String = t.chars().take_while(|c| c.is_ascii_digit()).collect();
        if !digits.is_empty() {
            line = digits.parse().ok();
            tail = t[digits.len()..]
                .strip_prefix(':')
                .unwrap_or(&t[digits.len()..]);
        } else {
            tail = t;
        }
    }
    let tail = tail.trim();
    // Messages that name the script in the middle keep their own words.
    let message = if prefix.is_empty() || prefix.ends_with('.') {
        tail.to_string()
    } else if tail.is_empty() {
        prefix.to_string()
    } else {
        format!("{prefix} {tail}")
    };
    Some(LuaError {
        script: (!head[start..].is_empty()).then_some(name),
        line,
        message,
    })
}

/// Check a script file name: `.lua`, no folders, nothing MAVFTP can't carry.
pub fn check_name(name: &str) -> Result<(), Error> {
    let bad = |why: &str| Err(Error::BadFile(format!("{name}: {why}")));
    if !name.ends_with(".lua") || name.len() <= 4 {
        return bad("the name must end in .lua");
    }
    if name.contains(['/', '\\', '\0']) || name.starts_with('.') {
        return bad("no folders or hidden files");
    }
    if name.len() > 64 {
        return bad("the name is too long");
    }
    Ok(())
}

impl Gcs {
    /// Find the scripts folder and list it. A missing folder is not an error:
    /// `exists` is false and the first candidate is reported.
    pub fn scripts_list(&self) -> Result<ScriptsListing, Error> {
        let mut last = None;
        for dir in SCRIPT_DIRS {
            match self.ftp_list(dir) {
                Ok(entries) => {
                    let (mut scripts, mut other): (Vec<_>, Vec<_>) = entries
                        .into_iter()
                        .filter(|e| e.name != "." && e.name != "..")
                        .partition(|e| !e.dir && e.name.ends_with(".lua"));
                    scripts.sort_by_key(|e| e.name.to_lowercase());
                    other.sort_by_key(|e| e.name.to_lowercase());
                    return Ok(ScriptsListing {
                        dir: dir.to_string(),
                        exists: true,
                        scripts,
                        other,
                    });
                }
                Err(e @ (Error::Rejected(_) | Error::BadFile(_))) => last = Some(e),
                Err(e) => return Err(e),
            }
        }
        log::debug!("no scripts folder: {last:?}");
        Ok(ScriptsListing {
            dir: SCRIPT_DIRS[0].to_string(),
            exists: false,
            scripts: Vec::new(),
            other: Vec::new(),
        })
    }

    /// Read a script as text (invalid UTF-8 is replaced, never refused).
    pub fn script_read(&self, path: &str, cancel: &AtomicBool) -> Result<String, Error> {
        let data = self.ftp_read(path, &|_, _| {}, cancel)?;
        Ok(String::from_utf8_lossy(&data).into_owned())
    }

    /// Write a script into `dir`, creating the folder when it is missing
    /// (and its parent `/APM`). Returns the script's path.
    pub fn script_write(
        &self,
        dir: &str,
        name: &str,
        data: &[u8],
        cancel: &AtomicBool,
    ) -> Result<String, Error> {
        check_name(name)?;
        let dir = dir.trim_end_matches('/');
        let path = format!("{dir}/{name}");
        match self.ftp_write(&path, data, &|_, _| {}, cancel) {
            Ok(()) => Ok(path),
            Err(Error::Rejected(_)) => {
                // The folder may not exist yet: make it (and its parent), then retry.
                if let Some((parent, _)) = dir.rsplit_once('/') {
                    if !parent.is_empty() {
                        let _ = self.ftp_mkdir(parent);
                    }
                }
                let _ = self.ftp_mkdir(dir);
                self.ftp_write(&path, data, &|_, _| {}, cancel)?;
                Ok(path)
            }
            Err(e) => Err(e),
        }
    }

    /// Stop every script and start them again from the files on the vehicle.
    /// Uses MAV_CMD_SCRIPTING (ArduPilot 4.3 and later); older firmware gets
    /// SCR_ENABLE set to 0 and back to 1, which restarts scripting too.
    pub fn scripting_restart(&self) -> Result<(), Error> {
        match self.command_long(
            MavCmd::MAV_CMD_SCRIPTING,
            [STOP_AND_RESTART, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0],
        ) {
            Ok(()) => Ok(()),
            Err(Error::Rejected(r)) if r.contains("UNSUPPORTED") || r.contains("DENIED") => {
                if self.param("SCR_ENABLE").unwrap_or(0.0) < 0.5 {
                    return Err(Error::Rejected("scripting is off (SCR_ENABLE)".into()));
                }
                self.set_param("SCR_ENABLE", 0.0)?;
                std::thread::sleep(Duration::from_millis(1500));
                self.set_param("SCR_ENABLE", 1.0)?;
                Ok(())
            }
            Err(e) => Err(e),
        }
    }

    /// Repository refs to take applets from for the active vehicle, best
    /// first: its exact release tag ("Copter-4.6.2"), then master.
    pub fn applet_refs(&self) -> Vec<String> {
        let mut out = Vec::new();
        if self.firmware() == crate::autopilot::Firmware::ArduPilot {
            let banner = self
                .status_messages()
                .iter()
                .rev()
                .find_map(|m| release_from_banner(&m.text));
            if let Some(tag) = banner {
                out.push(tag);
            } else if let Some(want) = self.param_docs_for() {
                if let Ok(b) = self.board_info() {
                    let v = b.version.trim();
                    if v.split('.').count() == 3 && !v.starts_with("0.") {
                        out.push(format!("{}-{v}", want.vehicle));
                    }
                }
            }
        }
        out.push("master".into());
        out
    }
}

/// "Copter-4.6.2" from a banner like "ArduCopter V4.6.2 (3fc7011a)". Dev and
/// beta builds have no stable tag and give None.
pub fn release_from_banner(text: &str) -> Option<String> {
    let docs = crate::param_docs::from_banner(text)?;
    let v = text.split_whitespace().nth(1)?.strip_prefix(['V', 'v'])?;
    let parts: Vec<&str> = v.split('.').collect();
    if parts.len() != 3
        || !parts
            .iter()
            .all(|p| !p.is_empty() && p.chars().all(|c| c.is_ascii_digit()))
    {
        return None;
    }
    Some(format!("{}-{v}", docs.vehicle))
}

// ------------------------------------------------------------------ applets

/// ArduPilot's repository, for applet listings and raw files.
pub const APPLETS_API: &str =
    "https://api.github.com/repos/ArduPilot/ardupilot/contents/libraries/AP_Scripting/applets";
pub const APPLETS_RAW: &str = "https://raw.githubusercontent.com/ArduPilot/ardupilot";
const APPLETS_PATH: &str = "libraries/AP_Scripting/applets";

/// One applet: a `.lua` file and its `.md` description.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Applet {
    pub file: String,
    pub size: u64,
    /// The description's first heading, else a name made from the file name.
    pub title: String,
    /// The description's first paragraph (plain text).
    pub summary: String,
    /// Vehicles it is meant for ("Copter", "Plane", "Rover"); empty = any.
    pub vehicles: Vec<String>,
    /// The whole description (Markdown), when the repository has one.
    pub doc: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct AppletIndex {
    /// The ref the applets come from ("Copter-4.6.2", "master").
    pub git_ref: String,
    pub applets: Vec<Applet>,
    /// True when this came from the cache because GitHub could not be reached.
    #[serde(default)]
    pub stale: bool,
}

#[derive(Deserialize)]
struct ContentEntry {
    name: String,
    #[serde(rename = "type")]
    kind: String,
    #[serde(default)]
    size: u64,
}

/// Percent-encode a file name for a URL path (applet names can have spaces).
pub fn url_name(name: &str) -> String {
    let mut s = String::new();
    for b in name.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                s.push(b as char)
            }
            _ => s.push_str(&format!("%{b:02X}")),
        }
    }
    s
}

/// The raw URL of a file in the applets folder at `git_ref`.
pub fn applet_url(git_ref: &str, file: &str) -> String {
    format!(
        "{APPLETS_RAW}/{}/{APPLETS_PATH}/{}",
        url_name(git_ref),
        url_name(file)
    )
}

/// A readable name from a file name: "copter_terrain_brake.lua" -> "Copter terrain brake".
pub fn title_from_file(file: &str) -> String {
    let stem = file.strip_suffix(".lua").unwrap_or(file);
    let words: String = stem
        .chars()
        .map(|c| if c == '_' || c == '-' { ' ' } else { c })
        .collect();
    let mut out = String::new();
    for (i, c) in words
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .enumerate()
    {
        if i == 0 {
            out.extend(c.to_uppercase());
        } else {
            out.push(c);
        }
    }
    out
}

/// Which vehicles an applet is for: from its file name, else from its title
/// and summary. Empty means any vehicle (or all three named).
pub fn vehicles_for_applet(file: &str, title: &str, summary: &str) -> Vec<String> {
    let v = vehicles_for(file);
    if !v.is_empty() {
        return v;
    }
    let text = format!("{title} {summary}").to_lowercase();
    let mut v = Vec::new();
    if text.contains("copter") {
        v.push("Copter".to_string());
    }
    if ["plane", "tailsitter", "tiltrotor"]
        .iter()
        .any(|w| text.contains(w))
    {
        v.push("Plane".to_string());
    }
    if text.contains("rover") || text.contains("boat") {
        v.push("Rover".to_string());
    }
    if v.len() == 3 {
        v.clear();
    }
    v
}

/// Which vehicles an applet is for, from its file name.
pub fn vehicles_for(file: &str) -> Vec<String> {
    let f = file.to_lowercase();
    let mut v = Vec::new();
    let has = |w: &str| f.contains(w);
    if has("copter") || has("heli") || has("vtol") || has("quad") {
        v.push("Copter".to_string());
    }
    if has("plane") || has("vtol") || has("quadplane") || has("aerobatic") {
        v.push("Plane".to_string());
    }
    if has("rover") {
        v.push("Rover".to_string());
    }
    v.dedup();
    v
}

/// The title (first `#` heading) and summary (first paragraph) of an applet's Markdown.
pub fn md_title_summary(md: &str) -> (Option<String>, String) {
    let mut title = None;
    let mut para: Vec<&str> = Vec::new();
    let mut in_code = false;
    for line in md.lines() {
        let t = line.trim();
        if t.starts_with("```") {
            in_code = !in_code;
            if !para.is_empty() {
                break;
            }
            continue;
        }
        if in_code {
            continue;
        }
        if let Some(h) = t.strip_prefix('#') {
            if title.is_none() && para.is_empty() {
                title =
                    Some(h.trim_start_matches('#').trim().to_string()).filter(|s| !s.is_empty());
                continue;
            }
            if !para.is_empty() {
                break;
            }
            continue;
        }
        if t.is_empty() {
            if !para.is_empty() {
                break;
            }
            continue;
        }
        if t.starts_with("![") || t.starts_with("<") {
            continue;
        }
        para.push(t);
    }
    let text = para.join(" ");
    (title, strip_md(&text))
}

/// Markdown inline syntax removed: links keep their text, `code`, *em* and **strong** lose their marks.
fn strip_md(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let b: Vec<char> = s.chars().collect();
    let mut i = 0;
    while i < b.len() {
        match b[i] {
            '[' => {
                if let Some(close) = b[i..].iter().position(|&c| c == ']') {
                    let close = i + close;
                    if b.get(close + 1) == Some(&'(') {
                        if let Some(end) = b[close..].iter().position(|&c| c == ')') {
                            out.extend(&b[i + 1..close]);
                            i = close + end + 1;
                            continue;
                        }
                    }
                }
                out.push('[');
            }
            '`' | '*' => {}
            c => out.push(c),
        }
        i += 1;
    }
    out
}

/// Build the index for `git_ref` from the repository listing (GitHub's
/// contents API JSON) and a fetcher for the `.md` files.
pub fn build_index(
    git_ref: &str,
    listing: &[u8],
    fetch: &(dyn Fn(&str) -> Fetched + Sync),
) -> Result<AppletIndex, Error> {
    let entries: Vec<ContentEntry> =
        serde_json::from_slice(listing).map_err(|e| Error::BadFile(format!("applet list: {e}")))?;
    let names: std::collections::HashSet<&str> = entries.iter().map(|e| e.name.as_str()).collect();
    let luas: Vec<&ContentEntry> = entries
        .iter()
        .filter(|e| e.kind == "file" && e.name.ends_with(".lua"))
        .collect();
    // Descriptions in parallel: about fifty small files.
    let docs: Vec<Option<String>> = std::thread::scope(|s| {
        let chunks: Vec<_> = luas.chunks(luas.len().div_ceil(8).max(1)).collect();
        let handles: Vec<_> = chunks
            .into_iter()
            .map(|chunk| {
                let names = &names;
                s.spawn(move || {
                    chunk
                        .iter()
                        .map(|e| {
                            let md = format!("{}.md", e.name.trim_end_matches(".lua"));
                            if !names.contains(md.as_str()) {
                                return None;
                            }
                            match fetch(&applet_url(git_ref, &md)) {
                                Fetched::Ok(b) => Some(String::from_utf8_lossy(&b).into_owned()),
                                _ => None,
                            }
                        })
                        .collect::<Vec<_>>()
                })
            })
            .collect();
        handles
            .into_iter()
            .flat_map(|h| h.join().unwrap_or_default())
            .collect()
    });
    let mut applets: Vec<Applet> = luas
        .iter()
        .zip(docs)
        .map(|(e, doc)| {
            let (title, summary) = doc
                .as_deref()
                .map(md_title_summary)
                .unwrap_or((None, String::new()));
            let title = title.unwrap_or_else(|| title_from_file(&e.name));
            Applet {
                vehicles: vehicles_for_applet(&e.name, &title, &summary),
                file: e.name.clone(),
                size: e.size,
                title,
                summary,
                doc,
            }
        })
        .collect();
    applets.sort_by_key(|a| a.title.to_lowercase());
    Ok(AppletIndex {
        git_ref: git_ref.to_string(),
        applets,
        stale: false,
    })
}

/// Fetch a URL with ArduPilot-friendly limits (GitHub wants a User-Agent).
pub fn fetch_url(url: &str) -> Fetched {
    let agent: ureq::Agent = ureq::Agent::config_builder()
        .timeout_connect(Some(Duration::from_secs(5)))
        .timeout_global(Some(Duration::from_secs(20)))
        .http_status_as_error(false)
        .user_agent("mavcraft-gcs")
        .build()
        .into();
    let Ok(mut resp) = agent
        .get(url)
        .header("Accept", "application/vnd.github+json")
        .call()
    else {
        return Fetched::Failed;
    };
    match resp.status().as_u16() {
        200 => match resp
            .body_mut()
            .with_config()
            .limit(4 * 1024 * 1024)
            .read_to_vec()
        {
            Ok(b) => Fetched::Ok(b),
            Err(_) => Fetched::Failed,
        },
        404 | 422 => Fetched::Missing,
        _ => Fetched::Failed,
    }
}

fn cache_file(dir: &Path, git_ref: &str) -> PathBuf {
    let safe: String = git_ref
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '.' {
                c
            } else {
                '_'
            }
        })
        .collect();
    dir.join(format!("applets-{safe}.json"))
}

fn read_cached(dir: &Path, git_ref: &str) -> Option<(AppletIndex, bool)> {
    let p = cache_file(dir, git_ref);
    let idx: AppletIndex = serde_json::from_slice(&std::fs::read(&p).ok()?).ok()?;
    let fresh = std::fs::metadata(&p)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| SystemTime::now().duration_since(t).ok())
        .is_some_and(|age| age < crate::param_docs::FRESH_FOR);
    Some((idx, fresh))
}

fn write_cached(dir: &Path, idx: &AppletIndex) {
    if std::fs::create_dir_all(dir).is_ok() {
        if let Ok(json) = serde_json::to_vec(idx) {
            let p = cache_file(dir, &idx.git_ref);
            let tmp = p.with_extension("tmp");
            if std::fs::write(&tmp, json).is_ok() {
                let _ = std::fs::rename(&tmp, p);
            }
        }
    }
}

/// The applets for the first of `refs` the repository has: a fresh cached
/// copy, else a download (then cached), else a stale cached copy.
pub fn load_applets(
    cache_dir: &Path,
    refs: &[String],
    fetch: &(dyn Fn(&str) -> Fetched + Sync),
) -> Result<AppletIndex, Error> {
    let mut offline = false;
    for r in refs {
        if let Some((idx, true)) = read_cached(cache_dir, r) {
            return Ok(idx);
        }
        match fetch(&format!("{APPLETS_API}?ref={}", url_name(r))) {
            Fetched::Ok(listing) => {
                let idx = build_index(r, &listing, fetch)?;
                write_cached(cache_dir, &idx);
                return Ok(idx);
            }
            Fetched::Missing => continue,
            Fetched::Failed => {
                offline = true;
                if let Some((mut idx, _)) = read_cached(cache_dir, r) {
                    idx.stale = true;
                    return Ok(idx);
                }
            }
        }
    }
    Err(if offline {
        Error::Io("could not reach GitHub".into())
    } else {
        Error::BadFile("no applets for this release".into())
    })
}

/// Download one applet's script.
pub fn fetch_applet(
    git_ref: &str,
    file: &str,
    fetch: &(dyn Fn(&str) -> Fetched + Sync),
) -> Result<Vec<u8>, Error> {
    match fetch(&applet_url(git_ref, file)) {
        Fetched::Ok(b) => Ok(b),
        Fetched::Missing => Err(Error::BadFile(format!("{file} is not in {git_ref}"))),
        Fetched::Failed => Err(Error::Io("could not reach GitHub".into())),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_runtime_errors() {
        let e = parse_error("Lua: /APM/scripts/mount-poi.lua:42: attempt to index a nil").unwrap();
        assert_eq!(e.script.as_deref(), Some("mount-poi.lua"));
        assert_eq!(e.line, Some(42));
        assert_eq!(e.message, "attempt to index a nil");
        let e = parse_error("Lua: ./scripts/bad.lua:3: syntax error near 'end'").unwrap();
        assert_eq!(e.script.as_deref(), Some("bad.lua"));
        assert_eq!(e.line, Some(3));
    }

    #[test]
    fn parses_errors_that_name_the_script_inside() {
        let e = parse_error("Lua: /APM/scripts/slow.lua exceeded time limit").unwrap();
        assert_eq!(e.script.as_deref(), Some("slow.lua"));
        assert_eq!(e.line, None);
        assert_eq!(e.message, "exceeded time limit");
        let e = parse_error("Lua: Insufficent memory loading big.lua").unwrap();
        assert_eq!(e.script.as_deref(), Some("big.lua"));
        assert_eq!(e.message, "Insufficent memory loading");
        let e = parse_error("Lua: Error: /APM/scripts/x.lua:7: boom").unwrap();
        assert_eq!((e.script.as_deref(), e.line), (Some("x.lua"), Some(7)));
    }

    #[test]
    fn keeps_the_spaces_of_a_file_or_folder_name() {
        let e = parse_error("Lua: Error: ./scripts/bad script.lua:1: unexpected symbol near '='")
            .unwrap();
        assert_eq!(e.script.as_deref(), Some("bad script.lua"));
        assert_eq!(e.line, Some(1));
        assert_eq!(e.message, "unexpected symbol near '='");
        let e = parse_error("Lua: /APM/scripts/my scripts/terrain brake (1).lua:12: boom").unwrap();
        assert_eq!(e.script.as_deref(), Some("terrain brake (1).lua"));
        assert_eq!((e.line, e.message.as_str()), (Some(12), "boom"));
        let e = parse_error("Lua: ./scripts/my slow.lua exceeded time limit").unwrap();
        assert_eq!(e.script.as_deref(), Some("my slow.lua"));
        assert_eq!(e.message, "exceeded time limit");
        let e = parse_error("Lua: Insufficent memory loading ./scripts/my big.lua").unwrap();
        assert_eq!(e.script.as_deref(), Some("my big.lua"));
        assert_eq!(e.message, "Insufficent memory loading");
    }

    #[test]
    fn engine_info_is_not_an_error() {
        assert_eq!(parse_error("Lua: State memory usage: 4824"), None);
        assert_eq!(parse_error("Lua: Running ./scripts/a.lua"), None);
        assert_eq!(parse_error("Terrain brake: loaded"), None);
        let e = parse_error("Lua: Unable to allocate a heap").unwrap();
        assert_eq!(e.script, None);
        assert!(is_engine_message("Scripting: restarted"));
    }

    #[test]
    fn checks_names() {
        assert!(check_name("hello.lua").is_ok());
        assert!(check_name("Hexsoon LEDs.lua").is_ok());
        assert!(check_name("hello.txt").is_err());
        assert!(check_name("../x.lua").is_err());
        assert!(check_name(".lua").is_err());
    }

    #[test]
    fn release_tags_from_banners() {
        assert_eq!(
            release_from_banner("ArduCopter V4.6.2 (3fc7011a)").as_deref(),
            Some("Copter-4.6.2")
        );
        assert_eq!(
            release_from_banner("ArduPlane V4.5.7 (abc)").as_deref(),
            Some("Plane-4.5.7")
        );
        assert_eq!(release_from_banner("ArduCopter V4.7.0-dev (abc)"), None);
        assert_eq!(release_from_banner("PreArm: x"), None);
    }

    #[test]
    fn names_and_vehicles() {
        assert_eq!(
            title_from_file("copter_terrain_brake.lua"),
            "Copter terrain brake"
        );
        assert_eq!(vehicles_for("VTOL-quicktune.lua"), vec!["Copter", "Plane"]);
        assert_eq!(vehicles_for("rover-quicktune.lua"), vec!["Rover"]);
        assert!(vehicles_for("BattEstimate.lua").is_empty());
        assert_eq!(
            vehicles_for_applet("ffms.lua", "Motor shutdown for tailsitters", ""),
            vec!["Plane"]
        );
        assert!(vehicles_for_applet("crash.lua", "Crash", "Copter, Rover and Plane").is_empty());
        assert_eq!(url_name("Hexsoon LEDs.lua"), "Hexsoon%20LEDs.lua");
    }

    #[test]
    fn md_title_and_summary() {
        let md = "# Terrain Brake\n\nThis script switches to [BRAKE](https://x) when\n`close` to terrain.\n\n## Parameters\n";
        let (t, s) = md_title_summary(md);
        assert_eq!(t.as_deref(), Some("Terrain Brake"));
        assert_eq!(s, "This script switches to BRAKE when close to terrain.");
    }

    #[test]
    fn index_from_listing_with_cache_and_fallback() {
        let listing = br#"[
            {"name":"a_copter.lua","type":"file","size":10},
            {"name":"a_copter.md","type":"file","size":5},
            {"name":"zz.lua","type":"file","size":3},
            {"name":"README.md","type":"file","size":3},
            {"name":"sub","type":"dir","size":0}
        ]"#;
        let calls = std::sync::Mutex::new(Vec::<String>::new());
        let fetch = |url: &str| {
            calls.lock().unwrap().push(url.to_string());
            if url.contains("contents") && url.contains("ref=Copter-9.9.9") {
                Fetched::Missing
            } else if url.contains("contents") {
                Fetched::Ok(listing.to_vec())
            } else if url.ends_with("a_copter.md") {
                Fetched::Ok(b"# A\n\nDoes a thing.".to_vec())
            } else {
                Fetched::Failed
            }
        };
        let dir = std::env::temp_dir().join(format!("mavcraft-applets-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let refs = vec!["Copter-9.9.9".to_string(), "master".to_string()];
        let idx = load_applets(&dir, &refs, &fetch).unwrap();
        assert_eq!(idx.git_ref, "master");
        assert_eq!(idx.applets.len(), 2);
        assert_eq!(idx.applets[0].title, "A");
        assert_eq!(idx.applets[0].summary, "Does a thing.");
        assert_eq!(idx.applets[0].vehicles, vec!["Copter"]);
        assert_eq!(idx.applets[1].title, "Zz");
        assert!(idx.applets[1].doc.is_none());
        // Second load comes from the cache: no more listing calls for master.
        let n = calls.lock().unwrap().len();
        let again = load_applets(&dir, &refs, &fetch).unwrap();
        assert_eq!(again, idx);
        assert_eq!(
            calls.lock().unwrap().len(),
            n + 1,
            "only the missing tag is asked again"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }
}
