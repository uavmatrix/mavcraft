//! `mavcraft-plugin`: the plugin author's and the registry's tool.
//!
//! ```text
//! mavcraft-plugin check <dir>              validate plugin.toml and the files it names
//!                                          (a driver's .wasm: valid, at most 2 MB, only
//!                                          the host functions drivers get)
//! mavcraft-plugin pack <dir> <out.mcplugin> build a reproducible package, print sha256 and size
//! mavcraft-plugin manifest <dir>           print plugin.toml as JSON
//! mavcraft-plugin sign <file>              print a base64 Ed25519 signature of <file>,
//!                                          key (base64 32-byte seed) from MCPLUGIN_SIGNING_KEY
//! mavcraft-plugin verify <file> <sig> <public key base64>
//! mavcraft-plugin public-key               print the public key of MCPLUGIN_SIGNING_KEY
//! ```

use std::path::Path;
use std::process::ExitCode;

use base64::Engine;
use mavcraft_plugins::manifest::Manifest;
use mavcraft_plugins::package;

fn b64() -> base64::engine::general_purpose::GeneralPurpose {
    base64::engine::general_purpose::STANDARD
}

fn signing_key() -> Result<ed25519_dalek::SigningKey, String> {
    let k = std::env::var("MCPLUGIN_SIGNING_KEY")
        .map_err(|_| "MCPLUGIN_SIGNING_KEY is not set".to_string())?;
    let bytes = b64()
        .decode(k.trim())
        .map_err(|_| "MCPLUGIN_SIGNING_KEY is not base64".to_string())?;
    let seed: [u8; 32] = bytes
        .try_into()
        .map_err(|_| "MCPLUGIN_SIGNING_KEY must be 32 bytes".to_string())?;
    Ok(ed25519_dalek::SigningKey::from_bytes(&seed))
}

fn check(dir: &Path) -> Result<Manifest, String> {
    let text = std::fs::read_to_string(dir.join("plugin.toml"))
        .map_err(|e| format!("{}: {e}", dir.join("plugin.toml").display()))?;
    let m = Manifest::parse(&text).map_err(|e| e.to_string())?;
    for f in m.entry.iter().chain(m.icon.iter()).chain(m.service.iter()) {
        if !dir.join(f).is_file() {
            return Err(format!(
                "plugin.toml names {f}, which isn't in {}",
                dir.display()
            ));
        }
    }
    mavcraft_plugins::manifest::check_content_files(dir, &m)?;
    if m.kind == mavcraft_plugins::Kind::Native {
        return Err("native plugins ship inside MavCraft and can't be listed as packages".into());
    }
    Ok(m)
}

fn run(args: &[String]) -> Result<(), String> {
    let a = |i: usize| {
        args.get(i)
            .map(String::as_str)
            .ok_or_else(|| "missing argument (see --help)".to_string())
    };
    match a(0)? {
        "check" => {
            let m = check(Path::new(a(1)?))?;
            println!(
                "ok: {} {} ({:?}, {} permission(s))",
                m.id,
                m.version,
                m.kind,
                m.permissions.len()
            );
            if let Some(d) = &m.driver {
                println!(
                    "driver: {} on a {:?} port, {} value(s)",
                    d.wasm,
                    d.port,
                    d.values.len()
                );
            }
        }
        "pack" => {
            let dir = Path::new(a(1)?);
            check(dir)?;
            let data = package::pack(dir).map_err(|e| e.to_string())?;
            std::fs::write(a(2)?, &data).map_err(|e| e.to_string())?;
            println!("{} {}", package::sha256_hex(&data), data.len());
        }
        "manifest" => {
            let m = check(Path::new(a(1)?))?;
            println!(
                "{}",
                serde_json::to_string_pretty(&m).map_err(|e| e.to_string())?
            );
        }
        "sign" => {
            use ed25519_dalek::Signer;
            let data = std::fs::read(a(1)?).map_err(|e| e.to_string())?;
            println!("{}", b64().encode(signing_key()?.sign(&data).to_bytes()));
        }
        "public-key" => println!(
            "{}",
            b64().encode(signing_key()?.verifying_key().to_bytes())
        ),
        "verify" => {
            let data = std::fs::read(a(1)?).map_err(|e| e.to_string())?;
            let sig = std::fs::read_to_string(a(2)?).map_err(|e| e.to_string())?;
            mavcraft_plugins::registry::verify(&data, &sig, &[a(3)?]).map_err(|e| e.to_string())?;
            println!("ok");
        }
        _ => {
            println!(
                "{}",
                include_str!("mavcraft-plugin.rs")
                    .lines()
                    .take_while(|l| l.starts_with("//!"))
                    .filter(|l| !l.contains("```"))
                    .map(|l| l.trim_start_matches("//!").strip_prefix(' ').unwrap_or(""))
                    .collect::<Vec<_>>()
                    .join("\n")
            );
        }
    }
    Ok(())
}

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match run(&args) {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("mavcraft-plugin: {e}");
            ExitCode::FAILURE
        }
    }
}
