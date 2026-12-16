//! ArduPilot serial ports (`SERIALn_PROTOCOL`, `_BAUD`, `_OPTIONS`) and which
//! of them carries this ground station's own link.
//!
//! ArduPilot gives each port set to MAVLink a MAVLink channel, in port order:
//! the first MAVLink port is channel 0, the next channel 1 and so on
//! (`GCS::setup_uarts`, `AP_SerialManager::find_serial`). Every channel has
//! its own stream rates (`SRn_*`, `MAVn+1_*` from 4.7), and a
//! REQUEST_DATA_STREAM sets the rate of the channel it arrived on. So MavCraft
//! sets the rate of a stream it doesn't use (RAW_CONTROLLER) to a value no
//! channel has, reads every channel's rate back, and the channel that took
//! the value is the one it is talking through. Then it puts the rate back.
//! Matching the rates MavCraft asks for on connect is not enough: an earlier
//! connection over another port leaves the same rates there.

use mavlink::dialects::ardupilotmega::MavDataStream;
use serde::Serialize;

/// SERIAL0 … SERIAL9.
pub const MAX_PORTS: u8 = 10;

/// MAVLink1, MAVLink2 and MAVLink high latency all get a MAVLink channel.
pub fn is_mavlink(protocol: f64) -> bool {
    matches!(protocol.round() as i64, 1 | 2 | 43)
}

/// The serial port of each MAVLink channel, in channel order, from the
/// ports' protocols as (port, protocol).
pub fn mavlink_channels(protocols: &[(u8, f64)]) -> Vec<u8> {
    let mut p: Vec<(u8, f64)> = protocols.to_vec();
    p.sort_by_key(|(n, _)| *n);
    p.into_iter()
        .filter(|(_, v)| is_mavlink(*v))
        .map(|(n, _)| n)
        .collect()
}

/// The stream rate parameter of a channel, under its pre-4.7 name (the
/// parameter store finds `MAVn+1_*` on 4.7).
pub fn stream_param(channel: u8, stream: MavDataStream) -> Option<String> {
    use MavDataStream::*;
    let s = match stream {
        MAV_DATA_STREAM_RAW_SENSORS => "RAW_SENS",
        MAV_DATA_STREAM_EXTENDED_STATUS => "EXT_STAT",
        MAV_DATA_STREAM_RC_CHANNELS => "RC_CHAN",
        MAV_DATA_STREAM_RAW_CONTROLLER => "RAW_CTRL",
        MAV_DATA_STREAM_POSITION => "POSITION",
        MAV_DATA_STREAM_EXTRA1 => "EXTRA1",
        MAV_DATA_STREAM_EXTRA2 => "EXTRA2",
        MAV_DATA_STREAM_EXTRA3 => "EXTRA3",
        _ => return None,
    };
    Some(format!("SR{channel}_{s}"))
}

/// The stream used to find the channel: no GCS asks for it today (Copter
/// sends nothing on it, Plane and Rover a small RC_CHANNELS_SCALED).
pub const PROBE_STREAM: MavDataStream = MavDataStream::MAV_DATA_STREAM_RAW_CONTROLLER;

/// A probe rate (Hz) that no channel has now. `before` are the channels'
/// current rates of the probe stream (None: not read).
pub fn probe_rate(before: &[Option<f64>]) -> u16 {
    [7u16, 9, 8, 6, 5, 4, 3, 11, 13]
        .into_iter()
        .find(|r| !before.iter().flatten().any(|v| (v - *r as f64).abs() < 0.5))
        .unwrap_or(17)
}

/// The channels that took the probe rate: read back as `rate`, and didn't
/// have it before.
pub fn probed(before: &[Option<f64>], after: &[Option<f64>], rate: u16) -> Vec<u8> {
    let is = |v: Option<f64>| v.is_some_and(|v| (v - rate as f64).abs() < 0.5);
    (0..after.len())
        .filter(|&c| is(after[c]) && !is(before.get(c).copied().flatten()))
        .map(|c| c as u8)
        .collect()
}

/// How the port carrying this link was found.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Found {
    /// The channel that took MavCraft's probe rate.
    Probe,
    /// Connected over the autopilot's own USB port (SERIAL0).
    Usb,
    /// Not known: any MAVLink port may carry it.
    Unknown,
}

/// Which serial ports carry this ground station's link to the active vehicle.
#[derive(Debug, Clone, Serialize)]
pub struct GcsPorts {
    /// The ports, when found (usually one; two links to one vehicle give two).
    pub ports: Vec<u8>,
    pub found: Found,
    /// The serial port of each MAVLink channel, as the vehicle booted with
    /// them (a protocol change takes a reboot).
    pub channels: Vec<u8>,
    /// AUTOPILOT_VERSION board id and ArduPilot's board name, for the
    /// connector names (TELEM1, GPS1 …).
    pub board_id: Option<u32>,
    pub board_name: Option<String>,
}

/// Decide from what is known. `matched` are the channels whose rates match.
pub fn decide(channels: &[u8], matched: &[u8], over_usb: bool) -> (Vec<u8>, Found) {
    let ports: Vec<u8> = matched
        .iter()
        .filter_map(|c| channels.get(*c as usize).copied())
        .collect();
    if !ports.is_empty() {
        return (ports, Found::Probe);
    }
    if over_usb && channels.first() == Some(&0) {
        return (vec![0], Found::Usb);
    }
    (vec![], Found::Unknown)
}

#[cfg(test)]
mod tests {
    use super::*;
    use MavDataStream::*;

    #[test]
    fn channels_follow_the_mavlink_ports_in_order() {
        // SERIAL3 is a GPS: channels are SERIAL0, SERIAL1, SERIAL2, SERIAL5.
        let p = [
            (5, 2.0),
            (0, 2.0),
            (1, 2.0),
            (2, 1.0),
            (3, 5.0),
            (4, -1.0),
            (6, 43.0),
        ];
        assert_eq!(mavlink_channels(&p), vec![0, 1, 2, 5, 6]);
        assert!(!is_mavlink(5.0));
        assert!(is_mavlink(43.0));
    }

    #[test]
    fn stream_params_use_the_old_names() {
        assert_eq!(
            stream_param(2, MAV_DATA_STREAM_EXTRA1).as_deref(),
            Some("SR2_EXTRA1")
        );
        assert_eq!(
            stream_param(0, MAV_DATA_STREAM_EXTENDED_STATUS).as_deref(),
            Some("SR0_EXT_STAT")
        );
        assert_eq!(stream_param(0, MAV_DATA_STREAM_ALL), None);
    }

    #[test]
    fn probe_rate_is_one_no_channel_has() {
        assert_eq!(probe_rate(&[Some(0.0), None]), 7);
        assert_eq!(probe_rate(&[Some(7.0), Some(9.0)]), 8);
        let all: Vec<_> = [7, 9, 8, 6, 5, 4, 3, 11, 13]
            .iter()
            .map(|v| Some(*v as f64))
            .collect();
        assert_eq!(probe_rate(&all), 17);
    }

    #[test]
    fn the_channel_that_took_the_probe_is_ours() {
        let before = [Some(0.0), Some(0.0), Some(2.0)];
        assert_eq!(
            probed(&before, &[Some(0.0), Some(7.0), Some(2.0)], 7),
            vec![1]
        );
        // Unread channels don't count, and nothing took it: none.
        assert!(probed(&before, &[None, Some(0.0), Some(2.0)], 7).is_empty());
        // Already at the rate before: not proof.
        assert!(probed(&[Some(7.0)], &[Some(7.0)], 7).is_empty());
    }

    #[test]
    fn decide_prefers_streams_then_usb() {
        let ch = [0, 1, 2];
        assert_eq!(decide(&ch, &[1], true), (vec![1], Found::Probe));
        assert_eq!(decide(&ch, &[], true), (vec![0], Found::Usb));
        assert_eq!(decide(&ch, &[], false), (vec![], Found::Unknown));
        // USB link but SERIAL0 isn't MAVLink: don't claim it.
        assert_eq!(decide(&[1, 2], &[], true), (vec![], Found::Unknown));
        // A channel past the known ports (network ports) names no SERIAL port.
        assert_eq!(decide(&ch, &[4], false), (vec![], Found::Unknown));
    }
}
