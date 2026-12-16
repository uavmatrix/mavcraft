//! A pretend Lua engine for the simulator: MAV_CMD_SCRIPTING restarts it, and
//! each script in `/APM/scripts` "runs" by sending its first `gcs:send_text`
//! literal, or the error an `error("...")` call would raise. Enough to exercise
//! the script manager without real Lua. A `send_text` whose text is built at
//! run time (`string.format(...)`, a variable) is skipped: without Lua its
//! format string would show as is ("%.2f V").

use mavlink::dialects::ardupilotmega::MavSeverity;

/// What the engine says when MAV_CMD_SCRIPTING restarts it with these scripts.
pub fn start(scripts: &[(String, Vec<u8>)]) -> Vec<(MavSeverity, String)> {
    let mut out = vec![(
        MavSeverity::MAV_SEVERITY_CRITICAL,
        "Scripting: restarted".to_string(),
    )];
    out.extend(run_all(scripts));
    out
}

/// What the scripts say when they start (at boot, or after a restart).
pub fn run_all(scripts: &[(String, Vec<u8>)]) -> Vec<(MavSeverity, String)> {
    scripts
        .iter()
        .filter_map(|(name, body)| run(name, &String::from_utf8_lossy(body)))
        .collect()
}

fn run(name: &str, src: &str) -> Option<(MavSeverity, String)> {
    for (i, line) in src.lines().enumerate() {
        let code = line.split("--").next().unwrap_or("");
        if let Some(at) = code.find("error(") {
            let msg = literal(&code[at + 6..]).unwrap_or_else(|| "error".into());
            return Some((
                MavSeverity::MAV_SEVERITY_CRITICAL,
                cut(format!("Lua: /APM/scripts/{name}:{}: {msg}", i + 1)),
            ));
        }
        if let Some(at) = code.find("send_text(") {
            let args = &code[at + 10..];
            let sev = args
                .split(',')
                .next()
                .and_then(|s| s.trim().parse::<u8>().ok())
                .unwrap_or(6);
            // The text argument must be a plain literal: `send_text(4, "x")`.
            let text = args.split_once(',').map_or("", |(_, t)| t.trim_start());
            if text.starts_with(['"', '\'']) {
                if let Some(msg) = literal(text) {
                    return Some((severity(sev), cut(msg)));
                }
            }
        }
    }
    None
}

/// The first quoted string in `s`.
fn literal(s: &str) -> Option<String> {
    let start = s.find(['"', '\''])?;
    let q = s.as_bytes()[start] as char;
    let rest = &s[start + 1..];
    let end = rest.find(q)?;
    Some(rest[..end].to_string())
}

/// ArduPilot cuts STATUSTEXT at 50 characters.
fn cut(mut s: String) -> String {
    if s.len() > 50 {
        let mut n = 50;
        while !s.is_char_boundary(n) {
            n -= 1;
        }
        s.truncate(n);
    }
    s
}

fn severity(n: u8) -> MavSeverity {
    use MavSeverity::*;
    match n {
        0 => MAV_SEVERITY_EMERGENCY,
        1 => MAV_SEVERITY_ALERT,
        2 => MAV_SEVERITY_CRITICAL,
        3 => MAV_SEVERITY_ERROR,
        4 => MAV_SEVERITY_WARNING,
        5 => MAV_SEVERITY_NOTICE,
        7 => MAV_SEVERITY_DEBUG,
        _ => MAV_SEVERITY_INFO,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn runs_and_fails_scripts() {
        let s = vec![
            (
                "a.lua".to_string(),
                b"-- hi\ngcs:send_text(4, \"A ready\")\n".to_vec(),
            ),
            (
                "b.lua".to_string(),
                b"local x = 1\n\nerror('boom')\n".to_vec(),
            ),
            ("c.lua".to_string(), b"return\n".to_vec()),
        ];
        let out = start(&s);
        assert_eq!(out.len(), 3);
        assert_eq!(
            out[1],
            (MavSeverity::MAV_SEVERITY_WARNING, "A ready".into())
        );
        assert_eq!(out[2].1, "Lua: /APM/scripts/b.lua:3: boom");
    }

    #[test]
    fn skips_texts_built_at_run_time() {
        // The bundled battery check formats its warning; its first literal
        // text is the "watching" line further down.
        let s = vec![(
            "battery_check.lua".to_string(),
            include_bytes!("scripts/battery_check.lua").to_vec(),
        )];
        let out = run_all(&s);
        assert_eq!(
            out,
            vec![(
                MavSeverity::MAV_SEVERITY_INFO,
                "Battery check: watching 4S pack".into()
            )]
        );
        let s = vec![(
            "v.lua".to_string(),
            b"local m = 'x'\ngcs:send_text(6, m)\n".to_vec(),
        )];
        assert!(run_all(&s).is_empty());
    }
}
