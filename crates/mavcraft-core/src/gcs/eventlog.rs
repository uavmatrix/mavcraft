//! What the app log says about core events: link changes, vehicles found and
//! lost, the vehicle's own warnings, and the operator log (commands, modes,
//! arming, parameter writes, missions). One line per state change, never per
//! message, so the log stays readable and small.
//!
//! Targets name the subsystem, so a log can be read (or grepped) per area:
//! `mavcraft::link`, `mavcraft::vehicle`, `mavcraft::fleet`, `mavcraft::command`,
//! `mavcraft::params`, `mavcraft::mission`, `mavcraft::calibration`,
//! `mavcraft::adsb`, `mavcraft::joystick`, `mavcraft::replay`.

use log::Level;

use super::{CoreEvent, Gcs};
use crate::logging::OpKind;

impl Gcs {
    /// Write `e` to the app log (if it is worth a line).
    pub(super) fn log_event(&self, e: &CoreEvent) {
        // A replay re-plays the vehicle's status texts; those are the log's,
        // not this session's. `try_lock`: emit may run under the replay lock.
        if matches!(e, CoreEvent::StatusText(_)) && self.maybe_replaying() {
            return;
        }
        if let Some((level, target, line)) = describe(e) {
            log::log!(target: target, level, "{line}");
        }
    }
}

/// MAV_SEVERITY (0 emergency .. 7 debug) as a log level.
fn severity_level(severity: u8) -> Level {
    match severity {
        0..=3 => Level::Error,
        4 => Level::Warn,
        5 | 6 => Level::Info,
        _ => Level::Debug,
    }
}

/// The app log line for an event: level, target and text. `None` for events
/// that are too frequent or carry nothing worth keeping (progress, replay ticks).
pub(crate) fn describe(e: &CoreEvent) -> Option<(Level, &'static str, String)> {
    use CoreEvent as E;
    const LINK: &str = "mavcraft::link";
    const VEHICLE: &str = "mavcraft::vehicle";
    const FLEET: &str = "mavcraft::fleet";
    Some(match e {
        E::LinkOpened { url } => (Level::Info, LINK, format!("opened {url}")),
        E::LinkClosed { url, reason } => match reason {
            Some(r) => (Level::Warn, LINK, format!("closed {url}: {r}")),
            None => (Level::Info, LINK, format!("closed {url}")),
        },
        E::LinkReconnecting {
            url,
            reason,
            attempt,
        } => {
            // First try at info with the reason, then every tenth at debug.
            if *attempt == 1 {
                (
                    Level::Warn,
                    LINK,
                    format!("{url} lost ({reason}), reconnecting"),
                )
            } else if attempt % 10 == 0 {
                (
                    Level::Info,
                    LINK,
                    format!("{url} still reconnecting (attempt {attempt})"),
                )
            } else {
                (
                    Level::Debug,
                    LINK,
                    format!("{url} reconnect attempt {attempt}"),
                )
            }
        }
        E::LinkRestored { url } => (Level::Info, LINK, format!("{url} restored")),
        E::LinkAdded { url } => (Level::Info, LINK, format!("added {url}")),
        E::LinkRemoved { url, reason } => match reason {
            Some(r) => (Level::Warn, LINK, format!("removed {url}: {r}")),
            None => (Level::Info, LINK, format!("removed {url}")),
        },
        E::VehicleFound {
            sysid,
            compid,
            firmware,
            class,
        } => (
            Level::Info,
            VEHICLE,
            format!("heartbeat from #{sysid}:{compid} ({firmware:?} {class:?})"),
        ),
        E::VehicleLost { sysid, gone: true } => (
            Level::Info,
            VEHICLE,
            format!("#{sysid} left, no vehicle now"),
        ),
        E::VehicleLost { sysid, .. } => {
            (Level::Warn, VEHICLE, format!("#{sysid} lost: no heartbeat"))
        }
        E::ActiveVehicle {
            sysid,
            firmware,
            class,
            ..
        } => (
            Level::Info,
            VEHICLE,
            format!("active vehicle is #{sysid} ({firmware:?} {class:?})"),
        ),
        E::HealthChecks(h) => (
            Level::Debug,
            VEHICLE,
            format!(
                "health report: {:?} metadata, {} failing checks",
                h.metadata,
                h.report.as_ref().map_or(0, |r| r.checks.len())
            ),
        ),
        E::StatusTextUpdated { message, .. } => (
            severity_level(message.severity),
            VEHICLE,
            format!("says (in full): {}", message.text),
        ),
        E::StatusText(s) => (
            severity_level(s.severity),
            VEHICLE,
            format!("says: {}", s.text),
        ),
        E::FleetStatusText {
            sysid,
            severity,
            text,
        } => (
            severity_level(*severity),
            FLEET,
            format!("#{sysid} says: {text}"),
        ),
        E::FleetJoined {
            sysid,
            firmware,
            class,
            link,
        } => (
            Level::Info,
            FLEET,
            format!("#{sysid} joined on {link} ({firmware:?} {class:?})"),
        ),
        E::FleetPaired { sysid, link, .. } => {
            (Level::Info, FLEET, format!("#{sysid} paired on {link}"))
        }
        E::FleetUnpaired { sysid } => (Level::Info, FLEET, format!("#{sysid} unpaired")),
        E::FleetLeft { sysid } => (Level::Info, FLEET, format!("#{sysid} left")),
        E::FleetLink {
            sysid,
            health,
            age_ms,
        } => (
            match health {
                crate::fleet::LinkHealth::Ok => Level::Info,
                _ => Level::Warn,
            },
            FLEET,
            format!("#{sysid} link {health:?} (last heard {age_ms} ms ago)"),
        ),
        E::FleetJob(j) => (
            Level::Debug,
            FLEET,
            format!("job {} #{}: {:?}", j.job, j.sysid, j.step),
        ),
        E::FollowStopped { sysid } => (
            Level::Info,
            "mavcraft::follow",
            format!("follow-me #{sysid} stopped"),
        ),
        E::FormationChanged => (
            Level::Debug,
            "mavcraft::formation",
            "formation changed".to_string(),
        ),
        E::TrackerFound { sysid } => (
            Level::Info,
            "mavcraft::tracker",
            format!("antenna tracker #{sysid} found"),
        ),
        E::TrackerLost { sysid } => (
            Level::Warn,
            "mavcraft::tracker",
            format!("antenna tracker #{sysid} lost"),
        ),
        E::ParamsLoaded { sysid, count } => (
            Level::Info,
            "mavcraft::params",
            format!("{count} parameters loaded from vehicle {sysid}"),
        ),
        E::LogStarted { path } => (
            Level::Info,
            "mavcraft::tlog",
            format!("telemetry log {path}"),
        ),
        E::OpLogged(op) => return describe_op(&op.kind),
        E::AccelCalPos { pos } => (
            Level::Info,
            "mavcraft::calibration",
            format!("accelerometer position {pos}"),
        ),
        E::MagCalReport(r) => (
            Level::Info,
            "mavcraft::calibration",
            format!("compass report {r:?}"),
        ),
        E::Px4Cal(step) => (
            Level::Debug,
            "mavcraft::calibration",
            format!("PX4 {step:?}"),
        ),
        E::TrafficAlert(a) if !a.demo => (Level::Warn, "mavcraft::adsb", traffic_line(a)),
        E::FlightEvent { sysid, event } => (
            Level::Info,
            VEHICLE,
            format!("#{sysid} flight event {event:?}"),
        ),
        E::ReplaySeeked { pos_us } => (
            Level::Debug,
            "mavcraft::replay",
            format!("seek to {pos_us} µs"),
        ),
        E::TrafficAlert(_)
        | E::PairingChanged
        | E::SameVehicleTwoLinks { .. }
        | E::ParamProgress { .. }
        | E::VehicleRestarted { .. }
        | E::ParamDefaults
        | E::ParamChanged { .. }
        | E::ParamEdits
        | E::MissionProgress { .. }
        | E::Replay(_)
        | E::MagCalProgress(_)
        | E::CompassMot(_)
        | E::LogbookChanged => return None,
    })
}

/// "traffic 4CA2B1 SAS123 Warning, 850 m away, 40 m above", leaving out what isn't known.
fn traffic_line(a: &crate::adsb::TrafficAlert) -> String {
    let mut s = format!("traffic {}", a.icao);
    if !a.callsign.trim().is_empty() {
        s += &format!(" {}", a.callsign.trim());
    }
    s += &format!(" {:?}", a.threat);
    if let Some(d) = a.dist {
        s += &format!(", {d:.0} m away");
    }
    if let Some(h) = a.dalt {
        if h < 0.0 {
            s += &format!(", {:.0} m below", -h);
        } else {
            s += &format!(", {h:.0} m above");
        }
    }
    s
}

fn describe_op(op: &OpKind) -> Option<(Level, &'static str, String)> {
    Some(match op {
        // LinkOpened/LinkClosed already say it.
        OpKind::Link { .. } | OpKind::Bookmark { .. } => return None,
        OpKind::Command {
            command,
            params,
            result,
        } => {
            let p: Vec<String> = params
                .iter()
                .map(|v| v.map_or("-".into(), |v| format!("{v}")))
                .collect();
            let level = if result.eq_ignore_ascii_case("accepted") {
                Level::Info
            } else {
                Level::Warn
            };
            (
                level,
                "mavcraft::command",
                format!("{command} [{}]: {result}", p.join(", ")),
            )
        }
        OpKind::Mode { from, to } => (
            Level::Info,
            "mavcraft::vehicle",
            format!("mode {from} -> {to}"),
        ),
        OpKind::Armed { armed } => (
            Level::Info,
            "mavcraft::vehicle",
            (if *armed { "armed" } else { "disarmed" }).to_string(),
        ),
        OpKind::Param { name, old, new, ok } => (
            if *ok { Level::Info } else { Level::Warn },
            "mavcraft::params",
            format!(
                "set {name} {} -> {new}{}",
                old.map_or("?".into(), |v| v.to_string()),
                if *ok { "" } else { " (failed)" }
            ),
        ),
        OpKind::Mission { op, count, ok } => (
            if *ok { Level::Info } else { Level::Warn },
            "mavcraft::mission",
            format!("{op} {count} item(s){}", if *ok { "" } else { " failed" }),
        ),
        OpKind::Checklist {
            profile,
            passed,
            total,
            complete,
            ..
        } => (
            Level::Info,
            "mavcraft::preflight",
            format!(
                "checklist {profile}: {passed}/{total}{}",
                if *complete { " complete" } else { "" }
            ),
        ),
        OpKind::Joystick { on, reason } => (
            Level::Info,
            "mavcraft::joystick",
            if *on {
                "joystick control on".to_string()
            } else {
                format!("joystick control off ({reason})")
            },
        ),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::state::StatusText;

    #[test]
    fn link_and_vehicle_changes_are_logged() {
        let (l, t, s) = describe(&CoreEvent::LinkClosed {
            url: "serial:/dev/ttyACM0:115200".into(),
            reason: Some("device unplugged".into()),
        })
        .unwrap();
        assert_eq!((l, t), (Level::Warn, "mavcraft::link"));
        assert!(s.contains("device unplugged"));
        let (l, t, _) = describe(&CoreEvent::VehicleLost {
            sysid: 1,
            gone: false,
        })
        .unwrap();
        assert_eq!((l, t), (Level::Warn, "mavcraft::vehicle"));
    }

    #[test]
    fn vehicle_severity_maps_to_log_level() {
        let st = |severity| {
            CoreEvent::StatusText(StatusText {
                severity,
                text: "PreArm: Compass not calibrated".into(),
                ..Default::default()
            })
        };
        assert_eq!(describe(&st(2)).unwrap().0, Level::Error);
        assert_eq!(describe(&st(4)).unwrap().0, Level::Warn);
        assert_eq!(describe(&st(6)).unwrap().0, Level::Info);
        assert_eq!(describe(&st(7)).unwrap().0, Level::Debug);
    }

    #[test]
    fn rejected_commands_are_warnings() {
        let op = |result: &str| OpKind::Command {
            command: "MAV_CMD_COMPONENT_ARM_DISARM".into(),
            params: vec![Some(1.0), None],
            result: result.into(),
        };
        let (l, t, s) = describe_op(&op("accepted")).unwrap();
        assert_eq!((l, t), (Level::Info, "mavcraft::command"));
        assert!(s.contains("[1, -]"));
        assert_eq!(describe_op(&op("denied")).unwrap().0, Level::Warn);
    }

    #[test]
    fn traffic_alerts_read_without_option_wrappers() {
        let alert = |dist, dalt| crate::adsb::TrafficAlert {
            icao: "4CA2B1".into(),
            callsign: "SAS123  ".into(),
            threat: crate::adsb::Threat::Warning,
            dist,
            dalt,
            demo: false,
            internet: false,
        };
        let (l, t, s) =
            describe(&CoreEvent::TrafficAlert(alert(Some(850.4), Some(-40.0)))).unwrap();
        assert_eq!((l, t), (Level::Warn, "mavcraft::adsb"));
        assert_eq!(s, "traffic 4CA2B1 SAS123 Warning, 850 m away, 40 m below");
        let (_, _, s) = describe(&CoreEvent::TrafficAlert(alert(None, None))).unwrap();
        assert_eq!(s, "traffic 4CA2B1 SAS123 Warning");
        assert!(!s.contains("Some") && !s.contains("None"));
    }

    #[test]
    fn frequent_events_are_skipped() {
        assert!(describe(&CoreEvent::ParamProgress {
            received: 1,
            total: 2
        })
        .is_none());
        assert!(describe(&CoreEvent::PairingChanged).is_none());
        // Reconnect attempts: only the first is a warning.
        let r = |attempt| CoreEvent::LinkReconnecting {
            url: "tcp:1.2.3.4:5760".into(),
            reason: "reset".into(),
            attempt,
        };
        assert_eq!(describe(&r(1)).unwrap().0, Level::Warn);
        assert_eq!(describe(&r(2)).unwrap().0, Level::Debug);
    }
}
