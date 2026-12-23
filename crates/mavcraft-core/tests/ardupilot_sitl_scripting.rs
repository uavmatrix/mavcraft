//! Lua scripting against real ArduCopter SITL: find the scripts folder, write
//! scripts over MAVFTP, restart the engine with MAV_CMD_SCRIPTING and read
//! each script's output and errors back, as the script manager does.
//!
//! Runs only when `ARDUPILOT_SITL` points at an `arducopter` SITL binary
//! (`ARDUPILOT_PARAMS` at copter.parm); otherwise it skips.

use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::AtomicBool;
use std::sync::Arc;
use std::thread::sleep;
use std::time::{Duration, Instant};

use mavcraft_core::scripting::{self, parse_error, LuaError};
use mavcraft_core::{Gcs, LinkConfig};

const PORT: u16 = 5760;
static NO: AtomicBool = AtomicBool::new(false);

struct Sitl(Child);

impl Drop for Sitl {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn wait_until(what: &str, timeout: Duration, mut f: impl FnMut() -> bool) {
    let t = Instant::now();
    while t.elapsed() < timeout {
        if f() {
            return;
        }
        sleep(Duration::from_millis(100));
    }
    panic!("timed out after {timeout:?} waiting for {what}");
}

/// The first error the engine reported for `script` since message `from`.
fn error_for(gcs: &Gcs, from: usize, script: &str) -> Option<LuaError> {
    gcs.status_messages()
        .iter()
        .skip(from)
        .find_map(|m| parse_error(&m.text).filter(|e| e.script.as_deref() == Some(script)))
}

fn said(gcs: &Gcs, from: usize, text: &str) -> bool {
    gcs.status_messages()
        .iter()
        .skip(from)
        .any(|m| m.text == text)
}

/// Whether a release ref like `Copter-4.7.3` is at least `major.minor`.
fn release_at_least(r: &str, major: u32, minor: u32) -> bool {
    let v = r.rsplit('-').next().unwrap_or("");
    let mut it = v.split('.').map(|x| x.parse::<u32>().unwrap_or(0));
    let (a, b) = (it.next().unwrap_or(0), it.next().unwrap_or(0));
    (a, b) >= (major, minor)
}

#[test]
fn release_versions() {
    assert!(release_at_least("Copter-4.7.3", 4, 7));
    assert!(release_at_least("Copter-5.0.0", 4, 7));
    assert!(!release_at_least("Copter-4.6.2", 4, 7));
}

#[test]
fn ardupilot_lua_scripting_sitl() {
    let Ok(bin) = std::env::var("ARDUPILOT_SITL") else {
        eprintln!("ARDUPILOT_SITL not set: skipping the scripting SITL test");
        return;
    };
    let dir = std::env::temp_dir().join(format!("mavcraft-sitl-scr-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    // Scripting on from the first boot, as on a board where the user enabled it.
    let extra = dir.join("scripting.parm");
    std::fs::write(&extra, "SCR_ENABLE 1\n").unwrap();
    let defaults = match std::env::var("ARDUPILOT_PARAMS") {
        Ok(p) => format!("{p},{}", extra.display()),
        Err(_) => extra.display().to_string(),
    };
    let _sitl = Sitl(
        Command::new(PathBuf::from(bin))
            .current_dir(&dir)
            .args(["--model", "+", "--speedup", "1", "-I0", "-w"])
            .args(["--home", "-35.363261,149.165230,584,353"])
            .args(["--defaults", &defaults])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("start arducopter SITL"),
    );

    let gcs = Gcs::new(Arc::new(|_| {}));
    let tcp = LinkConfig::Tcp {
        host: "127.0.0.1".into(),
        port: PORT,
    };
    wait_until("TCP connect", Duration::from_secs(30), || {
        gcs.connect(&tcp).is_ok()
    });
    wait_until("vehicle", Duration::from_secs(20), || gcs.target().0 == 1);
    wait_until("SCR_ENABLE", Duration::from_secs(60), || {
        gcs.param("SCR_ENABLE").is_some()
    });
    assert_eq!(gcs.param("SCR_ENABLE"), Some(1.0));

    // The banner names the release, which picks the applets' tag.
    wait_until("banner", Duration::from_secs(10), || {
        gcs.applet_refs().len() == 2
    });
    let refs = gcs.applet_refs();
    println!("applet refs: {refs:?}");
    assert!(refs[0].starts_with("Copter-4."), "{refs:?}");

    // SITL runs scripts from ./scripts, which MAVFTP shows as /scripts.
    let mut list = gcs.scripts_list().unwrap();
    if !list.exists {
        // Older releases make the folder only when scripting starts; give it a moment.
        sleep(Duration::from_secs(2));
        list = gcs.scripts_list().unwrap();
    }
    println!("scripts folder: {} (exists {})", list.dir, list.exists);
    assert_eq!(list.dir, "/scripts");

    let good = "local n = 0\nlocal function update()\n  n = n + 1\n  if n == 2 then gcs:send_text(6, \"MavCraft SITL: tick\") end\n  return update, 200\nend\ngcs:send_text(6, \"MavCraft SITL: loaded\")\nreturn update, 200\n";
    let bad = "local a = 1\nlocal b = nil\nlocal c = b.field\nreturn\n";
    let p = gcs
        .script_write(&list.dir, "mavcraft_good.lua", good.as_bytes(), &NO)
        .unwrap();
    // Small files come back whole (ReadFile has to ask for a size).
    assert_eq!(gcs.script_read(&p, &NO).unwrap(), good);
    gcs.script_write(&list.dir, "mavcraft_bad.lua", bad.as_bytes(), &NO)
        .unwrap();
    let names: Vec<String> = gcs
        .scripts_list()
        .unwrap()
        .scripts
        .into_iter()
        .map(|e| e.name)
        .collect();
    assert!(
        names.contains(&"mavcraft_good.lua".to_string())
            && names.contains(&"mavcraft_bad.lua".to_string()),
        "{names:?}"
    );

    // Restart: the good script loads and runs its loop, the bad one fails on line 3.
    let from = gcs.status_messages().len();
    gcs.scripting_restart().unwrap();
    wait_until("MavCraft SITL: tick", Duration::from_secs(15), || {
        said(&gcs, from, "MavCraft SITL: tick")
    });
    assert!(said(&gcs, from, "MavCraft SITL: loaded"));
    wait_until("the bad script's error", Duration::from_secs(15), || {
        error_for(&gcs, from, "mavcraft_bad.lua").is_some()
    });
    let e = error_for(&gcs, from, "mavcraft_bad.lua").unwrap();
    println!("error: {e:?}");
    assert_eq!(e.line, Some(3));
    assert!(error_for(&gcs, from, "mavcraft_good.lua").is_none());

    // Fix the bad script and restart again: no more errors from it.
    gcs.script_write(
        &list.dir,
        "mavcraft_bad.lua",
        b"gcs:send_text(6, \"MavCraft SITL: fixed\")\n",
        &NO,
    )
    .unwrap();
    let from = gcs.status_messages().len();
    gcs.scripting_restart().unwrap();
    wait_until("MavCraft SITL: fixed", Duration::from_secs(15), || {
        said(&gcs, from, "MavCraft SITL: fixed")
    });
    sleep(Duration::from_secs(1));
    assert!(error_for(&gcs, from, "mavcraft_bad.lua").is_none());

    // File changes a plugin proposed: looked at, then made. The replaced file
    // is swapped in whole (ArduPilot's rename and CRC), nothing is left over.
    {
        use mavcraft_core::file_changes::FileChange as C;
        let at = |n: &str| format!("{}/{n}", list.dir);
        let body: Vec<u8> = (0..5000u32).map(|i| (i % 251) as u8).collect();
        let changes = [
            C::Mkdir { path: at("checks") },
            C::Write {
                path: at("checks/a.bin"),
                data: body.clone(),
            },
            C::Write {
                path: at("mavcraft_bad.lua"),
                data: b"return\n".to_vec(),
            },
            C::Rename {
                from: at("checks/a.bin"),
                to: at("checks/b.bin"),
            },
        ];
        let seen: Vec<_> = gcs
            .file_changes_check(&changes)
            .unwrap()
            .iter()
            .map(|i| i.seen.clone())
            .collect();
        assert!(seen[2].is_some() && seen[1].is_none(), "{seen:?}");
        let r = gcs
            .file_changes_apply(&changes, &seen, &|_, _, _| {}, &NO)
            .unwrap();
        assert!(r.done == 4 && r.error.is_none(), "{r:?}");
        assert_eq!(
            gcs.file_read_small(&at("checks/b.bin"), 5000).unwrap(),
            body
        );
        assert_eq!(
            gcs.file_read_small(&at("mavcraft_bad.lua"), 100).unwrap(),
            b"return\n"
        );
        let left = gcs.ftp_list(&list.dir).unwrap();
        assert!(
            !left
                .iter()
                .any(|e| e.name.ends_with(".new") || e.name.ends_with(".old")),
            "{left:?}"
        );
        let gone = [C::Delete {
            path: at("checks/b.bin"),
        }];
        let now = gcs.file_changes_check(&gone).unwrap()[0].seen.clone();
        assert!(now.as_deref().unwrap().starts_with("5000:"), "{now:?}");
        let r = gcs.file_changes_apply(&gone, &[now], &|_, _, _| {}, &NO);
        assert!(r.unwrap().error.is_none());
        gcs.ftp_rmdir(&at("checks")).unwrap();
        println!("proposed file changes made and checked");
    }

    // Values a script sends by name are each kept under their own name, not
    // only the last one (Mission Planner's MAV_ items).
    let named = "local n = 0\nlocal function update()\n  n = n + 1\n  gcs:send_named_float('mc_temp', 20 + n * 0.5)\n  gcs:send_named_float('mc_rpm', 1500)\n  pcall(function() gcs:send_named_int('mc_count', n) end)\n  return update, 200\nend\nreturn update, 200\n";
    gcs.script_write(&list.dir, "mavcraft_named.lua", named.as_bytes(), &NO)
        .unwrap();
    gcs.scripting_restart().unwrap();
    let keys: Vec<String> = [
        "NAMED_VALUE_FLOAT#mc_temp.value",
        "NAMED_VALUE_FLOAT#mc_rpm.value",
        "NAMED_VALUE_INT#mc_count.value",
    ]
    .map(String::from)
    .to_vec();
    // gcs:send_named_int comes with ArduPilot 4.8; 4.6 and 4.7 send only floats.
    wait_until("the named floats", Duration::from_secs(20), || {
        gcs.field_values(&keys[..2]).iter().all(|v| v.is_some())
    });
    sleep(Duration::from_secs(2));
    let v = gcs.field_values(&keys);
    println!("named values: {v:?}");
    assert!(v[0].unwrap() > 20.0);
    assert_eq!(v[1], Some(1500.0));
    // The release from the banner ("Copter-4.7.3"): gcs:send_named_int is in
    // ArduPilot master (4.8), not 4.6 or 4.7; from 4.8 the int must arrive.
    let has_int = release_at_least(&refs[0], 4, 8);
    if has_int {
        wait_until("the named int", Duration::from_secs(10), || {
            gcs.field_values(&keys[2..]).iter().all(|v| v.is_some())
        });
        let n = gcs.field_values(&keys[2..])[0].unwrap();
        assert!(n >= 1.0, "mc_count {n}");
    } else {
        println!("{}: no gcs:send_named_int, int check skipped", refs[0]);
    }
    let cat = gcs.field_catalog();
    let temp = cat
        .iter()
        .find(|m| m.name == "NAMED_VALUE_FLOAT#mc_temp")
        .expect("mc_temp in the catalog");
    assert_eq!(temp.fields.len(), 1, "{:?}", temp.fields);
    assert_eq!(temp.fields[0].0, "value");
    let me = gcs
        .fleet()
        .into_iter()
        .find(|f| f.sysid == 1)
        .expect("vehicle in the fleet list");
    let names: Vec<&str> = me.named.iter().map(|n| n.name.as_str()).collect();
    if has_int {
        assert_eq!(names, ["mc_count", "mc_rpm", "mc_temp"]);
        assert!(me.named[0].int);
    } else {
        assert_eq!(names, ["mc_rpm", "mc_temp"]);
    }

    // An applet from ArduPilot's repository for this release installs and loads
    // without errors. Needs the network; skipped when GitHub can't be reached.
    match scripting::fetch_applet(&refs[0], "copter_terrain_brake.lua", &scripting::fetch_url) {
        Ok(data) => {
            gcs.script_write(&list.dir, "copter_terrain_brake.lua", &data, &NO)
                .unwrap();
            let from = gcs.status_messages().len();
            gcs.scripting_restart().unwrap();
            wait_until("TERR_BRK_ params", Duration::from_secs(20), || {
                let _ = gcs.fetch_params();
                gcs.param("TERR_BRK_ENABLE").is_some()
            });
            assert!(error_for(&gcs, from, "copter_terrain_brake.lua").is_none());
            println!("applet copter_terrain_brake.lua installed and running");
        }
        Err(e) => println!("applet download skipped: {e}"),
    }

    for f in [
        "mavcraft_good.lua",
        "mavcraft_bad.lua",
        "mavcraft_named.lua",
        "copter_terrain_brake.lua",
    ] {
        let _ = gcs.ftp_remove(&format!("{}/{f}", list.dir));
    }
}
