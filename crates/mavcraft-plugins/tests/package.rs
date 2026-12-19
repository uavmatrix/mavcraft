#![cfg(feature = "host")]
use std::io::{Cursor, Write};

use mavcraft_plugins::package::{check, pack, read_manifest, sha256_hex, unpack};

const MANIFEST: &str = r#"
id = "dev.example.hello"
name = "Hello"
version = "0.1.0"
api = 1
kind = "ui"
author = "jdoe"
license = "MIT"
description = "Says hello."
entry = "index.html"
"#;

fn tmp(name: &str) -> std::path::PathBuf {
    let d = std::env::temp_dir().join(format!("mcplugin-test-{}-{name}", std::process::id()));
    let _ = std::fs::remove_dir_all(&d);
    d
}

fn zip_of(files: &[(&str, &[u8])]) -> Vec<u8> {
    let mut out = Cursor::new(Vec::new());
    {
        let mut w = zip::ZipWriter::new(&mut out);
        for (n, d) in files {
            w.start_file(*n, zip::write::SimpleFileOptions::default())
                .unwrap();
            w.write_all(d).unwrap();
        }
        w.finish().unwrap();
    }
    out.into_inner()
}

#[test]
fn pack_is_reproducible_and_unpacks() {
    let src = tmp("src");
    std::fs::create_dir_all(src.join("js")).unwrap();
    std::fs::write(src.join("plugin.toml"), MANIFEST).unwrap();
    std::fs::write(src.join("index.html"), "<p>hi</p>").unwrap();
    std::fs::write(src.join("js/main.js"), "1").unwrap();
    std::fs::write(src.join(".hidden"), "x").unwrap();
    let a = pack(&src).unwrap();
    std::thread::sleep(std::time::Duration::from_millis(1100));
    std::fs::write(src.join("js/main.js"), "1").unwrap();
    let b = pack(&src).unwrap();
    assert_eq!(sha256_hex(&a), sha256_hex(&b), "same source, same hash");
    check(&a, &sha256_hex(&a), a.len() as u64).unwrap();
    assert!(check(&a, &"0".repeat(64), a.len() as u64).is_err());
    assert!(check(&a, &sha256_hex(&a), 1).is_err());
    assert_eq!(
        read_manifest(Cursor::new(&a)).unwrap().id,
        "dev.example.hello"
    );
    let dest = tmp("dest");
    let m = unpack(Cursor::new(&a), &dest).unwrap();
    assert_eq!(m.name, "Hello");
    assert_eq!(
        std::fs::read_to_string(dest.join("js/main.js")).unwrap(),
        "1"
    );
    assert!(!dest.join(".hidden").exists());
    assert!(
        unpack(Cursor::new(&a), &dest).is_err(),
        "won't unpack over a folder"
    );
    let _ = std::fs::remove_dir_all(&src);
    let _ = std::fs::remove_dir_all(&dest);
}

#[test]
fn refuses_escaping_paths_and_missing_manifest() {
    for bad in ["../evil.js", "/abs.js", "a/../../b", "c:\\x.js"] {
        let z = zip_of(&[("plugin.toml", MANIFEST.as_bytes()), (bad, b"x")]);
        let dest = tmp("bad");
        assert!(unpack(Cursor::new(&z), &dest).is_err(), "{bad}");
        assert!(!dest.exists(), "cleaned up after {bad}");
    }
    let z = zip_of(&[("index.html", b"x")]);
    let dest = tmp("nomanifest");
    assert!(unpack(Cursor::new(&z), &dest).is_err());
    assert!(!dest.exists());
}

#[test]
fn verified_folders_hide_nothing() {
    use mavcraft_plugins::package::{file_hashes, verify_files};
    let d = tmp("verify-all");
    std::fs::create_dir_all(d.join("lib")).unwrap();
    std::fs::write(d.join("plugin.toml"), MANIFEST).unwrap();
    std::fs::write(d.join("lib/a.js"), b"a").unwrap();
    let signed = file_hashes(&d).unwrap();
    verify_files(&d, &signed).unwrap();
    // A dot file or a skipped folder that `pack` wouldn't take is still
    // an unlisted file in an unpacked plugin.
    for extra in [".hidden", "node_modules/x.js"] {
        let p = d.join(extra);
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(&p, b"x").unwrap();
        assert!(verify_files(&d, &signed).is_err(), "{extra}");
        std::fs::remove_file(&p).unwrap();
    }
    verify_files(&d, &signed).unwrap();
    let _ = std::fs::remove_dir_all(&d);
}
