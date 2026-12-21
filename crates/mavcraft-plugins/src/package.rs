//! `.mcplugin` packages: a zip of the plugin folder with `plugin.toml` at
//! its root. Unpacked only after the hash check, into a fresh folder, with
//! every path checked so nothing lands outside it.

use std::io::{Read, Seek};
use std::path::{Path, PathBuf};

use sha2::{Digest, Sha256};

use crate::manifest::{safe_rel_path, Manifest};
use crate::{Error, Result};

pub const MAX_PACKAGE_BYTES: u64 = 25 << 20;
pub const MAX_UNPACKED_BYTES: u64 = 60 << 20;
/// Full-access plugins carry a program per computer (each at most
/// [`crate::manifest::MAX_PROGRAM_BYTES`]), so their packages may be larger.
pub const MAX_NATIVE_PACKAGE_BYTES: u64 = 160 << 20;
pub const MAX_NATIVE_UNPACKED_BYTES: u64 = 400 << 20;

/// The largest download and unpacked size for a plugin of this kind.
pub fn limits(kind: crate::Kind) -> (u64, u64) {
    if kind == crate::Kind::Native {
        (MAX_NATIVE_PACKAGE_BYTES, MAX_NATIVE_UNPACKED_BYTES)
    } else {
        (MAX_PACKAGE_BYTES, MAX_UNPACKED_BYTES)
    }
}
pub const MAX_FILES: usize = 1000;
pub const MANIFEST: &str = "plugin.toml";

pub fn sha256_hex(data: &[u8]) -> String {
    let d = Sha256::digest(data);
    d.iter().map(|b| format!("{b:02x}")).collect()
}

/// Check a downloaded package against the size and hash the signed list names.
pub fn check(data: &[u8], sha256: &str, size: u64) -> Result<()> {
    check_max(data, sha256, size, MAX_PACKAGE_BYTES)
}

/// [`check`] with another size limit (see [`limits`]).
pub fn check_max(data: &[u8], sha256: &str, size: u64, max: u64) -> Result<()> {
    if data.len() as u64 > max {
        return Err(Error::Package(format!("larger than {} MB", max >> 20)));
    }
    if data.len() as u64 != size {
        return Err(Error::Package(format!(
            "{} bytes, the list says {size}",
            data.len()
        )));
    }
    let got = sha256_hex(data);
    if got != sha256 {
        return Err(Error::Package(
            "its SHA-256 isn't the one the registry signed".into(),
        ));
    }
    Ok(())
}

/// The manifest inside a package, without unpacking it.
pub fn read_manifest<R: Read + Seek>(r: R) -> Result<Manifest> {
    let mut z = zip::ZipArchive::new(r).map_err(|e| Error::Package(e.to_string()))?;
    let mut f = z
        .by_name(MANIFEST)
        .map_err(|_| Error::Package("no plugin.toml at the top of the package".into()))?;
    let mut text = String::new();
    f.by_ref()
        .take(256 << 10)
        .read_to_string(&mut text)
        .map_err(|e| Error::Package(e.to_string()))?;
    Manifest::parse(&text)
}

/// Unpack into `dest` (which must not exist yet) and return the manifest.
pub fn unpack<R: Read + Seek>(r: R, dest: &Path) -> Result<Manifest> {
    unpack_max(r, dest, MAX_UNPACKED_BYTES)
}

/// [`unpack`] with another limit on the unpacked size (see [`limits`]).
pub fn unpack_max<R: Read + Seek>(r: R, dest: &Path, max: u64) -> Result<Manifest> {
    unpack_tree(r, dest, max)?;
    let res = std::fs::read_to_string(dest.join(MANIFEST))
        .map_err(|_| Error::Package("no plugin.toml at the top of the package".into()))
        .and_then(|text| Manifest::parse(&text));
    if res.is_err() {
        let _ = std::fs::remove_dir_all(dest);
    }
    res
}

/// Unpack any zip into `dest` (which must not exist) with the same checks as
/// a package (safe paths, no links, at most [`MAX_FILES`] files and `max`
/// bytes); `dest` is removed again when it fails.
pub fn unpack_tree<R: Read + Seek>(r: R, dest: &Path, max: u64) -> Result<()> {
    if dest.exists() {
        return Err(Error::Package(format!("{} already exists", dest.display())));
    }
    let mut z = zip::ZipArchive::new(r).map_err(|e| Error::Package(e.to_string()))?;
    if z.len() > MAX_FILES {
        return Err(Error::Package(format!("more than {MAX_FILES} files")));
    }
    let mut files: Vec<(usize, PathBuf)> = Vec::new();
    for i in 0..z.len() {
        let f = z.by_index(i).map_err(|e| Error::Package(e.to_string()))?;
        let full = f
            .name()
            .map_err(|e| Error::Package(e.to_string()))?
            .to_string();
        let name = full.trim_end_matches('/');
        if f.is_dir() {
            if !name.is_empty() && !safe_rel_path(name) {
                return Err(Error::Package(format!("unsafe path {name:?}")));
            }
            continue;
        }
        if f.is_symlink() {
            return Err(Error::Package(format!("{name:?} is a link")));
        }
        if !safe_rel_path(name) {
            return Err(Error::Package(format!("unsafe path {name:?}")));
        }
        files.push((i, PathBuf::from(name)));
    }
    std::fs::create_dir_all(dest)?;
    let res = (|| {
        let mut total = 0u64;
        for (i, rel) in &files {
            let mut f = z.by_index(*i).map_err(|e| Error::Package(e.to_string()))?;
            let out = dest.join(rel);
            if let Some(p) = out.parent() {
                std::fs::create_dir_all(p)?;
            }
            let mut buf = Vec::new();
            f.by_ref()
                .take(max - total + 1)
                .read_to_end(&mut buf)
                .map_err(|e| Error::Package(e.to_string()))?;
            total += buf.len() as u64;
            if total > max {
                return Err(Error::Package(format!(
                    "more than {} MB unpacked",
                    max >> 20
                )));
            }
            std::fs::write(&out, &buf)?;
        }
        Ok(())
    })();
    if res.is_err() {
        let _ = std::fs::remove_dir_all(dest);
    }
    res
}

/// Zip a plugin folder (for the registry's CI and `mavcraft-plugin pack`).
/// Files are sorted and timestamps fixed, so the same source gives the same
/// bytes and hash.
pub fn pack(dir: &Path) -> Result<Vec<u8>> {
    let text = std::fs::read_to_string(dir.join(MANIFEST))
        .map_err(|_| Error::Package(format!("no plugin.toml in {}", dir.display())))?;
    let m = Manifest::parse(&text)?;
    let programs: Vec<&str> = m
        .native
        .iter()
        .flat_map(|n| n.program.values().map(String::as_str))
        .collect();
    let mut rels = Vec::new();
    walk(dir, dir, &mut rels)?;
    rels.sort();
    let mut out = std::io::Cursor::new(Vec::new());
    {
        let mut w = zip::ZipWriter::new(&mut out);
        let opts = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Deflated)
            .last_modified_time(zip::DateTime::default())
            .unix_permissions(0o644);
        for rel in rels {
            // A full-access plugin's programs keep their executable bit.
            let opts = if programs.contains(&rel.as_str()) {
                opts.unix_permissions(0o755)
            } else {
                opts
            };
            w.start_file(rel.as_str(), opts)
                .map_err(|e| Error::Package(e.to_string()))?;
            let data = std::fs::read(dir.join(&rel))?;
            std::io::Write::write_all(&mut w, &data)?;
        }
        w.finish().map_err(|e| Error::Package(e.to_string()))?;
    }
    Ok(out.into_inner())
}

/// The SHA-256 of every file `pack` puts into the package, by its path in
/// it. The registry lists these with the package (`files` in its signed
/// entry), so the signature covers each file, and MavCraft checks them
/// after unpacking (required for full-access plugins).
pub fn file_hashes(dir: &Path) -> Result<std::collections::BTreeMap<String, String>> {
    let mut rels = Vec::new();
    walk(dir, dir, &mut rels)?;
    let mut out = std::collections::BTreeMap::new();
    for rel in rels {
        out.insert(rel.clone(), sha256_hex(&std::fs::read(dir.join(&rel))?));
    }
    Ok(out)
}

/// Check an unpacked folder against the hashes its signed entry lists:
/// every listed file is there with that hash, and there is nothing else.
pub fn verify_files(dir: &Path, files: &std::collections::BTreeMap<String, String>) -> Result<()> {
    // Every file there, not only what `pack` would take: nothing unlisted
    // may hide as a dot file or in a skipped folder.
    let mut rels = Vec::new();
    walk_files(dir, dir, &mut rels, true)?;
    let mut got = std::collections::BTreeMap::new();
    for rel in rels {
        let p = dir.join(&rel);
        let h = if std::fs::symlink_metadata(&p)?.file_type().is_symlink() {
            // A link is never a signed file.
            String::new()
        } else {
            sha256_hex(&std::fs::read(&p)?)
        };
        got.insert(rel, h);
    }
    for (rel, sha) in files {
        match got.get(rel) {
            Some(h) if h == sha => {}
            Some(_) => {
                return Err(Error::Package(format!(
                    "{rel} isn't the file the registry signed"
                )))
            }
            None => return Err(Error::Package(format!("{rel} is missing"))),
        }
    }
    if let Some(extra) = got.keys().find(|k| !files.contains_key(*k)) {
        return Err(Error::Package(format!(
            "{extra} isn't listed in the registry entry"
        )));
    }
    Ok(())
}

/// Hash one file (a full-access program before each start).
pub fn file_sha256(path: &Path) -> Result<String> {
    let mut f = std::fs::File::open(path)?;
    let mut h = Sha256::new();
    let mut buf = vec![0u8; 1 << 16];
    loop {
        let n = f.read(&mut buf)?;
        if n == 0 {
            break;
        }
        h.update(&buf[..n]);
    }
    Ok(h.finalize().iter().map(|b| format!("{b:02x}")).collect())
}

/// The files to pack: hidden ones, `node_modules`, a Rust build folder and
/// links are left out.
fn walk(root: &Path, dir: &Path, out: &mut Vec<String>) -> Result<()> {
    walk_files(root, dir, out, false)
}

/// Every file under `root` (`all`: nothing left out, a link listed as a
/// file, so it can't be in a checked folder unnoticed), else what `pack` takes.
fn walk_files(root: &Path, dir: &Path, out: &mut Vec<String>, all: bool) -> Result<()> {
    for e in std::fs::read_dir(dir)? {
        let e = e?;
        let name = e.file_name().to_string_lossy().to_string();
        if !all && (name.starts_with('.') || name == "node_modules") {
            continue;
        }
        // A driver written in Rust: its build folder isn't part of it.
        if !all && name == "target" && dir == root && root.join("Cargo.toml").is_file() {
            continue;
        }
        let ty = e.file_type()?;
        if ty.is_symlink() && !all {
            continue;
        }
        if ty.is_dir() {
            walk_files(root, &e.path(), out, all)?;
        } else {
            let rel = e
                .path()
                .strip_prefix(root)
                .unwrap()
                .components()
                .map(|c| c.as_os_str().to_string_lossy().to_string())
                .collect::<Vec<_>>()
                .join("/");
            if !safe_rel_path(&rel) {
                return Err(Error::Package(format!("unsafe file name {rel:?}")));
            }
            out.push(rel);
        }
    }
    Ok(())
}
