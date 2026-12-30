//! Official firmware lists.
//!
//! - ArduPilot publishes every build in `firmware.ardupilot.org/manifest.json.gz`
//!   (large: it is downloaded once, cached, and only the entries for the
//!   connected board are kept in memory).
//! - PX4 attaches a `.px4` file per board to each GitHub release.

use std::io::Read;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, SystemTime};

use serde::{Deserialize, Serialize};

use crate::Error;

pub const ARDUPILOT_MANIFEST: &str = "https://firmware.ardupilot.org/manifest.json.gz";
/// INAV's GitHub releases: one `inav_<version>_<TARGET>.hex` per board
/// target (cmake/stm32.cmake names them so; the target is what the board
/// reports in MSP_BOARD_INFO).
pub const INAV_RELEASES: &str = "https://api.github.com/repos/iNavFlight/inav/releases?per_page=20";
pub const PX4_RELEASES: &str = "https://api.github.com/repos/PX4/PX4-Autopilot/releases?per_page=8";

/// Release channel.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord, Hash)]
#[serde(rename_all = "lowercase")]
pub enum Channel {
    Stable,
    Beta,
    Dev,
}

/// One firmware the user can install.
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct FirmwareChoice {
    /// "ardupilot" or "px4".
    pub autopilot: &'static str,
    /// Copter, Plane, Rover, Sub, Heli, AntennaTracker, Blimp; for PX4 the board target.
    pub vehicle: String,
    /// The board name in the manifest (e.g. CubeOrange, CubeOrange-bdshot, px4_fmu-v5_default).
    pub platform: String,
    pub version: String,
    pub channel: Channel,
    pub url: String,
    /// The board id the file is for, when the list says (PX4 lists don't).
    pub board_id: Option<u32>,
    pub git: String,
}

#[derive(Deserialize)]
struct ApManifest {
    firmware: Vec<ApEntry>,
}

#[derive(Deserialize)]
struct ApEntry {
    #[serde(default)]
    board_id: Option<u32>,
    #[serde(default)]
    format: String,
    #[serde(default)]
    url: String,
    #[serde(default)]
    platform: String,
    #[serde(default)]
    vehicletype: String,
    #[serde(rename = "mav-type", default)]
    mav_type: String,
    #[serde(rename = "mav-firmware-version-type", default)]
    version_type: String,
    #[serde(rename = "mav-firmware-version", default)]
    version: String,
    #[serde(rename = "git-sha", default)]
    git: String,
    #[serde(default)]
    latest: Option<u8>,
}

impl ApEntry {
    /// The vehicle the build is for. Helicopter builds stand in the list as
    /// "Copter" under the board's plain name, like the multicopter build of
    /// the same board: only their MAV type tells them apart
    /// (ArduPilot's Tools/scripts/generate_manifest.py).
    fn vehicle(&self) -> String {
        if self.vehicletype == "Copter" && self.mav_type == "HELICOPTER" {
            "Heli".into()
        } else {
            self.vehicletype.clone()
        }
    }
}

/// Parse the ArduPilot manifest JSON and keep the `.apj` builds for
/// `board_id`: per vehicle, platform and channel, only the newest.
pub fn parse_ardupilot(json: impl Read, board_id: u32) -> Result<Vec<FirmwareChoice>, Error> {
    let m: ApManifest = serde_json::from_reader(std::io::BufReader::new(json))
        .map_err(|e| Error::Download(format!("manifest: {e}")))?;
    let mut out: Vec<(FirmwareChoice, bool)> = Vec::new();
    for e in m.firmware {
        if e.format != "apj" || e.board_id != Some(board_id) {
            continue;
        }
        let channel = match e.version_type.as_str() {
            "OFFICIAL" | "STABLE" => Channel::Stable,
            "BETA" | "RC" => Channel::Beta,
            "DEV" => Channel::Dev,
            _ => continue,
        };
        let c = FirmwareChoice {
            autopilot: "ardupilot",
            vehicle: e.vehicle(),
            platform: e.platform,
            version: e.version,
            channel,
            url: e.url,
            board_id: e.board_id,
            git: e.git,
        };
        let latest = e.latest == Some(1);
        match out.iter_mut().find(|(o, _)| {
            o.vehicle == c.vehicle && o.platform == c.platform && o.channel == c.channel
        }) {
            Some((o, o_latest)) => {
                let newer = (latest && !*o_latest)
                    || (latest == *o_latest && version_cmp(&c.version, &o.version).is_gt());
                if newer {
                    *o = c;
                    *o_latest = latest;
                }
            }
            None => out.push((c, latest)),
        }
    }
    let mut v: Vec<FirmwareChoice> = out.into_iter().map(|(c, _)| c).collect();
    v.sort_by(|a, b| {
        a.channel
            .cmp(&b.channel)
            .then_with(|| vehicle_rank(&a.vehicle).cmp(&vehicle_rank(&b.vehicle)))
            .then_with(|| a.platform.len().cmp(&b.platform.len()))
            .then_with(|| a.platform.cmp(&b.platform))
    });
    Ok(v)
}

/// Parse the ArduPilot manifest and keep the `.hex` builds (firmware with
/// bootloader) of every board: per vehicle, platform and channel, only the
/// newest. Sorted by platform name.
pub fn parse_ardupilot_hex(json: impl Read) -> Result<Vec<FirmwareChoice>, Error> {
    let m: ApManifest = serde_json::from_reader(std::io::BufReader::new(json))
        .map_err(|e| Error::Download(format!("manifest: {e}")))?;
    let mut best: std::collections::HashMap<(String, String, Channel), (FirmwareChoice, bool)> =
        std::collections::HashMap::new();
    for e in m.firmware {
        if e.format != "hex" || e.url.is_empty() {
            continue;
        }
        let channel = match e.version_type.as_str() {
            "OFFICIAL" | "STABLE" => Channel::Stable,
            "BETA" | "RC" => Channel::Beta,
            "DEV" => Channel::Dev,
            _ => continue,
        };
        let latest = e.latest == Some(1);
        let c = FirmwareChoice {
            autopilot: "ardupilot",
            vehicle: e.vehicle(),
            platform: e.platform,
            version: e.version,
            channel,
            url: e.url,
            board_id: e.board_id,
            git: e.git,
        };
        let key = (c.vehicle.clone(), c.platform.clone(), c.channel);
        match best.get_mut(&key) {
            Some((o, o_latest)) => {
                let newer = (latest && !*o_latest)
                    || (latest == *o_latest && version_cmp(&c.version, &o.version).is_gt());
                if newer {
                    *o = c;
                    *o_latest = latest;
                }
            }
            None => {
                best.insert(key, (c, latest));
            }
        }
    }
    let mut v: Vec<FirmwareChoice> = best.into_values().map(|(c, _)| c).collect();
    v.sort_by(|a, b| {
        a.platform
            .to_ascii_lowercase()
            .cmp(&b.platform.to_ascii_lowercase())
            .then_with(|| vehicle_rank(&a.vehicle).cmp(&vehicle_rank(&b.vehicle)))
            .then_with(|| a.channel.cmp(&b.channel))
    });
    Ok(v)
}

fn vehicle_rank(v: &str) -> u8 {
    match v {
        "Copter" => 0,
        "Plane" => 1,
        "Rover" => 2,
        "Sub" => 3,
        "Heli" => 4,
        _ => 9,
    }
}

/// Compare "4.5.7" style versions numerically ("4.10" > "4.9").
pub fn version_cmp(a: &str, b: &str) -> std::cmp::Ordering {
    let nums = |s: &str| -> Vec<u64> {
        s.trim_start_matches('v')
            .split(|c: char| !c.is_ascii_digit())
            .filter(|p| !p.is_empty())
            .map(|p| p.parse().unwrap_or(0))
            .collect()
    };
    nums(a).cmp(&nums(b))
}

#[derive(Deserialize)]
struct GhRelease {
    tag_name: String,
    #[serde(default)]
    prerelease: bool,
    #[serde(default)]
    draft: bool,
    #[serde(default)]
    assets: Vec<GhAsset>,
}

#[derive(Deserialize)]
struct GhAsset {
    name: String,
    browser_download_url: String,
}

/// Parse PX4's GitHub releases: the newest stable release and, if newer, the
/// newest pre-release, each with all their `.px4` board files.
pub fn parse_px4(json: &[u8]) -> Result<Vec<FirmwareChoice>, Error> {
    let rels: Vec<GhRelease> =
        serde_json::from_slice(json).map_err(|e| Error::Download(format!("releases: {e}")))?;
    let rels: Vec<&GhRelease> = rels.iter().filter(|r| !r.draft).collect();
    let stable = rels.iter().find(|r| !r.prerelease);
    let beta = rels
        .iter()
        .find(|r| r.prerelease)
        .filter(|b| stable.is_none_or(|s| version_cmp(&b.tag_name, &s.tag_name).is_gt()));
    let mut out = Vec::new();
    for (rel, channel) in [(stable, Channel::Stable), (beta, Channel::Beta)] {
        let Some(rel) = rel else { continue };
        for a in &rel.assets {
            let Some(target) = a.name.strip_suffix(".px4") else {
                continue;
            };
            out.push(FirmwareChoice {
                autopilot: "px4",
                vehicle: target.to_string(),
                platform: target.to_string(),
                version: rel.tag_name.trim_start_matches('v').to_string(),
                channel,
                url: a.browser_download_url.clone(),
                board_id: px4_board_hint(target),
                git: String::new(),
            });
        }
    }
    Ok(out)
}

/// How many INAV stable releases to offer (newest first), besides a newer
/// pre-release.
const INAV_STABLE: usize = 3;

/// The target of an INAV release file, `inav_<version>_<TARGET>.hex`. The
/// builds for boards with INAV's own flash bootloader (`_bl`, `_for_bl`
/// suffixes in cmake/stm32.cmake) are left out: DFU writes the plain one.
pub fn inav_target(file: &str) -> Option<(&str, &str)> {
    let rest = file.strip_prefix("inav_")?.strip_suffix(".hex")?;
    let (version, target) = rest.split_once('_')?;
    if target.is_empty() || target.ends_with("_bl") || target.ends_with("_for_bl") {
        return None;
    }
    Some((version, target))
}

/// Parse INAV's GitHub releases: the newest few stable releases and, if
/// newer than all of them, the newest pre-release, each with every board's
/// `.hex`.
pub fn parse_inav(json: &[u8]) -> Result<Vec<FirmwareChoice>, Error> {
    let rels: Vec<GhRelease> =
        serde_json::from_slice(json).map_err(|e| Error::Download(format!("releases: {e}")))?;
    let mut stable: Vec<&GhRelease> = rels.iter().filter(|r| !r.draft && !r.prerelease).collect();
    stable.sort_by(|a, b| version_cmp(&b.tag_name, &a.tag_name));
    stable.truncate(INAV_STABLE);
    let beta = rels
        .iter()
        .filter(|r| !r.draft && r.prerelease)
        .max_by(|a, b| version_cmp(&a.tag_name, &b.tag_name))
        .filter(|b| {
            // "9.1.0-RC1" is older than "9.1.0": compare the release it leads to.
            let base = b.tag_name.split('-').next().unwrap_or(&b.tag_name);
            stable
                .first()
                .is_none_or(|s| version_cmp(base, &s.tag_name).is_gt())
        });
    let mut out = Vec::new();
    let picked = stable
        .iter()
        .map(|r| (*r, Channel::Stable))
        .chain(beta.map(|b| (b, Channel::Beta)));
    for (rel, channel) in picked {
        for a in &rel.assets {
            let Some((version, target)) = inav_target(&a.name) else {
                continue;
            };
            out.push(FirmwareChoice {
                autopilot: "inav",
                vehicle: "INAV".into(),
                platform: target.to_string(),
                version: version.to_string(),
                channel,
                url: a.browser_download_url.clone(),
                board_id: None,
                git: String::new(),
            });
        }
    }
    Ok(out)
}

/// INAV's current releases.
pub fn inav_releases() -> Result<Vec<FirmwareChoice>, Error> {
    parse_inav(&download(INAV_RELEASES, &|_, _| {})?)
}

/// Board ids of the common Pixhawk targets, to suggest the right PX4 file.
/// Only a hint: the flasher checks the id inside the file before writing.
pub fn px4_board_hint(target: &str) -> Option<u32> {
    let board = target.strip_suffix("_default").unwrap_or(target);
    Some(match board {
        "px4_fmu-v2" | "px4_fmu-v3" => 9,
        "px4_fmu-v4" => 11,
        "px4_fmu-v4pro" => 13,
        "px4_fmu-v5" => 50,
        "px4_fmu-v5x" => 51,
        "px4_fmu-v6x" => 53,
        "px4_fmu-v6c" => 56,
        _ => return None,
    })
}

fn agent() -> ureq::Agent {
    ureq::Agent::config_builder()
        .timeout_global(Some(Duration::from_secs(120)))
        .user_agent(concat!("mavcraft/", env!("CARGO_PKG_VERSION")))
        .build()
        .into()
}

/// The first of `urls` that exists, tried up to three times (`pause`, twice
/// `pause`, … in between). A missing file (404) won't appear on a retry, so
/// the next URL follows at once. After any other failure the file may well
/// exist, and the next, less exact one is never settled for.
pub fn download_first(
    urls: &[String],
    cancel: &AtomicBool,
    pause: Duration,
    get: impl Fn(&str) -> Result<Vec<u8>, Error>,
) -> Result<Vec<u8>, Error> {
    let mut missing = Error::Download("nothing to download".into());
    for u in urls {
        let mut attempt = 1;
        loop {
            let e = match get(u) {
                Ok(b) => return Ok(b),
                Err(e) => e,
            };
            log::warn!("download {u} attempt {attempt}: {e}");
            if cancel.load(Ordering::SeqCst) {
                return Err(Error::Cancelled);
            }
            if e.to_string().contains("404") {
                missing = e;
                break;
            }
            if attempt == 3 {
                return Err(e);
            }
            std::thread::sleep(pause * attempt);
            attempt += 1;
        }
    }
    Err(missing)
}

/// Download a URL into memory, reporting (bytes, total) as it goes.
pub fn download(url: &str, progress: &dyn Fn(u64, u64)) -> Result<Vec<u8>, Error> {
    let mut resp = agent()
        .get(url)
        .call()
        .map_err(|e| Error::Download(e.to_string()))?;
    let total = resp
        .headers()
        .get("content-length")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.parse().ok())
        .unwrap_or(0);
    let mut reader = resp
        .body_mut()
        .with_config()
        .limit(512 * 1024 * 1024)
        .reader();
    let mut out = Vec::with_capacity(total as usize);
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = reader
            .read(&mut buf)
            .map_err(|e| Error::Download(e.to_string()))?;
        if n == 0 {
            break;
        }
        out.extend_from_slice(&buf[..n]);
        progress(out.len() as u64, total);
    }
    Ok(out)
}

/// The ArduPilot manifest, cached in `cache_dir` for six hours.
pub(crate) fn cached_manifest(
    cache_dir: &Path,
    progress: &dyn Fn(u64, u64),
) -> Result<std::path::PathBuf, Error> {
    let path = cache_dir.join("ardupilot-manifest.json.gz");
    let fresh = std::fs::metadata(&path)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| SystemTime::now().duration_since(t).ok())
        .is_some_and(|age| age < Duration::from_secs(6 * 3600));
    if !fresh {
        let gz = download(ARDUPILOT_MANIFEST, progress)?;
        std::fs::create_dir_all(cache_dir)?;
        std::fs::write(&path, &gz)?;
    }
    Ok(path)
}

/// The ArduPilot builds for `board_id`. The manifest is cached in `cache_dir`
/// for six hours.
pub fn ardupilot_for_board(
    cache_dir: &Path,
    board_id: u32,
    progress: &dyn Fn(u64, u64),
) -> Result<Vec<FirmwareChoice>, Error> {
    let file = std::fs::File::open(cached_manifest(cache_dir, progress)?)?;
    parse_ardupilot(flate2::read::GzDecoder::new(file), board_id)
}

/// The ArduPilot builds that include the bootloader (`*_with_bl.hex`), for
/// every board: what DFU mode writes, since DFU can't tell the board id.
pub fn ardupilot_with_bootloader(
    cache_dir: &Path,
    progress: &dyn Fn(u64, u64),
) -> Result<Vec<FirmwareChoice>, Error> {
    let file = std::fs::File::open(cached_manifest(cache_dir, progress)?)?;
    parse_ardupilot_hex(flate2::read::GzDecoder::new(file))
}

/// ArduPilot's bootloaders: `<board>_bl.bin`, one per board target.
pub const ARDUPILOT_BOOTLOADERS: &str = "https://firmware.ardupilot.org/Tools/Bootloaders/";

/// Bootloader URLs to try for a board target, best first. Build variants
/// ("MatekH743-bdshot", "CubeOrange-heli") share their board's bootloader
/// when they have none of their own.
pub fn bootloader_urls(platform: &str) -> Vec<String> {
    // One suffix off at a time: revo-mini-i2c-bdshot boots with revo-mini's.
    let mut names = vec![platform];
    while let Some((base, _)) = names[names.len() - 1].rsplit_once('-') {
        names.push(base);
    }
    names
        .iter()
        .map(|n| format!("{ARDUPILOT_BOOTLOADERS}{n}_bl.bin"))
        .collect()
}

/// PX4's current releases.
pub fn px4_releases() -> Result<Vec<FirmwareChoice>, Error> {
    parse_px4(&download(PX4_RELEASES, &|_, _| {})?)
}

#[cfg(test)]
mod tests {
    use super::*;

    const AP: &str = r#"{"format-version":"1.0.0","firmware":[
      {"board_id":140,"format":"apj","platform":"CubeOrange","vehicletype":"Copter","mav-type":"HELICOPTER","mav-firmware-version-type":"OFFICIAL","mav-firmware-version":"4.5.7","url":"u5"},
      {"board_id":140,"format":"apj","platform":"CubeOrange","vehicletype":"Copter","mav-firmware-version-type":"OFFICIAL","mav-firmware-version":"4.5.6","url":"u1","git-sha":"a","latest":0},
      {"board_id":140,"format":"apj","platform":"CubeOrange","vehicletype":"Copter","mav-firmware-version-type":"OFFICIAL","mav-firmware-version":"4.5.7","url":"u2","git-sha":"b","latest":1},
      {"board_id":140,"format":"hex","platform":"CubeOrange","vehicletype":"Copter","mav-firmware-version-type":"OFFICIAL","mav-firmware-version":"4.5.7","url":"u3"},
      {"board_id":140,"format":"apj","platform":"CubeOrange","vehicletype":"Plane","mav-firmware-version-type":"BETA","mav-firmware-version":"4.6.0","url":"u4"},
      {"board_id":9,"format":"apj","platform":"Pixhawk1","vehicletype":"Copter","mav-firmware-version-type":"OFFICIAL","mav-firmware-version":"4.5.7","url":"u6"},
      {"board_id":140,"format":"apj","platform":"CubeOrange","vehicletype":"Copter","mav-firmware-version-type":"WEIRD","url":"u7"}
    ]}"#;

    #[test]
    fn ardupilot() {
        let v = parse_ardupilot(AP.as_bytes(), 140).unwrap();
        let urls: Vec<_> = v.iter().map(|c| c.url.as_str()).collect();
        assert_eq!(urls, vec!["u2", "u5", "u4"]);
        assert_eq!(v[0].channel, Channel::Stable);
        assert_eq!(v[2].channel, Channel::Beta);
        assert!(parse_ardupilot(AP.as_bytes(), 1).unwrap().is_empty());
    }

    /// A board's helicopter build has the same type, name and version as its
    /// multicopter build, in any order (as generate_manifest.py writes them).
    #[test]
    fn helicopter_builds_are_not_the_copter_ones() {
        let entry = |mav: &str, format: &str, dir: &str| {
            format!(
                r#"{{"board_id":1063,"format":"{format}","platform":"CubeOrangePlus","vehicletype":"Copter","mav-type":"{mav}","mav-firmware-version-type":"OFFICIAL","mav-firmware-version":"4.6.3","latest":0,"url":"{dir}.{format}"}}"#
            )
        };
        for heli_first in [true, false] {
            let mut e = [
                entry("HELICOPTER", "apj", "CubeOrangePlus-heli/arducopter-heli"),
                entry("Copter", "apj", "CubeOrangePlus/arducopter"),
                entry(
                    "HELICOPTER",
                    "hex",
                    "CubeOrangePlus-heli/arducopter-heli_with_bl",
                ),
                entry("Copter", "hex", "CubeOrangePlus/arducopter_with_bl"),
            ];
            if !heli_first {
                e.reverse();
            }
            let json = format!(r#"{{"firmware":[{}]}}"#, e.join(","));
            let apj = parse_ardupilot(json.as_bytes(), 1063).unwrap();
            let hex = parse_ardupilot_hex(json.as_bytes()).unwrap();
            let got = |v: &[FirmwareChoice]| -> Vec<(String, String)> {
                v.iter()
                    .map(|c| (c.vehicle.clone(), c.url.clone()))
                    .collect()
            };
            let want = |v: &str, u: &str| (v.to_string(), u.to_string());
            assert_eq!(
                got(&apj),
                [
                    want("Copter", "CubeOrangePlus/arducopter.apj"),
                    want("Heli", "CubeOrangePlus-heli/arducopter-heli.apj"),
                ]
            );
            assert_eq!(
                got(&hex),
                [
                    want("Copter", "CubeOrangePlus/arducopter_with_bl.hex"),
                    want("Heli", "CubeOrangePlus-heli/arducopter-heli_with_bl.hex"),
                ]
            );
        }
    }

    #[test]
    fn px4() {
        let j = br#"[
          {"tag_name":"v1.17.0-beta1","prerelease":true,"assets":[{"name":"px4_fmu-v6x_default.px4","browser_download_url":"b6x"}]},
          {"tag_name":"v1.16.1","prerelease":false,"assets":[
            {"name":"px4_fmu-v5_default.px4","browser_download_url":"s5"},
            {"name":"px4_fmu-v5_default.elf","browser_download_url":"elf"},
            {"name":"holybro_kakutef7_default.px4","browser_download_url":"k"}]},
          {"tag_name":"v1.16.0","prerelease":false,"assets":[]}
        ]"#;
        let v = parse_px4(j).unwrap();
        assert_eq!(v.len(), 3);
        assert_eq!(v[0].version, "1.16.1");
        assert_eq!(v[0].board_id, Some(50));
        assert_eq!(v[1].board_id, None);
        assert_eq!(v[2].channel, Channel::Beta);
        assert_eq!(v[2].board_id, Some(53));
    }

    #[test]
    fn inav() {
        // Release and file names as on github.com/iNavFlight/inav/releases
        // (inav_9.1.0_MATEKF405.hex downloads from tag 9.1.0).
        let j = br#"[
          {"tag_name":"9.2.0-RC1","prerelease":true,"assets":[{"name":"inav_9.2.0_MATEKF405.hex","browser_download_url":"rc"}]},
          {"tag_name":"9.1.0","prerelease":false,"assets":[
            {"name":"inav_9.1.0_MATEKF405.hex","browser_download_url":"m91"},
            {"name":"inav_9.1.0_KAKUTEH7_V2.hex","browser_download_url":"k91"},
            {"name":"inav_9.1.0_SOMEF4_for_bl.hex","browser_download_url":"bl"},
            {"name":"inav_9.1.0_SITL.elf","browser_download_url":"elf"}]},
          {"tag_name":"9.0.1","prerelease":false,"assets":[{"name":"inav_9.0.1_MATEKF405.hex","browser_download_url":"m901"}]},
          {"tag_name":"8.0.1","prerelease":false,"assets":[{"name":"inav_8.0.1_MATEKF405.hex","browser_download_url":"m801"}]},
          {"tag_name":"7.1.2","prerelease":false,"assets":[{"name":"inav_7.1.2_MATEKF405.hex","browser_download_url":"old"}]},
          {"tag_name":"8.1.0-RC1","prerelease":true,"draft":false,"assets":[{"name":"inav_8.1.0_MATEKF405.hex","browser_download_url":"oldrc"}]}
        ]"#;
        let v = parse_inav(j).unwrap();
        let urls: Vec<_> = v.iter().map(|c| c.url.as_str()).collect();
        assert_eq!(urls, vec!["m91", "k91", "m901", "m801", "rc"]);
        assert_eq!(v[1].platform, "KAKUTEH7_V2");
        assert_eq!(v[1].version, "9.1.0");
        assert_eq!(v[4].channel, Channel::Beta);
        assert_eq!(
            inav_target("inav_9.1.0_MATEKF405.hex"),
            Some(("9.1.0", "MATEKF405"))
        );
        assert_eq!(inav_target("inav_9.1.0_X_bl.hex"), None);
        // An RC of the newest stable release is not offered as newer.
        let j = br#"[
          {"tag_name":"9.1.0-RC2","prerelease":true,"assets":[{"name":"inav_9.1.0_MATEKF405.hex","browser_download_url":"rc"}]},
          {"tag_name":"9.1.0","prerelease":false,"assets":[{"name":"inav_9.1.0_MATEKF405.hex","browser_download_url":"m91"}]}
        ]"#;
        let v = parse_inav(j).unwrap();
        assert_eq!(v.len(), 1);
        assert_eq!(v[0].channel, Channel::Stable);
        assert_eq!(inav_target("betaflight_X.hex"), None);
    }

    #[test]
    fn ardupilot_hex() {
        let j = r#"{"firmware":[
          {"board_id":1013,"format":"hex","platform":"MatekH743","vehicletype":"Copter","mav-firmware-version-type":"OFFICIAL","mav-firmware-version":"4.5.6","url":"h1","latest":0},
          {"board_id":1013,"format":"hex","platform":"MatekH743","vehicletype":"Copter","mav-firmware-version-type":"OFFICIAL","mav-firmware-version":"4.5.7","url":"h2","latest":1},
          {"board_id":1013,"format":"apj","platform":"MatekH743","vehicletype":"Copter","mav-firmware-version-type":"OFFICIAL","mav-firmware-version":"4.5.7","url":"a"},
          {"board_id":1013,"format":"hex","platform":"MatekH743","vehicletype":"Plane","mav-firmware-version-type":"BETA","mav-firmware-version":"4.6.0","url":"h3"},
          {"board_id":1001,"format":"hex","platform":"KakuteF7","vehicletype":"Copter","mav-firmware-version-type":"OFFICIAL","mav-firmware-version":"4.5.7","url":"h4"}
        ]}"#;
        let v = parse_ardupilot_hex(j.as_bytes()).unwrap();
        let urls: Vec<_> = v.iter().map(|c| c.url.as_str()).collect();
        assert_eq!(urls, vec!["h4", "h2", "h3"]);
        assert_eq!(v[1].board_id, Some(1013));
    }

    #[test]
    fn next_url_only_when_the_file_is_missing() {
        let urls = ["a".to_string(), "b".to_string()];
        let run = |a: &str| {
            let asked = std::cell::RefCell::new(Vec::new());
            let got = download_first(&urls, &AtomicBool::new(false), Duration::ZERO, |u| {
                asked.borrow_mut().push(u.to_string());
                match u {
                    "a" => Err(Error::Download(a.into())),
                    _ => Ok(vec![7]),
                }
            });
            (got.ok(), asked.into_inner().concat())
        };
        assert_eq!(run("http status: 404"), (Some(vec![7]), "ab".into()));
        // A server error: the file may exist, so "b" must not stand in for it.
        assert_eq!(run("http status: 500"), (None, "aaa".into()));
    }

    #[test]
    fn bootloader_names() {
        assert_eq!(
            bootloader_urls("MatekH743-bdshot"),
            vec![
                format!("{ARDUPILOT_BOOTLOADERS}MatekH743-bdshot_bl.bin"),
                format!("{ARDUPILOT_BOOTLOADERS}MatekH743_bl.bin")
            ]
        );
        assert_eq!(bootloader_urls("KakuteF7").len(), 1);
        // ArduPilot has a bootloader for revo-mini, none for its variants.
        assert!(bootloader_urls("revo-mini-i2c-bdshot")
            .contains(&format!("{ARDUPILOT_BOOTLOADERS}revo-mini_bl.bin")));
    }

    #[test]
    fn versions() {
        assert!(version_cmp("4.10.0", "4.9.9").is_gt());
        assert!(version_cmp("v1.16.1", "1.16.0").is_gt());
        assert!(version_cmp("1.17.0-beta1", "1.16.1").is_gt());
    }
}
