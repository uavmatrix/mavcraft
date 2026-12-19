//! Installed plugins: their files under `<app data>/plugins/<id>/`, and a
//! `state.json` with each one's on/off switch and what the pilot agreed to.
//!
//! Layout: `<id>/current/` is the running version, `<id>/previous/` the one
//! before it (for Roll back). Sideloaded plugins stay where the developer
//! keeps them and are only referenced.

use std::collections::BTreeMap;
use std::io::Cursor;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::manifest::{valid_id, Manifest};
use crate::package;
use crate::registry::Entry;
use crate::{Error, Result};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Source {
    /// Ships inside MavCraft (our own native plugins; none now, the Agent
    /// MCP moved to the registry: old installs are dropped at start).
    Builtin,
    /// Downloaded from the signed registry list.
    Registry,
    /// Loaded from a folder by a developer: "Unverified".
    Sideload,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Installed {
    pub id: String,
    pub version: String,
    pub source: Source,
    pub enabled: bool,
    /// The permissions the pilot agreed to at install (or the last update).
    #[serde(default)]
    pub acked: Vec<String>,
    /// The folder of a sideloaded plugin.
    #[serde(default)]
    pub dir: Option<PathBuf>,
    /// The version kept for Roll back.
    #[serde(default)]
    pub previous: Option<String>,
    #[serde(default)]
    pub installed_at: u64,
    /// Full-access plugins from the registry: the signed SHA-256 of each
    /// `[native] program` file, checked again before every start.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub hashes: BTreeMap<String, String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct State {
    #[serde(default)]
    pub plugins: BTreeMap<String, Installed>,
    /// "All plugins off".
    #[serde(default)]
    pub all_off: bool,
    /// Let unverified (sideloaded) display plugins run with real drones.
    #[serde(default)]
    pub allow_unverified: bool,
    /// Developer switch: let unverified (sideloaded) full-access plugins
    /// start their program at all (never while a real drone is connected).
    #[serde(default)]
    pub allow_unverified_native: bool,
}

/// The signed hashes of a full-access plugin's programs, in its version folder.
const HASHES_FILE: &str = ".hashes.json";

fn read_hashes(dir: &Path) -> BTreeMap<String, String> {
    std::fs::read(dir.join(HASHES_FILE))
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default()
}

/// Packages carry no file modes MavCraft trusts: a program it unpacked is
/// made executable for its owner (Unix).
fn mark_executable(path: &Path) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755));
    }
    #[cfg(not(unix))]
    let _ = path;
}

/// A full-access plugin's program for this computer.
#[derive(Debug, Clone, PartialEq)]
pub struct Program {
    pub path: PathBuf,
    pub args: Vec<String>,
    /// Its folder (the working folder it starts in).
    pub dir: PathBuf,
    /// The SHA-256 the registry signed (None for a sideload).
    pub sha256: Option<String>,
}

pub struct Store {
    root: PathBuf,
    pub state: State,
}

fn now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

impl Store {
    pub fn open(root: &Path) -> Store {
        let state = std::fs::read(root.join("state.json"))
            .ok()
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or_default();
        Store {
            root: root.to_path_buf(),
            state,
        }
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    pub fn save(&self) -> Result<()> {
        std::fs::create_dir_all(&self.root)?;
        let tmp = self.root.join("state.json.tmp");
        std::fs::write(
            &tmp,
            serde_json::to_vec_pretty(&self.state).map_err(std::io::Error::other)?,
        )?;
        std::fs::rename(&tmp, self.root.join("state.json"))?;
        Ok(())
    }

    pub fn get(&self, id: &str) -> Option<&Installed> {
        self.state.plugins.get(id)
    }

    /// The folder a plugin's files are served from.
    pub fn dir_of(&self, id: &str) -> Option<PathBuf> {
        let p = self.state.plugins.get(id)?;
        match p.source {
            Source::Builtin => None,
            Source::Sideload => p.dir.clone(),
            Source::Registry => Some(self.root.join(id).join("current")),
        }
    }

    /// Read an installed plugin's manifest from its folder.
    pub fn manifest_of(&self, id: &str) -> Result<Manifest> {
        let dir = self
            .dir_of(id)
            .ok_or_else(|| Error::Manifest(format!("{id} has no folder")))?;
        Manifest::parse(&std::fs::read_to_string(dir.join(package::MANIFEST))?)
    }

    /// The program a full-access plugin starts on this computer: None if it
    /// isn't one, or ships nothing for this computer. The path is checked to
    /// stay inside the plugin's folder.
    pub fn program_of(&self, id: &str, m: &Manifest) -> Option<Program> {
        let n = m.native.as_ref()?;
        let rel = m.program_for(crate::manifest::this_target()?)?;
        let dir = self.dir_of(id)?;
        let path = dir.join(rel);
        let inside = match (path.canonicalize(), dir.canonicalize()) {
            (Ok(f), Ok(d)) => f.starts_with(&d),
            _ => false,
        };
        if !inside {
            return None;
        }
        let p = self.state.plugins.get(id)?;
        let sha256 = match p.source {
            Source::Registry => Some(p.hashes.get(rel)?.clone()),
            _ => None,
        };
        Some(Program {
            path,
            args: n.args.clone(),
            dir,
            sha256,
        })
    }

    /// Whether it may run now (installed, switched on, not "All plugins off").
    pub fn runs(&self, id: &str) -> bool {
        !self.state.all_off && self.state.plugins.get(id).is_some_and(|p| p.enabled)
    }

    pub fn install_builtin(&mut self, m: &Manifest, acked: Vec<String>) -> Result<()> {
        self.state.plugins.insert(
            m.id.clone(),
            Installed {
                id: m.id.clone(),
                version: m.version.clone(),
                source: Source::Builtin,
                enabled: true,
                acked,
                dir: None,
                previous: None,
                installed_at: now(),
                hashes: BTreeMap::new(),
            },
        );
        self.save()
    }

    /// Install or update from a downloaded package that `entry` (from the
    /// signed list) describes. The package's own manifest must say the same
    /// id, version and permissions as the list.
    pub fn install_package(
        &mut self,
        data: &[u8],
        entry: &Entry,
        acked: Vec<String>,
    ) -> Result<Manifest> {
        let p = entry
            .package
            .as_ref()
            .ok_or_else(|| Error::Package("nothing to download".into()))?;
        let (max_package, max_unpacked) = package::limits(entry.manifest.kind);
        package::check_max(data, &p.sha256, p.size, max_package)?;
        if entry.manifest.kind == crate::Kind::Native && !entry.manifest.is_helper() {
            return Err(Error::Package(
                "native plugins without a program ship inside MavCraft".into(),
            ));
        }
        if entry.manifest.full_access() && p.files.is_empty() {
            return Err(Error::Package(
                "a full-access package must list the SHA-256 of each of its files".into(),
            ));
        }
        let id = &entry.manifest.id;
        if !valid_id(id) {
            return Err(Error::Manifest(format!("bad id {id}")));
        }
        let base = self.root.join(id);
        std::fs::create_dir_all(&base)?;
        let new = base.join(format!(".new-{}", now()));
        let m = package::unpack_max(Cursor::new(data), &new, max_unpacked)?;
        // The whole manifest, not just the permissions: the pilot agreed to
        // what the signed list shows, [net] domains and gadgets included.
        if m != entry.manifest {
            let _ = std::fs::remove_dir_all(&new);
            return Err(Error::Package(
                "the package doesn't match its registry entry".into(),
            ));
        }
        if !p.files.is_empty() {
            if let Err(e) = package::verify_files(&new, &p.files) {
                let _ = std::fs::remove_dir_all(&new);
                return Err(e);
            }
        }
        let mut hashes = BTreeMap::new();
        for prog in m.native.iter().flat_map(|n| n.program.values()) {
            if let Some(h) = p.files.get(prog) {
                hashes.insert(prog.clone(), h.clone());
            }
            mark_executable(&new.join(prog));
        }
        if !hashes.is_empty() {
            // Kept with the version, so a roll back knows its programs too.
            let _ = std::fs::write(
                new.join(HASHES_FILE),
                serde_json::to_vec(&hashes).unwrap_or_default(),
            );
        }
        let cur = base.join("current");
        let prev = base.join("previous");
        let old_version = self.state.plugins.get(id).map(|p| p.version.clone());
        let enabled = self.state.plugins.get(id).is_none_or(|p| p.enabled);
        if cur.exists() {
            if prev.exists() {
                std::fs::remove_dir_all(&prev)?;
            }
            std::fs::rename(&cur, &prev)?;
        }
        std::fs::rename(&new, &cur)?;
        self.state.plugins.insert(
            id.clone(),
            Installed {
                id: id.clone(),
                version: m.version.clone(),
                source: Source::Registry,
                enabled,
                acked,
                dir: None,
                previous: old_version.filter(|_| prev.exists()),
                installed_at: now(),
                hashes,
            },
        );
        self.save()?;
        Ok(m)
    }

    /// Load a plugin from a developer's folder ("Unverified").
    pub fn sideload(&mut self, dir: &Path) -> Result<Manifest> {
        let m = Manifest::parse(
            &std::fs::read_to_string(dir.join(package::MANIFEST))
                .map_err(|_| Error::Manifest(format!("no plugin.toml in {}", dir.display())))?,
        )?;
        // A full-access plugin's program can be loaded from a folder (it
        // starts only with the developer switch on and no real drone
        // connected); one built into MavCraft can't.
        if m.kind == crate::Kind::Native && !m.is_helper() {
            return Err(Error::Manifest(
                "native plugins without a program ship inside MavCraft".into(),
            ));
        }
        if let Some(p) = self.state.plugins.get(&m.id) {
            if p.source != Source::Sideload {
                return Err(Error::Manifest(format!(
                    "{} is already installed; remove it first",
                    m.id
                )));
            }
        }
        self.state.plugins.insert(
            m.id.clone(),
            Installed {
                id: m.id.clone(),
                version: m.version.clone(),
                source: Source::Sideload,
                enabled: true,
                acked: m.permissions.clone(),
                dir: Some(dir.to_path_buf()),
                previous: None,
                installed_at: now(),
                hashes: BTreeMap::new(),
            },
        );
        self.save()?;
        Ok(m)
    }

    pub fn set_enabled(&mut self, id: &str, on: bool) -> Result<()> {
        let p = self
            .state
            .plugins
            .get_mut(id)
            .ok_or_else(|| Error::Manifest(format!("{id} isn't installed")))?;
        p.enabled = on;
        self.save()
    }

    /// Go back to the version before the last update.
    pub fn rollback(&mut self, id: &str) -> Result<Manifest> {
        let base = self.root.join(id);
        let (cur, prev) = (base.join("current"), base.join("previous"));
        if !prev.exists()
            || self
                .state
                .plugins
                .get(id)
                .is_none_or(|p| p.source != Source::Registry)
        {
            return Err(Error::Package("no earlier version to go back to".into()));
        }
        let tmp = base.join(format!(".swap-{}", now()));
        std::fs::rename(&cur, &tmp)?;
        std::fs::rename(&prev, &cur)?;
        std::fs::rename(&tmp, &prev)?;
        let m = self.manifest_of(id)?;
        if let Some(p) = self.state.plugins.get_mut(id) {
            // The older version's programs: their hashes were checked when it
            // was installed, kept in its folder's `.hashes.json`.
            p.hashes = read_hashes(&cur);
            p.previous = Some(std::mem::replace(&mut p.version, m.version.clone()));
            // Going back can't add permissions the pilot didn't agree to:
            // the older version's are what it now has.
            p.acked = m.permissions.clone();
        }
        self.save()?;
        Ok(m)
    }

    pub fn remove(&mut self, id: &str) -> Result<()> {
        let Some(p) = self.state.plugins.remove(id) else {
            return Ok(());
        };
        if p.source == Source::Registry && valid_id(id) {
            let _ = std::fs::remove_dir_all(self.root.join(id));
        }
        self.save()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::registry::{PackageRef, Section};
    use std::io::Write;

    fn tmp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("mcplugin-store-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        d
    }

    fn manifest(version: &str, perms: &str) -> String {
        format!(
            "id = \"dev.example.hello\"\nname = \"Hello\"\nversion = \"{version}\"\napi = 1\nkind = \"ui\"\nauthor = \"jdoe\"\nlicense = \"MIT\"\ndescription = \"Hi.\"\nentry = \"index.html\"\npermissions = [{perms}]\n"
        )
    }

    fn pkg(version: &str, perms: &str) -> (Vec<u8>, Entry) {
        let text = manifest(version, perms);
        let mut out = Cursor::new(Vec::new());
        {
            let mut w = zip::ZipWriter::new(&mut out);
            w.start_file("plugin.toml", zip::write::SimpleFileOptions::default())
                .unwrap();
            w.write_all(text.as_bytes()).unwrap();
            w.start_file("index.html", zip::write::SimpleFileOptions::default())
                .unwrap();
            w.write_all(version.as_bytes()).unwrap();
            w.finish().unwrap();
        }
        let data = out.into_inner();
        let entry = Entry {
            section: Section::Community,
            reviewed: false,
            manifest: Manifest::parse(&text).unwrap(),
            package: Some(PackageRef {
                url: "https://example.com/x".into(),
                sha256: package::sha256_hex(&data),
                size: data.len() as u64,
                files: Default::default(),
            }),
            commit: None,
            published: None,
        };
        (data, entry)
    }

    #[test]
    fn install_update_rollback_remove() {
        let root = tmp("flow");
        let mut s = Store::open(&root);
        let (d1, e1) = pkg("1.0.0", "\"storage\"");
        s.install_package(&d1, &e1, vec!["storage".into()]).unwrap();
        assert!(s.runs("dev.example.hello"));
        s.set_enabled("dev.example.hello", false).unwrap();
        let (d2, e2) = pkg("1.1.0", "\"storage\"");
        s.install_package(&d2, &e2, vec!["storage".into()]).unwrap();
        // An update keeps the switch where the pilot left it.
        assert!(!s.runs("dev.example.hello"));
        let dir = s.dir_of("dev.example.hello").unwrap();
        assert_eq!(
            std::fs::read_to_string(dir.join("index.html")).unwrap(),
            "1.1.0"
        );
        // State survives a restart.
        let mut s = Store::open(&root);
        assert_eq!(
            s.get("dev.example.hello").unwrap().previous.as_deref(),
            Some("1.0.0")
        );
        let m = s.rollback("dev.example.hello").unwrap();
        assert_eq!(m.version, "1.0.0");
        assert_eq!(
            std::fs::read_to_string(dir.join("index.html")).unwrap(),
            "1.0.0"
        );
        s.remove("dev.example.hello").unwrap();
        assert!(!root.join("dev.example.hello").exists());
        assert!(s.get("dev.example.hello").is_none());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn package_must_match_its_entry() {
        let root = tmp("mismatch");
        let mut s = Store::open(&root);
        let (d, mut e) = pkg("1.0.0", "\"storage\"");
        e.manifest.permissions = vec![];
        assert!(s.install_package(&d, &e, vec![]).is_err());
        let (d, mut e) = pkg("1.0.0", "\"storage\"");
        e.package.as_mut().unwrap().sha256 = "0".repeat(64);
        assert!(s.install_package(&d, &e, vec![]).is_err());
        // The list showed other [net] domains than the package has.
        let (d, mut e) = pkg("1.0.0", "\"storage\"");
        e.manifest.net.domains = vec!["api.example.com".into()];
        assert!(s.install_package(&d, &e, vec!["storage".into()]).is_err());
        assert!(s.get("dev.example.hello").is_none());
        let _ = std::fs::remove_dir_all(&root);
    }

    const HELPER: &str = r#"id = "dev.example.helper"
name = "Helper"
version = "1.0.0"
api = 1
kind = "native"
author = "jdoe"
license = "MIT"
description = "Hi."
source = "https://example.com/src"
permissions = ["system.full", "notify"]

[native]
program = { "x86_64-unknown-linux-gnu" = "bin/helper", "aarch64-unknown-linux-gnu" = "bin/helper", "x86_64-apple-darwin" = "bin/helper", "aarch64-apple-darwin" = "bin/helper", "x86_64-pc-windows-msvc" = "bin/helper.exe", "aarch64-pc-windows-msvc" = "bin/helper.exe" }
args = ["--quiet"]
"#;

    fn helper_pkg() -> (Vec<u8>, Entry) {
        let dir = tmp("helper-src");
        std::fs::create_dir_all(dir.join("bin")).unwrap();
        std::fs::write(dir.join("plugin.toml"), HELPER).unwrap();
        std::fs::write(dir.join("bin/helper"), b"program").unwrap();
        std::fs::write(dir.join("bin/helper.exe"), b"MZprogram").unwrap();
        let data = package::pack(&dir).unwrap();
        let files = package::file_hashes(&dir).unwrap();
        let _ = std::fs::remove_dir_all(&dir);
        let entry = Entry {
            section: Section::Community,
            reviewed: true,
            manifest: Manifest::parse(HELPER).unwrap(),
            package: Some(PackageRef {
                url: "https://example.com/x".into(),
                sha256: package::sha256_hex(&data),
                size: data.len() as u64,
                files,
            }),
            commit: None,
            published: None,
        };
        (data, entry)
    }

    #[test]
    fn full_access_packages_list_and_match_every_file() {
        let root = tmp("helper");
        let mut s = Store::open(&root);
        let (d, e) = helper_pkg();
        let mut no_files = e.clone();
        no_files.package.as_mut().unwrap().files.clear();
        assert!(s.install_package(&d, &no_files, vec![]).is_err());
        let mut wrong = e.clone();
        wrong
            .package
            .as_mut()
            .unwrap()
            .files
            .insert("bin/helper".into(), "0".repeat(64));
        assert!(s.install_package(&d, &wrong, vec![]).is_err());
        let mut extra = e.clone();
        extra
            .package
            .as_mut()
            .unwrap()
            .files
            .remove("bin/helper.exe");
        assert!(s.install_package(&d, &extra, vec![]).is_err());
        assert!(s.get("dev.example.helper").is_none());
        s.install_package(&d, &e, vec!["system.full".into(), "notify".into()])
            .unwrap();
        let m = s.manifest_of("dev.example.helper").unwrap();
        if crate::manifest::this_target().is_some() {
            let prog = s.program_of("dev.example.helper", &m).unwrap();
            assert_eq!(prog.args, vec!["--quiet".to_string()]);
            let sha = package::file_sha256(&prog.path).unwrap();
            assert_eq!(prog.sha256.as_deref(), Some(sha.as_str()));
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let mode = std::fs::metadata(&prog.path).unwrap().permissions().mode();
                assert_eq!(mode & 0o111, 0o111);
            }
        }
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn helpers_can_be_sideloaded_but_builtin_natives_cannot() {
        let root = tmp("side-native");
        let src = tmp("side-native-src");
        std::fs::create_dir_all(src.join("bin")).unwrap();
        std::fs::write(src.join("plugin.toml"), HELPER).unwrap();
        std::fs::write(src.join("bin/helper"), b"x").unwrap();
        let mut s = Store::open(&root);
        s.sideload(&src).unwrap();
        let m = s.manifest_of("dev.example.helper").unwrap();
        if cfg!(all(
            unix,
            any(target_arch = "x86_64", target_arch = "aarch64")
        )) {
            let prog = s.program_of("dev.example.helper", &m).unwrap();
            // Unverified: nothing signed to check against.
            assert_eq!(prog.sha256, None);
        }
        let builtin = HELPER
            .replace("\"system.full\", ", "")
            .split("[native]")
            .next()
            .unwrap()
            .replace("dev.example.helper", "dev.example.builtin");
        std::fs::write(src.join("plugin.toml"), builtin).unwrap();
        assert!(s.sideload(&src).is_err());
        let _ = std::fs::remove_dir_all(&root);
        let _ = std::fs::remove_dir_all(&src);
    }

    #[test]
    fn all_off_wins_and_sideload_is_its_own_source() {
        let root = tmp("side");
        let src = tmp("side-src");
        std::fs::create_dir_all(&src).unwrap();
        std::fs::write(src.join("plugin.toml"), manifest("0.1.0", "")).unwrap();
        let mut s = Store::open(&root);
        s.sideload(&src).unwrap();
        assert_eq!(s.get("dev.example.hello").unwrap().source, Source::Sideload);
        assert_eq!(s.dir_of("dev.example.hello").unwrap(), src);
        s.state.all_off = true;
        assert!(!s.runs("dev.example.hello"));
        // Removing a sideloaded plugin never deletes the developer's folder.
        s.remove("dev.example.hello").unwrap();
        assert!(src.join("plugin.toml").exists());
        let _ = std::fs::remove_dir_all(&root);
        let _ = std::fs::remove_dir_all(&src);
    }
}
