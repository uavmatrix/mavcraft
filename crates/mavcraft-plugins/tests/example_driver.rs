//! The example driver in plugins/example-line-sensor: its manifest and the
//! checked-in driver.wasm pass `check`, and it parses a byte stream. When
//! the wasm32-unknown-unknown target is installed it is also built from its
//! source and run the same way.
#![cfg(feature = "host")]

use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};

use mavcraft_plugins::driver::{self, Driver, Output, Port, Value};
use mavcraft_plugins::manifest::{check_content_files, Manifest};

fn dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../plugins/example-line-sensor")
}

struct Fake<'a> {
    input: VecDeque<&'static [u8]>,
    written: Vec<u8>,
    stop: &'a AtomicBool,
}

impl Port for Fake<'_> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        match self.input.pop_front() {
            Some(b) => {
                buf[..b.len()].copy_from_slice(b);
                Ok(b.len())
            }
            None => {
                self.stop.store(true, Ordering::Relaxed);
                Ok(0)
            }
        }
    }
    fn write(&mut self, data: &[u8]) -> std::io::Result<()> {
        self.written.extend_from_slice(data);
        Ok(())
    }
}

fn exercise(wasm: &[u8], m: &Manifest) {
    driver::check_module(wasm).unwrap();
    let values = &m.driver.as_ref().unwrap().values;
    let mut d = Driver::new(wasm, values).unwrap();
    let stop = AtomicBool::new(false);
    let mut port = Fake {
        input: VecDeque::from(vec![
            &b"DIST,1.2"[..],
            b"5\r\n",
            b"noise\nDIST,x\n",
            b"DIST,0.5\n",
        ]),
        written: Vec::new(),
        stop: &stop,
    };
    let mut out: Vec<Output> = Vec::new();
    driver::run(&mut d, &mut port, &stop, &mut |o| out.push(o)).unwrap();
    // It said hello to its sensor, on its own port only.
    assert_eq!(port.written, b"START\n");
    assert!(out[0].logs.iter().any(|l| l.contains("started")));
    let dist: Vec<&Value> = out.iter().filter_map(|o| o.values.get("dist")).collect();
    assert_eq!(dist, vec![&Value::Num(1.25), &Value::Num(0.5)]);
    let status: Vec<&Value> = out.iter().filter_map(|o| o.values.get("status")).collect();
    assert!(status.contains(&&Value::Text("bad reading".into())));
    assert_eq!(
        out.last().unwrap().values.get("lines"),
        Some(&Value::Num(2.0))
    );
}

fn manifest() -> Manifest {
    Manifest::parse(&std::fs::read_to_string(dir().join("plugin.toml")).unwrap()).unwrap()
}

#[test]
fn checked_in_example_driver_runs() {
    let m = manifest();
    check_content_files(&dir(), &m).unwrap();
    exercise(&std::fs::read(dir().join("driver.wasm")).unwrap(), &m);
}

#[test]
fn example_driver_builds_from_source() {
    let sysroot = std::process::Command::new("rustc")
        .args(["--print", "sysroot"])
        .output()
        .ok()
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string());
    let has_target = sysroot
        .map(|s| {
            Path::new(&s)
                .join("lib/rustlib/wasm32-unknown-unknown")
                .is_dir()
        })
        .unwrap_or(false);
    if !has_target {
        eprintln!("skipped: rustup target add wasm32-unknown-unknown");
        return;
    }
    // Its own target folder: the workspace's is locked by this test run.
    let target = std::env::temp_dir().join(format!("mcp-example-driver-{}", std::process::id()));
    let ok = std::process::Command::new(env!("CARGO"))
        .current_dir(dir())
        .env("CARGO_TARGET_DIR", &target)
        .args([
            "build",
            "--release",
            "--offline",
            "--target",
            "wasm32-unknown-unknown",
        ])
        .status()
        .unwrap()
        .success();
    assert!(ok, "the example driver doesn't build");
    let wasm =
        std::fs::read(target.join("wasm32-unknown-unknown/release/example_line_sensor.wasm"))
            .unwrap();
    let _ = std::fs::remove_dir_all(&target);
    exercise(&wasm, &manifest());
}
