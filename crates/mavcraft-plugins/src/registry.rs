//! The open plugin registry (github.com/uavmatrix/mavcraft-plugins).
//!
//! Its CI builds each listed plugin from source and publishes `index.json`
//! with every package's URL, size and SHA-256, plus `index.json.sig`: an
//! Ed25519 signature over the exact bytes of `index.json`, made with the
//! registry key. MavCraft ships the registry's public keys ([`KEYS`]); a
//! list whose signature none of them verifies is refused, and a package is
//! only unpacked when its hash is the one the signed list names.

use base64::Engine;
use ed25519_dalek::{Signature, VerifyingKey};
use serde::{Deserialize, Serialize};

use crate::manifest::Manifest;
use crate::{Error, Result};

/// Where the registry publishes its list (a GitHub release asset, so CI
/// storage stays small). `index-v2.json` holds every plugin; the older
/// `index.json` stays for MavCraft builds that refuse the whole list when
/// one entry has a field they don't know, and holds only what they can read.
pub const INDEX_URL: &str =
    "https://github.com/uavmatrix/mavcraft-plugins/releases/download/index/index-v2.json";
pub const SIG_URL: &str =
    "https://github.com/uavmatrix/mavcraft-plugins/releases/download/index/index-v2.json.sig";
/// The older list, tried when `index-v2.json` can't be had (it holds only
/// entries every MavCraft can read, and the same block list).
pub const LEGACY_INDEX_URL: &str =
    "https://github.com/uavmatrix/mavcraft-plugins/releases/download/index/index.json";
pub const LEGACY_SIG_URL: &str =
    "https://github.com/uavmatrix/mavcraft-plugins/releases/download/index/index.json.sig";

/// The registry's public keys (base64 of the 32-byte Ed25519 key). More than
/// one so the key can be rotated without breaking older MavCraft versions.
pub const KEYS: &[&str] = &["pqj/DTyOGluC4zEvpWEOFcGb880hhtiA5ex/HjGS69U="];

/// Largest index MavCraft reads.
pub const MAX_INDEX_BYTES: usize = 4 << 20;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Section {
    /// Built from the mavcraft repo's plugins/ folder by UAVmatrix.
    Official,
    /// Anyone else's, listed by pull request.
    Community,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PackageRef {
    pub url: String,
    pub sha256: String,
    pub size: u64,
    /// The SHA-256 of every file in the package, by its path in it
    /// (`mavcraft-plugin pack` writes them). Checked after unpacking;
    /// required for full-access plugins, whose programs are checked again
    /// before each start.
    #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    pub files: std::collections::BTreeMap<String, String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Entry {
    pub section: Section,
    /// A maintainer has reviewed this version.
    #[serde(default)]
    pub reviewed: bool,
    pub manifest: Manifest,
    /// None for plugins built into MavCraft (nothing to download).
    #[serde(default)]
    pub package: Option<PackageRef>,
    /// The source commit the package was built from.
    #[serde(default)]
    pub commit: Option<String>,
    /// When this version was listed (RFC 3339).
    #[serde(default)]
    pub published: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Index {
    pub format: u32,
    #[serde(default)]
    pub generated: Option<String>,
    pub plugins: Vec<Entry>,
    /// Plugin ids that must be turned off (malicious or dangerous).
    #[serde(default)]
    pub blocked: Vec<String>,
}

pub fn decode_key(b64: &str) -> Option<VerifyingKey> {
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(b64.trim())
        .ok()?;
    let arr: [u8; 32] = bytes.try_into().ok()?;
    VerifyingKey::from_bytes(&arr).ok()
}

/// Check `sig` (base64) over `data` against any of `keys`.
pub fn verify(data: &[u8], sig_b64: &str, keys: &[&str]) -> Result<()> {
    let sig = base64::engine::general_purpose::STANDARD
        .decode(sig_b64.trim())
        .map_err(|_| Error::Signature("not base64".into()))?;
    let sig: [u8; 64] = sig
        .try_into()
        .map_err(|_| Error::Signature("wrong length".into()))?;
    let sig = Signature::from_bytes(&sig);
    for k in keys.iter().filter_map(|k| decode_key(k)) {
        if k.verify_strict(data, &sig).is_ok() {
            return Ok(());
        }
    }
    Err(Error::Signature(
        "no registry key verifies this list".into(),
    ))
}

impl Index {
    /// Parse a downloaded list after checking its signature.
    pub fn parse_signed(data: &[u8], sig_b64: &str, keys: &[&str]) -> Result<Index> {
        if data.len() > MAX_INDEX_BYTES {
            return Err(Error::Registry("list too large".into()));
        }
        verify(data, sig_b64, keys)?;
        Index::parse_trusted(data)
    }

    /// Parse a list whose signature was already checked (the cached copy).
    /// Each entry is read on its own: one this MavCraft can't read (a field
    /// or permission from a newer MavCraft) is left out, never the list.
    pub fn parse_trusted(data: &[u8]) -> Result<Index> {
        #[derive(Deserialize)]
        struct Raw {
            format: u32,
            #[serde(default)]
            generated: Option<String>,
            plugins: Vec<serde_json::Value>,
            #[serde(default)]
            blocked: Vec<String>,
        }
        let raw: Raw = serde_json::from_slice(data).map_err(|e| Error::Registry(e.to_string()))?;
        let plugins = raw
            .plugins
            .into_iter()
            .filter_map(|v| {
                let name = v
                    .get("manifest")
                    .and_then(|m| {
                        Some(format!(
                            "{} {}",
                            m.get("id")?.as_str()?,
                            m.get("version")?.as_str()?
                        ))
                    })
                    .unwrap_or_else(|| "an entry".into());
                serde_json::from_value::<Entry>(v)
                    .map_err(|err| log::info!("plugins: skipping {name}: {err}"))
                    .ok()
            })
            .collect();
        let mut idx = Index {
            format: raw.format,
            generated: raw.generated,
            plugins,
            blocked: raw.blocked,
        };
        if idx.format != 1 {
            return Err(Error::Registry(format!(
                "list format {} is too new",
                idx.format
            )));
        }
        // An entry with a manifest this MavCraft can't accept (new permission,
        // new api) is left out rather than failing the whole list.
        idx.plugins.retain(|e| match e.manifest.validate() {
            Ok(()) => e.package.as_ref().is_none_or(|p| {
                p.url.starts_with("https://")
                    && valid_sha(&p.sha256)
                    && p.files.values().all(|h| valid_sha(h))
                    && p.files.keys().all(|f| crate::manifest::safe_rel_path(f))
            }),
            Err(err) => {
                log::info!(
                    "plugins: skipping {} {}: {err}",
                    e.manifest.id,
                    e.manifest.version
                );
                false
            }
        });
        Ok(idx)
    }

    /// The newest version of each plugin that fits this MavCraft.
    pub fn latest(&self, mavcraft_version: &str) -> Vec<&Entry> {
        let mut out: Vec<&Entry> = Vec::new();
        for e in self
            .plugins
            .iter()
            .filter(|e| e.manifest.fits(mavcraft_version))
        {
            match out.iter_mut().find(|o| o.manifest.id == e.manifest.id) {
                Some(o) => {
                    if ver(&e.manifest.version) > ver(&o.manifest.version) {
                        *o = e;
                    }
                }
                None => out.push(e),
            }
        }
        out
    }

    pub fn find(&self, id: &str, version: &str) -> Option<&Entry> {
        self.plugins
            .iter()
            .find(|e| e.manifest.id == id && e.manifest.version == version)
    }

    pub fn is_blocked(&self, id: &str) -> bool {
        self.blocked.iter().any(|b| b == id)
    }
}

fn ver(s: &str) -> semver::Version {
    semver::Version::parse(s).unwrap_or(semver::Version::new(0, 0, 0))
}

pub fn valid_sha(s: &str) -> bool {
    s.len() == 64
        && s.chars()
            .all(|c| c.is_ascii_digit() || ('a'..='f').contains(&c))
}

#[cfg(test)]
mod tests {
    use super::*;
    use ed25519_dalek::{Signer, SigningKey};

    fn key() -> (SigningKey, String) {
        let sk = SigningKey::from_bytes(&[7u8; 32]);
        let pk = base64::engine::general_purpose::STANDARD.encode(sk.verifying_key().to_bytes());
        (sk, pk)
    }

    fn sign(sk: &SigningKey, data: &[u8]) -> String {
        base64::engine::general_purpose::STANDARD.encode(sk.sign(data).to_bytes())
    }

    fn entry(id: &str, version: &str, mavcraft: &str) -> serde_json::Value {
        serde_json::json!({
            "section": "community",
            "manifest": {
                "id": id, "name": "X", "version": version, "api": 1, "mavcraft": mavcraft,
                "kind": "ui", "author": "a", "license": "MIT", "description": "d",
                "entry": "index.html"
            },
            "package": { "url": "https://example.com/x.mcplugin", "sha256": "a".repeat(64), "size": 10 }
        })
    }

    fn index(entries: Vec<serde_json::Value>) -> Vec<u8> {
        serde_json::to_vec(
            &serde_json::json!({ "format": 1, "plugins": entries, "blocked": ["dev.bad.one"] }),
        )
        .unwrap()
    }

    #[test]
    fn signed_list_is_accepted_and_tampering_is_not() {
        let (sk, pk) = key();
        let data = index(vec![entry("dev.a.b", "1.0.0", ">=0.1")]);
        let sig = sign(&sk, &data);
        let idx = Index::parse_signed(&data, &sig, &[&pk]).unwrap();
        assert_eq!(idx.plugins.len(), 1);
        assert!(idx.is_blocked("dev.bad.one"));
        let mut bad = data.clone();
        *bad.last_mut().unwrap() = b' ';
        assert!(Index::parse_signed(&bad, &sig, &[&pk]).is_err());
        let other = SigningKey::from_bytes(&[8u8; 32]);
        assert!(Index::parse_signed(&data, &sign(&other, &data), &[&pk]).is_err());
        assert!(Index::parse_signed(&data, "nope", &[&pk]).is_err());
        // A placeholder or broken key verifies nothing.
        assert!(Index::parse_signed(&data, &sig, &["REGISTRY_KEY_PLACEHOLDER"]).is_err());
    }

    #[test]
    fn shipped_registry_keys_are_real_keys() {
        assert!(!KEYS.is_empty());
        for k in KEYS {
            assert!(
                decode_key(k).is_some(),
                "registry key {k} is not an Ed25519 key"
            );
        }
    }

    #[test]
    fn rotated_keys_both_work() {
        let (sk, pk) = key();
        let pk2 = base64::engine::general_purpose::STANDARD.encode(
            SigningKey::from_bytes(&[9u8; 32])
                .verifying_key()
                .to_bytes(),
        );
        let data = index(vec![]);
        assert!(Index::parse_signed(&data, &sign(&sk, &data), &[&pk2, &pk]).is_ok());
    }

    #[test]
    fn entries_from_a_newer_mavcraft_are_skipped_not_fatal() {
        // A field and a permission this MavCraft doesn't know (as a live map
        // layer once was): that entry goes, the rest and the block list stay.
        let mut newer = entry("dev.new.one", "1.0.0", ">=0.1");
        newer["manifest"]["map_layers"] =
            serde_json::json!([{ "id": "l", "name": "L", "brand_new_field": true }]);
        let mut perm = entry("dev.new.two", "1.0.0", ">=0.1");
        perm["manifest"]["permissions"] = serde_json::json!(["a.permission.from.later"]);
        let idx = Index::parse_trusted(&index(vec![
            newer,
            perm,
            serde_json::json!({ "not": "an entry" }),
            entry("dev.a.b", "1.0.0", ">=0.1"),
        ]))
        .unwrap();
        assert_eq!(idx.plugins.len(), 1);
        assert_eq!(idx.plugins[0].manifest.id, "dev.a.b");
        assert!(idx.is_blocked("dev.bad.one"));
    }

    #[test]
    fn invalid_entries_are_skipped_not_fatal() {
        let mut bad = entry("Not An Id", "1.0.0", ">=0.1");
        bad["section"] = "official".into();
        let mut http = entry("dev.a.http", "1.0.0", ">=0.1");
        http["package"]["url"] = "http://example.com/x".into();
        let idx = Index::parse_trusted(&index(vec![bad, http, entry("dev.a.b", "1.0.0", ">=0.1")]))
            .unwrap();
        assert_eq!(idx.plugins.len(), 1);
    }

    #[test]
    fn latest_fitting_version_wins() {
        let idx = Index::parse_trusted(&index(vec![
            entry("dev.a.b", "1.0.0", ">=0.1"),
            entry("dev.a.b", "1.10.0", ">=0.1"),
            entry("dev.a.b", "2.0.0", ">=0.9"),
            entry("dev.a.b", "1.2.0", ">=0.1"),
        ]))
        .unwrap();
        let l = idx.latest("0.1.0");
        assert_eq!(l.len(), 1);
        assert_eq!(l[0].manifest.version, "1.10.0");
        assert_eq!(idx.latest("0.9.0")[0].manifest.version, "2.0.0");
        assert!(idx.find("dev.a.b", "1.2.0").is_some());
    }
}
