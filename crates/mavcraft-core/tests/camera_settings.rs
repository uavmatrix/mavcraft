//! Camera settings from a MAVLink camera definition file, against the
//! simulator's camera on component 100: it heartbeats as a camera, names its
//! definition file in CAMERA_INFORMATION, serves it over MAVFTP (or an HTTP
//! server here), and keeps its settings as extended parameters.

use std::io::{Read, Write};
use std::net::TcpListener;
use std::sync::Arc;
use std::thread::{self, sleep};
use std::time::{Duration, Instant};

use mavcraft_core::camera_def::{Control, Value};
use mavcraft_core::camera_settings::{CameraSettingsView, DefStatus};
use mavcraft_core::payload::{CameraModeName, PartRef, Search};
use mavcraft_core::{Gcs, LinkConfig};
use mavcraft_sim::Sim;

const CAM: PartRef = PartRef {
    comp: 100,
    device: 0,
};

fn wait_until(what: &str, timeout: Duration, mut f: impl FnMut() -> bool) {
    let t = Instant::now();
    while t.elapsed() < timeout {
        if f() {
            return;
        }
        sleep(Duration::from_millis(50));
    }
    panic!("timed out waiting for {what}");
}

fn setup(port: u16, uri: Option<String>) -> (Sim, Gcs) {
    let gcs = Gcs::new(Arc::new(|_| {}));
    gcs.connect(&LinkConfig::Udp {
        bind: "127.0.0.1".into(),
        port,
    })
    .unwrap();
    let sim = Sim::start(&format!("udpout:127.0.0.1:{port}")).unwrap();
    sim.add_camera(uri);
    wait_until("vehicle", Duration::from_secs(5), || {
        gcs.target().0 == 1 && gcs.vehicle_kind().supported()
    });
    // The camera's heartbeat doesn't take the place of the autopilot.
    assert_eq!(gcs.target(), (1, 1));
    wait_until("search done", Duration::from_secs(8), || {
        let p = gcs.payload();
        p.search == Search::Done && p.cameras.iter().any(|c| c.comp == CAM.comp)
    });
    (sim, gcs)
}

fn settings(gcs: &Gcs) -> CameraSettingsView {
    gcs.camera_settings(CAM).unwrap()
}

fn ready(gcs: &Gcs) -> CameraSettingsView {
    wait_until("settings read", Duration::from_secs(10), || {
        let s = settings(gcs);
        s.status == DefStatus::Ready && s.waiting == 0
    });
    settings(gcs)
}

fn shown(s: &CameraSettingsView) -> Vec<&str> {
    s.settings.iter().map(|x| x.name.as_str()).collect()
}

fn value(s: &CameraSettingsView, name: &str) -> Option<Value> {
    s.settings.iter().find(|x| x.name == name)?.value.clone()
}

fn num(v: f64) -> Value {
    Value::Num(v)
}

#[test]
fn reads_and_changes_settings_from_a_definition_served_over_mavftp() {
    let (sim, gcs) = setup(14701, None);
    let p = gcs.payload();
    // The autopilot's own camera has no file; the camera component has one.
    let ap = p.cameras.iter().find(|c| c.comp == 1).unwrap();
    assert_eq!(ap.settings, DefStatus::None);
    let s = ready(&gcs);
    assert_eq!(
        (s.vendor.as_str(), s.model.as_str()),
        ("MavCraft", "SimCam 4K")
    );
    assert_eq!(
        gcs.payload()
            .cameras
            .iter()
            .find(|c| c.comp == 100)
            .unwrap()
            .settings,
        DefStatus::Ready
    );

    // Photo mode, automatic exposure: no ISO or shutter, no video settings.
    let names = shown(&s);
    assert!(
        names.contains(&"CAM_EV") && names.contains(&"CAM_WBMODE"),
        "{names:?}"
    );
    assert!(
        !names.contains(&"CAM_ISO") && !names.contains(&"CAM_VIDRES"),
        "{names:?}"
    );
    assert!(!names.contains(&"CAM_MODE"), "the mode has its own control");
    assert_eq!(value(&s, "CAM_EXPMODE"), Some(num(0.0)));
    let ev = s.settings.iter().find(|x| x.name == "CAM_EV").unwrap();
    assert_eq!(ev.control, Control::Slider);
    assert_eq!(
        (ev.min, ev.max, ev.step),
        (Some(-3.0), Some(3.0), Some(0.5))
    );

    // Manual exposure: ISO and shutter speed appear, compensation goes.
    gcs.camera_set(CAM, "CAM_EXPMODE", num(1.0)).unwrap();
    assert_eq!(sim.camera_setting("CAM_EXPMODE"), Some(1.0));
    let names = shown(&settings(&gcs))
        .iter()
        .map(|s| s.to_string())
        .collect::<Vec<_>>();
    assert!(names.contains(&"CAM_ISO".into()) && names.contains(&"CAM_SHUTTERSPD".into()));
    assert!(!names.contains(&"CAM_EV".into()));

    assert_eq!(
        gcs.camera_set(CAM, "CAM_ISO", num(1600.0)).unwrap(),
        num(1600.0)
    );
    assert_eq!(sim.camera_setting("CAM_ISO"), Some(1600.0));
    assert_eq!(value(&settings(&gcs), "CAM_ISO"), Some(num(1600.0)));
    gcs.camera_set(CAM, "CAM_SHUTTERSPD", num(0.001)).unwrap();
    assert!((sim.camera_setting("CAM_SHUTTERSPD").unwrap() - 0.001).abs() < 1e-7);

    // Not one of its choices, or hidden now: refused before anything is sent.
    assert!(gcs.camera_set(CAM, "CAM_ISO", num(500.0)).is_err());
    assert!(gcs.camera_set(CAM, "CAM_EV", num(1.0)).is_err());
    assert!(gcs.camera_set(CAM, "CAM_MODE", num(1.0)).is_err());
    assert!(gcs.camera_set(CAM, "CAM_NOPE", num(1.0)).is_err());
    assert_eq!(sim.camera_setting("CAM_ISO"), Some(1600.0));

    // Back to automatic: the camera picks its own ISO, and says so.
    gcs.camera_set(CAM, "CAM_EXPMODE", num(0.0)).unwrap();
    assert_eq!(sim.camera_setting("CAM_ISO"), Some(200.0));
    // Its settings listed under <updates> are read again, so manual shows it.
    gcs.camera_set(CAM, "CAM_EXPMODE", num(1.0)).unwrap();
    wait_until("ISO read again", Duration::from_secs(3), || {
        value(&settings(&gcs), "CAM_ISO") == Some(num(200.0))
    });
    gcs.camera_set(CAM, "CAM_EXPMODE", num(0.0)).unwrap();

    // White balance: the colour temperature only in manual.
    assert!(!shown(&settings(&gcs)).contains(&"CAM_CUSTOMWB"));
    gcs.camera_set(CAM, "CAM_WBMODE", num(5.0)).unwrap();
    assert!(shown(&settings(&gcs)).contains(&"CAM_CUSTOMWB"));
    gcs.camera_set(CAM, "CAM_CUSTOMWB", num(3200.0)).unwrap();
    assert_eq!(sim.camera_setting("CAM_CUSTOMWB"), Some(3200.0));
    assert!(gcs.camera_set(CAM, "CAM_CUSTOMWB", num(9500.0)).is_err());

    // A bool.
    gcs.camera_set(CAM, "CAM_STAMP", num(1.0)).unwrap();
    assert_eq!(sim.camera_setting("CAM_STAMP"), Some(1.0));

    // RAW pictures only come in 4:3.
    gcs.camera_set(CAM, "CAM_PHOTOFMT", num(1.0)).unwrap();
    let s = settings(&gcs);
    let ratio = s
        .settings
        .iter()
        .find(|x| x.name == "CAM_PHOTORATIO")
        .unwrap();
    assert_eq!(ratio.options.len(), 1, "{ratio:?}");
    assert_eq!(ratio.options[0].label, "4:3");
    assert!(gcs.camera_set(CAM, "CAM_PHOTORATIO", num(0.0)).is_err());

    // Video mode (the mode button): video settings appear, photo ones go.
    gcs.camera_mode(CAM, CameraModeName::Video).unwrap();
    wait_until("video settings", Duration::from_secs(3), || {
        shown(&settings(&gcs)).contains(&"CAM_VIDRES")
    });
    assert!(!shown(&settings(&gcs)).contains(&"CAM_PHOTOFMT"));
    // The camera takes a moment for this one (PARAM_ACK_IN_PROGRESS first).
    gcs.camera_set(CAM, "CAM_VIDRES", num(0.0)).unwrap();
    assert_eq!(sim.camera_setting("CAM_VIDRES"), Some(0.0));

    // Reset: the camera's defaults, read back.
    gcs.camera_reset_settings(CAM).unwrap();
    assert_eq!(sim.camera_setting("CAM_ISO"), Some(400.0));
    let s = ready(&gcs);
    assert_eq!(value(&s, "CAM_WBMODE"), Some(num(0.0)));
    assert_eq!(value(&s, "CAM_EXPMODE"), Some(num(0.0)));
}

#[test]
fn shows_and_formats_the_storage() {
    let (sim, gcs) = setup(14702, None);
    ready(&gcs);
    wait_until("storage", Duration::from_secs(8), || {
        !settings(&gcs).storage.is_empty()
    });
    let card = settings(&gcs).storage[0].clone();
    assert_eq!((card.id, card.kind, card.status), (1, "microsd", "ready"));
    assert!(card.total > 60_000.0 && card.used > 0.0, "{card:?}");
    // The same storage is in the payload view, for the panel's chip.
    assert_eq!(
        gcs.payload()
            .cameras
            .iter()
            .find(|c| c.comp == 100)
            .unwrap()
            .storage
            .len(),
        1
    );

    gcs.camera_photo(CAM).unwrap();
    gcs.camera_photo(CAM).unwrap();
    assert_eq!(sim.camera_card().unwrap().0, 2);

    // Unknown storage is refused; the card is erased and the count restarts.
    assert!(gcs.camera_format(CAM, 7).is_err());
    gcs.camera_format(CAM, 1).unwrap();
    assert_eq!(sim.camera_card().unwrap(), (0, 0.0));
    wait_until("storage refreshed", Duration::from_secs(3), || {
        settings(&gcs).storage[0].used == 0.0
    });
}

/// A one-file HTTP server for the definition, xz compressed.
fn serve(body: Vec<u8>, ok: bool) -> u16 {
    let l = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = l.local_addr().unwrap().port();
    thread::spawn(move || {
        for s in l.incoming() {
            let Ok(mut s) = s else { continue };
            let mut buf = [0u8; 2048];
            let _ = s.read(&mut buf);
            let head = if ok {
                format!("HTTP/1.1 200 OK\r\nContent-Type: application/x-xz\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len())
            } else {
                "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                    .to_string()
            };
            let _ = s.write_all(head.as_bytes());
            if ok {
                let _ = s.write_all(&body);
            }
        }
    });
    port
}

#[test]
fn loads_a_compressed_definition_over_http() {
    let mut xz = Vec::new();
    lzma_rs::xz_compress(
        &mut std::io::BufReader::new(Sim::camera_definition().as_bytes()),
        &mut xz,
    )
    .unwrap();
    let port = serve(xz, true);
    let (sim, gcs) = setup(
        14703,
        Some(format!("http://127.0.0.1:{port}/simcam.xml.xz")),
    );
    let s = ready(&gcs);
    assert_eq!(s.model, "SimCam 4K");
    gcs.camera_set(CAM, "CAM_COLORMODE", num(2.0)).unwrap();
    assert_eq!(sim.camera_setting("CAM_COLORMODE"), Some(2.0));
}

#[test]
fn a_missing_definition_is_reported_and_the_camera_still_works() {
    let port = serve(Vec::new(), false);
    let (sim, gcs) = setup(14704, Some(format!("http://127.0.0.1:{port}/nope.xml")));
    wait_until("failed", Duration::from_secs(10), || {
        settings(&gcs).status == DefStatus::Failed
    });
    let s = settings(&gcs);
    assert!(s.error.as_deref().unwrap_or("").contains("404"), "{s:?}");
    assert!(s.settings.is_empty());
    assert!(gcs.camera_set(CAM, "CAM_ISO", num(400.0)).is_err());
    gcs.camera_photo(CAM).unwrap();
    assert_eq!(sim.camera_card().unwrap().0, 1);
}
