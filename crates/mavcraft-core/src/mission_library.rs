//! The mission library: missions saved by name, grouped by site, as ordinary
//! QGroundControl `.plan` files in one folder (a sub-folder per site), so they
//! can be copied, backed up or opened by other ground stations as they are.
//!
//! Every path the UI hands back is checked to lie inside the library folder
//! before anything is read, moved or deleted.

use std::fs;
use std::path::{Component, Path, PathBuf};
use std::time::UNIX_EPOCH;

use serde::Serialize;

use crate::geo;
use crate::logbook::LatLon;
use crate::plan_file::{self, PlanFile};

/// Why a library change was refused.
#[derive(Debug, Clone, PartialEq, thiserror::Error)]
pub enum Error {
    /// The name is empty once unsafe characters are taken out.
    #[error("the name is empty")]
    EmptyName,
    /// Another mission already has this name in this site (its name).
    #[error("a mission named {0} is already there")]
    Exists(String),
    /// The path given is not a mission in the library.
    #[error("{0} is not in the mission library")]
    Outside(String),
    #[error("bad mission file: {0}")]
    BadFile(String),
    #[error("i/o: {0}")]
    Io(String),
}

fn io(e: std::io::Error) -> Error {
    Error::Io(e.to_string())
}

/// The file extension of library missions.
pub const EXT: &str = "plan";

/// Longest file or folder name kept, in characters.
const MAX_NAME: usize = 80;

/// One saved mission, as the library lists it.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    pub path: String,
    /// File name without `.plan`.
    pub name: String,
    /// The site folder it is in; empty for missions at the top of the library.
    pub site: String,
    pub modified_ms: i64,
    /// Mission items, home left out.
    pub items: usize,
    /// Planned home, when the file has one.
    pub home: Option<LatLon>,
    /// Home or else the first item with a position: where the mission is.
    pub at: Option<LatLon>,
    /// Path length through the items with a position, from home when known (m).
    pub length_m: f64,
    pub fence: bool,
    pub rally: usize,
    /// Why the file could not be read; the other fields are then empty.
    pub error: Option<String>,
}

/// Make a user's text safe as one file or folder name on Windows, macOS and
/// Linux: no separators or reserved characters, no leading or trailing dots
/// or spaces, not a reserved Windows device name, at most [`MAX_NAME`] long.
pub fn clean_name(raw: &str) -> Result<String, Error> {
    let mut s: String = raw
        .chars()
        .map(|c| match c {
            '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|' => '-',
            c if c.is_control() => ' ',
            c => c,
        })
        .collect();
    s = s.split_whitespace().collect::<Vec<_>>().join(" ");
    s = s.trim_matches(|c: char| c == '.' || c == ' ').to_string();
    if s.chars().count() > MAX_NAME {
        s = s
            .chars()
            .take(MAX_NAME)
            .collect::<String>()
            .trim_end()
            .to_string();
    }
    if s.is_empty() {
        return Err(Error::EmptyName);
    }
    let stem = s.split('.').next().unwrap_or("").to_ascii_uppercase();
    let reserved = matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || ((stem.starts_with("COM") || stem.starts_with("LPT"))
            && stem.len() == 4
            && stem.as_bytes()[3].is_ascii_digit());
    if reserved {
        s.push('_');
    }
    Ok(s)
}

/// `path` as a file inside `root`, or an error. The path must be relative to
/// `root` or start with it, and may not climb out with `..`.
pub fn inside(root: &Path, path: &str) -> Result<PathBuf, Error> {
    let p = Path::new(path);
    let rel = p.strip_prefix(root).unwrap_or(p);
    if rel.is_absolute()
        || rel.components().any(|c| !matches!(c, Component::Normal(_)))
        || rel.components().count() == 0
        || rel.components().count() > 2
    {
        return Err(Error::Outside(path.to_string()));
    }
    Ok(root.join(rel))
}

fn entry(path: &Path, site: &str) -> Option<Entry> {
    let name = path.file_stem()?.to_string_lossy().into_owned();
    if path.extension()?.to_ascii_lowercase() != EXT {
        return None;
    }
    let modified_ms = fs::metadata(path)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    let mut e = Entry {
        path: path.display().to_string(),
        name,
        site: site.to_string(),
        modified_ms,
        items: 0,
        home: None,
        at: None,
        length_m: 0.0,
        fence: false,
        rally: 0,
        error: None,
    };
    let read = fs::read_to_string(path)
        .map_err(|e| e.to_string())
        .and_then(|t| plan_file::from_plan_file(&t).map_err(|e| e.to_string()));
    match read {
        Ok(f) => summarise(&mut e, &f),
        Err(err) => e.error = Some(err),
    }
    Some(e)
}

fn summarise(e: &mut Entry, f: &PlanFile) {
    let pos = |i: &crate::mission::MissionItem| {
        (i.has_position() && (i.x != 0.0 || i.y != 0.0)).then_some(LatLon { lat: i.x, lon: i.y })
    };
    e.home = f.mission.first().and_then(pos);
    let rest = f.mission.get(1..).unwrap_or(&[]);
    e.items = rest.len();
    let points: Vec<LatLon> = e
        .home
        .into_iter()
        .chain(rest.iter().filter_map(pos))
        .collect();
    e.at = points.first().copied();
    e.length_m = points
        .windows(2)
        .map(|w| geo::distance(w[0].lat, w[0].lon, w[1].lat, w[1].lon))
        .sum();
    e.fence = !f.fence.polygons.is_empty() || !f.fence.circles.is_empty();
    e.rally = f.rally.len();
}

/// Every mission in the library: `.plan` files at the top and one folder down
/// (the site folders). Newest first.
pub fn list(root: &Path) -> Vec<Entry> {
    let mut out = Vec::new();
    let Ok(dir) = fs::read_dir(root) else {
        return out;
    };
    for d in dir.flatten() {
        let p = d.path();
        if p.is_dir() {
            let site = d.file_name().to_string_lossy().into_owned();
            if let Ok(inner) = fs::read_dir(&p) {
                out.extend(inner.flatten().filter_map(|f| entry(&f.path(), &site)));
            }
        } else if let Some(e) = entry(&p, "") {
            out.push(e);
        }
    }
    out.sort_by(|a, b| b.modified_ms.cmp(&a.modified_ms).then(a.name.cmp(&b.name)));
    out
}

/// The site folders, including empty ones, sorted.
pub fn sites(root: &Path) -> Vec<String> {
    let mut out: Vec<String> = fs::read_dir(root)
        .map(|d| {
            d.flatten()
                .filter(|e| e.path().is_dir())
                .map(|e| e.file_name().to_string_lossy().into_owned())
                .collect()
        })
        .unwrap_or_default();
    out.sort_by_key(|s| s.to_lowercase());
    out
}

fn target(root: &Path, site: &str, name: &str) -> Result<PathBuf, Error> {
    let dir = if site.trim().is_empty() {
        root.to_path_buf()
    } else {
        root.join(clean_name(site)?)
    };
    Ok(dir.join(format!("{}.{EXT}", clean_name(name)?)))
}

/// Write `text` as `<site>/<name>.plan`. An existing mission of that name is
/// only replaced with `overwrite`; otherwise the error says it exists. The
/// file is written beside and renamed into place, so a crash never leaves
/// half a mission.
pub fn save(
    root: &Path,
    site: &str,
    name: &str,
    text: &str,
    overwrite: bool,
) -> Result<PathBuf, Error> {
    let path = target(root, site, name)?;
    if path.exists() && !overwrite {
        return Err(Error::Exists(
            path.file_stem()
                .unwrap_or_default()
                .to_string_lossy()
                .into(),
        ));
    }
    let dir = path.parent().unwrap_or(root);
    fs::create_dir_all(dir).map_err(io)?;
    let tmp = path.with_extension("plan.tmp");
    fs::write(&tmp, text).map_err(io)?;
    fs::rename(&tmp, &path).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        io(e)
    })?;
    Ok(path)
}

/// Rename a mission or move it to another site. Refuses to replace another.
pub fn move_to(root: &Path, path: &str, site: &str, name: &str) -> Result<PathBuf, Error> {
    let from = inside(root, path)?;
    let to = target(root, site, name)?;
    if to == from {
        return Ok(to);
    }
    // Same file under another case (Windows, macOS): renaming is fine.
    let same = to.to_string_lossy().to_lowercase() == from.to_string_lossy().to_lowercase();
    if to.exists() && !same {
        return Err(Error::Exists(
            to.file_stem().unwrap_or_default().to_string_lossy().into(),
        ));
    }
    fs::create_dir_all(to.parent().unwrap_or(root)).map_err(io)?;
    fs::rename(&from, &to).map_err(io)?;
    remove_if_empty(root, &from);
    Ok(to)
}

/// Delete a mission file (never a folder), then its site folder if now empty.
pub fn delete(root: &Path, path: &str) -> Result<(), Error> {
    let p = inside(root, path)?;
    if p.extension().map(|e| e.to_ascii_lowercase()) != Some(EXT.into()) {
        return Err(Error::Outside(path.to_string()));
    }
    fs::remove_file(&p).map_err(io)?;
    remove_if_empty(root, &p);
    Ok(())
}

/// Read a library mission.
pub fn read(root: &Path, path: &str) -> Result<PlanFile, Error> {
    let p = inside(root, path)?;
    let text = fs::read_to_string(&p).map_err(io)?;
    plan_file::from_plan_file(&text).map_err(|e| Error::BadFile(e.to_string()))
}

fn remove_if_empty(root: &Path, file: &Path) {
    if let Some(dir) = file.parent() {
        if dir != root {
            // remove_dir only removes an empty folder.
            let _ = fs::remove_dir(dir);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mission::MissionItem;
    use crate::plan_file::{PlanFence, PlanVehicle};

    fn wp(seq: u16, command: u16, lat: f64, lon: f64) -> MissionItem {
        MissionItem {
            seq,
            frame: 3,
            command,
            current: false,
            autocontinue: true,
            param1: 0.0,
            param2: 0.0,
            param3: 0.0,
            param4: 0.0,
            x: lat,
            y: lon,
            z: 30.0,
        }
    }

    fn plan() -> String {
        // Home is a global-frame waypoint in slot 0, as the UI keeps it.
        let home = MissionItem {
            frame: 0,
            ..wp(0, 16, 60.0, 10.0)
        };
        let items = vec![
            home,
            wp(1, 22, 0.0, 0.0),
            wp(2, 16, 60.001, 10.0),
            wp(3, 16, 60.002, 10.0),
            wp(4, 20, 0.0, 0.0),
        ];
        plan_file::to_plan_file(&items, &PlanFence::default(), &[], PlanVehicle::default())
    }

    fn tmp() -> PathBuf {
        let d = std::env::temp_dir().join(format!(
            "mavcraft-missions-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn names_are_safe_on_every_os() {
        assert_eq!(
            clean_name("  Bridge: north/side  ").unwrap(),
            "Bridge- north-side"
        );
        assert_eq!(clean_name("..hidden..").unwrap(), "hidden");
        assert_eq!(clean_name("con").unwrap(), "con_");
        assert_eq!(clean_name("COM3.plan").unwrap(), "COM3.plan_");
        assert_eq!(clean_name("COMX").unwrap(), "COMX");
        assert!(clean_name(" ../ ").is_ok_and(|s| s == "-"));
        assert!(clean_name("   ").is_err());
        assert_eq!(clean_name(&"x".repeat(200)).unwrap().len(), MAX_NAME);
    }

    #[test]
    fn paths_outside_the_library_are_refused() {
        let root = Path::new("/data/Missions");
        assert!(inside(root, "/data/Missions/Quarry/a.plan").is_ok());
        assert!(inside(root, "a.plan").is_ok());
        assert!(inside(root, "/data/Missions/../secret.plan").is_err());
        assert!(inside(root, "/etc/passwd").is_err());
        assert!(inside(root, "Quarry/../../x.plan").is_err());
        assert!(inside(root, "a/b/c.plan").is_err());
        assert!(inside(root, "").is_err());
    }

    #[test]
    fn save_list_move_delete() {
        let root = tmp();
        let text = plan();
        let p = save(&root, "Hamar quarry", "North face", &text, false).unwrap();
        assert_eq!(p, root.join("Hamar quarry").join("North face.plan"));
        assert!(save(&root, "Hamar quarry", "North face", &text, false)
            .is_err_and(|e| e == Error::Exists("North face".into())));
        save(&root, "Hamar quarry", "North face", &text, true).unwrap();
        save(&root, "", "Test hover", &text, false).unwrap();

        let all = list(&root);
        assert_eq!(all.len(), 2);
        let e = all.iter().find(|e| e.name == "North face").unwrap();
        assert_eq!(e.site, "Hamar quarry");
        assert_eq!(e.items, 4);
        assert_eq!(
            e.home,
            Some(LatLon {
                lat: 60.0,
                lon: 10.0
            })
        );
        // Home -> 60.001 -> 60.002: two legs of ~111 m.
        assert!((e.length_m - 222.4).abs() < 1.0, "{}", e.length_m);
        assert!(e.error.is_none());
        assert_eq!(sites(&root), vec!["Hamar quarry".to_string()]);

        let read_back = read(&root, &e.path).unwrap();
        assert_eq!(read_back.mission.len(), 5);

        let moved = move_to(&root, &e.path, "", "North face v2").unwrap();
        assert_eq!(moved, root.join("North face v2.plan"));
        // The emptied site folder went with it.
        assert!(sites(&root).is_empty());
        assert_eq!(
            move_to(&root, &moved.display().to_string(), "", "Test hover"),
            Err(Error::Exists("Test hover".into()))
        );

        delete(&root, &moved.display().to_string()).unwrap();
        assert_eq!(list(&root).len(), 1);
        assert!(delete(&root, &root.join("..").join("x.plan").display().to_string()).is_err());
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn a_broken_file_is_listed_with_its_error() {
        let root = tmp();
        fs::write(root.join("broken.plan"), "{ not json").unwrap();
        fs::write(root.join("notes.txt"), "ignored").unwrap();
        let all = list(&root);
        assert_eq!(all.len(), 1);
        assert!(all[0].error.is_some());
        fs::remove_dir_all(&root).unwrap();
    }
}
