//! Motor outputs and the motor test on iNav and Betaflight boards.
//!
//! Both firmwares drive a disarmed board's motors from `motor_disarmed`,
//! which `MSP_SET_MOTOR` sets and nothing resets: a test value stays on the
//! motor until something sends another. So the bridge watches every test
//! (see `Bridge::motor_watchdog`) and sends the stop values itself when the
//! test isn't renewed, when the link comes back, and when it closes.

use serde::Serialize;

/// MSP commands for motors.
pub mod cmd {
    /// Both: eight u16 motor outputs (0 for motors the board doesn't drive).
    /// iNav sends `motor[]` (µs-style, also for DShot); Betaflight converts
    /// to the same external range (`motorConvertToExternal`).
    pub const MOTOR: u16 = 104;
    /// Both: eight u16 values into `motor_disarmed` (Betaflight reads
    /// `getMotorCount()` of them, converted with `motorConvertFromExternal`;
    /// iNav takes exactly 8). Used only while disarmed.
    pub const SET_MOTOR: u16 = 214;
}

/// The top of the external motor range (`PWM_RANGE_MAX` on both).
pub const FULL: u16 = 2000;
/// A test not renewed within this is stopped by the bridge.
pub const TEST_HOLD: std::time::Duration = std::time::Duration::from_millis(1000);

/// MSP_MOTOR as eight values.
pub fn parse(p: &[u8]) -> Option<[u16; 8]> {
    if p.len() < 16 {
        return None;
    }
    let mut out = [0u16; 8];
    for (i, c) in p.chunks_exact(2).take(8).enumerate() {
        out[i] = u16::from_le_bytes([c[0], c[1]]);
    }
    Some(out)
}

/// MSP_SET_MOTOR payload for eight values.
pub fn payload(v: &[u16; 8]) -> Vec<u8> {
    v.iter().flat_map(|x| x.to_le_bytes()).collect()
}

/// The board's motors as the page shows them.
#[derive(Debug, Clone, Serialize)]
pub struct Motors {
    /// Each output now (only the motors the board drives).
    pub outputs: Vec<u16>,
}

/// Motors the board drives: those it reports a non-zero output for.
/// Betaflight sends 0 for disabled motors; iNav's `motor[]` past the mixer's
/// motor count stays 0.
pub fn present(v: &[u16; 8]) -> Vec<u16> {
    let n = v.iter().rposition(|&x| x != 0).map_or(0, |i| i + 1);
    v[..n].to_vec()
}

/// Test values: each motor from its stop value toward [`FULL`] by
/// `percent` (0-100). In 3D / reversible mode the stop value is the middle,
/// so a test only ever spins forward. Motors not named stay at `stop`.
pub fn test_values(stop: &[u16; 8], percent: &[f32]) -> [u16; 8] {
    let mut out = *stop;
    for (i, &p) in percent.iter().enumerate().take(8) {
        if stop[i] == 0 || !p.is_finite() {
            continue;
        }
        let p = p.clamp(0.0, 100.0) / 100.0;
        let base = stop[i].min(FULL);
        out[i] = base + ((FULL - base) as f32 * p).round() as u16;
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn values_and_presence() {
        let stop = [1000, 1000, 1000, 1000, 0, 0, 0, 0];
        assert_eq!(present(&stop), [1000, 1000, 1000, 1000]);
        let v = test_values(&stop, &[0.0, 10.0, 100.0, 150.0, 50.0]);
        assert_eq!(v, [1000, 1100, 2000, 2000, 0, 0, 0, 0]);
        // 3D: forward from the middle.
        let s3 = [1500; 8];
        assert_eq!(test_values(&s3, &[50.0])[0], 1750);
        assert_eq!(test_values(&stop, &[f32::NAN])[0], 1000);
        let p = payload(&v);
        assert_eq!(parse(&p), Some(v));
        assert_eq!(parse(&p[..15]), None);
    }
}
