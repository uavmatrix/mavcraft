//! MAVFTP, onboard logs and the inspector against the built-in simulator.

use std::io::Cursor;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread::sleep;
use std::time::{Duration, Instant};

use mavcraft_core::inspector::Inspector;
use mavcraft_core::logs::Method;
use mavcraft_core::{Gcs, LinkConfig};
use mavcraft_sim::Sim;

fn setup(port: u16) -> (Sim, Gcs) {
    let gcs = Gcs::new(Arc::new(|_| {}));
    gcs.connect(&LinkConfig::Udp {
        bind: "127.0.0.1".into(),
        port,
    })
    .unwrap();
    let sim = Sim::start(&format!("udpout:127.0.0.1:{port}")).unwrap();
    let t = Instant::now();
    while gcs.target().0 != 1 {
        assert!(t.elapsed() < Duration::from_secs(5), "vehicle");
        sleep(Duration::from_millis(20));
    }
    (sim, gcs)
}

static NO: AtomicBool = AtomicBool::new(false);

#[test]
fn ftp_browse_read_write() {
    let (sim, gcs) = setup(14671);
    let root = gcs.ftp_list("/APM").unwrap();
    let names: Vec<_> = root.iter().map(|e| (e.name.as_str(), e.dir)).collect();
    assert_eq!(names, vec![("LOGS", true), ("scripts", true)]);
    let logs = gcs.ftp_list("/APM/LOGS").unwrap();
    let names: Vec<_> = logs.iter().map(|e| e.name.as_str()).collect();
    assert_eq!(names, vec!["00000001.BIN", "00000002.BIN", "LASTLOG.TXT"]);
    assert_eq!(logs[0].size, 150_000);

    // Burst read of a 150 kB file, checked against the simulator's copy.
    let cancel = &NO;
    let data = gcs
        .ftp_read("/APM/LOGS/00000001.BIN", &|_, _| {}, cancel)
        .unwrap();
    assert_eq!(
        data.as_slice(),
        sim.files
            .lock()
            .unwrap()
            .get("/APM/LOGS/00000001.BIN")
            .unwrap()
    );

    // Lost packets are filled in.
    sim.files.lock().unwrap().drop_every = 7;
    let data = gcs
        .ftp_read("/APM/LOGS/00000002.BIN", &|_, _| {}, cancel)
        .unwrap();
    sim.files.lock().unwrap().drop_every = 0;
    assert_eq!(
        data.as_slice(),
        sim.files
            .lock()
            .unwrap()
            .get("/APM/LOGS/00000002.BIN")
            .unwrap()
    );

    // Write, CRC, rename, delete, directories.
    let body: Vec<u8> = (0..1000u32).map(|i| (i % 256) as u8).collect();
    gcs.ftp_mkdir("/APM/test").unwrap();
    gcs.ftp_write("/APM/test/a.bin", &body, &|_, _| {}, cancel)
        .unwrap();
    assert_eq!(
        gcs.ftp_crc32("/APM/test/a.bin").unwrap(),
        mavcraft_core::ftp::crc32(&body, 0)
    );
    gcs.ftp_rename("/APM/test/a.bin", "/APM/test/b.bin")
        .unwrap();
    let back = gcs.ftp_read("/APM/test/b.bin", &|_, _| {}, cancel).unwrap();
    assert_eq!(back, body);
    // The vehicle says "access denied"; the folder isn't empty (ENOTEMPTY).
    let e = gcs.ftp_rmdir("/APM/test").unwrap_err();
    assert!(e.to_string().contains("errno 39"), "{e}");
    gcs.ftp_remove("/APM/test/b.bin").unwrap();
    gcs.ftp_rmdir("/APM/test").unwrap();
    assert!(gcs.ftp_read("/APM/nope", &|_, _| {}, cancel).is_err());
}

#[test]
fn ftp_survives_lost_answers() {
    let (sim, gcs) = setup(14689);
    // The vehicle did each of these; only its answer got lost.
    let lose = |ops: &[u8]| sim.files.lock().unwrap().lose = ops.to_vec();
    let body = b"print('hello')".to_vec();
    lose(&[9]);
    gcs.ftp_mkdir("/APM/lost").unwrap();
    lose(&[6, 7]);
    gcs.ftp_write("/APM/lost/a.lua", &body, &|_, _| {}, &NO)
        .unwrap();
    lose(&[13]);
    gcs.ftp_rename("/APM/lost/a.lua", "/APM/lost/b.lua")
        .unwrap();
    lose(&[4, 15]);
    let back = gcs.ftp_read("/APM/lost/b.lua", &|_, _| {}, &NO).unwrap();
    assert_eq!(back, body);
    // Closing the file after a short burst isn't taken for a repeat of it.
    let t = Instant::now();
    gcs.ftp_read("/APM/lost/b.lua", &|_, _| {}, &NO).unwrap();
    assert!(
        t.elapsed() < Duration::from_millis(500),
        "{:?}",
        t.elapsed()
    );
    lose(&[8]);
    gcs.ftp_remove("/APM/lost/b.lua").unwrap();
    lose(&[10]);
    gcs.ftp_rmdir("/APM/lost").unwrap();
    assert!(sim.files.lock().unwrap().lose.is_empty());
}

#[test]
fn ftp_root_without_sd_card() {
    let (sim, gcs) = setup(14679);
    // With a card the root lists the built-in folders and the card's.
    let root = gcs.ftp_browse("/").unwrap();
    assert!(root.problem.is_none());
    let names: Vec<_> = root.entries.iter().map(|e| e.name.as_str()).collect();
    assert_eq!(names, vec!["@PARAM", "@SYS", "APM"]);

    // Without one ArduPilot fails the whole root with errno 28; the browser
    // still offers the built-in folders and says why the rest is missing.
    sim.files.lock().unwrap().no_sd = true;
    let root = gcs.ftp_browse("/").unwrap();
    assert_eq!(root.problem.as_deref(), Some("ftp errno 28"));
    let names: Vec<_> = root.entries.iter().map(|e| e.name.as_str()).collect();
    assert_eq!(names, vec!["@SYS", "@PARAM"]);
    let sys = gcs.ftp_list("@SYS").unwrap();
    assert_eq!(sys[0].name, "uarts.txt");
    // Other folders still report the error.
    assert!(gcs.ftp_browse("/APM").is_err());
}

#[test]
fn logs_list_and_download() {
    let (sim, gcs) = setup(14672);
    let list = gcs.log_list().unwrap();
    assert_eq!(list.iter().map(|e| e.id).collect::<Vec<_>>(), vec![1, 2]);
    assert_eq!(list[1].size, 40_000);

    // Simulator says ArduPilot, so the FTP fast path is used.
    let cancel = &NO;
    let mut out = Cursor::new(Vec::new());
    let m = gcs
        .log_download(&list[1], &mut out, &|_, _| {}, cancel)
        .unwrap();
    assert_eq!(m, Method::Ftp);
    assert_eq!(
        out.get_ref().as_slice(),
        sim.files
            .lock()
            .unwrap()
            .get("/APM/LOGS/00000002.BIN")
            .unwrap()
    );

    // The MAVLink path with dropped messages.
    sim.files.lock().unwrap().drop_every = 13;
    let mut out = Cursor::new(Vec::new());
    let calls = std::sync::Mutex::new(0);
    let t = Instant::now();
    gcs.log_download_mavlink(
        &list[0],
        &mut out,
        &|_, _| *calls.lock().unwrap() += 1,
        cancel,
    )
    .unwrap();
    sim.files.lock().unwrap().drop_every = 0;
    assert_eq!(
        out.get_ref().as_slice(),
        sim.files
            .lock()
            .unwrap()
            .get("/APM/LOGS/00000001.BIN")
            .unwrap()
    );
    assert!(*calls.lock().unwrap() >= 2);
    // Over a hundred gaps, without half a second for each few of them (8 s).
    let took = t.elapsed();
    assert!(took < Duration::from_secs(6), "{took:?}");

    // A flight writes a new log. ArduPilot ignores log requests while armed,
    // so they are refused instead of timing out.
    gcs.arm(true, true).unwrap();
    let t = std::time::Instant::now();
    while !gcs.telemetry().armed && t.elapsed() < Duration::from_secs(5) {
        sleep(Duration::from_millis(50));
    }
    assert!(gcs.telemetry().armed);
    assert!(matches!(gcs.log_list(), Err(mavcraft_core::Error::Armed)));
    gcs.arm(false, true).unwrap();
    let t = std::time::Instant::now();
    while gcs.telemetry().armed && t.elapsed() < Duration::from_secs(5) {
        sleep(Duration::from_millis(50));
    }
    assert_eq!(gcs.log_list().unwrap().len(), 3);

    // ArduPilot removes its oldest log to make room: the list counts from the
    // oldest one left, so log 2 is now the file with number 3.
    sim.files.lock().unwrap().remove("/APM/LOGS/00000001.BIN");
    let list = gcs.log_list().unwrap();
    assert_eq!(list.iter().map(|e| e.id).collect::<Vec<_>>(), vec![1, 2]);
    let mut out = Cursor::new(Vec::new());
    let m = gcs
        .log_download(&list[1], &mut out, &|_, _| {}, cancel)
        .unwrap();
    assert_eq!(m, Method::Ftp);
    assert_eq!(
        String::from_utf8_lossy(&out.get_ref()[..16]),
        "SIMULATED LOG 3\n"
    );
    assert_eq!(out.get_ref().len(), list[1].size as usize);

    // Erase all: ArduPilot then lists the log it has just opened, empty.
    // That is not a log to download.
    gcs.log_erase_all().unwrap();
    let t = std::time::Instant::now();
    while sim
        .files
        .lock()
        .unwrap()
        .get("/APM/LOGS/00000002.BIN")
        .is_some()
        && t.elapsed() < Duration::from_secs(5)
    {
        sleep(Duration::from_millis(50));
    }
    assert!(gcs.log_list().unwrap().is_empty());
}

#[test]
fn inspector_counts() {
    let (_sim, gcs) = setup(14673);
    let insp = Inspector::start(&gcs);
    sleep(Duration::from_millis(2500));
    let first = insp.snapshot(&[]);
    let ap = first
        .groups
        .iter()
        .find(|g| !g.out && g.sysid == 1 && g.compid == 1)
        .expect("autopilot group");
    assert_eq!(ap.kind, "autopilot");
    assert!(ap
        .mav_type
        .as_deref()
        .unwrap_or("")
        .starts_with("MAV_TYPE_"));
    assert!(ap.link.starts_with("udp"), "link {}", ap.link);
    assert_eq!((first.active_sysid, first.active_compid), (1, 1));
    let hb_key = ap
        .messages
        .iter()
        .find(|m| m.name == "HEARTBEAT")
        .expect("heartbeat")
        .key
        .clone();
    let snap = insp.snapshot(std::slice::from_ref(&hb_key));
    let ap = snap
        .groups
        .iter()
        .find(|g| !g.out && g.sysid == 1 && g.compid == 1)
        .unwrap();
    let hb = ap.messages.iter().find(|m| m.key == hb_key).unwrap();
    assert!(hb.count >= 1);
    assert!(hb.fields.is_some());
    let att = ap
        .messages
        .iter()
        .find(|m| m.name == "ATTITUDE")
        .expect("attitude");
    assert!(att.hz > 5.0, "attitude at {} Hz", att.hz);
    assert!(att.fields.is_none());
    // What we send shows under our own ids, marked as sent, on the same link.
    let ours = snap
        .groups
        .iter()
        .find(|g| g.out)
        .expect("our own messages");
    assert_eq!(ours.compid, mavcraft_core::gcs::GCS_COMPID);
    assert_eq!(ours.kind, "gcs");
    assert_eq!(ours.link, ap.link);
    assert!(ours.messages.iter().any(|m| m.name == "HEARTBEAT"));
    // A command shows up as soon as it goes out.
    gcs.set_message_rate(30, 4.0).unwrap();
    sleep(Duration::from_millis(300));
    let snap = insp.snapshot(&[]);
    let ours = snap.groups.iter().find(|g| g.out).unwrap();
    assert!(
        ours.messages.iter().any(|m| m.name == "COMMAND_LONG"),
        "sent: {:?}",
        ours.messages.iter().map(|m| &m.name).collect::<Vec<_>>()
    );
}

#[test]
fn param_defaults_over_ftp() {
    let (_sim, gcs) = setup(14674);
    let t = Instant::now();
    while gcs.param_defaults().is_empty() {
        assert!(t.elapsed() < Duration::from_secs(15), "defaults");
        sleep(Duration::from_millis(50));
    }
    let d = gcs.param_defaults();
    assert_eq!(d.get("FORMAT_VERSION"), Some(&120.0));
    assert_eq!(d.len(), gcs.params().len());
}

#[test]
fn file_shorter_than_its_open_size_reads_whole_with_lost_packets() {
    // ArduPilot opens @PARAM files with a size larger than the file; lost
    // packets must still be filled in, and the end found, not guessed early.
    let (sim, gcs) = setup(14699);
    let path = "@PARAM/param.pck?withdefaults=1";
    let want = sim.files.lock().unwrap().get(path).unwrap().to_vec();
    for drop in [0, 3, 5] {
        sim.files.lock().unwrap().drop_every = drop;
        let got = gcs.ftp_read(path, &|_, _| {}, &NO).unwrap();
        assert_eq!(got.len(), want.len(), "drop every {drop}");
        assert_eq!(got, want, "drop every {drop}");
    }
}

#[test]
fn live_fields_by_name() {
    let (_sim, gcs) = setup(14675);
    sleep(Duration::from_millis(1500));
    let cat = gcs.field_catalog();
    let att = cat.iter().find(|m| m.name == "ATTITUDE").expect("attitude");
    assert!(att.hz > 5.0, "attitude at {} Hz", att.hz);
    assert!(att.fields.iter().any(|(k, _)| k == "roll"));
    let v = gcs.field_values(&[
        "ATTITUDE.time_boot_ms".into(),
        "ATTITUDE.nope".into(),
        "NO_SUCH_MSG.x".into(),
        "garbage".into(),
    ]);
    assert!(v[0].is_some_and(|t| t > 0.0));
    assert_eq!(&v[1..], &[None, None, None]);
}

#[test]
fn lua_scripts_manage_and_restart() {
    use mavcraft_core::scripting::parse_error;
    let (_sim, gcs) = setup(14676);
    let l = gcs.scripts_list().unwrap();
    assert_eq!(l.dir, "/APM/scripts");
    assert!(l.exists);
    let names: Vec<_> = l.scripts.iter().map(|e| e.name.as_str()).collect();
    assert_eq!(names, vec!["battery_check.lua", "hello.lua"]);

    // Edit round trip: write, read back, bad names refused.
    let good = b"gcs:send_text(6, \"MavCraft test: ok\")\nreturn\n";
    let p = gcs
        .script_write(&l.dir, "mavcraft_test.lua", good, &NO)
        .unwrap();
    assert_eq!(p, "/APM/scripts/mavcraft_test.lua");
    assert_eq!(gcs.script_read(&p, &NO).unwrap().as_bytes(), good);
    assert!(gcs.script_write(&l.dir, "../evil.lua", good, &NO).is_err());
    let bad = b"local a = 1\nerror('broken on purpose')\n";
    gcs.script_write(&l.dir, "mavcraft_bad.lua", bad, &NO)
        .unwrap();

    // Restart: the engine says so, the good script talks, the bad one fails with its line.
    gcs.scripting_restart().unwrap();
    let t = Instant::now();
    let found = loop {
        let msgs = gcs.status_messages();
        let ok = msgs.iter().any(|m| m.text == "MavCraft test: ok");
        let err = msgs.iter().find_map(|m| {
            parse_error(&m.text).filter(|e| e.script.as_deref() == Some("mavcraft_bad.lua"))
        });
        if let (true, Some(e)) = (ok, err) {
            break e;
        }
        assert!(
            t.elapsed() < Duration::from_secs(5),
            "script output: {msgs:?}"
        );
        sleep(Duration::from_millis(50));
    };
    assert_eq!(found.line, Some(2));
    // Cut at 50 characters, like ArduPilot.
    assert!(found.message.starts_with("broken on"), "{found:?}");
    assert!(gcs
        .status_messages()
        .iter()
        .any(|m| m.text == "Scripting: restarted"));

    gcs.ftp_remove("/APM/scripts/mavcraft_bad.lua").unwrap();
    assert_eq!(gcs.scripts_list().unwrap().scripts.len(), 3);
}

#[test]
fn proposed_file_changes_are_looked_at_then_made() {
    use mavcraft_core::file_changes::FileChange as C;
    let (_sim, gcs) = setup(14677);
    let write = |p: &str, d: &str| C::Write {
        path: p.into(),
        data: d.as_bytes().to_vec(),
    };
    gcs.ftp_write("/APM/scripts/old.lua", b"old", &|_, _| {}, &NO)
        .unwrap();

    // What each one would do, seen after the ones before it.
    let list = [
        C::Mkdir {
            path: "/APM/new".into(),
        },
        write("/APM/new/a.txt", "hello"),
        write("/APM/scripts/OLD.lua", "newer"),
        C::Rename {
            from: "/APM/new/a.txt".into(),
            to: "/APM/new/b.txt".into(),
        },
    ];
    let look = |l: &[C]| -> Vec<Option<String>> {
        let r = gcs.file_changes_check(l).unwrap();
        r.into_iter().map(|i| i.seen).collect()
    };
    let r = gcs.file_changes_check(&list).unwrap();
    let sizes: Vec<_> = r.iter().map(|i| i.replaces).collect();
    assert_eq!(sizes, [None, None, Some(3), None]);
    let seen: Vec<_> = r.into_iter().map(|i| i.seen).collect();
    assert!(seen[2].as_deref().unwrap().starts_with("3:"), "{seen:?}");
    assert!(seen[0].is_none() && seen[1].is_none() && seen[3].is_none());
    // Only looked: nothing changed.
    assert!(gcs.ftp_list("/APM/new").is_err());

    // Refused as a whole, before anything is touched.
    for bad in [
        vec![],
        vec![write("/APM/none/a.txt", "x")],
        vec![write("/APM/scripts", "x")],
        vec![write("/@PARAM/param.pck", "x")],
        vec![C::Delete {
            path: "/APM/no.txt".into(),
        }],
        vec![C::Mkdir {
            path: "/APM/scripts".into(),
        }],
        vec![
            write("/APM/a.txt", "x"),
            C::Rename {
                from: "/APM/scripts/old.lua".into(),
                to: "/APM/a.txt".into(),
            },
        ],
    ] {
        assert!(gcs.file_changes_check(&bad).is_err(), "{bad:?}");
    }

    // The files changed since the pilot looked: nothing is made.
    // Also when it is as long as before, and for a file to delete or rename.
    let rename = [C::Rename {
        from: "/APM/scripts/old.lua".into(),
        to: "/APM/scripts/kept.lua".into(),
    }];
    let delete = [C::Delete {
        path: "/APM/scripts/old.lua".into(),
    }];
    let (r_seen, d_seen) = (look(&rename), look(&delete));
    gcs.ftp_write("/APM/scripts/old.lua", b"0ld", &|_, _| {}, &NO)
        .unwrap();
    for (l, s) in [
        (&list[..], &seen),
        (&rename[..], &r_seen),
        (&delete[..], &d_seen),
    ] {
        assert!(gcs.file_changes_apply(l, s, &|_, _, _| {}, &NO).is_err());
    }
    assert!(gcs.ftp_list("/APM/new").is_err());

    // The names used on the way must be free: nobody agreed to lose those.
    for name in ["old.lua.new", "old.lua.old", "b.lua.new"] {
        let p = format!("/APM/scripts/{name}");
        gcs.ftp_write(&p, b"mine", &|_, _| {}, &NO).unwrap();
        let w = write(&p[..p.len() - 4], "x");
        assert!(gcs.file_changes_check(&[w]).is_err(), "{name}");
        gcs.ftp_remove(&p).unwrap();
    }

    let list = [
        list[0].clone(),
        list[1].clone(),
        write("/APM/scripts/old.lua", "newer"),
        list[3].clone(),
    ];
    let seen = look(&list);
    let r = gcs
        .file_changes_apply(&list, &seen, &|_, _, _| {}, &NO)
        .unwrap();
    assert_eq!(r.done, 4, "{r:?}");
    assert!(r.error.is_none());
    let read = |p: &str| gcs.ftp_read(p, &|_, _| {}, &NO).unwrap();
    assert_eq!(read("/APM/new/b.txt"), b"hello");
    assert_eq!(gcs.file_read_small("/APM/new/b.txt", 5).unwrap(), b"hello");
    assert!(gcs.file_read_small("/APM/new/b.txt", 4).is_err());
    assert!(gcs.file_read_small("/APM/LOGS/00000001.BIN", 1000).is_err());
    assert_eq!(read("/APM/scripts/old.lua"), b"newer");
    let names: Vec<_> = gcs
        .ftp_list("/APM/scripts")
        .unwrap()
        .into_iter()
        .map(|e| e.name)
        .collect();
    let left = |n: &String| n.ends_with(".new") || n.ends_with(".old");
    assert!(!names.iter().any(left), "{names:?}");

    // Armed while a file is on its way: it stops, and the old file stays.
    let big = [C::Write {
        path: "/APM/scripts/old.lua".into(),
        data: vec![b'x'; 400_000],
    }];
    let big_seen = look(&big);
    let armed = AtomicBool::new(false);
    let r = gcs
        .file_changes_apply(
            &big,
            &big_seen,
            &|_, _, _| {
                if !armed.swap(true, Ordering::Relaxed) {
                    gcs.arm(true, true).unwrap();
                    let t = Instant::now();
                    while !gcs.telemetry().armed {
                        assert!(t.elapsed() < Duration::from_secs(5), "armed");
                        sleep(Duration::from_millis(20));
                    }
                }
            },
            &NO,
        )
        .unwrap();
    assert!(r.done == 0 && r.error.is_some(), "{r:?}");
    assert!(gcs.telemetry().armed);
    assert_eq!(read("/APM/scripts/old.lua"), b"newer");

    // Nothing at all while armed.
    assert!(gcs.file_list_disarmed("/APM/scripts").is_err());
    assert!(gcs.file_changes_check(&list[2..3]).is_err());
    assert!(gcs.file_read_small("/APM/new/b.txt", 5).is_err());
}
