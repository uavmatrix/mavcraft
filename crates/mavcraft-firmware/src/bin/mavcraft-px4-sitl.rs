//! Runs one PX4 SITL with its TCP bridge, for the app on Windows, inside WSL
//! (see `mavcraft_firmware::px4_sitl`). Shipped in the Linux PX4 archives
//! next to `px4`.
//!
//! It prints PX4's output, and stops PX4 and itself when its standard input
//! closes (the app, or `wsl.exe`, ended) or PX4 exits.

use std::io::{BufRead, BufReader, Read};
use std::net::{Ipv4Addr, TcpListener};
use std::path::PathBuf;
use std::process::{ExitCode, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use mavcraft_firmware::px4_sitl::{self, RunnerArgs};

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let a = match RunnerArgs::parse(&args) {
        Ok(a) => a,
        Err(e) => {
            eprintln!("mavcraft-px4-sitl: {e}");
            return ExitCode::from(2);
        }
    };
    match run(a) {
        Ok(code) => code,
        Err(e) => {
            eprintln!("mavcraft-px4-sitl: {e}");
            ExitCode::from(1)
        }
    }
}

fn run(a: RunnerArgs) -> Result<ExitCode, String> {
    // The bundle is the folder above bin/, where this program lives.
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let root = exe
        .parent()
        .and_then(|b| b.parent())
        .ok_or("no bundle folder")?
        .to_path_buf();
    let work = if a.work.is_absolute() {
        a.work.clone()
    } else {
        let home = std::env::var_os("HOME").ok_or("HOME is not set")?;
        PathBuf::from(home)
            .join(".local/share/mavcraft/px4-sitl")
            .join(&a.work)
    };
    std::fs::create_dir_all(&work).map_err(|e| format!("{}: {e}", work.display()))?;
    if a.wipe {
        px4_sitl::wipe(&work);
    }
    // Listen before PX4 starts: a port in use fails here, not later.
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, a.tcp))
        .map_err(|e| format!("TCP port {} is in use: {e}", a.tcp))?;
    println!("mavcraft-px4-sitl: TCP port {}", a.tcp);
    let stop = Arc::new(AtomicBool::new(false));
    {
        let stop = stop.clone();
        let udp = px4_sitl::udp_port(a.launch.px4_instance);
        std::thread::spawn(move || px4_sitl::bridge(listener, udp, stop));
    }
    let mut cmd = px4_sitl::command(&root, &a.launch, &work).map_err(|e| e.to_string())?;
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(target_os = "linux")]
    unsafe {
        use std::os::unix::process::CommandExt;
        // PX4 goes when this program goes, however it ends.
        cmd.pre_exec(|| {
            libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGKILL);
            Ok(())
        });
    }
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("could not start px4: {e}"))?;
    for s in [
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
        std::thread::spawn(move || {
            for line in BufReader::new(s).lines().map_while(Result::ok) {
                println!("{}", px4_sitl::plain(&line));
            }
        });
    }
    // Standard input closing means the app is gone.
    let gone = Arc::new(AtomicBool::new(false));
    {
        let gone = gone.clone();
        std::thread::spawn(move || {
            let mut b = [0u8; 64];
            let mut stdin = std::io::stdin();
            while matches!(stdin.read(&mut b), Ok(n) if n > 0) {}
            gone.store(true, Ordering::Relaxed);
        });
    }
    loop {
        if let Ok(Some(status)) = child.try_wait() {
            stop.store(true, Ordering::Relaxed);
            println!("mavcraft-px4-sitl: px4 exited ({status})");
            return Ok(ExitCode::from(
                status.code().unwrap_or(1).clamp(0, 255) as u8
            ));
        }
        if gone.load(Ordering::Relaxed) {
            let _ = child.kill();
            let _ = child.wait();
            stop.store(true, Ordering::Relaxed);
            return Ok(ExitCode::SUCCESS);
        }
        std::thread::sleep(Duration::from_millis(200));
    }
}
