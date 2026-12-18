//! PX4 SITL for the Simulator drawer: PX4 built for a PC, flying its own
//! built-in simulator (SIH), so nothing else (Gazebo, jMAVSim) is needed.
//!
//! PX4 publishes no SITL builds, so this project builds them
//! (`.github/workflows/px4-sitl.yml`, `scripts/px4-sitl-bundle.sh`) and
//! attaches them to a pre-release of its own repository, one archive per
//! computer: `bin/` (the `px4` program, its module links and
//! `px4-alias.sh`), `etc/` (start-up scripts and airframes) and, on Linux,
//! `bin/mavcraft-px4-sitl` (see below).
//!
//! PX4 talks MAVLink over UDP: the ground station link of instance `i` listens
//! on port 18570 + i and answers whoever sent to it last. The app connects
//! to every simulator over TCP, so a small bridge ([`bridge`]) passes bytes
//! between a TCP port on 127.0.0.1 and that UDP port. On Linux and macOS the
//! bridge runs in the app. Windows has no PX4 SITL: there it runs the Linux
//! build in WSL, started by `mavcraft-px4-sitl` (this crate's binary, in the
//! Linux archive), which runs the bridge inside WSL; WSL hands TCP ports on
//! its 127.0.0.1 to Windows' 127.0.0.1 (UDP it does not).
//!
//! The instance number decides PX4's MAV_SYS_ID (instance + 1, set on every
//! start) and its UDP ports, so a simulator meant to have system id `n` runs
//! as instance `n - 1`.

use std::io::{Read, Write};
use std::net::{Ipv4Addr, SocketAddr, TcpListener, TcpStream, UdpSocket};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use crate::Error;

/// The PX4 release the archives are built from.
pub const VERSION: &str = "v1.18.0";

/// Where the archives are published (a pre-release of this project).
pub const RELEASES: &str = "https://github.com/uavmatrix/mavcraft/releases/download";

/// The release tag holding the archives of [`VERSION`].
pub fn release_tag() -> String {
    format!("px4-sitl-{VERSION}")
}

/// The archive of one platform (`linux-x64`, `macos-arm64`, ...).
pub fn asset_name(platform: &str) -> String {
    format!("px4-sitl-{VERSION}-{platform}.tar.gz")
}

/// Download URL of the archive for `platform`. `MAVCRAFT_PX4_SITL_URL`
/// replaces the release folder (tests, mirrors).
pub fn asset_url(platform: &str) -> String {
    let base = std::env::var("MAVCRAFT_PX4_SITL_URL")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| format!("{RELEASES}/{}", release_tag()));
    format!("{}/{}", base.trim_end_matches('/'), asset_name(platform))
}

/// The archive this computer runs: its own on Linux and macOS, the Linux one
/// in WSL on Windows (decided there, from WSL's machine).
pub fn native_platform() -> Option<&'static str> {
    if cfg!(all(target_os = "linux", target_arch = "x86_64")) {
        Some("linux-x64")
    } else if cfg!(all(target_os = "linux", target_arch = "aarch64")) {
        Some("linux-arm64")
    } else if cfg!(all(target_os = "macos", target_arch = "aarch64")) {
        Some("macos-arm64")
    } else if cfg!(all(target_os = "macos", target_arch = "x86_64")) {
        Some("macos-x64")
    } else {
        None
    }
}

/// The Linux archive for a WSL machine (`uname -m`).
pub fn wsl_platform(machine: &str) -> Option<&'static str> {
    match machine.trim() {
        "x86_64" | "amd64" => Some("linux-x64"),
        "aarch64" | "arm64" => Some("linux-arm64"),
        _ => None,
    }
}

// ------------------------------------------------------------------ frames

/// PX4's SIH airframe (`SYS_AUTOSTART`) and model (`PX4_SIM_MODEL`) of a
/// simulator frame.
pub fn airframe(model: &str) -> Option<(u32, &'static str)> {
    match model {
        "px4-quadx" => Some((10040, "sihsim_quadx")),
        "px4-airplane" => Some((10041, "sihsim_airplane")),
        "px4-vtol" => Some((10043, "sihsim_standard_vtol")),
        "px4-hex" => Some((10044, "sihsim_hex")),
        "px4-rover" => Some((10045, "sihsim_rover_ackermann")),
        _ => None,
    }
}

/// Parameters a frame needs on top of PX4's own airframe file. PX4 v1.18's
/// SIH plane sets `SIH_T_MAX`, but its pusher motor now takes `SIH_F_T_MAX`
/// (2 N by default): the plane taxis at 5 m/s and never lifts off. These are
/// the values of PX4's main branch, which fixed it: an APC 8x6 pusher
/// propeller model and a climb rate TECS can reach with it.
pub fn frame_params(model: &str) -> &'static [(&'static str, &'static str)] {
    match model {
        "px4-airplane" => &[
            ("SIH_F_CT0", "0.131"),
            ("SIH_F_CT1", "0.004"),
            ("SIH_F_CT2", "-0.146"),
            ("SIH_F_CP0", "0.0777"),
            ("SIH_F_CP1", "0.0498"),
            ("SIH_F_CP2", "-0.11"),
            ("SIH_F_DIA_INCH", "8"),
            ("SIH_F_RPM_MAX", "13000"),
            ("FW_T_CLMB_MAX", "8"),
        ],
        _ => &[],
    }
}

/// PX4 instance for system id `sysid` (PX4 sets MAV_SYS_ID = instance + 1).
pub fn instance_for(sysid: u8) -> u8 {
    sysid.saturating_sub(1)
}

/// UDP port of the ground station link of PX4 instance `i`.
pub fn udp_port(px4_instance: u8) -> u16 {
    18570 + px4_instance as u16
}

/// Parameters from the drawer's extra field: `NAME=VALUE` words, given to
/// PX4 as `PX4_PARAM_NAME` (set before the airframe's own). Anything else is
/// refused, so a typo doesn't pass unnoticed.
pub fn extra_params(extra: &str) -> Result<Vec<(String, String)>, Error> {
    extra
        .split_whitespace()
        .map(|w| {
            let (name, value) = w
                .split_once('=')
                .filter(|(n, v)| {
                    // The id is the simulator's own (instance + 1); the app
                    // joins each one by it, so it can't be changed here.
                    *n != "MAV_SYS_ID"
                        && !n.is_empty()
                        && n.len() <= 16
                        && n.chars()
                            .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == '_')
                        && !v.is_empty()
                        && v.parse::<f64>().is_ok()
                })
                .ok_or_else(|| {
                    Error::Sitl(format!(
                        "\"{w}\": PX4 takes parameters as NAME=VALUE (for example MPC_XY_VEL_MAX=8), not MAV_SYS_ID"
                    ))
                })?;
            Ok((name.to_string(), value.to_string()))
        })
        .collect()
}

/// `cmd` run under a small `sh` watchdog that kills it once the watchdog's
/// stdin closes: when the app stops it, quits, crashes or is force-quit. For
/// macOS, which has no parent-death signal (PX4 ignores SIGPIPE, so closed
/// output pipes don't stop it). Give the watchdog a piped stdin and keep it.
#[cfg(unix)]
pub fn watched(cmd: &Command) -> Command {
    // stdin is kept on fd 3: a non-interactive shell gives background jobs
    // /dev/null as stdin unless they name one (bash does, as macOS's sh).
    const WATCH: &str = r#"exec 3<&0; exe=$1; shift; "$exe" "$@" </dev/null 3<&- & p=$!; (cat <&3 >/dev/null; kill -9 $p 2>/dev/null) & exec 3<&-; wait $p"#;
    let mut w = Command::new("/bin/sh");
    w.arg("-c")
        .arg(WATCH)
        .arg("sh")
        .arg(cmd.get_program())
        .args(cmd.get_args());
    if let Some(d) = cmd.get_current_dir() {
        w.current_dir(d);
    }
    for (k, v) in cmd.get_envs() {
        match v {
            Some(v) => w.env(k, v),
            None => w.env_remove(k),
        };
    }
    w
}

/// How to start one PX4.
#[derive(Debug, Clone, PartialEq)]
pub struct Px4Launch {
    pub model: String,
    pub px4_instance: u8,
    pub lat: f64,
    pub lon: f64,
    pub alt: f64,
    pub speedup: f64,
    pub params: Vec<(String, String)>,
}

/// The `px4` command of a bundle (`root` holds `bin/` and `etc/`), run in
/// `work` (its parameters, mission storage and logs stay there).
pub fn command(root: &Path, l: &Px4Launch, work: &Path) -> Result<Command, Error> {
    let (autostart, sim_model) =
        airframe(&l.model).ok_or_else(|| Error::Sitl(format!("unknown PX4 frame {}", l.model)))?;
    let bin = root.join("bin");
    let mut cmd = Command::new(bin.join("px4"));
    // -d: no interactive shell (it would read the closed stdin forever).
    cmd.arg("-i")
        .arg(l.px4_instance.to_string())
        .arg("-d")
        .args(["-s", "etc/init.d-posix/rcS", "-w"])
        .arg(work)
        .arg(root.join("etc"))
        .current_dir(work)
        .env("PX4_SYS_AUTOSTART", autostart.to_string())
        .env("PX4_SIM_MODEL", sim_model)
        .env("PX4_HOME_LAT", format!("{:.7}", l.lat))
        .env("PX4_HOME_LON", format!("{:.7}", l.lon))
        .env("PX4_HOME_ALT", format!("{:.1}", l.alt));
    if l.speedup.is_finite() && l.speedup > 0.0 && l.speedup != 1.0 {
        cmd.env("PX4_SIM_SPEED_FACTOR", format!("{}", l.speedup));
    }
    // The user's own values (the drawer's extra field) win over the frame's.
    for (n, v) in frame_params(&l.model) {
        cmd.env(format!("PX4_PARAM_{n}"), v);
    }
    for (n, v) in &l.params {
        cmd.env(format!("PX4_PARAM_{n}"), v);
    }
    // The start-up script runs the px4-* module commands found on PATH.
    let path = std::env::var_os("PATH").unwrap_or_default();
    let mut paths = vec![bin];
    paths.extend(std::env::split_paths(&path));
    if let Ok(p) = std::env::join_paths(paths) {
        cmd.env("PATH", p);
    }
    Ok(cmd)
}

/// Forget a vehicle's parameters and stored mission (Erase parameters).
pub fn wipe(work: &Path) {
    for f in ["parameters.bson", "parameters_backup.bson", "dataman"] {
        let _ = std::fs::remove_file(work.join(f));
    }
    let _ = std::fs::remove_dir_all(work.join("eeprom"));
}

/// PX4 prints this when its start-up script is done (MAVLink is up).
pub fn is_ready(line: &str) -> bool {
    line.contains("Startup script returned successfully")
}

/// A line without terminal colour codes (PX4 colours some messages).
pub fn plain(line: &str) -> String {
    let mut out = String::with_capacity(line.len());
    let mut it = line.chars().peekable();
    while let Some(c) = it.next() {
        if c == '\u{1b}' {
            if it.peek() == Some(&'[') {
                it.next();
                for d in it.by_ref() {
                    if d.is_ascii_alphabetic() {
                        break;
                    }
                }
            }
            continue;
        }
        out.push(c);
    }
    out
}

// ------------------------------------------------------------------ bundle

/// Is `dir` a complete bundle (`bin/px4` and the start-up script)?
pub fn is_bundle(dir: &Path) -> bool {
    dir.join("bin").join("px4").is_file() && dir.join("etc/init.d-posix/rcS").is_file()
}

/// The bundle of a PX4 the user built: `build/px4_sitl_default` itself, or
/// its `bin/px4`.
pub fn bundle_of(picked: &Path) -> Option<PathBuf> {
    let root = if picked.is_dir() {
        picked.to_path_buf()
    } else {
        picked.parent()?.parent()?.to_path_buf()
    };
    is_bundle(&root).then_some(root)
}

/// Download (or reuse) the bundle of this computer under `cache_dir`.
/// `progress(stage, bytes, total)`.
pub fn ensure_bundle(
    cache_dir: &Path,
    progress: &dyn Fn(&str, u64, u64),
) -> Result<PathBuf, Error> {
    let platform = native_platform().ok_or_else(|| {
        Error::Unsupported(
            "no PX4 simulator for this computer; pick a PX4 you built yourself".into(),
        )
    })?;
    let dir = cache_dir
        .join("sitl")
        .join(format!("px4-{VERSION}-{platform}"));
    if is_bundle(&dir) && dir.join(".complete").is_file() {
        return Ok(dir);
    }
    let bytes = download_archive(platform, progress)?;
    progress("unpack", 0, 0);
    let tmp = dir.with_extension("part");
    let _ = std::fs::remove_dir_all(&tmp);
    std::fs::create_dir_all(&tmp)?;
    unpack(&bytes, &tmp)?;
    if !is_bundle(&tmp) {
        let _ = std::fs::remove_dir_all(&tmp);
        return Err(Error::Sitl("the PX4 archive holds no bin/px4".into()));
    }
    std::fs::write(tmp.join(".complete"), VERSION)?;
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::rename(&tmp, &dir)?;
    Ok(dir)
}

/// The archive of `platform`, checked against its published SHA-256.
pub fn download_archive(
    platform: &str,
    progress: &dyn Fn(&str, u64, u64),
) -> Result<Vec<u8>, Error> {
    let url = asset_url(platform);
    let sum = crate::manifest::download(&format!("{url}.sha256"), &|_, _| {})?;
    let want = String::from_utf8_lossy(&sum)
        .split_whitespace()
        .next()
        .unwrap_or_default()
        .to_ascii_lowercase();
    let bytes = crate::manifest::download(&url, &|n, t| progress("sitl", n, t))?;
    let got = sha256_hex(&bytes);
    if want.len() != 64 || got != want {
        return Err(Error::Download(format!(
            "{} does not match its checksum",
            asset_name(platform)
        )));
    }
    Ok(bytes)
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    Sha256::digest(bytes)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

/// Unpack a `.tar.gz` into `dir` (links included; nothing outside `dir`).
pub fn unpack(targz: &[u8], dir: &Path) -> Result<(), Error> {
    let mut ar = tar::Archive::new(flate2::read::GzDecoder::new(targz));
    ar.set_preserve_permissions(true);
    for entry in ar.entries()? {
        let mut entry = entry?;
        // unpack_in refuses paths that leave `dir`.
        if !entry.unpack_in(dir)? {
            return Err(Error::Sitl(
                "the PX4 archive has a path outside its folder".into(),
            ));
        }
    }
    Ok(())
}

// ------------------------------------------------------------------ bridge

/// Passes MAVLink between one TCP client on `listener` and PX4's UDP port
/// `udp` on 127.0.0.1, until `stop` is set. A new client replaces the old
/// one (the app reconnecting). Blocks; run it on its own thread.
pub fn bridge(listener: TcpListener, udp: u16, stop: Arc<AtomicBool>) -> std::io::Result<()> {
    let px4 = SocketAddr::from((Ipv4Addr::LOCALHOST, udp));
    let sock = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0))?;
    sock.set_read_timeout(Some(Duration::from_millis(200)))?;
    let client: Arc<Mutex<Option<TcpStream>>> = Arc::new(Mutex::new(None));
    // PX4 -> client.
    {
        let sock = sock.try_clone()?;
        let client = client.clone();
        let stop = stop.clone();
        std::thread::Builder::new()
            .name(format!("px4-bridge-udp-{udp}"))
            .spawn(move || {
                let mut buf = [0u8; 2048];
                while !stop.load(Ordering::Relaxed) {
                    let Ok((n, from)) = sock.recv_from(&mut buf) else {
                        continue;
                    };
                    if from != px4 {
                        continue;
                    }
                    let mut c = client.lock().unwrap();
                    if let Some(s) = c.as_mut() {
                        if s.write_all(&buf[..n]).is_err() {
                            *c = None;
                        }
                    }
                }
            })?;
    }
    listener.set_nonblocking(true)?;
    while !stop.load(Ordering::Relaxed) {
        let stream = match listener.accept() {
            Ok((s, _)) => s,
            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                std::thread::sleep(Duration::from_millis(100));
                continue;
            }
            Err(_) => {
                std::thread::sleep(Duration::from_millis(100));
                continue;
            }
        };
        stream.set_nonblocking(false)?;
        let _ = stream.set_nodelay(true);
        stream.set_read_timeout(Some(Duration::from_millis(200)))?;
        // A client that stops reading is dropped instead of blocking the
        // forwarder (and with it Stop) while it holds the client lock.
        stream.set_write_timeout(Some(Duration::from_secs(1)))?;
        *client.lock().unwrap() = Some(stream.try_clone()?);
        // client -> PX4, until it closes, a newer client comes or we stop.
        let sock = sock.try_clone()?;
        let client = client.clone();
        let stop = stop.clone();
        std::thread::Builder::new()
            .name(format!("px4-bridge-tcp-{udp}"))
            .spawn(move || {
                let mut stream = stream;
                let mut buf = [0u8; 2048];
                loop {
                    if stop.load(Ordering::Relaxed) {
                        break;
                    }
                    match stream.read(&mut buf) {
                        Ok(0) => break,
                        Ok(n) => {
                            let _ = sock.send_to(&buf[..n], px4);
                        }
                        Err(e)
                            if matches!(
                                e.kind(),
                                std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
                            ) =>
                        {
                            // Replaced by a newer client: this one is done.
                            let mine = client
                                .lock()
                                .unwrap()
                                .as_ref()
                                .and_then(|c| c.peer_addr().ok())
                                == stream.peer_addr().ok();
                            if !mine {
                                break;
                            }
                        }
                        Err(_) => break,
                    }
                }
                let mut c = client.lock().unwrap();
                if c.as_ref().and_then(|c| c.peer_addr().ok()) == stream.peer_addr().ok() {
                    *c = None;
                }
            })?;
    }
    if let Some(c) = client.lock().unwrap().take() {
        let _ = c.shutdown(std::net::Shutdown::Both);
    }
    Ok(())
}

/// A bridge running on its own thread; dropping it stops it and frees its
/// TCP port (Restart listens on the same port right after).
pub struct Bridge {
    stop: Arc<AtomicBool>,
    thread: Option<std::thread::JoinHandle<()>>,
}

impl Bridge {
    /// Listen on 127.0.0.1:`tcp` and pass to PX4's UDP port `udp`.
    pub fn start(tcp: u16, udp: u16) -> Result<Bridge, Error> {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, tcp))
            .map_err(|e| Error::Sitl(format!("TCP port {tcp} is in use: {e}")))?;
        let stop = Arc::new(AtomicBool::new(false));
        let s = stop.clone();
        let thread = std::thread::Builder::new()
            .name(format!("px4-bridge-{tcp}"))
            .spawn(move || {
                if let Err(e) = bridge(listener, udp, s) {
                    log::warn!(target: "mavcraft::sitl", "PX4 bridge {tcp}: {e}");
                }
            })?;
        Ok(Bridge {
            stop,
            thread: Some(thread),
        })
    }
}

impl Drop for Bridge {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        // The accept loop looks at `stop` every 100 ms; the listener closes when it ends.
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
    }
}

// ------------------------------------------------------------------ WSL

/// The command line `mavcraft-px4-sitl` takes (from the app on Windows).
#[derive(Debug, Clone, PartialEq)]
pub struct RunnerArgs {
    pub tcp: u16,
    /// Relative: under `$HOME/.local/share/mavcraft/px4-sitl`.
    pub work: PathBuf,
    pub wipe: bool,
    pub launch: Px4Launch,
}

impl RunnerArgs {
    pub fn to_args(&self) -> Vec<String> {
        let l = &self.launch;
        let mut a = vec![
            "--tcp".into(),
            self.tcp.to_string(),
            "--work".into(),
            self.work.display().to_string(),
            "--model".into(),
            l.model.clone(),
            "--instance".into(),
            l.px4_instance.to_string(),
            "--home".into(),
            format!("{:.7},{:.7},{:.1}", l.lat, l.lon, l.alt),
            "--speedup".into(),
            format!("{}", l.speedup),
        ];
        if self.wipe {
            a.push("--wipe".into());
        }
        for (n, v) in &l.params {
            a.push("--param".into());
            a.push(format!("{n}={v}"));
        }
        a
    }

    pub fn parse(args: &[String]) -> Result<RunnerArgs, String> {
        let mut tcp = None;
        let mut work = None;
        let mut wipe = false;
        let mut l = Px4Launch {
            model: String::new(),
            px4_instance: 0,
            lat: 0.0,
            lon: 0.0,
            alt: 0.0,
            speedup: 1.0,
            params: Vec::new(),
        };
        let mut it = args.iter();
        while let Some(a) = it.next() {
            let mut val = || {
                it.next()
                    .cloned()
                    .ok_or_else(|| format!("{a} needs a value"))
            };
            match a.as_str() {
                "--tcp" => tcp = Some(val()?.parse::<u16>().map_err(|e| e.to_string())?),
                "--work" => work = Some(PathBuf::from(val()?)),
                "--model" => l.model = val()?,
                "--instance" => l.px4_instance = val()?.parse().map_err(|e| format!("{e}"))?,
                "--home" => {
                    let v = val()?;
                    let p: Vec<f64> = v
                        .split(',')
                        .map(|x| x.parse::<f64>())
                        .collect::<Result<_, _>>()
                        .map_err(|e| e.to_string())?;
                    let [lat, lon, alt] = p[..] else {
                        return Err("--home is lat,lon,alt".into());
                    };
                    (l.lat, l.lon, l.alt) = (lat, lon, alt);
                }
                "--speedup" => l.speedup = val()?.parse().map_err(|e| format!("{e}"))?,
                "--wipe" => wipe = true,
                "--param" => {
                    let p = extra_params(&val()?).map_err(|e| e.to_string())?;
                    l.params.extend(p);
                }
                other => return Err(format!("unknown argument {other}")),
            }
        }
        if airframe(&l.model).is_none() {
            return Err(format!("unknown PX4 frame {:?}", l.model));
        }
        Ok(RunnerArgs {
            tcp: tcp.ok_or("--tcp is needed")?,
            work: work.ok_or("--work is needed")?,
            wipe,
            launch: l,
        })
    }
}

/// The script that unpacks an archive (a Windows path, `$1`) into WSL once
/// and prints the bundle's folder there. `$2` is the version folder name.
pub const WSL_INSTALL: &str = r#"set -e
d="$HOME/.local/share/mavcraft/px4-sitl/$2"
if [ ! -f "$d/.complete" ] || [ ! -x "$d/bin/px4" ]; then
  rm -rf "$d.part"; mkdir -p "$d.part"
  tar -xzf "$(wslpath -u "$1")" -C "$d.part"
  echo "$2" > "$d.part/.complete"
  rm -rf "$d"; mv "$d.part" "$d"
fi
echo "MAVCRAFT_PX4=$d""#;

/// The WSL launcher (`MAVCRAFT_WSL` replaces it in tests).
pub fn wsl_exe() -> String {
    std::env::var("MAVCRAFT_WSL")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "wsl.exe".into())
}

/// A `wsl.exe` command that runs `program args` in the default distribution.
pub fn wsl_command(program: &str, args: &[String]) -> Command {
    let mut cmd = Command::new(wsl_exe());
    cmd.arg("-e").arg(program).args(args);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd
}

fn wsl_run(program: &str, args: &[String]) -> Result<String, Error> {
    let out = wsl_command(program, args)
        .stdin(std::process::Stdio::null())
        .output()
        .map_err(|e| Error::Wsl(format!("{}: {e}", wsl_exe())))?;
    let text = format!("{}{}", wsl_text(&out.stdout), wsl_text(&out.stderr));
    if !out.status.success() {
        return Err(Error::Wsl(text.trim().to_string()));
    }
    Ok(text)
}

/// Windows: make sure WSL can run PX4 and the archive is unpacked there.
/// Returns the bundle's folder inside WSL.
pub fn ensure_wsl_bundle(
    cache_dir: &Path,
    progress: &dyn Fn(&str, u64, u64),
) -> Result<String, Error> {
    progress("wsl", 0, 0);
    let machine = wsl_run("uname", &["-m".into()])?;
    let platform = wsl_platform(&machine)
        .ok_or_else(|| Error::Wsl(format!("no PX4 simulator for a {} Linux", machine.trim())))?;
    let folder = format!("{VERSION}-{platform}");
    // Already there: no download.
    if let Ok(out) = wsl_run(
        "sh",
        &[
            "-c".into(),
            r#"d="$HOME/.local/share/mavcraft/px4-sitl/$1"; [ -f "$d/.complete" ] && [ -x "$d/bin/mavcraft-px4-sitl" ] && echo "MAVCRAFT_PX4=$d""#.into(),
            "sh".into(),
            folder.clone(),
        ],
    ) {
        if let Some(d) = bundle_line(&out) {
            return Ok(d);
        }
    }
    let file = cache_dir.join("sitl").join(asset_name(platform));
    if !file.is_file() {
        let bytes = download_archive(platform, progress)?;
        if let Some(p) = file.parent() {
            std::fs::create_dir_all(p)?;
        }
        let part = file.with_extension("part");
        std::fs::write(&part, &bytes)?;
        std::fs::rename(&part, &file)?;
    }
    progress("unpack", 0, 0);
    let out = wsl_run(
        "sh",
        &[
            "-c".into(),
            WSL_INSTALL.into(),
            "sh".into(),
            file.display().to_string(),
            folder,
        ],
    );
    // A broken copy is downloaded again next time.
    if out.is_err() {
        let _ = std::fs::remove_file(&file);
    }
    bundle_line(&out?).ok_or_else(|| Error::Wsl("PX4 did not unpack in WSL".into()))
}

fn bundle_line(out: &str) -> Option<String> {
    out.lines()
        .find_map(|l| l.trim().strip_prefix("MAVCRAFT_PX4="))
        .map(str::to_string)
}

/// Text from `wsl.exe`: its own messages are UTF-16, Linux programs' output
/// is UTF-8.
pub fn wsl_text(bytes: &[u8]) -> String {
    if bytes.len() >= 2 && bytes.iter().skip(1).step_by(2).take(8).all(|&b| b == 0) {
        let u: Vec<u16> = bytes
            .chunks_exact(2)
            .map(|c| u16::from_le_bytes([c[0], c[1]]))
            .collect();
        String::from_utf16_lossy(&u)
    } else {
        String::from_utf8_lossy(bytes).into_owned()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frames_map_to_sih_airframes() {
        assert_eq!(airframe("px4-quadx"), Some((10040, "sihsim_quadx")));
        assert_eq!(airframe("px4-vtol"), Some((10043, "sihsim_standard_vtol")));
        assert_eq!(airframe("quad"), None);
    }

    #[test]
    fn the_watchdog_kills_px4_when_its_stdin_closes() {
        use std::io::Read;
        let mut inner = Command::new("/bin/sh");
        inner.args(["-c", "echo $$; exec sleep 30"]);
        let mut w = watched(&inner);
        w.stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped());
        let mut child = w.spawn().unwrap();
        let mut out = child.stdout.take().unwrap();
        let mut line = Vec::new();
        let mut b = [0u8; 1];
        while out.read(&mut b).unwrap() == 1 && b[0] != b'\n' {
            line.push(b[0]);
        }
        let pid: i32 = String::from_utf8(line).unwrap().trim().parse().unwrap();
        let alive = |pid: i32| {
            std::path::Path::new(&format!("/proc/{pid}")).exists()
                || Command::new("kill")
                    .arg("-0")
                    .arg(pid.to_string())
                    .status()
                    .map(|s| s.success())
                    .unwrap_or(false)
        };
        assert!(alive(pid));
        drop(child.stdin.take());
        child.wait().unwrap();
        let until = std::time::Instant::now() + Duration::from_secs(3);
        while alive(pid) && std::time::Instant::now() < until {
            std::thread::sleep(Duration::from_millis(50));
        }
        assert!(
            !alive(pid),
            "the watched process outlived its watchdog's stdin"
        );
    }

    #[test]
    fn the_plane_gets_its_motor_and_the_user_has_the_last_word() {
        let l = Px4Launch {
            model: "px4-airplane".into(),
            px4_instance: 0,
            lat: 0.0,
            lon: 0.0,
            alt: 0.0,
            speedup: 1.0,
            params: vec![],
        };
        let env = |l: &Px4Launch| {
            let c = command(Path::new("/x"), l, Path::new("/w")).unwrap();
            c.get_envs()
                .find(|(k, _)| *k == "PX4_PARAM_SIH_F_CT0")
                .and_then(|(_, v)| v.map(|v| v.to_string_lossy().into_owned()))
        };
        assert_eq!(env(&l).as_deref(), Some("0.131"));
        let own = Px4Launch {
            params: vec![("SIH_F_CT0".into(), "9".into())],
            ..l.clone()
        };
        assert_eq!(env(&own).as_deref(), Some("9"));
        let quad = Px4Launch {
            model: "px4-quadx".into(),
            ..l
        };
        assert_eq!(env(&quad), None);
    }

    #[test]
    fn system_id_picks_the_instance_and_ports() {
        assert_eq!(instance_for(1), 0);
        assert_eq!(instance_for(7), 6);
        assert_eq!(udp_port(instance_for(7)), 18576);
    }

    #[test]
    fn extra_field_takes_parameters_only() {
        assert_eq!(
            extra_params(" MPC_XY_VEL_MAX=8  COM_RCL_EXCEPT=4 ").unwrap(),
            vec![
                ("MPC_XY_VEL_MAX".into(), "8".into()),
                ("COM_RCL_EXCEPT".into(), "4".into())
            ]
        );
        assert!(extra_params("").unwrap().is_empty());
        assert!(extra_params("--rate 400").is_err());
        assert!(extra_params("mpc_x=1").is_err());
        assert!(extra_params("A=;rm").is_err());
        assert!(extra_params("MAV_SYS_ID=1").is_err());
    }

    #[test]
    fn runner_arguments_round_trip() {
        let a = RunnerArgs {
            tcp: 5770,
            work: "px4-quadx-1".into(),
            wipe: true,
            launch: Px4Launch {
                model: "px4-airplane".into(),
                px4_instance: 3,
                lat: -35.3632621,
                lon: 149.1652374,
                alt: 584.0,
                speedup: 2.0,
                params: vec![("FW_AIRSPD_TRIM".into(), "16".into())],
            },
        };
        assert_eq!(RunnerArgs::parse(&a.to_args()).unwrap(), a);
        assert!(RunnerArgs::parse(&["--tcp".into(), "1".into()]).is_err());
    }

    #[test]
    fn colour_codes_are_removed() {
        assert_eq!(
            plain("INFO  [commander] \u{1b}[32mReady for takeoff!\u{1b}[0m"),
            "INFO  [commander] Ready for takeoff!"
        );
    }

    #[test]
    fn wsl_output_is_read_in_either_encoding() {
        assert_eq!(wsl_text(b"x86_64\n"), "x86_64\n");
        let u16: Vec<u8> = "No distro"
            .encode_utf16()
            .flat_map(|c| c.to_le_bytes())
            .collect();
        assert_eq!(wsl_text(&u16), "No distro");
        assert_eq!(wsl_platform("x86_64\n"), Some("linux-x64"));
        assert_eq!(wsl_platform("armv7l"), None);
    }

    #[test]
    fn bridge_passes_both_ways_and_takes_a_new_client() {
        // A fake PX4 on a UDP port that echoes with a prefix.
        let px4 = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let udp = px4.local_addr().unwrap().port();
        std::thread::spawn(move || {
            let mut b = [0u8; 256];
            while let Ok((n, from)) = px4.recv_from(&mut b) {
                let mut out = b"px4:".to_vec();
                out.extend_from_slice(&b[..n]);
                let _ = px4.send_to(&out, from);
            }
        });
        let l = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let tcp = l.local_addr().unwrap().port();
        let stop = Arc::new(AtomicBool::new(false));
        let s = stop.clone();
        std::thread::spawn(move || bridge(l, udp, s));
        for round in 0..2 {
            let mut c = TcpStream::connect((Ipv4Addr::LOCALHOST, tcp)).unwrap();
            c.set_read_timeout(Some(Duration::from_secs(3))).unwrap();
            std::thread::sleep(Duration::from_millis(300));
            let msg = format!("hello{round}");
            c.write_all(msg.as_bytes()).unwrap();
            let mut b = [0u8; 64];
            let n = c.read(&mut b).unwrap();
            assert_eq!(&b[..n], format!("px4:{msg}").as_bytes());
        }
        stop.store(true, Ordering::Relaxed);
    }

    #[test]
    fn a_stopped_bridge_frees_its_port_at_once() {
        let port = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
            .unwrap()
            .local_addr()
            .unwrap()
            .port();
        for _ in 0..3 {
            // Restart: the same port right after the last one stopped.
            let b = Bridge::start(port, 1).expect("port free");
            drop(b);
        }
    }

    #[test]
    fn unpack_keeps_links_and_refuses_escapes() {
        let mut tarball = Vec::new();
        {
            let gz = flate2::write::GzEncoder::new(&mut tarball, flate2::Compression::fast());
            let mut b = tar::Builder::new(gz);
            let mut h = tar::Header::new_gnu();
            h.set_size(4);
            h.set_mode(0o755);
            h.set_cksum();
            b.append_data(&mut h, "bin/px4", &b"\x7fELF"[..]).unwrap();
            let mut h = tar::Header::new_gnu();
            h.set_entry_type(tar::EntryType::Symlink);
            h.set_size(0);
            h.set_cksum();
            b.append_link(&mut h, "bin/px4-commander", "px4").unwrap();
            b.into_inner().unwrap().finish().unwrap();
        }
        let dir = std::env::temp_dir().join(format!("px4-unpack-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        unpack(&tarball, &dir).unwrap();
        assert!(dir.join("bin/px4").is_file());
        #[cfg(unix)]
        assert!(std::fs::symlink_metadata(dir.join("bin/px4-commander"))
            .unwrap()
            .file_type()
            .is_symlink());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
