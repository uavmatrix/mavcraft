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
pub const MAX_FILES: usize = 1000;
pub const MANIFEST: &str = "plugin.toml";

pub fn sha256_hex(data: &[u8]) -> String {
    let d = Sha256::digest(data);
    d.iter().map(|b| format!("{b:02x}")).collect()
}

/// Check a downloaded package against the size and hash the signed list names.
pub fn check(data: &[u8], sha256: &str, size: u64) -> Result<()> {
    if data.len() as u64 > MAX_PACKAGE_BYTES {
        return Err(Error::Package("larger than 25 MB".into()));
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
                .take(MAX_UNPACKED_BYTES - total + 1)
                .read_to_end(&mut buf)
                .map_err(|e| Error::Package(e.to_string()))?;
            total += buf.len() as u64;
            if total > MAX_UNPACKED_BYTES {
                return Err(Error::Package("more than 60 MB unpacked".into()));
            }
            std::fs::write(&out, &buf)?;
        }
        let text = std::fs::read_to_string(dest.join(MANIFEST))
            .map_err(|_| Error::Package("no plugin.toml at the top of the package".into()))?;
        Manifest::parse(&text)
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
    Manifest::parse(&text)?;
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
            w.start_file(rel.as_str(), opts)
                .map_err(|e| Error::Package(e.to_string()))?;
            let data = std::fs::read(dir.join(&rel))?;
            std::io::Write::write_all(&mut w, &data)?;
        }
        w.finish().map_err(|e| Error::Package(e.to_string()))?;
    }
    Ok(out.into_inner())
}

fn walk(root: &Path, dir: &Path, out: &mut Vec<String>) -> Result<()> {
    for e in std::fs::read_dir(dir)? {
        let e = e?;
        let name = e.file_name().to_string_lossy().to_string();
        if name.starts_with('.') || name == "node_modules" {
            continue;
        }
        // A driver written in Rust: its build folder isn't part of it.
        if name == "target" && dir == root && root.join("Cargo.toml").is_file() {
            continue;
        }
        let ty = e.file_type()?;
        if ty.is_symlink() {
            continue;
        }
        if ty.is_dir() {
            walk(root, &e.path(), out)?;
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
