//! `SERIAL_CONTROL` the way the autopilots answer it: PX4 runs a small NSH
//! look-alike on the `SHELL` device; ArduPilot passes GPS1 through, where a
//! GPS sends NMEA once a second. Enough for Demo mode and the core's tests.

use std::time::{Duration, Instant};

use mavlink::dialects::ardupilotmega::*;

const CHUNK: usize = 70;

#[derive(Default)]
pub struct Shell {
    /// The device a ground station holds exclusively, if any.
    pub open: Option<SerialControlDev>,
    /// Lines the shell ran, or bytes written to the port, in order.
    pub received: Vec<u8>,
    /// Command lines run by the NSH look-alike.
    pub commands: Vec<String>,
    /// Requests seen, for tests.
    pub requests: u64,
    line: Vec<u8>,
    pending: Vec<u8>,
    last_nmea: Option<Instant>,
}

impl Shell {
    /// Handle one request; returns the replies. `px4` picks the firmware's
    /// behaviour, `to` is the sender's system id.
    pub fn handle(&mut self, px4: bool, d: &SERIAL_CONTROL_DATA, to: u8) -> Vec<MavMessage> {
        use SerialControlFlag as F;
        self.requests += 1;
        let ours = if px4 {
            d.device == SerialControlDev::SERIAL_CONTROL_DEV_SHELL
        } else {
            d.device == SerialControlDev::SERIAL_CONTROL_DEV_GPS1
        };
        if !ours || d.flags.contains(F::SERIAL_CONTROL_FLAG_REPLY) {
            return Vec::new();
        }
        let data = &d.data[..(d.count as usize).min(CHUNK)];
        if !d.flags.contains(F::SERIAL_CONTROL_FLAG_RESPOND) {
            // Released: PX4 closes the shell, ArduPilot gives the port back.
            self.open = None;
            self.line.clear();
            self.pending.clear();
            return Vec::new();
        }
        if self.open.is_none() && d.flags.contains(F::SERIAL_CONTROL_FLAG_EXCLUSIVE) {
            self.open = Some(d.device);
            if px4 {
                self.pending
                    .extend_from_slice(b"\r\nNuttShell (NSH) NuttX-11.0.0\r\n");
            }
        }
        self.received.extend_from_slice(data);
        if px4 {
            for &b in data {
                self.nsh_byte(b);
            }
        } else if self
            .last_nmea
            .is_none_or(|t| t.elapsed() >= Duration::from_secs(1))
        {
            self.last_nmea = Some(Instant::now());
            self.pending.extend_from_slice(
                b"$GPGGA,120000.00,5955.2400,N,01045.1200,E,1,12,0.8,94.0,M,39.0,M,,*6B\r\n",
            );
        }
        let out = std::mem::take(&mut self.pending);
        out.chunks(CHUNK)
            .map(|c| {
                let mut buf = [0u8; CHUNK];
                buf[..c.len()].copy_from_slice(c);
                MavMessage::SERIAL_CONTROL(SERIAL_CONTROL_DATA {
                    device: d.device,
                    flags: F::SERIAL_CONTROL_FLAG_REPLY,
                    count: c.len() as u8,
                    data: buf,
                    target_system: to,
                    ..Default::default()
                })
            })
            .collect()
    }

    fn nsh_byte(&mut self, b: u8) {
        match b {
            b'\r' => {}
            b'\n' => {
                self.pending.extend_from_slice(b"\r\n");
                let line = String::from_utf8_lossy(&std::mem::take(&mut self.line))
                    .trim()
                    .to_string();
                if !line.is_empty() {
                    let out = nsh_run(&line);
                    self.commands.push(line);
                    self.pending
                        .extend_from_slice(out.replace('\n', "\r\n").as_bytes());
                }
                self.pending.extend_from_slice(b"nsh> ");
            }
            // Ctrl+C
            3 => {
                self.line.clear();
                self.pending.extend_from_slice(b"^C\r\nnsh> ");
            }
            // Backspace
            8 | 127 => {
                if self.line.pop().is_some() {
                    self.pending.extend_from_slice(b"\x08 \x08");
                }
            }
            _ => {
                self.line.push(b);
                self.pending.push(b);
            }
        }
    }
}

fn nsh_run(line: &str) -> String {
    let (cmd, args) = line.split_once(' ').unwrap_or((line, ""));
    match cmd {
        "help" => {
            "Builtin Apps:\n  commander  dmesg  echo  free  help  listener  sensors  top  ver\n"
                .into()
        }
        "ver" => "HW arch: PX4_SITL\nFW version: 1.15.4 0 (17761280)\nOS: NuttX\n".into(),
        "echo" => format!("{args}\n"),
        "free" => "      total     used     free\nMem:  1048576   393216   655360\n".into(),
        "dmesg" => {
            "INFO  [init] PX4 (simulated) booted\nINFO  [commander] Ready for takeoff!\n".into()
        }
        "sensors" => "INFO  [sensors] gyro status:\n  sensor #0: healthy\n".into(),
        "top" => "PID COMMAND        CPU(ms) CPU(%)\n  0 Idle Task         1200 62.000\n".into(),
        _ => format!("nsh: {cmd}: command not found\n"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn req(dev: SerialControlDev, flags: SerialControlFlag, data: &[u8]) -> SERIAL_CONTROL_DATA {
        let mut d = SERIAL_CONTROL_DATA {
            device: dev,
            flags,
            count: data.len() as u8,
            ..Default::default()
        };
        d.data[..data.len()].copy_from_slice(data);
        d
    }

    fn text(r: &[MavMessage]) -> String {
        r.iter()
            .map(|m| match m {
                MavMessage::SERIAL_CONTROL(s) => {
                    String::from_utf8_lossy(&s.data[..s.count as usize]).to_string()
                }
                _ => String::new(),
            })
            .collect()
    }

    const OPEN: SerialControlFlag = SerialControlFlag::SERIAL_CONTROL_FLAG_RESPOND
        .union(SerialControlFlag::SERIAL_CONTROL_FLAG_EXCLUSIVE);

    #[test]
    fn nsh_runs_a_line_and_closes() {
        let mut s = Shell::default();
        let dev = SerialControlDev::SERIAL_CONTROL_DEV_SHELL;
        let r = s.handle(true, &req(dev, OPEN, b"\n"), 255);
        assert!(text(&r).contains("nsh> "));
        let r = s.handle(true, &req(dev, OPEN, b"echo hi\n"), 255);
        assert_eq!(text(&r), "echo hi\r\nhi\r\nnsh> ");
        assert_eq!(s.commands, vec!["echo hi"]);
        s.handle(true, &req(dev, SerialControlFlag::empty(), b""), 255);
        assert!(s.open.is_none());
    }

    #[test]
    fn ardupilot_passes_gps1_through_only() {
        let mut s = Shell::default();
        let r = s.handle(
            false,
            &req(SerialControlDev::SERIAL_CONTROL_DEV_SHELL, OPEN, b"\n"),
            255,
        );
        assert!(r.is_empty());
        let r = s.handle(
            false,
            &req(SerialControlDev::SERIAL_CONTROL_DEV_GPS1, OPEN, b""),
            255,
        );
        assert!(text(&r).starts_with("$GPGGA"));
        assert_eq!(s.open, Some(SerialControlDev::SERIAL_CONTROL_DEV_GPS1));
    }
}
