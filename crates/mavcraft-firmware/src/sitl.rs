//! ArduPilot SITL (software in the loop): the real autopilot code built for a
//! PC, flying a simulated airframe. The simulator page downloads the official
//! build for this computer, starts one or more instances and the app connects
//! to them over TCP.
//!
//! Where the builds come from:
//! - Windows: `firmware.ardupilot.org/Tools/MissionPlanner/sitl/` publishes
//!   Cygwin builds (`ArduCopter.elf` and so on, run as `.exe` next to the
//!   Cygwin DLLs). The folder itself is the development build; `Beta/`,
//!   `CopterStable/`, `PlaneStable/` and `RoverStable/` hold the others.
//! - Linux: the firmware manifest lists `SITL_x86_64_linux_gnu` and
//!   `SITL_arm_linux_gnueabihf` builds per vehicle and release.
//! - macOS: nothing prebuilt. A SITL the user built (`./waf copter`) can be
//!   picked as a custom binary.
//!
//! The frame defaults (`--defaults`) are ArduPilot's own SITL parameter files
//! from `Tools/autotest`, bundled under `sitl-defaults/` (GPLv3, like ArduPilot).
//!
//! PX4 frames (`px4-*` models) run PX4 SITL with its built-in simulator
//! instead; see [`crate::px4_sitl`].

use std::collections::VecDeque;
use std::io::{BufRead, BufReader, Read};
use std::net::{Ipv4Addr, SocketAddrV4};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime};

use serde::{Deserialize, Serialize};
use socket2::{Domain, Socket, Type};

use crate::manifest::{download, Channel};
use crate::Error;

/// The program a frame runs.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "lowercase")]
pub enum SimProgram {
    Copter,
    Heli,
    Plane,
    Rover,
    Sub,
    /// PX4 SITL with SIH (every PX4 frame).
    Px4,
}

impl SimProgram {
    /// Name of the Windows (Cygwin) build, without extension.
    fn windows_name(self) -> Option<&'static str> {
        match self {
            SimProgram::Copter => Some("ArduCopter"),
            SimProgram::Heli => Some("ArduHeli"),
            SimProgram::Plane => Some("ArduPlane"),
            SimProgram::Rover => Some("ArduRover"),
            SimProgram::Sub | SimProgram::Px4 => None,
        }
    }

    /// Folder under the Windows SITL root for a stable build.
    fn windows_stable_dir(self) -> &'static str {
        match self {
            SimProgram::Plane => "PlaneStable/",
            SimProgram::Rover => "RoverStable/",
            _ => "CopterStable/",
        }
    }

    /// The manifest's `vehicletype` and `mav-type` for this program.
    fn manifest_kind(self) -> (&'static str, &'static str) {
        match self {
            SimProgram::Copter => ("Copter", "Copter"),
            SimProgram::Heli => ("Copter", "HELICOPTER"),
            SimProgram::Plane => ("Plane", "FIXED_WING"),
            SimProgram::Rover => ("Rover", "GROUND_ROVER"),
            SimProgram::Sub => ("Sub", "SUBMARINE"),
            SimProgram::Px4 => ("", ""),
        }
    }

    fn file_name(self) -> &'static str {
        match self {
            SimProgram::Copter => "arducopter",
            SimProgram::Heli => "arducopter-heli",
            SimProgram::Plane => "arduplane",
            SimProgram::Rover => "ardurover",
            SimProgram::Sub => "ardusub",
            SimProgram::Px4 => "px4",
        }
    }
}

/// A group of frames, as the picker shows them.
#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum SimClass {
    Multirotor,
    Plane,
    Vtol,
    Heli,
    Rover,
    Sub,
}

/// One airframe SITL can fly.
#[derive(Debug, Clone, Serialize)]
pub struct SimFrame {
    /// The SITL model (`-M`), also the id.
    pub model: &'static str,
    pub class: SimClass,
    pub program: SimProgram,
    /// "ardupilot" or "px4".
    pub autopilot: &'static str,
    #[serde(skip)]
    defaults: &'static [&'static str],
}

macro_rules! parm {
    ($($name:literal),* $(,)?) => {
        &[$($name),*]
    };
}

/// The airframes offered, first of each class is its default. Defaults files
/// follow ArduPilot's `Tools/autotest/pysim/vehicleinfo`.
pub const FRAMES: &[SimFrame] = &[
    f(
        "quad",
        SimClass::Multirotor,
        SimProgram::Copter,
        parm!("copter.parm"),
    ),
    f(
        "X",
        SimClass::Multirotor,
        SimProgram::Copter,
        parm!("copter.parm", "copter-X.parm"),
    ),
    f(
        "hexa",
        SimClass::Multirotor,
        SimProgram::Copter,
        parm!("copter.parm", "copter-hexa.parm"),
    ),
    f(
        "hexax",
        SimClass::Multirotor,
        SimProgram::Copter,
        parm!("copter.parm", "copter-hexa.parm", "copter-X.parm"),
    ),
    f(
        "octa",
        SimClass::Multirotor,
        SimProgram::Copter,
        parm!("copter.parm", "copter-octa.parm"),
    ),
    f(
        "octa-quad",
        SimClass::Multirotor,
        SimProgram::Copter,
        parm!("copter.parm", "copter-octaquad.parm"),
    ),
    f(
        "y6",
        SimClass::Multirotor,
        SimProgram::Copter,
        parm!("copter.parm", "copter-y6.parm"),
    ),
    f(
        "tri",
        SimClass::Multirotor,
        SimProgram::Copter,
        parm!("copter.parm", "copter-tri.parm"),
    ),
    f(
        "deca",
        SimClass::Multirotor,
        SimProgram::Copter,
        parm!("copter.parm", "copter-deca.parm"),
    ),
    f(
        "singlecopter",
        SimClass::Multirotor,
        SimProgram::Copter,
        parm!("copter-single.parm"),
    ),
    f(
        "coaxcopter",
        SimClass::Multirotor,
        SimProgram::Copter,
        parm!("copter-single.parm", "copter-coax.parm"),
    ),
    f(
        "plane",
        SimClass::Plane,
        SimProgram::Plane,
        parm!("plane.parm"),
    ),
    f(
        "plane-elevon",
        SimClass::Plane,
        SimProgram::Plane,
        parm!("plane.parm", "plane-elevons.parm"),
    ),
    f(
        "plane-vtail",
        SimClass::Plane,
        SimProgram::Plane,
        parm!("plane.parm", "plane-vtail.parm"),
    ),
    f(
        "plane-jet",
        SimClass::Plane,
        SimProgram::Plane,
        parm!("plane.parm", "plane-jet.parm"),
    ),
    f(
        "glider",
        SimClass::Plane,
        SimProgram::Plane,
        parm!("glider.parm"),
    ),
    f(
        "quadplane",
        SimClass::Vtol,
        SimProgram::Plane,
        parm!("quadplane.parm"),
    ),
    f(
        "quadplane-tilt",
        SimClass::Vtol,
        SimProgram::Plane,
        parm!("quadplane.parm", "quadplane-tilt.parm"),
    ),
    f(
        "quadplane-tri",
        SimClass::Vtol,
        SimProgram::Plane,
        parm!("quadplane.parm", "quadplane-tri.parm"),
    ),
    f(
        "quadplane-tilttri",
        SimClass::Vtol,
        SimProgram::Plane,
        parm!("quadplane.parm", "quadplane-tilttri.parm"),
    ),
    f(
        "plane-tailsitter",
        SimClass::Vtol,
        SimProgram::Plane,
        parm!("plane-tailsitter.parm"),
    ),
    f(
        "quadplane-copter_tailsitter",
        SimClass::Vtol,
        SimProgram::Plane,
        parm!("quadplane.parm", "quadplane-copter_tailsitter.parm"),
    ),
    f(
        "firefly",
        SimClass::Vtol,
        SimProgram::Plane,
        parm!("quadplane.parm", "firefly.parm"),
    ),
    f(
        "heli",
        SimClass::Heli,
        SimProgram::Heli,
        parm!("copter-heli.parm"),
    ),
    f(
        "heli-dual",
        SimClass::Heli,
        SimProgram::Heli,
        parm!("copter-heli.parm", "copter-heli-dual.parm"),
    ),
    f(
        "rover",
        SimClass::Rover,
        SimProgram::Rover,
        parm!("rover.parm"),
    ),
    f(
        "rover-skid",
        SimClass::Rover,
        SimProgram::Rover,
        parm!("rover.parm", "rover-skid.parm"),
    ),
    f(
        "motorboat",
        SimClass::Rover,
        SimProgram::Rover,
        parm!("rover.parm", "motorboat.parm"),
    ),
    f(
        "sailboat",
        SimClass::Rover,
        SimProgram::Rover,
        parm!("rover.parm", "sailboat.parm"),
    ),
    f(
        "balancebot",
        SimClass::Rover,
        SimProgram::Rover,
        parm!("rover.parm", "rover-skid.parm", "balancebot.parm"),
    ),
    f(
        "vectored",
        SimClass::Sub,
        SimProgram::Sub,
        parm!("sub.parm"),
    ),
    f(
        "vectored_6dof",
        SimClass::Sub,
        SimProgram::Sub,
        parm!("sub-6dof.parm"),
    ),
    // PX4 SIH airframes (crate::px4_sitl::airframe), first of each class is
    // its default.
    px4("px4-quadx", SimClass::Multirotor),
    px4("px4-hex", SimClass::Multirotor),
    px4("px4-airplane", SimClass::Plane),
    px4("px4-vtol", SimClass::Vtol),
    // No tailsitter: PX4 v1.18's SIH tailsitter loses control in the
    // front transition and falls back to multicopter or crashes.
    px4("px4-rover", SimClass::Rover),
];

const fn f(
    model: &'static str,
    class: SimClass,
    program: SimProgram,
    defaults: &'static [&'static str],
) -> SimFrame {
    SimFrame {
        model,
        class,
        program,
        autopilot: "ardupilot",
        defaults,
    }
}

const fn px4(model: &'static str, class: SimClass) -> SimFrame {
    SimFrame {
        model,
        class,
        program: SimProgram::Px4,
        autopilot: "px4",
        defaults: &[],
    }
}

pub fn frame(model: &str) -> Option<&'static SimFrame> {
    FRAMES.iter().find(|f| f.model == model)
}

fn bundled_parm(name: &str) -> Option<&'static str> {
    macro_rules! files {
        ($($n:literal),* $(,)?) => {
            match name {
                $($n => Some(include_str!(concat!("../sitl-defaults/", $n))),)*
                _ => None,
            }
        };
    }
    files!(
        "copter.parm",
        "copter-X.parm",
        "copter-hexa.parm",
        "copter-octa.parm",
        "copter-octaquad.parm",
        "copter-y6.parm",
        "copter-tri.parm",
        "copter-deca.parm",
        "copter-single.parm",
        "copter-coax.parm",
        "copter-heli.parm",
        "copter-heli-dual.parm",
        "plane.parm",
        "plane-elevons.parm",
        "plane-vtail.parm",
        "plane-jet.parm",
        "glider.parm",
        "quadplane.parm",
        "quadplane-tilt.parm",
        "quadplane-tri.parm",
        "quadplane-tilttri.parm",
        "plane-tailsitter.parm",
        "quadplane-copter_tailsitter.parm",
        "firefly.parm",
        "rover.parm",
        "rover-skid.parm",
        "motorboat.parm",
        "sailboat.parm",
        "balancebot.parm",
        "sub.parm",
        "sub-6dof.parm",
    )
}

/// The defaults file for one instance: the frame's files in order, then the
/// instance's MAVLink system id (both the 4.6 and 4.7 names; the unknown one
/// is ignored).
pub fn defaults_text(frame: &SimFrame, sysid: u8) -> String {
    let mut s = String::new();
    for name in frame.defaults {
        if let Some(t) = bundled_parm(name) {
            s.push_str(t);
            if !s.ends_with('\n') {
                s.push('\n');
            }
        }
    }
    s.push_str(&format!("SYSID_THISMAV {sysid}\nMAV_SYSID {sysid}\n"));
    s
}

// ------------------------------------------------------------------ hosts

/// What this computer can download.
#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum Host {
    Windows,
    LinuxX64,
    LinuxArm,
    /// ArduPilot: a custom binary only; PX4 downloads.
    Mac,
    /// Anything else: a custom binary only.
    Other,
}

impl Host {
    pub fn current() -> Host {
        if cfg!(target_os = "windows") {
            Host::Windows
        } else if cfg!(all(target_os = "linux", target_arch = "x86_64")) {
            Host::LinuxX64
        } else if cfg!(all(
            target_os = "linux",
            any(target_arch = "arm", target_arch = "aarch64")
        )) {
            Host::LinuxArm
        } else if cfg!(target_os = "macos") {
            Host::Mac
        } else {
            Host::Other
        }
    }

    /// Programs there is a prebuilt download for.
    pub fn programs(self) -> &'static [SimProgram] {
        use SimProgram::*;
        // PX4: built for 64-bit Linux and macOS; Windows runs the Linux build in WSL.
        let px4 = cfg!(windows) || crate::px4_sitl::native_platform().is_some();
        match (self, px4) {
            (Host::Windows, true) => &[Copter, Heli, Plane, Rover, Px4],
            (Host::Windows, false) => &[Copter, Heli, Plane, Rover],
            (Host::LinuxX64 | Host::LinuxArm, true) => &[Copter, Heli, Plane, Rover, Sub, Px4],
            (Host::LinuxX64 | Host::LinuxArm, false) => &[Copter, Heli, Plane, Rover, Sub],
            (Host::Mac, true) => &[Px4],
            _ => &[],
        }
    }

    fn manifest_platform(self) -> Option<&'static str> {
        match self {
            Host::LinuxX64 => Some("SITL_x86_64_linux_gnu"),
            Host::LinuxArm => Some("SITL_arm_linux_gnueabihf"),
            _ => None,
        }
    }
}

pub const WINDOWS_SITL: &str = "https://firmware.ardupilot.org/Tools/MissionPlanner/sitl/";
const CYGWIN_DLLS: &[&str] = &[
    "cygatomic-1.dll",
    "cyggcc_s-1.dll",
    "cyggcc_s-seh-1.dll",
    "cyggomp-1.dll",
    "cygiconv-2.dll",
    "cygintl-8.dll",
    "cygquadmath-0.dll",
    "cygssp-0.dll",
    "cygstdc++-6.dll",
    "cygwin1.dll",
];

/// The Windows build URL for a program and channel.
pub fn windows_url(program: SimProgram, channel: Channel) -> Option<String> {
    let name = program.windows_name()?;
    let dir = match channel {
        Channel::Dev => "",
        Channel::Beta => "Beta/",
        Channel::Stable => program.windows_stable_dir(),
    };
    Some(format!("{WINDOWS_SITL}{dir}{name}.elf"))
}

/// A SITL build in the manifest.
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct SitlBuild {
    pub program: SimProgram,
    pub channel: Channel,
    pub version: String,
    pub url: String,
}

#[derive(Deserialize)]
struct Manifest {
    firmware: Vec<Entry>,
}

#[derive(Deserialize)]
struct Entry {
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
}

/// The newest SITL build per program and channel for `platform` in the
/// ArduPilot manifest JSON.
pub fn parse_manifest(json: impl Read, platform: &str) -> Result<Vec<SitlBuild>, Error> {
    let m: Manifest =
        serde_json::from_reader(json).map_err(|e| Error::Download(format!("bad manifest: {e}")))?;
    let mut out: Vec<SitlBuild> = Vec::new();
    for e in m.firmware {
        if e.platform != platform || e.url.is_empty() {
            continue;
        }
        let channel = match e.version_type.as_str() {
            "OFFICIAL" => Channel::Stable,
            "BETA" => Channel::Beta,
            "DEV" => Channel::Dev,
            _ => continue,
        };
        let Some(program) = [
            SimProgram::Copter,
            SimProgram::Heli,
            SimProgram::Plane,
            SimProgram::Rover,
            SimProgram::Sub,
        ]
        .into_iter()
        .find(|p| {
            let (v, t) = p.manifest_kind();
            // Copter builds name their frame (QUADROTOR, HEXAROTOR...) or
            // "Copter"; only heli builds are HELICOPTER.
            e.vehicletype == v
                && match p {
                    SimProgram::Copter => e.mav_type != "HELICOPTER",
                    _ => e.mav_type == t || e.mav_type.is_empty(),
                }
        }) else {
            continue;
        };
        let b = SitlBuild {
            program,
            channel,
            version: e.version,
            url: e.url,
        };
        match out
            .iter_mut()
            .find(|o| o.program == b.program && o.channel == b.channel)
        {
            Some(o) => {
                if crate::manifest::version_cmp(&b.version, &o.version).is_gt() {
                    *o = b;
                }
            }
            None => out.push(b),
        }
    }
    out.sort_by_key(|b| (b.program as u8, b.channel));
    Ok(out)
}

/// Where a ready binary is and what it is.
#[derive(Debug, Clone, Serialize)]
pub struct Binary {
    pub path: PathBuf,
    /// The release, when the source says (Linux manifest).
    pub version: Option<String>,
}

/// How long a downloaded development build is kept before it is fetched again.
const DEV_MAX_AGE: Duration = Duration::from_secs(3 * 24 * 3600);
/// Windows stable/beta builds have no version in the URL: refresh weekly.
const RELEASE_MAX_AGE: Duration = Duration::from_secs(7 * 24 * 3600);

fn age(path: &Path) -> Option<Duration> {
    std::fs::metadata(path)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| SystemTime::now().duration_since(t).ok())
}

fn write_atomic(path: &Path, bytes: &[u8]) -> Result<(), Error> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let tmp = path.with_extension("part");
    std::fs::write(&tmp, bytes)?;
    std::fs::rename(&tmp, path)?;
    Ok(())
}

#[cfg(unix)]
fn make_executable(path: &Path) -> Result<(), Error> {
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755))?;
    Ok(())
}
#[cfg(not(unix))]
fn make_executable(_: &Path) -> Result<(), Error> {
    Ok(())
}

/// Download (or reuse) the SITL build of `program` on `channel` for this
/// computer, under `cache_dir`. `progress(stage, bytes, total)`.
pub fn ensure_binary(
    cache_dir: &Path,
    program: SimProgram,
    channel: Channel,
    progress: &dyn Fn(&str, u64, u64),
) -> Result<Binary, Error> {
    let host = Host::current();
    if !host.programs().contains(&program) {
        return Err(Error::Unsupported(format!(
            "no prebuilt ArduPilot SITL of {program:?} for this computer; pick a SITL you built yourself"
        )));
    }
    let ch = match channel {
        Channel::Stable => "stable",
        Channel::Beta => "beta",
        Channel::Dev => "dev",
    };
    if host == Host::Windows {
        let url = windows_url(program, channel).expect("windows program");
        let dir = cache_dir.join("sitl").join(format!("windows-{ch}"));
        let exe = dir.join(format!("{}.exe", program.windows_name().unwrap_or("sitl")));
        let max = if channel == Channel::Dev {
            DEV_MAX_AGE
        } else {
            RELEASE_MAX_AGE
        };
        let stale = age(&exe).is_none_or(|a| a > max);
        if stale {
            let base = url.rsplit_once('/').map(|(b, _)| b).unwrap_or(WINDOWS_SITL);
            let fetched = (|| -> Result<(), Error> {
                for dll in CYGWIN_DLLS {
                    let p = dir.join(dll);
                    if age(&p).is_none_or(|a| a > max) {
                        progress(dll, 0, 0);
                        let bytes =
                            download(&format!("{base}/{dll}"), &|n, t| progress(dll, n, t))?;
                        write_atomic(&p, &bytes)?;
                    }
                }
                let bytes = download(&url, &|n, t| progress("sitl", n, t))?;
                write_atomic(&exe, &bytes)
            })();
            // Offline with an older copy: use it.
            if let Err(e) = fetched {
                if !exe.exists() {
                    return Err(e);
                }
                log::warn!(target: "mavcraft::sitl", "SITL update failed, using the copy on disk: {e}");
            }
        }
        return Ok(Binary {
            path: exe,
            version: None,
        });
    }
    let platform = host.manifest_platform().expect("linux host");
    let list_dir = cache_dir.join("sitl");
    let builds = (|| -> Result<Vec<SitlBuild>, Error> {
        let gz = crate::manifest::cached_manifest(cache_dir, &|n, t| progress("manifest", n, t))?;
        let file = std::fs::File::open(gz)?;
        parse_manifest(flate2::read::GzDecoder::new(file), platform)
    })();
    let builds = match builds {
        Ok(b) => b,
        Err(e) => {
            // Offline: the newest copy of this program and channel on disk.
            if let Some(b) = newest_on_disk(&list_dir, program, ch) {
                log::warn!(target: "mavcraft::sitl", "manifest unavailable, using {}: {e}", b.path.display());
                return Ok(b);
            }
            return Err(e);
        }
    };
    let Some(b) = builds
        .into_iter()
        .find(|b| b.program == program && b.channel == channel)
    else {
        return Err(Error::Unsupported(format!(
            "ArduPilot publishes no {ch} SITL of {program:?} for {platform}"
        )));
    };
    let dir = list_dir.join(format!("{platform}-{ch}-{}", sanitize(&b.version)));
    let path = dir.join(program.file_name());
    let dev_stale = channel == Channel::Dev && age(&path).is_some_and(|a| a > DEV_MAX_AGE);
    if !path.exists() || dev_stale {
        match download(&b.url, &|n, t| progress("sitl", n, t)) {
            Ok(bytes) => {
                write_atomic(&path, &bytes)?;
                make_executable(&path)?;
            }
            Err(e) if path.exists() => {
                log::warn!(target: "mavcraft::sitl", "SITL update failed, using the copy on disk: {e}");
            }
            Err(e) => {
                // A newer release that won't download: the newest one on disk.
                if let Some(old) = newest_on_disk(&list_dir, program, ch) {
                    log::warn!(target: "mavcraft::sitl", "SITL download failed, using {}: {e}", old.path.display());
                    return Ok(old);
                }
                return Err(e);
            }
        }
    }
    Ok(Binary {
        path,
        version: Some(b.version),
    })
}

fn sanitize(s: &str) -> String {
    s.chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '.' {
                c
            } else {
                '_'
            }
        })
        .collect()
}

fn newest_on_disk(dir: &Path, program: SimProgram, ch: &str) -> Option<Binary> {
    let mut best: Option<(String, PathBuf)> = None;
    for e in std::fs::read_dir(dir).ok()?.flatten() {
        let name = e.file_name().to_string_lossy().to_string();
        let Some(ver) = name
            .split_once(&format!("-{ch}-"))
            .map(|(_, v)| v.to_string())
        else {
            continue;
        };
        let p = e.path().join(program.file_name());
        if p.exists()
            && best
                .as_ref()
                .is_none_or(|(v, _)| crate::manifest::version_cmp(&ver, v).is_gt())
        {
            best = Some((ver, p));
        }
    }
    best.map(|(v, path)| Binary {
        path,
        version: Some(v),
    })
}

// ------------------------------------------------------------------ launch

/// What to start.
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LaunchOptions {
    pub model: String,
    pub lat: f64,
    pub lon: f64,
    /// Home altitude above sea level, metres.
    #[serde(default)]
    pub alt: f64,
    /// Heading at home, degrees.
    #[serde(default)]
    pub heading: f64,
    /// Simulation speed-up (1 = real time).
    #[serde(default = "one")]
    pub speedup: f64,
    /// Erase stored parameters first.
    #[serde(default)]
    pub wipe: bool,
    /// Vehicles to start (a swarm when more than one).
    #[serde(default = "one_u8")]
    pub count: u8,
    /// Extra command line, split on whitespace.
    #[serde(default)]
    pub extra: String,
}

fn one() -> f64 {
    1.0
}
fn one_u8() -> u8 {
    1
}

/// SERIAL0's TCP port for SITL instance `n`.
pub fn tcp_port(instance: u8) -> u16 {
    5760 + 10 * instance as u16
}

/// The first `count` of `0..max` that aren't in `used` and whose port nobody
/// listens on: the user may run a simulator of their own next to the app, and
/// ArduPilot's own tools start it on the same ports. Fewer when that runs out.
pub fn free_instances(max: u8, used: &[u8], count: usize) -> Vec<u8> {
    (0..max)
        .filter(|i| !used.contains(i) && port_free(tcp_port(*i)))
        .take(count)
        .collect()
}

/// Whether a simulator can listen on TCP `port`. Only binds: listening would
/// ask for permission in the Windows firewall, and connecting would take the
/// one place a simulator has. Both addresses, because Windows and macOS let
/// one be bound next to the other.
fn port_free(port: u16) -> bool {
    [Ipv4Addr::UNSPECIFIED, Ipv4Addr::LOCALHOST]
        .into_iter()
        .all(|ip| {
            let bind = || {
                let s = Socket::new(Domain::IPV4, Type::STREAM, None)?;
                // As a simulator does: connections still closing don't count.
                // On Windows it would let a port in use be bound.
                #[cfg(not(windows))]
                s.set_reuse_address(true)?;
                s.bind(&SocketAddrV4::new(ip, port).into())
            };
            let bound: std::io::Result<()> = bind();
            // Anything else (no permission, no IPv4) is for the start to report.
            !matches!(bound, Err(e) if e.kind() == std::io::ErrorKind::AddrInUse)
        })
}

/// System ids of the PX4 simulators running on this computer, the user's own
/// too (`make px4_sitl`). A PX4 takes its ports and its lock from its system
/// id, so two with one id can't run together.
pub fn px4_ids_in_use() -> Vec<u8> {
    use crate::px4_sitl::{instance_for, udp_port};
    (1..=250)
        .filter(|&id| {
            let bound = std::net::UdpSocket::bind(("0.0.0.0", udp_port(instance_for(id))));
            matches!(bound, Err(e) if e.kind() == std::io::ErrorKind::AddrInUse)
        })
        .collect()
}

/// System ids for `instances` new simulators. Each gets its usual id
/// (instance + 1) unless a real vehicle the app knows uses it (`avoid`: heard,
/// remembered, named, ...); then the lowest id nobody uses. A simulator must
/// never look like a real drone: names, colours and video picks are kept by
/// system id. Fewer ids than instances when 1..=250 runs out.
pub fn pick_sysids(instances: &[u8], avoid: &[u8]) -> Vec<u8> {
    let mut taken: Vec<u8> = avoid.to_vec();
    let mut out = Vec::new();
    for &i in instances {
        let usual = i.saturating_add(1);
        let id = if usual <= 250 && !taken.contains(&usual) {
            Some(usual)
        } else {
            (1..=250u8).find(|s| !taken.contains(s))
        };
        let Some(id) = id else { break };
        taken.push(id);
        out.push(id);
    }
    out
}

/// Home of the vehicle `index` of a swarm: a row 5 m apart, to the right of
/// the heading, so they don't start on top of each other.
pub fn swarm_home(lat: f64, lon: f64, heading: f64, index: u8) -> (f64, f64) {
    if index == 0 {
        return (lat, lon);
    }
    let d = 5.0 * index as f64;
    let brg = (heading + 90.0).to_radians();
    let dn = d * brg.cos();
    let de = d * brg.sin();
    let r = 6_378_137.0;
    (
        lat + (dn / r).to_degrees(),
        lon + (de / (r * lat.to_radians().cos())).to_degrees(),
    )
}

/// The command line of one instance. `defaults` is the defaults file name in
/// the instance's working directory.
pub fn command_line(opts: &LaunchOptions, index: u8, instance: u8, defaults: &str) -> Vec<String> {
    let (lat, lon) = swarm_home(opts.lat, opts.lon, opts.heading, index);
    let speed = if opts.speedup.is_finite() && opts.speedup > 0.0 {
        opts.speedup
    } else {
        1.0
    };
    let mut a = vec![
        "--model".to_string(),
        opts.model.clone(),
        "--home".to_string(),
        format!(
            "{lat:.7},{lon:.7},{:.1},{:.0}",
            opts.alt,
            opts.heading.rem_euclid(360.0)
        ),
        "--speedup".to_string(),
        format!("{speed}"),
        "--instance".to_string(),
        instance.to_string(),
        "--serial0".to_string(),
        "tcp:0".to_string(),
        "--defaults".to_string(),
        defaults.to_string(),
    ];
    if opts.wipe {
        a.push("--wipe".to_string());
    }
    a.extend(opts.extra.split_whitespace().map(str::to_string));
    a
}

/// A running SITL instance. Dropping it stops the simulator.
pub struct SitlProcess {
    pub instance: u8,
    pub sysid: u8,
    pub port: u16,
    pub model: String,
    pub dir: PathBuf,
    child: Child,
    output: Arc<Mutex<VecDeque<String>>>,
    /// PX4 here: the TCP bridge to its UDP port.
    bridge: Option<crate::px4_sitl::Bridge>,
    /// PX4 in WSL: closing this stops the runner and PX4 inside WSL.
    stdin: Option<std::process::ChildStdin>,
}

impl SitlProcess {
    pub fn url(&self) -> String {
        format!("tcpout:127.0.0.1:{}", self.port)
    }

    /// Still running.
    pub fn alive(&mut self) -> bool {
        matches!(self.child.try_wait(), Ok(None))
    }

    /// The last lines the simulator printed.
    pub fn output(&self) -> Vec<String> {
        self.output.lock().unwrap().iter().cloned().collect()
    }

    pub fn pid(&self) -> u32 {
        self.child.id()
    }

    pub fn stop(&mut self) {
        self.bridge = None;
        if self.stdin.take().is_some() {
            // Let the runner (WSL) or watchdog (macOS) stop PX4; killing
            // wsl.exe or the watchdog itself may not.
            let until = Instant::now() + Duration::from_secs(3);
            while Instant::now() < until && self.alive() {
                std::thread::sleep(Duration::from_millis(50));
            }
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

impl Drop for SitlProcess {
    fn drop(&mut self) {
        self.stop();
    }
}

/// Start one SITL instance of `binary` and wait until it listens on its TCP
/// port. `work` is the instance's working directory (its eeprom.bin, logs and
/// terrain live there, so a vehicle keeps its parameters between runs).
pub fn launch(
    binary: &Path,
    opts: &LaunchOptions,
    index: u8,
    instance: u8,
    sysid: u8,
    work: &Path,
) -> Result<SitlProcess, Error> {
    let frame = frame(&opts.model);
    std::fs::create_dir_all(work)?;
    let defaults = "mavcraft-defaults.parm";
    let text = match frame {
        Some(f) => defaults_text(f, sysid),
        None => format!("SYSID_THISMAV {sysid}\nMAV_SYSID {sysid}\n"),
    };
    std::fs::write(work.join(defaults), text)?;
    let args = command_line(opts, index, instance, defaults);
    log::info!(target: "mavcraft::sitl", "start {} {}", binary.display(), args.join(" "));
    let mut cmd = Command::new(binary);
    cmd.args(&args)
        .current_dir(work)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if let Some(dir) = binary.parent() {
        // Cygwin builds find their DLLs on PATH; SITL keeps its files under HOME.
        let path = std::env::var_os("PATH").unwrap_or_default();
        let mut paths = vec![dir.to_path_buf()];
        paths.extend(std::env::split_paths(&path));
        if let Ok(p) = std::env::join_paths(paths) {
            cmd.env("PATH", p);
        }
        cmd.env("HOME", work);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let child = tied::spawn(cmd)
        .map_err(|e| Error::Sitl(format!("could not start {}: {e}", binary.display())))?;
    supervise(
        child,
        Started {
            instance,
            sysid,
            port: tcp_port(instance),
            model: opts.model.clone(),
            dir: work.to_path_buf(),
        },
        is_listening,
        Duration::from_secs(30),
        None,
    )
}

/// Who a started process is.
struct Started {
    instance: u8,
    sysid: u8,
    port: u16,
    model: String,
    dir: PathBuf,
}

/// Keep the last lines a started simulator prints and wait until one of them
/// says it is `ready`, or it exits or `timeout` passes.
fn supervise(
    mut child: Child,
    s: Started,
    ready: fn(&str) -> bool,
    timeout: Duration,
    bridge: Option<crate::px4_sitl::Bridge>,
) -> Result<SitlProcess, Error> {
    let instance = s.instance;
    let output = Arc::new(Mutex::new(VecDeque::new()));
    let (ready_tx, ready_rx) = std::sync::mpsc::channel::<()>();
    for stream in [
        child
            .stdout
            .take()
            .map(|s| Box::new(s) as Box<dyn Read + Send>),
        child
            .stderr
            .take()
            .map(|s| Box::new(s) as Box<dyn Read + Send>),
    ]
    .into_iter()
    .flatten()
    {
        let out = output.clone();
        let tx = ready_tx.clone();
        std::thread::Builder::new()
            .name(format!("sitl-{instance}"))
            .spawn(move || {
                for line in BufReader::new(stream).lines().map_while(Result::ok) {
                    let line = crate::px4_sitl::plain(&line);
                    log::debug!(target: "mavcraft::sitl", "[{instance}] {line}");
                    if ready(&line) {
                        let _ = tx.send(());
                    }
                    let mut o = out.lock().unwrap();
                    if o.len() >= 200 {
                        o.pop_front();
                    }
                    o.push_back(line);
                }
            })?;
    }
    drop(ready_tx);
    let stdin = child.stdin.take();
    let mut p = SitlProcess {
        instance: s.instance,
        sysid: s.sysid,
        port: s.port,
        model: s.model,
        dir: s.dir,
        child,
        output,
        bridge,
        stdin,
    };
    let deadline = Instant::now() + timeout;
    loop {
        match ready_rx.recv_timeout(Duration::from_millis(200)) {
            Ok(()) => return Ok(p),
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) | Err(_) if !p.alive() => {
                // The last lines it printed may still be on their way.
                std::thread::sleep(Duration::from_millis(200));
                let tail = p.output();
                let last = tail
                    .iter()
                    .rev()
                    .take(6)
                    .rev()
                    .cloned()
                    .collect::<Vec<_>>()
                    .join("\n");
                return Err(Error::Sitl(format!(
                    "the simulator stopped while starting:\n{last}"
                )));
            }
            Err(_) if Instant::now() > deadline => {
                p.stop();
                return Err(Error::Sitl(format!(
                    "the simulator did not open its port within {} s",
                    timeout.as_secs()
                )));
            }
            Err(_) => {}
        }
    }
}

// ------------------------------------------------------------------ programs

/// What a simulator runs.
#[derive(Debug, Clone, PartialEq)]
pub enum Program {
    /// An ArduPilot SITL binary.
    ArduPilot(PathBuf),
    /// A PX4 bundle (`bin/px4`, `etc/`) on this computer.
    Px4(PathBuf),
    /// A PX4 bundle inside WSL (Windows), as a Linux path there.
    Px4Wsl(String),
}

/// Download (or reuse) what `model` runs on `channel`, or check the user's
/// own build. Returns the program and its version when known.
pub fn ensure_program(
    cache_dir: &Path,
    model: &str,
    channel: Channel,
    own: Option<&Path>,
    progress: &dyn Fn(&str, u64, u64),
) -> Result<(Program, Option<String>), Error> {
    let program = frame(model)
        .map(|f| f.program)
        .ok_or_else(|| Error::Sitl(format!("unknown frame {model}")))?;
    if program == SimProgram::Px4 {
        let v = Some(crate::px4_sitl::VERSION.trim_start_matches('v').to_string());
        if let Some(p) = own {
            let root = crate::px4_sitl::bundle_of(p).ok_or_else(|| {
                Error::Sitl(format!(
                    "{} is not a PX4 SITL build (pick build/px4_sitl_default/bin/px4)",
                    p.display()
                ))
            })?;
            return Ok((Program::Px4(root), None));
        }
        if cfg!(windows) {
            let d = crate::px4_sitl::ensure_wsl_bundle(cache_dir, progress)?;
            return Ok((Program::Px4Wsl(d), v));
        }
        return Ok((
            Program::Px4(crate::px4_sitl::ensure_bundle(cache_dir, progress)?),
            v,
        ));
    }
    if let Some(p) = own {
        if !p.is_file() {
            return Err(Error::Sitl(format!("{} not found", p.display())));
        }
        return Ok((Program::ArduPilot(p.to_path_buf()), None));
    }
    let b = ensure_binary(cache_dir, program, channel, progress)?;
    Ok((Program::ArduPilot(b.path), b.version))
}

/// Start one simulator of `program` (see [`launch`] for ArduPilot). A PX4
/// runs as instance `sysid - 1` (PX4 sets its system id from that) and
/// answers on [`tcp_port`]`(instance)` through its bridge.
pub fn start(
    program: &Program,
    opts: &LaunchOptions,
    index: u8,
    instance: u8,
    sysid: u8,
    work: &Path,
) -> Result<SitlProcess, Error> {
    use crate::px4_sitl as px4;
    let bundle = match program {
        Program::ArduPilot(b) => return launch(b, opts, index, instance, sysid, work),
        Program::Px4(_) | Program::Px4Wsl(_) => program,
    };
    let (lat, lon) = swarm_home(opts.lat, opts.lon, opts.heading, index);
    let l = px4::Px4Launch {
        model: opts.model.clone(),
        px4_instance: px4::instance_for(sysid),
        lat,
        lon,
        alt: opts.alt,
        speedup: if opts.speedup.is_finite() && opts.speedup > 0.0 {
            opts.speedup
        } else {
            1.0
        },
        params: px4::extra_params(&opts.extra)?,
    };
    let port = tcp_port(instance);
    let started = Started {
        instance,
        sysid,
        port,
        model: opts.model.clone(),
        dir: work.to_path_buf(),
    };
    match bundle {
        Program::Px4(root) => {
            std::fs::create_dir_all(work)?;
            if opts.wipe {
                px4::wipe(work);
            }
            // Listen first: a port in use fails now.
            let bridge = px4::Bridge::start(port, px4::udp_port(l.px4_instance))?;
            let cmd = px4::command(root, &l, work)?;
            // macOS has no parent-death signal: a watchdog on a pipe from the
            // app stops PX4 when the app goes, even on a crash or Force Quit.
            #[cfg(target_os = "macos")]
            let mut cmd = {
                let mut w = px4::watched(&cmd);
                w.stdin(Stdio::piped());
                w
            };
            #[cfg(not(target_os = "macos"))]
            let mut cmd = {
                let mut cmd = cmd;
                cmd.stdin(Stdio::null());
                cmd
            };
            cmd.stdout(Stdio::piped()).stderr(Stdio::piped());
            log::info!(target: "mavcraft::sitl", "start PX4 {} instance {} in {}", l.model, l.px4_instance, work.display());
            let child = tied::spawn(cmd).map_err(|e| {
                Error::Sitl(format!(
                    "could not start {}: {e}",
                    root.join("bin/px4").display()
                ))
            })?;
            supervise(
                child,
                started,
                px4::is_ready,
                Duration::from_secs(60),
                Some(bridge),
            )
        }
        Program::Px4Wsl(dir) => {
            // Inside WSL: its own folder per vehicle, under its home.
            let name = work
                .file_name()
                .map(|n| n.to_string_lossy().to_string())
                .unwrap_or_else(|| format!("px4-{instance}"));
            let args = px4::RunnerArgs {
                tcp: port,
                work: PathBuf::from(name),
                wipe: opts.wipe,
                launch: l,
            }
            .to_args();
            let runner = format!("{dir}/bin/mavcraft-px4-sitl");
            log::info!(target: "mavcraft::sitl", "start {runner} {} in WSL", args.join(" "));
            let mut cmd = px4::wsl_command(&runner, &args);
            cmd.stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped());
            let child = tied::spawn(cmd)
                .map_err(|e| Error::Wsl(format!("could not start {}: {e}", px4::wsl_exe())))?;
            // The first start of WSL takes a while.
            supervise(child, started, px4::is_ready, Duration::from_secs(90), None)
        }
        Program::ArduPilot(_) => unreachable!(),
    }
}

/// Start a simulator so it can't outlive the app, even when the app is
/// killed or crashes.
mod tied {
    use std::process::{Child, Command};

    /// Windows: every simulator joins one job object that kills its processes
    /// when the app's handle to it closes (also when the app dies).
    #[cfg(windows)]
    pub fn spawn(mut cmd: Command) -> std::io::Result<Child> {
        use std::os::windows::io::AsRawHandle;
        use std::sync::OnceLock;
        use windows_sys::Win32::System::JobObjects::{
            AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
            SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
            JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        };
        // The handle as an integer: raw pointers aren't Sync.
        static JOB: OnceLock<usize> = OnceLock::new();
        let job = *JOB.get_or_init(|| unsafe {
            let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
            if job.is_null() {
                return 0;
            }
            let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            SetInformationJobObject(
                job,
                JobObjectExtendedLimitInformation,
                &info as *const _ as *const _,
                std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            );
            job as usize
        });
        let child = cmd.spawn()?;
        if job != 0 {
            unsafe {
                AssignProcessToJobObject(job as _, child.as_raw_handle() as _);
            }
        }
        Ok(child)
    }

    /// Linux: the parent-death signal. It fires when the thread that started
    /// the child ends, so every simulator is started from one thread that
    /// lives as long as the app.
    #[cfg(target_os = "linux")]
    pub fn spawn(cmd: Command) -> std::io::Result<Child> {
        use std::os::unix::process::CommandExt;
        use std::sync::mpsc::{channel, Sender};
        use std::sync::{Mutex, OnceLock};
        type Job = (Command, Sender<std::io::Result<Child>>);
        static SPAWNER: OnceLock<Mutex<Sender<Job>>> = OnceLock::new();
        let tx = SPAWNER.get_or_init(|| {
            let (tx, rx) = channel::<Job>();
            std::thread::Builder::new()
                .name("sitl-spawner".into())
                .spawn(move || {
                    for (mut cmd, reply) in rx {
                        unsafe {
                            cmd.pre_exec(|| {
                                libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGTERM);
                                Ok(())
                            });
                        }
                        let _ = reply.send(cmd.spawn());
                    }
                })
                .expect("sitl spawner thread");
            Mutex::new(tx)
        });
        let (reply, answer) = channel();
        tx.lock()
            .unwrap()
            .send((cmd, reply))
            .map_err(|_| std::io::Error::other("simulator spawner stopped"))?;
        answer
            .recv()
            .map_err(|_| std::io::Error::other("simulator spawner stopped"))?
    }

    /// Elsewhere (macOS): stopped when the app closes normally.
    #[cfg(not(any(windows, target_os = "linux")))]
    pub fn spawn(mut cmd: Command) -> std::io::Result<Child> {
        cmd.spawn()
    }
}

/// SITL prints this once SERIAL0 waits for the ground station.
fn is_listening(line: &str) -> bool {
    // Printed once bind and listen succeeded ("bind port N for SERIAL0" comes
    // before them, so a port in use would look ready).
    line.contains("SERIAL0 on TCP port") || line.contains("Waiting for connection")
}

#[cfg(test)]
mod tests {
    #[test]
    fn sim_ids_never_take_a_real_vehicles_id() {
        use super::pick_sysids;
        // Nothing to avoid: instance n is id n + 1, as before.
        assert_eq!(pick_sysids(&[0, 1, 2, 3], &[]), vec![1, 2, 3, 4]);
        // Real drones with ids 1, 3 and 4: the sims go around them.
        assert_eq!(pick_sysids(&[0, 1, 2, 3], &[1, 3, 4]), vec![2, 5, 6, 7]);
        // A second batch keeps clear of the first batch's ids too.
        assert_eq!(pick_sysids(&[4, 5], &[1, 2, 3, 4, 5]), vec![6, 7]);
        // Never 0 and never above 250; stops when none are left.
        let all: Vec<u8> = (1..=250).collect();
        assert!(pick_sysids(&[0], &all).is_empty());
        assert_eq!(pick_sysids(&[250], &[]), vec![1]);
    }

    use super::*;

    #[test]
    fn every_frame_has_its_defaults_bundled() {
        for f in FRAMES {
            for d in f.defaults {
                assert!(bundled_parm(d).is_some(), "{} needs {d}", f.model);
            }
            let t = defaults_text(f, 3);
            assert!(t.ends_with("SYSID_THISMAV 3\nMAV_SYSID 3\n"));
        }
    }

    #[test]
    fn every_px4_frame_has_its_sih_airframe() {
        let px4: Vec<_> = FRAMES
            .iter()
            .filter(|f| f.program == SimProgram::Px4)
            .collect();
        assert_eq!(px4.len(), 5);
        for f in px4 {
            assert_eq!(f.autopilot, "px4");
            assert!(crate::px4_sitl::airframe(f.model).is_some(), "{}", f.model);
        }
        let first = |c: SimClass| {
            FRAMES
                .iter()
                .find(|f| f.class == c && f.autopilot == "px4")
                .map(|f| f.model)
        };
        assert_eq!(first(SimClass::Multirotor), Some("px4-quadx"));
        assert_eq!(first(SimClass::Vtol), Some("px4-vtol"));
        assert_eq!(first(SimClass::Heli), None);
    }

    #[test]
    fn frame_classes_start_with_their_default() {
        let first = |c: SimClass| FRAMES.iter().find(|f| f.class == c).unwrap().model;
        assert_eq!(first(SimClass::Multirotor), "quad");
        assert_eq!(first(SimClass::Plane), "plane");
        assert_eq!(first(SimClass::Vtol), "quadplane");
        assert_eq!(first(SimClass::Heli), "heli");
        assert_eq!(first(SimClass::Rover), "rover");
        assert_eq!(first(SimClass::Sub), "vectored");
    }

    #[test]
    fn windows_urls() {
        assert_eq!(
            windows_url(SimProgram::Copter, Channel::Dev).unwrap(),
            "https://firmware.ardupilot.org/Tools/MissionPlanner/sitl/ArduCopter.elf"
        );
        assert_eq!(
            windows_url(SimProgram::Heli, Channel::Stable).unwrap(),
            "https://firmware.ardupilot.org/Tools/MissionPlanner/sitl/CopterStable/ArduHeli.elf"
        );
        assert_eq!(
            windows_url(SimProgram::Plane, Channel::Beta).unwrap(),
            "https://firmware.ardupilot.org/Tools/MissionPlanner/sitl/Beta/ArduPlane.elf"
        );
        assert!(windows_url(SimProgram::Sub, Channel::Stable).is_none());
    }

    #[test]
    fn manifest_picks_newest_sitl_per_program_and_channel() {
        let json = r#"{"firmware":[
          {"platform":"SITL_x86_64_linux_gnu","vehicletype":"Copter","mav-type":"Copter","mav-firmware-version-type":"OFFICIAL","mav-firmware-version":"4.6.2","url":"c462","format":"ELF"},
          {"platform":"SITL_x86_64_linux_gnu","vehicletype":"Copter","mav-type":"Copter","mav-firmware-version-type":"OFFICIAL","mav-firmware-version":"4.6.10","url":"c4610","format":"ELF"},
          {"platform":"SITL_x86_64_linux_gnu","vehicletype":"Copter","mav-type":"HELICOPTER","mav-firmware-version-type":"OFFICIAL","mav-firmware-version":"4.6.10","url":"h","format":"ELF"},
          {"platform":"SITL_x86_64_linux_gnu","vehicletype":"Plane","mav-type":"FIXED_WING","mav-firmware-version-type":"DEV","mav-firmware-version":"4.8.0","url":"p","format":"ELF"},
          {"platform":"SITL_arm_linux_gnueabihf","vehicletype":"Rover","mav-type":"GROUND_ROVER","mav-firmware-version-type":"OFFICIAL","mav-firmware-version":"4.6.0","url":"r","format":"ELF"},
          {"platform":"CubeOrange","vehicletype":"Copter","mav-type":"Copter","mav-firmware-version-type":"OFFICIAL","mav-firmware-version":"4.6.10","url":"x","format":"apj"}
        ]}"#;
        let b = parse_manifest(json.as_bytes(), "SITL_x86_64_linux_gnu").unwrap();
        let find = |p, c| {
            b.iter()
                .find(|x| x.program == p && x.channel == c)
                .map(|x| x.url.as_str())
        };
        assert_eq!(find(SimProgram::Copter, Channel::Stable), Some("c4610"));
        assert_eq!(find(SimProgram::Heli, Channel::Stable), Some("h"));
        assert_eq!(find(SimProgram::Plane, Channel::Dev), Some("p"));
        assert_eq!(find(SimProgram::Rover, Channel::Stable), None);
        assert_eq!(b.len(), 3);
    }

    #[test]
    fn command_line_for_a_swarm_member() {
        let o = LaunchOptions {
            model: "quad".into(),
            lat: 59.0,
            lon: 10.0,
            alt: 41.0,
            heading: 90.0,
            speedup: 2.0,
            wipe: true,
            count: 3,
            extra: " --rate 400 ".into(),
        };
        let a = command_line(&o, 2, 4, "d.parm");
        let s = a.join(" ");
        assert!(s.starts_with("--model quad --home "), "{s}");
        assert!(
            s.contains(
                "--speedup 2 --instance 4 --serial0 tcp:0 --defaults d.parm --wipe --rate 400"
            ),
            "{s}"
        );
        // Heading east: the third vehicle stands 10 m south of the first.
        let home = &a[3];
        let lat: f64 = home.split(',').next().unwrap().parse().unwrap();
        assert!((lat - (59.0 - 10.0 / 111_320.0)).abs() < 2e-6, "{home}");
        assert!(home.ends_with(",41.0,90"));
        assert_eq!(tcp_port(4), 5800);
    }

    #[test]
    fn skips_instances_whose_port_is_in_use() {
        // High instances: a developer may run simulators on the usual ones.
        let used: Vec<u8> = (0..24).collect();
        let before = free_instances(32, &used, 3);
        assert_eq!(before.len(), 3, "ports 6000.. are free here: {before:?}");
        for ip in ["0.0.0.0", "127.0.0.1"] {
            let other = std::net::TcpListener::bind((ip, tcp_port(before[0]))).expect("listen");
            assert_eq!(free_instances(32, &used, 2), before[1..], "{ip}");
            drop(other);
            assert_eq!(free_instances(32, &used, 3), before, "{ip}");
        }
    }

    #[test]
    fn a_running_px4_keeps_its_id() {
        let port = crate::px4_sitl::udp_port(crate::px4_sitl::instance_for(240));
        let px4 = std::net::UdpSocket::bind(("0.0.0.0", port)).expect("bind");
        assert!(px4_ids_in_use().contains(&240));
        drop(px4);
        assert!(!px4_ids_in_use().contains(&240));
    }

    #[test]
    fn listening_line() {
        assert!(is_listening("SERIAL0 on TCP port 5760"));
        assert!(is_listening("Waiting for connection ...."));
        assert!(!is_listening("bind port 5760 for SERIAL0"));
        assert!(!is_listening("Starting sketch 'ArduCopter'"));
    }
}

/// Starts a real SITL when `ARDUPILOT_SITL` points at an `arducopter` build.
#[cfg(test)]
mod live {
    use super::*;

    #[test]
    fn launches_two_copters_that_answer_on_their_ports() {
        let Ok(bin) = std::env::var("ARDUPILOT_SITL") else {
            return;
        };
        let work = std::env::temp_dir().join(format!("mavcraft-sitl-test-{}", std::process::id()));
        let opts = LaunchOptions {
            model: "quad".into(),
            lat: 59.42,
            lon: 10.23,
            alt: 40.0,
            heading: 0.0,
            speedup: 1.0,
            wipe: true,
            count: 2,
            extra: String::new(),
        };
        let mut procs = Vec::new();
        for i in 0..2u8 {
            let p = launch(
                Path::new(&bin),
                &opts,
                i,
                i + 3,
                i + 4,
                &work.join(i.to_string()),
            )
            .expect("launch");
            assert_eq!(p.port, tcp_port(i + 3));
            procs.push(p);
        }
        for p in &mut procs {
            let mut s = std::net::TcpStream::connect(("127.0.0.1", p.port)).expect("connect");
            s.set_read_timeout(Some(Duration::from_secs(10))).unwrap();
            let mut buf = [0u8; 280];
            // MAVLink v2 HEARTBEAT from the instance's system id.
            let deadline = Instant::now() + Duration::from_secs(20);
            let mut seen = false;
            while Instant::now() < deadline && !seen {
                let n = s.read(&mut buf).expect("read");
                seen = buf[..n].windows(6).any(|w| w[0] == 0xFD && w[5] == p.sysid);
            }
            assert!(seen, "no MAVLink from sysid {}", p.sysid);
            assert!(p.alive());
        }
        drop(procs);
        let _ = std::fs::remove_dir_all(work);
    }
}

/// Starts real PX4 SITL when `PX4_SITL` points at a `build/px4_sitl_default`
/// folder (or an unpacked archive).
#[cfg(test)]
mod live_px4 {
    use super::*;

    #[test]
    fn launches_two_px4_that_answer_over_tcp_with_their_ids() {
        let Ok(dir) = std::env::var("PX4_SITL") else {
            return;
        };
        let work = std::env::temp_dir().join(format!("mavcraft-px4-test-{}", std::process::id()));
        let opts = LaunchOptions {
            model: "px4-quadx".into(),
            lat: 59.42,
            lon: 10.23,
            alt: 40.0,
            heading: 0.0,
            speedup: 1.0,
            wipe: true,
            count: 2,
            extra: "MPC_XY_VEL_MAX=8".into(),
        };
        let program = Program::Px4(PathBuf::from(dir));
        let mut procs = Vec::new();
        // Instance 5 runs system id 9 (PX4 instance 8).
        for (i, (inst, id)) in [(5u8, 9u8), (6, 3)].into_iter().enumerate() {
            let p = start(
                &program,
                &opts,
                i as u8,
                inst,
                id,
                &work.join(inst.to_string()),
            )
            .expect("start");
            assert_eq!(p.port, tcp_port(inst));
            procs.push(p);
        }
        for p in &mut procs {
            let mut s = std::net::TcpStream::connect(("127.0.0.1", p.port)).expect("connect");
            s.set_read_timeout(Some(Duration::from_secs(10))).unwrap();
            let hb = heartbeat();
            let mut buf = [0u8; 2048];
            let deadline = Instant::now() + Duration::from_secs(20);
            let mut seen = false;
            while Instant::now() < deadline && !seen {
                use std::io::Write;
                s.write_all(&hb).unwrap();
                let n = s.read(&mut buf).unwrap_or(0);
                seen = buf[..n].windows(6).any(|w| {
                    (w[0] == 0xFD && w[5] == p.sysid) || (w[0] == 0xFE && w[3] == p.sysid)
                });
            }
            assert!(seen, "no MAVLink from sysid {}", p.sysid);
            assert!(p.alive());
        }
        let out = procs[0].output().join("\n");
        assert!(out.contains("MPC_XY_VEL_MAX"), "{out}");
        drop(procs);
        let _ = std::fs::remove_dir_all(work);
    }

    /// A ground station HEARTBEAT (MAVLink 1, system 255): PX4 answers
    /// whoever writes to its port.
    pub(super) fn heartbeat() -> Vec<u8> {
        let mut hb = vec![0xFE, 9, 0, 255, 190, 0, 0, 0, 0, 0, 6, 8, 0, 0, 3, 0, 0];
        let crc = mavlink_crc(&hb[1..], 50);
        hb[15] = (crc & 0xff) as u8;
        hb[16] = (crc >> 8) as u8;
        hb
    }

    /// MAVLink X.25 checksum over `bytes` and the message's extra byte.
    fn mavlink_crc(bytes: &[u8], extra: u8) -> u16 {
        let mut crc: u16 = 0xffff;
        for &b in bytes[..bytes.len() - 2]
            .iter()
            .chain(std::iter::once(&extra))
        {
            let mut tmp = b ^ (crc & 0xff) as u8;
            tmp ^= tmp << 4;
            crc = (crc >> 8) ^ ((tmp as u16) << 8) ^ ((tmp as u16) << 3) ^ ((tmp as u16) >> 4);
        }
        crc
    }
}

/// The Windows path (WSL) on Linux, with a stand-in for `wsl.exe` that runs
/// the command here (`MAVCRAFT_WSL`) and the archive served from
/// `MAVCRAFT_PX4_SITL_URL`: download, checksum, unpack "in WSL", start the
/// runner and talk to PX4 through it.
#[cfg(test)]
mod live_px4_wsl {
    use super::*;

    #[test]
    fn installs_and_starts_px4_the_way_windows_does() {
        if std::env::var("MAVCRAFT_WSL").is_err() || std::env::var("MAVCRAFT_PX4_SITL_URL").is_err()
        {
            return;
        }
        let cache = std::env::temp_dir().join(format!("mavcraft-wsl-test-{}", std::process::id()));
        let stages = Mutex::new(Vec::<String>::new());
        let dir = crate::px4_sitl::ensure_wsl_bundle(&cache, &|s, _, _| {
            stages.lock().unwrap().push(s.to_string())
        })
        .expect("install");
        assert!(
            dir.contains(&format!("/{}-linux-", crate::px4_sitl::VERSION)),
            "{dir}"
        );
        // Installed once: the second time downloads nothing.
        stages.lock().unwrap().clear();
        let again = crate::px4_sitl::ensure_wsl_bundle(&cache, &|s, _, _| {
            stages.lock().unwrap().push(s.to_string())
        })
        .unwrap();
        assert_eq!(again, dir);
        assert!(!stages.lock().unwrap().contains(&"sitl".to_string()));

        let opts = LaunchOptions {
            model: "px4-quadx".into(),
            lat: 59.42,
            lon: 10.23,
            alt: 40.0,
            heading: 0.0,
            speedup: 1.0,
            wipe: true,
            count: 1,
            extra: String::new(),
        };
        let mut p = start(
            &Program::Px4Wsl(dir),
            &opts,
            0,
            7,
            12,
            &cache.join("px4-quadx-7-id12"),
        )
        .expect("start");
        let mut s = std::net::TcpStream::connect(("127.0.0.1", tcp_port(7))).expect("connect");
        s.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
        let mut buf = [0u8; 2048];
        let deadline = Instant::now() + Duration::from_secs(20);
        let mut seen = false;
        while Instant::now() < deadline && !seen {
            use std::io::Write;
            s.write_all(&super::live_px4::heartbeat()).unwrap();
            let n = s.read(&mut buf).unwrap_or(0);
            seen = buf[..n].windows(6).any(|w| w[0] == 0xFD && w[5] == 12);
        }
        assert!(seen, "no MAVLink from system 12 through the runner");
        let pid = p.pid();
        p.stop();
        // Closing its input stopped the runner, and PX4 with it.
        std::thread::sleep(Duration::from_millis(500));
        assert!(!std::path::Path::new(&format!("/proc/{pid}")).exists());
        let _ = std::fs::remove_dir_all(cache);
    }
}
