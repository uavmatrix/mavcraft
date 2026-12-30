//! Vehicle setup and calibration: accelerometer (6-position, level, simple),
//! gyro and baro, onboard compass calibration, radio calibration, ESC
//! calibration and motor test.
//!
//! The flows follow the ArduPilot MAVLink protocols. PX4 gets its own
//! implementation later; the commands here check the firmware where it matters.

use std::collections::HashMap;
use std::thread;
use std::time::{Duration, Instant};

use mavlink::dialects::ardupilotmega::*;
use serde::{Deserialize, Serialize};

use crate::gcs::{wait_for, CoreEvent, Gcs, Sub};
use crate::statustext::Heard;
use crate::Error;

/// `AccelCalPos.pos` when the 6-position calibration succeeded.
pub const ACCEL_SUCCESS: u32 = 16_777_215;
/// `AccelCalPos.pos` when it failed.
pub const ACCEL_FAILED: u32 = 16_777_216;

/// PREFLIGHT_CALIBRATION value (param2 compass, param5 accel) that accepts
/// the stored calibration as valid (`*_FORCE_SAVE` in MAVLink).
const FORCE_SAVE: f32 = 76.0;
/// MAV_CMD_FLASH_BOOTLOADER only acts with this number in param5.
const BOOTLOADER_MAGIC: f32 = 290_876.0;

/// Which accelerometer calibration to run.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AccelCal {
    /// Full 6-position calibration, guided by `AccelCalPos` events.
    Full,
    /// Level only: trims the horizon with the vehicle sitting level.
    Level,
    /// One-position calibration (copters that are hard to turn over).
    Simple,
}

/// One compass's progress during onboard calibration.
#[derive(Debug, Clone, Serialize)]
pub struct MagProgress {
    pub compass_id: u8,
    /// 0..100
    pub pct: u8,
    /// MAG_CAL_STATUS: 1 waiting, 2 step one, 3 step two, 4 success, 5+ failed.
    pub status: u8,
    pub attempt: u8,
    /// The sphere coverage as 80 bits (10 bytes), one per sector.
    pub mask: [u8; 10],
    /// Direction the vehicle should be rotated toward next (body frame).
    pub direction: [f32; 3],
}

/// One compass's result after onboard calibration.
#[derive(Debug, Clone, Serialize)]
pub struct MagReport {
    pub compass_id: u8,
    pub status: u8,
    /// RMS residual in milligauss; lower is better.
    pub fitness: f32,
    pub offsets: [f32; 3],
    pub diag: [f32; 3],
    pub offdiag: [f32; 3],
    pub autosaved: bool,
}

/// Compass-motor calibration status (COMPASSMOT_STATUS), for the first compass.
#[derive(Debug, Clone, Serialize)]
pub struct CompassMotStatus {
    /// Pilot throttle, 0..100 %.
    pub throttle_pct: f32,
    /// Battery current, amps (0 without a current sensor).
    pub current: f32,
    /// Motor interference as a percentage of the Earth's field.
    pub interference_pct: f32,
    /// Compensation per amp (or per full throttle), milligauss.
    pub compensation: [f32; 3],
}

/// The result of a radio calibration for one channel.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq)]
pub struct RcChannelCal {
    /// 1-based channel number.
    pub ch: u8,
    pub min: u16,
    pub max: u16,
    pub trim: u16,
}

impl RcChannelCal {
    /// The parameters to write for this channel (ArduPilot `RCn_MIN/MAX/TRIM`).
    pub fn params(&self) -> [(String, f64); 3] {
        [
            (format!("RC{}_MIN", self.ch), self.min as f64),
            (format!("RC{}_MAX", self.ch), self.max as f64),
            (format!("RC{}_TRIM", self.ch), self.trim as f64),
        ]
    }

    /// Whether the captured range is plausible: a real stick travel of at
    /// least 200 µs, inside the 800..2200 µs band, with trim inside the range.
    pub fn is_valid(&self) -> bool {
        self.min >= 800
            && self.max <= 2200
            && self.max >= self.min + 200
            && (self.min..=self.max).contains(&self.trim)
    }
}

/// PX4's RC_CHAN_CNT after a radio calibration: the receiver's channel count
/// (RC_CHANNELS chancount), at least up to the highest calibrated channel, at
/// most PX4's 18.
pub fn px4_rc_chan_count(receiver: u8, channels: &[RcChannelCal]) -> u8 {
    let highest = channels.iter().map(|c| c.ch).max().unwrap_or(0);
    receiver.max(highest).min(18)
}

/// Number of motors for an ArduCopter FRAME_CLASS (for motor test buttons).
pub fn motor_count(frame_class: u8) -> u8 {
    match frame_class {
        1 => 4,     // quad
        2 => 6,     // hexa
        3 | 4 => 8, // octa, octaquad
        5 => 6,     // Y6
        7 => 3,     // tri
        8 => 1,     // single
        9 => 2,     // coax
        10 => 2,    // bicopter, tailsitter
        11 => 2,    // heli dual
        12 => 12,   // dodecahexa
        14 => 10,   // deca
        13 => 4,    // heli quad
        _ => 4,
    }
}

/// The vehicle's answer to a command sent once.
enum Answer {
    Accepted,
    Refused(Box<Refusal>),
}

/// A refused command, and what is needed to find out why.
struct Refusal {
    sub: Sub,
    heard: Heard,
    recent: Vec<String>,
    result: MavResult,
}

impl Gcs {
    /// Turn calibration messages into UI events. Called by the reader for
    /// every message from the target vehicle.
    pub(crate) fn calibration_event(&self, msg: &MavMessage) {
        let e = match msg {
            MavMessage::COMMAND_LONG(c) if c.command == MavCmd::MAV_CMD_ACCELCAL_VEHICLE_POS => {
                CoreEvent::AccelCalPos {
                    pos: c.param1 as u32,
                }
            }
            MavMessage::MAG_CAL_PROGRESS(p) => CoreEvent::MagCalProgress(MagProgress {
                compass_id: p.compass_id,
                pct: p.completion_pct,
                status: p.cal_status as u8,
                attempt: p.attempt,
                mask: p.completion_mask,
                direction: [p.direction_x, p.direction_y, p.direction_z],
            }),
            MavMessage::MAG_CAL_REPORT(r) => CoreEvent::MagCalReport(MagReport {
                compass_id: r.compass_id,
                status: r.cal_status as u8,
                fitness: r.fitness,
                offsets: [r.ofs_x, r.ofs_y, r.ofs_z],
                diag: [r.diag_x, r.diag_y, r.diag_z],
                offdiag: [r.offdiag_x, r.offdiag_y, r.offdiag_z],
                autosaved: r.autosaved != 0,
            }),
            MavMessage::COMPASSMOT_STATUS(m) => CoreEvent::CompassMot(CompassMotStatus {
                throttle_pct: m.throttle as f32 / 10.0,
                current: m.current,
                interference_pct: m.interference as f32,
                compensation: [m.CompensationX, m.CompensationY, m.CompensationZ],
            }),
            _ => return,
        };
        self.emit(e);
    }

    /// Send one COMMAND_LONG and wait up to `timeout` for its final ACK. Unlike
    /// `command_long` it never resends, because resending a calibration
    /// command restarts it.
    pub fn command_once(&self, cmd: MavCmd, p: [f32; 7], timeout: Duration) -> Result<(), Error> {
        let answer = self.command_answer(cmd, p, timeout, || {})?;
        self.explained(answer)
    }

    /// `command_once` for a stop: it doesn't wait for the reason of a refusal,
    /// which would hold up the next motor's stop.
    pub(crate) fn command_stop(
        &self,
        cmd: MavCmd,
        p: [f32; 7],
        timeout: Duration,
    ) -> Result<(), Error> {
        match self.command_answer(cmd, p, timeout, || {})? {
            Answer::Accepted => Ok(()),
            Answer::Refused(r) => Err(Error::Rejected(format!("{:?}", r.result))),
        }
    }

    /// Give the vehicle a moment to say why it refused.
    fn explained(&self, answer: Answer) -> Result<(), Error> {
        match answer {
            Answer::Accepted => Ok(()),
            Answer::Refused(mut r) => Err(self.refused(&r.sub, &mut r.heard, &r.recent, r.result)),
        }
    }

    /// Send a command once and wait for its answer, calling `sent` when it is
    /// out (or failed to go).
    fn command_answer(
        &self,
        cmd: MavCmd,
        p: [f32; 7],
        timeout: Duration,
        sent: impl FnOnce(),
    ) -> Result<Answer, Error> {
        let (sys, comp) = self.require_vehicle()?;
        if !crate::autopilot::safe_without_kind(cmd, p[0]) {
            self.require_kind()?;
        }
        let sub = self.subscribe();
        let recent = self.recent_texts(Duration::from_secs(60));
        let mut heard = Heard::default();
        self.send(&MavMessage::COMMAND_LONG(COMMAND_LONG_DATA {
            param1: p[0],
            param2: p[1],
            param3: p[2],
            param4: p[3],
            param5: p[4],
            param6: p[5],
            param7: p[6],
            command: cmd,
            target_system: sys,
            target_component: comp,
            confirmation: 0,
        }))?;
        sent();
        let ack = wait_for(&sub, timeout, |m| match m {
            MavMessage::COMMAND_ACK(a)
                if a.command == cmd && a.result != MavResult::MAV_RESULT_IN_PROGRESS =>
            {
                Some(a.result)
            }
            m => {
                heard.hear(m);
                None
            }
        });
        match ack {
            Some(MavResult::MAV_RESULT_ACCEPTED) => Ok(Answer::Accepted),
            Some(result) => Ok(Answer::Refused(Box::new(Refusal {
                sub,
                heard,
                recent,
                result,
            }))),
            None => Err(Error::Timeout("calibration")),
        }
    }

    /// Start an accelerometer calibration. For `Full`, the vehicle then asks for
    /// each position with `AccelCalPos` events; answer with `accel_cal_next`.
    pub fn accel_cal_start(&self, kind: AccelCal) -> Result<(), Error> {
        self.require_disarmed()?;
        let p5 = match kind {
            AccelCal::Full => 1.0,
            AccelCal::Level => 2.0,
            AccelCal::Simple => 4.0,
        };
        // Level and simple run to completion before the ACK (a few seconds).
        self.command_once(
            MavCmd::MAV_CMD_PREFLIGHT_CALIBRATION,
            [0.0, 0.0, 0.0, 0.0, p5, 0.0, 0.0],
            Duration::from_secs(if kind == AccelCal::Full { 3 } else { 12 }),
        )
    }

    /// Tell the vehicle it is now in position `pos` (1..6) of the 6-position
    /// calibration.
    pub fn accel_cal_next(&self, pos: u32) -> Result<(), Error> {
        let (sys, comp) = self.require_vehicle()?;
        // ArduPilot 4.x takes the position as a command; it doesn't ACK it,
        // it answers with the next position request.
        self.send(&MavMessage::COMMAND_LONG(COMMAND_LONG_DATA {
            param1: pos as f32,
            command: MavCmd::MAV_CMD_ACCELCAL_VEHICLE_POS,
            target_system: sys,
            target_component: comp,
            ..Default::default()
        }))
    }

    /// Stop a running 6-position accelerometer calibration, leaving nothing saved.
    ///
    /// PX4 stops it on request (PREFLIGHT_CALIBRATION with every parameter
    /// zero). ArduPilot has no command for it: an unfinished calibration keeps
    /// asking for positions until the autopilot restarts, and nothing is stored
    /// before the sixth position. So on ArduPilot this reboots the vehicle,
    /// which is only allowed while disarmed (it always is during calibration).
    pub fn accel_cal_cancel(&self) -> Result<(), Error> {
        if self.telemetry().firmware == Some(crate::autopilot::Firmware::Px4) {
            return self.px4_cal_cancel();
        }
        self.require_disarmed()?;
        self.reboot()
    }

    /// Gyro calibration: keep the vehicle still for a few seconds.
    pub fn gyro_cal(&self) -> Result<(), Error> {
        self.require_disarmed()?;
        self.command_once(
            MavCmd::MAV_CMD_PREFLIGHT_CALIBRATION,
            [1.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0],
            Duration::from_secs(15),
        )
    }

    /// Barometer (and airspeed) ground calibration.
    pub fn baro_cal(&self) -> Result<(), Error> {
        self.require_disarmed()?;
        self.command_once(
            MavCmd::MAV_CMD_PREFLIGHT_CALIBRATION,
            [0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0],
            Duration::from_secs(15),
        )
    }

    /// Mark the stored accelerometer and/or compass calibration as valid
    /// without calibrating again (ArduPilot). After a full parameter reset and
    /// a restore from a .param file the offsets are back, but ArduPilot still
    /// refuses to arm with "Accels/Compass not calibrated" until this is sent.
    pub fn force_cal_save(&self, accel: bool, compass: bool) -> Result<(), Error> {
        if !accel && !compass {
            return Ok(());
        }
        if self.firmware() != crate::autopilot::Firmware::ArduPilot {
            return Err(Error::NotForVehicle("forcing calibration".into()));
        }
        self.require_disarmed()?;
        let flag = |on: bool| if on { FORCE_SAVE } else { 0.0 };
        self.command_once(
            MavCmd::MAV_CMD_PREFLIGHT_CALIBRATION,
            [0.0, flag(compass), 0.0, 0.0, flag(accel), 0.0, 0.0],
            Duration::from_secs(5),
        )
    }

    /// Have ArduPilot write the bootloader bundled in its firmware to the
    /// board (an older bootloader can't take newer or larger firmware). It
    /// answers "accepted" when the bootloader was already current too. The
    /// write takes a few seconds; the vehicle must stay powered.
    pub fn flash_bootloader(&self) -> Result<(), Error> {
        if self.firmware() != crate::autopilot::Firmware::ArduPilot {
            return Err(Error::NotForVehicle("bootloader update".into()));
        }
        self.require_disarmed()?;
        self.command_once(
            MavCmd::MAV_CMD_FLASH_BOOTLOADER,
            [0.0, 0.0, 0.0, 0.0, BOOTLOADER_MAGIC, 0.0, 0.0],
            Duration::from_secs(30),
        )
    }

    /// Start onboard compass calibration for the compasses in `mask` (0 = all).
    /// Progress and results arrive as `MagCalProgress` / `MagCalReport` events.
    /// With `autosave` the vehicle stores good results itself.
    ///
    /// Sent once: a repeat could reach the vehicle after a cancel that was
    /// pressed meanwhile, and start it again.
    pub fn mag_cal_start(&self, mask: u8, autosave: bool) -> Result<(), Error> {
        self.require_disarmed()?;
        // Progress at 10 Hz and reports at 2 Hz while it runs.
        self.set_message_rate(191, 10.0)?;
        self.set_message_rate(192, 2.0)?;
        self.command_once(
            MavCmd::MAV_CMD_DO_START_MAG_CAL,
            [mask as f32, 1.0, autosave as u8 as f32, 0.0, 0.0, 0.0, 0.0],
            Duration::from_secs(3),
        )
    }

    /// Stop it, saving nothing. This and accept are sent again until the
    /// vehicle answers: one lost cancel leaves it calibrating.
    pub fn mag_cal_cancel(&self, mask: u8) -> Result<(), Error> {
        let r = self.command_long_inner(
            None,
            MavCmd::MAV_CMD_DO_CANCEL_MAG_CAL,
            [mask as f32, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0],
        );
        self.mag_rates_off();
        r
    }

    /// Store results that were not autosaved.
    pub fn mag_cal_accept(&self, mask: u8) -> Result<(), Error> {
        let r = self.command_long_inner(
            None,
            MavCmd::MAV_CMD_DO_ACCEPT_MAG_CAL,
            [mask as f32, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0],
        );
        self.mag_rates_off();
        r
    }

    /// Put the compass message rates back to the vehicle's defaults.
    pub fn mag_rates_off(&self) {
        let _ = self.set_message_rate(191, 0.0);
        let _ = self.set_message_rate(192, 0.0);
    }

    /// Large-vehicle compass calibration: the vehicle points at true heading
    /// `yaw_deg` and uses its GPS position for the expected field.
    pub fn mag_cal_fixed_yaw(&self, yaw_deg: f32) -> Result<(), Error> {
        self.require_disarmed()?;
        self.command_once(
            MavCmd::MAV_CMD_FIXED_MAG_CAL_YAW,
            [yaw_deg, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0],
            Duration::from_secs(5),
        )
    }

    /// Start compass-motor calibration (ArduCopter "compassmot").
    ///
    /// The vehicle arms its motors itself and passes the pilot's RC throttle
    /// straight through to them, without any stabilisation, while it measures
    /// how much the motor current bends the compass field. So this is only for
    /// a disarmed copter, on the ground, tied down, with the props on, and the
    /// UI asks before calling it. Progress arrives as `CompassMot` events.
    /// The vehicle refuses (with a status text) unless the throttle is at zero,
    /// the radio is calibrated and every compass is healthy.
    pub fn compassmot_start(&self) -> Result<(), Error> {
        self.require_disarmed()?;
        let kind = self.require_kind()?;
        if !crate::autopilot::compassmot_supported(kind) {
            return Err(Error::NotForVehicle("compass-motor calibration".into()));
        }
        // ArduCopter answers ACCEPTED as soon as it starts, then again when it
        // ends; refusals come back at once. Never resent: a second start is
        // refused while one runs.
        self.command_once(
            MavCmd::MAV_CMD_PREFLIGHT_CALIBRATION,
            [0.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0],
            Duration::from_secs(3),
        )
    }

    /// Finish compass-motor calibration. ArduCopter stops when the GCS sends
    /// it any COMMAND_ACK; it then stops the motors and stores the
    /// compensation if it measured any (status text "Calibration successful",
    /// otherwise "Failed"). Waits for its final ACK, sending again once.
    pub fn compassmot_stop(&self) -> Result<(), Error> {
        let (sys, comp) = self.require_vehicle()?;
        for _ in 0..2 {
            let sub = self.subscribe();
            self.send(&MavMessage::COMMAND_ACK(COMMAND_ACK_DATA {
                command: MavCmd::MAV_CMD_PREFLIGHT_CALIBRATION,
                result: MavResult::MAV_RESULT_ACCEPTED,
                target_system: sys,
                target_component: comp,
                ..Default::default()
            }))?;
            let done = wait_for(&sub, Duration::from_secs(2), |m| match m {
                MavMessage::COMMAND_ACK(a)
                    if a.command == MavCmd::MAV_CMD_PREFLIGHT_CALIBRATION =>
                {
                    Some(())
                }
                _ => None,
            });
            if done.is_some() {
                return Ok(());
            }
        }
        Err(Error::Timeout("compass-motor calibration stop"))
    }

    /// Spin motor `motor` (1-based, in test order A, B, C...) at `pct` percent
    /// throttle for `seconds`. With `count` > 1 the vehicle runs that many motors
    /// one after the other. Only when disarmed; the vehicle refuses otherwise.
    pub fn motor_test(&self, motor: u8, pct: f32, seconds: f32, count: u8) -> Result<(), Error> {
        self.require_disarmed()?;
        // The motor numbers are the multicopter layout's: on a rover motor 1
        // is the throttle and 2 the steering, and plain ArduPlane has no motor
        // test. Only copters and QuadPlanes (their lift motors) get this page.
        let kind = self.require_kind()?;
        if !crate::autopilot::multirotor_motor_test(kind) {
            return Err(Error::NotForVehicle("motor test".into()));
        }
        if !(0.0..=100.0).contains(&pct) || !(0.0..=30.0).contains(&seconds) {
            return Err(Error::Rejected("out of range".into()));
        }
        let p = [
            motor as f32,
            0.0, // MOTOR_TEST_THROTTLE_PERCENT
            pct,
            seconds,
            count as f32,
            0.0, // MOTOR_TEST_ORDER_DEFAULT
            0.0,
        ];
        let timeout = Duration::from_secs(3);
        if kind.class != crate::autopilot::VehicleClass::Plane {
            return self.command_once(MavCmd::MAV_CMD_DO_MOTOR_TEST, p, timeout);
        }
        let (sys, _) = self.require_vehicle()?;
        let mut runs = self.inner.vtol_motor_tests.lock().unwrap();
        let before = runs.get(sys);
        if before.is_some_and(|r| r.held) {
            // The stopped test still counts down with the outputs held off.
            return Err(Error::Rejected(format!(
                "{:?}",
                MavResult::MAV_RESULT_TEMPORARILY_REJECTED
            )));
        }
        // Noted before the vehicle answers, as Stop may be pressed first, and
        // held until it is sent, so that Stop's command can't overtake it.
        let mine = runs.start(sys, seconds, count, Instant::now());
        let answer =
            self.command_answer(MavCmd::MAV_CMD_DO_MOTOR_TEST, p, timeout, || drop(runs))?;
        // Refused: only an earlier test may still run.
        if matches!(answer, Answer::Refused(_)) {
            let mut runs = self.inner.vtol_motor_tests.lock().unwrap();
            if runs.get(sys) == Some(mine) {
                runs.set(sys, before);
            }
        }
        self.explained(answer)
    }

    /// Stop every motor test at once (zero throttle on each motor).
    pub fn motor_test_stop(&self, motors: u8) -> Result<(), Error> {
        if self.vehicle_kind().class == crate::autopilot::VehicleClass::Plane {
            return self.vtol_motor_test_stop();
        }
        let mut res = Ok(());
        for m in 1..=motors.max(1) {
            let r = self.command_stop(
                MavCmd::MAV_CMD_DO_MOTOR_TEST,
                [m as f32, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0],
                Duration::from_millis(800),
            );
            if res.is_ok() {
                res = r;
            }
        }
        res
    }

    /// Stop a QuadPlane's motor test. ArduPlane up to 4.6 refuses any motor
    /// test command while one runs ("Must be disarmed for motor test"), and
    /// neither disarming nor the motor emergency stop reaches the test's
    /// output. Its safety switch does: it is set to safe at once, and set back
    /// when the test has run out. If MavCraft can't do that (link lost, app
    /// closed), the vehicle stays safe and says so in its pre-arm checks.
    fn vtol_motor_test_stop(&self) -> Result<(), Error> {
        let (sys, _) = self.require_vehicle()?;
        // Read first: a start that waits for its answer can take ours for it.
        let runs = &self.inner.vtol_motor_tests;
        let run = runs
            .lock()
            .unwrap()
            .get(sys)
            .filter(|r| r.end > Instant::now());
        let zero = || {
            self.command_stop(
                MavCmd::MAV_CMD_DO_MOTOR_TEST,
                [1.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0],
                Duration::from_millis(800),
            )
        };
        // Twice while a test may run: the first answer can still be the start's.
        let zero = match (zero(), run) {
            (Ok(()), Some(_)) => zero(),
            (r, _) => r,
        };
        let Some(run) = run else { return zero };
        if zero.is_ok() {
            // A test started meanwhile, or one held off, stays noted.
            let mut runs = runs.lock().unwrap();
            if !run.held && runs.get(sys) == Some(run) {
                runs.set(sys, None);
            }
            return Ok(());
        }
        // Already safe: nothing turns, and the switch is not ours to set back.
        let t = self.telemetry();
        if !run.held && t.sensors_present & !t.sensors_enabled & SENSOR_MOTOR_OUTPUTS != 0 {
            return Ok(());
        }
        let target = self.fleet_target(sys)?;
        // Marked first: no test may start between the two.
        let set_back = runs.lock().unwrap().hold(sys, run.end);
        let res = self.set_outputs_off(&target, true);
        if let Some(end) = set_back {
            // Set back even without an answer: it may have been done.
            let me = self.clone();
            thread::spawn(move || {
                thread::sleep(end.saturating_duration_since(Instant::now()));
                // Over the link it was stopped on, so never to another vehicle
                // that has its id by now. Without that link it stays safe.
                for _ in 0..5 {
                    match me.set_outputs_off(&target, false) {
                        Ok(()) => break,
                        Err(e) => log::warn!("vehicle {sys}: safety switch not set back: {e}"),
                    }
                    thread::sleep(Duration::from_secs(1));
                }
                me.inner.vtol_motor_tests.lock().unwrap().set(sys, None);
            });
        }
        res
    }

    /// ArduPilot's safety switch: `off` stops every PWM output now.
    fn set_outputs_off(&self, v: &crate::fleet::Target, off: bool) -> Result<(), Error> {
        // SAFETY_SWITCH_STATE: 0 safe, 1 dangerous.
        let state = if off { 0.0 } else { 1.0 };
        let res = self.command_on(
            v,
            MavCmd::MAV_CMD_DO_SET_SAFETY_SWITCH_STATE,
            [state, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0],
        );
        if !matches!(res, Err(Error::Rejected(_))) {
            return res;
        }
        // Before 4.6 the command is unknown; SET_MODE with only the safety
        // flag does the same (custom mode 1 safe, 0 dangerous). SYS_STATUS
        // tells whether it was done.
        for _ in 0..3 {
            self.tx(
                &*v.conn()?,
                &MavMessage::SET_MODE(SET_MODE_DATA {
                    custom_mode: off as u32,
                    target_system: v.sys,
                    base_mode: MavModeFlag::MAV_MODE_FLAG_SAFETY_ARMED,
                }),
            )
            .map_err(crate::view_only::io_err)?;
            let until = Instant::now() + Duration::from_secs(1);
            while Instant::now() < until {
                let on = self
                    .fleet_tel(v.sys)
                    .is_some_and(|t| t.sensors_enabled & SENSOR_MOTOR_OUTPUTS != 0);
                if on != off {
                    return Ok(());
                }
                thread::sleep(Duration::from_millis(50));
            }
        }
        res
    }

    /// ArduRover's and a boat's motor test: drive `output` (1 throttle,
    /// 2 steering, 3 throttle left, 4 throttle right; see
    /// [`ugv_motor_test_params`]) at `pct` percent (-100..100, negative is
    /// backwards or steering left) for `seconds`. Only while disarmed: the
    /// rover arms itself for the test and disarms when it ends.
    pub fn ugv_motor_test(&self, output: u8, pct: f32, seconds: f32) -> Result<(), Error> {
        let mut run = self.inner.ugv_motor_test.lock().unwrap();
        self.require_disarmed()?;
        let kind = self.require_kind()?;
        if !crate::autopilot::ugv_motor_test(kind) {
            return Err(Error::NotForVehicle("motor test".into()));
        }
        let p = ugv_motor_test_params(output, pct, seconds)?;
        let (sys, _) = self.require_vehicle()?;
        let res = self.command_once(MavCmd::MAV_CMD_DO_MOTOR_TEST, p, Duration::from_secs(3));
        run.after_start(sys, seconds, Instant::now(), &res);
        res
    }

    /// End the rover or boat motor test started here, now: a zero throttle
    /// with no time left takes its place and the rover disarms. Sent only
    /// while a test this GCS started on the active vehicle may still run,
    /// whatever the last HEARTBEAT said (the vehicle arms for the test a
    /// moment after accepting it), and never to a rover armed otherwise.
    pub fn ugv_motor_test_stop(&self) -> Result<(), Error> {
        let mut run = self.inner.ugv_motor_test.lock().unwrap();
        let kind = self.require_kind()?;
        if !crate::autopilot::ugv_motor_test(kind) {
            return Err(Error::NotForVehicle("motor test".into()));
        }
        let (sys, _) = self.require_vehicle()?;
        if !run.running(sys, Instant::now()) {
            return Ok(());
        }
        let p = ugv_motor_test_params(1, 0.0, 0.0)?;
        let res = self.command_stop(
            MavCmd::MAV_CMD_DO_MOTOR_TEST,
            p,
            Duration::from_millis(1500),
        );
        if res.is_ok() {
            run.clear();
        }
        res
    }

    /// Ask for message `id` at `hz` (0 = the vehicle's default rate). Fire and forget.
    pub fn set_message_rate(&self, id: u32, hz: f32) -> Result<(), Error> {
        let (sys, comp) = self.require_vehicle()?;
        let interval = if hz <= 0.0 { 0.0 } else { 1_000_000.0 / hz };
        self.send(&MavMessage::COMMAND_LONG(COMMAND_LONG_DATA {
            param1: id as f32,
            param2: interval,
            command: MavCmd::MAV_CMD_SET_MESSAGE_INTERVAL,
            target_system: sys,
            target_component: comp,
            ..Default::default()
        }))
    }

    /// Write several parameters in order. Stops at the first failure and
    /// returns how many were written.
    pub fn set_params(&self, values: &[(String, f64)]) -> Result<usize, Error> {
        self.set_params_as(values, false)
    }

    fn set_params_as(&self, values: &[(String, f64)], calibration: bool) -> Result<usize, Error> {
        for (i, (name, v)) in values.iter().enumerate() {
            if let Err(e) = self.set_param_as(name, *v, calibration) {
                log::warn!("set_params stopped at {name} ({i} written): {e}");
                return Err(e);
            }
        }
        Ok(values.len())
    }

    /// Save a radio calibration. Rejects implausible ranges before writing
    /// anything, so a half-finished capture can't break the RC setup.
    pub fn rc_cal_save(&self, channels: &[RcChannelCal]) -> Result<usize, Error> {
        if let Some(bad) = channels.iter().find(|c| !c.is_valid()) {
            return Err(Error::Rejected(format!("channel {} range", bad.ch)));
        }
        let mut values: Vec<(String, f64)> = channels.iter().flat_map(|c| c.params()).collect();
        // PX4 takes RC input only once RC_CHAN_CNT (the channel count seen at
        // calibration) is non-zero; a fresh vehicle has 0.
        if self.firmware() == crate::autopilot::Firmware::Px4 && self.param("RC_CHAN_CNT").is_some()
        {
            let count = px4_rc_chan_count(self.telemetry().rc_count, channels);
            if count > 0 {
                values.push(("RC_CHAN_CNT".to_string(), count as f64));
            }
        }
        self.set_params_as(&values, true)?;
        Ok(channels.len())
    }

    /// Arm ArduCopter's ESC calibration for the next power-up (all ESCs at
    /// once). The vehicle must then be power-cycled with props off.
    pub fn esc_cal_arm(&self) -> Result<(), Error> {
        self.require_disarmed()?;
        self.set_param_as("ESC_CALIBRATION", 3.0, true).map(|_| ())
    }
}

/// The rover or boat motor test this GCS started: the vehicle it runs on
/// and when it ends by itself (the vehicle then disarms).
#[derive(Debug, Default, Clone, Copy, PartialEq)]
pub struct UgvTestRun(Option<(u8, Instant)>);

impl UgvTestRun {
    /// Some slack after the test's own end for the vehicle to finish it.
    const SLACK: Duration = Duration::from_secs(1);

    /// Record the outcome of starting a `seconds` long test on `sys`. An
    /// accepted start, or one whose ACK never came (it may be running),
    /// runs until its end; a refused one never started.
    pub fn after_start(&mut self, sys: u8, seconds: f32, now: Instant, res: &Result<(), Error>) {
        match res {
            Ok(()) | Err(Error::Timeout(_)) => {
                let secs = if seconds.is_finite() {
                    seconds.clamp(0.0, 30.0)
                } else {
                    0.0
                };
                self.0 = Some((sys, now + Duration::from_secs_f32(secs) + Self::SLACK));
            }
            Err(_) => self.0 = None,
        }
    }

    /// Whether a test started here may still run on `sys`. Forgets a test
    /// that has ended by itself.
    pub fn running(&mut self, sys: u8, now: Instant) -> bool {
        match self.0 {
            Some((_, end)) if now >= end => {
                self.0 = None;
                false
            }
            Some((s, _)) => s == sys,
            None => false,
        }
    }

    pub fn clear(&mut self) {
        self.0 = None;
    }
}

/// MAV_SYS_STATUS_SENSOR_MOTOR_OUTPUTS: enabled while ArduPilot's safety switch is off.
const SENSOR_MOTOR_OUTPUTS: u32 = 1 << 15;

/// How long a motor test of `count` motors runs, `seconds` each: ArduPilot
/// waits half a test between two motors.
pub fn motor_test_secs(seconds: f32, count: u8) -> f32 {
    let n = count.max(1) as f32;
    seconds * (1.5 * n - 0.5)
}

/// One QuadPlane motor test this GCS started: when it runs out, and whether
/// Stop holds the vehicle's outputs off until then.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct VtolTestRun {
    pub end: Instant,
    pub held: bool,
}

/// The QuadPlane motor tests this GCS started, by vehicle.
#[derive(Debug, Default)]
pub struct VtolTestRuns(HashMap<u8, VtolTestRun>);

impl VtolTestRuns {
    /// Some slack after the test's own end for the vehicle to finish it.
    const SLACK: Duration = Duration::from_secs(1);

    pub fn get(&self, sys: u8) -> Option<VtolTestRun> {
        self.0.get(&sys).copied()
    }

    pub fn set(&mut self, sys: u8, run: Option<VtolTestRun>) {
        match run {
            Some(r) => self.0.insert(sys, r),
            None => self.0.remove(&sys),
        };
    }

    pub fn start(&mut self, sys: u8, seconds: f32, count: u8, now: Instant) -> VtolTestRun {
        let secs = if seconds.is_finite() {
            seconds.clamp(0.0, 30.0)
        } else {
            0.0
        };
        let end = now + Duration::from_secs_f32(motor_test_secs(secs, count)) + Self::SLACK;
        // A test the vehicle refuses because another runs must not hide that one's end.
        let end = self.get(sys).map_or(end, |r| end.max(r.end));
        let run = VtolTestRun { end, held: false };
        self.set(sys, Some(run));
        run
    }

    /// Hold the outputs off until `end`, or until a test noted since has run
    /// out. When to let them go; None when they are held already.
    pub fn hold(&mut self, sys: u8, end: Instant) -> Option<Instant> {
        let now = self.get(sys);
        if now.is_some_and(|r| r.held) {
            return None;
        }
        let end = now.map_or(end, |r| end.max(r.end));
        self.set(sys, Some(VtolTestRun { end, held: true }));
        Some(end)
    }
}

/// MAV_CMD_DO_MOTOR_TEST for ArduRover and boats (Rover/motor_test.cpp,
/// AP_MotorsUGV::motor_test_order). `output`: 1 throttle (SERVOn_FUNCTION 70
/// Throttle or 33 Motor1), 2 steering (26 GroundSteering or 34 Motor2),
/// 3 throttle left (73 or 35 Motor3), 4 throttle right (74 or 36 Motor4).
/// 5 (mainsail) is refused by ArduRover 4.6 as an invalid motor. Throttle
/// type 0 is percent, -100..100 (the vehicle takes whole percent); the
/// vehicle caps the time at 30 s.
pub fn ugv_motor_test_params(output: u8, pct: f32, seconds: f32) -> Result<[f32; 7], Error> {
    if !(1..=4).contains(&output)
        || !(-100.0..=100.0).contains(&pct)
        || !(0.0..=30.0).contains(&seconds)
    {
        return Err(Error::Rejected("out of range".into()));
    }
    Ok([
        output as f32,
        0.0, // MOTOR_TEST_THROTTLE_PERCENT
        pct.round(),
        seconds,
        0.0,
        0.0,
        0.0,
    ])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn px4_channel_count() {
        let ch = |ch| RcChannelCal {
            ch,
            min: 1000,
            max: 2000,
            trim: 1500,
        };
        assert_eq!(px4_rc_chan_count(8, &[ch(1), ch(4)]), 8);
        // No RC_CHANNELS yet: the highest calibrated channel.
        assert_eq!(px4_rc_chan_count(0, &[ch(1), ch(6)]), 6);
        assert_eq!(px4_rc_chan_count(0, &[]), 0);
        assert_eq!(px4_rc_chan_count(24, &[ch(1)]), 18);
    }

    #[test]
    fn rc_validation() {
        let ok = RcChannelCal {
            ch: 1,
            min: 1000,
            max: 2000,
            trim: 1500,
        };
        assert!(ok.is_valid());
        assert!(!RcChannelCal { max: 1100, ..ok }.is_valid());
        assert!(!RcChannelCal { trim: 2100, ..ok }.is_valid());
        assert!(!RcChannelCal { min: 500, ..ok }.is_valid());
        assert_eq!(ok.params()[2], ("RC1_TRIM".to_string(), 1500.0));
    }

    #[test]
    fn motors_per_frame() {
        assert_eq!(motor_count(1), 4);
        assert_eq!(motor_count(2), 6);
        assert_eq!(motor_count(3), 8);
        assert_eq!(motor_count(7), 3);
        assert_eq!([8, 9, 10].map(motor_count), [1, 2, 2]);
    }

    #[test]
    fn ugv_motor_test_command() {
        // Throttle left at 20 % backwards for 2 s.
        assert_eq!(
            ugv_motor_test_params(3, -20.0, 2.0).unwrap(),
            [3.0, 0.0, -20.0, 2.0, 0.0, 0.0, 0.0]
        );
        // Whole percent, as the vehicle reads it.
        assert_eq!(ugv_motor_test_params(2, 12.6, 1.0).unwrap()[2], 13.0);
        assert!(ugv_motor_test_params(4, 100.0, 30.0).is_ok());
        assert!(ugv_motor_test_params(1, -100.0, 0.0).is_ok());
        // No output 0, and no mainsail (5): ArduRover 4.6 refuses it.
        for bad in [
            (0, 10.0, 1.0),
            (5, 10.0, 1.0),
            (1, 101.0, 1.0),
            (1, -101.0, 1.0),
            (1, 10.0, 31.0),
            (1, 10.0, -1.0),
            (1, f32::NAN, 1.0),
        ] {
            assert!(
                ugv_motor_test_params(bad.0, bad.1, bad.2).is_err(),
                "{bad:?}"
            );
        }
    }

    #[test]
    fn ugv_motor_test_stop_only_for_a_test_started_here() {
        let t0 = Instant::now();
        let mut run = UgvTestRun::default();
        // Nothing started here: a rover armed otherwise is left alone.
        assert!(!run.running(1, t0));
        // A refused start never ran.
        run.after_start(1, 2.0, t0, &Err(Error::Rejected("x".into())));
        assert!(!run.running(1, t0));
        // An accepted start runs on its vehicle until it ends by itself,
        // before any HEARTBEAT says armed.
        run.after_start(1, 2.0, t0, &Ok(()));
        assert!(run.running(1, t0));
        assert!(run.running(1, t0 + Duration::from_millis(2900)));
        // Not on another vehicle.
        assert!(!run.running(2, t0));
        // Ended by itself: forgotten, also for a later stop.
        assert!(!run.running(1, t0 + Duration::from_secs(4)));
        assert!(!run.running(1, t0));
        // A start whose ACK was lost may be running.
        run.after_start(3, 1.0, t0, &Err(Error::Timeout("calibration")));
        assert!(run.running(3, t0));
        // Stopped.
        run.clear();
        assert!(!run.running(3, t0));
    }

    #[test]
    fn motor_sequence_time_counts_the_pauses() {
        assert_eq!(motor_test_secs(2.0, 1), 2.0);
        // Four motors of 2 s with 1 s between them.
        assert_eq!(motor_test_secs(2.0, 4), 11.0);
        assert_eq!(motor_test_secs(2.0, 0), 2.0);
    }

    #[test]
    fn vtol_motor_test_is_held_until_its_end() {
        let t0 = Instant::now();
        let at = |s: u64| t0 + Duration::from_secs(s);
        let mut runs = VtolTestRuns::default();
        // 11 s and a second of slack.
        let run = runs.start(1, 2.0, 4, t0);
        assert_eq!(run.end, at(12));
        // Another vehicle's test is its own.
        runs.start(2, 2.0, 1, t0);
        assert_eq!(runs.get(1), Some(run));
        // A shorter test asked for meanwhile doesn't shorten it.
        assert_eq!(runs.start(1, 1.0, 1, t0).end, at(12));
        // Only the first Stop sets the switch back later.
        assert_eq!(runs.hold(1, at(12)), Some(at(12)));
        assert_eq!(runs.hold(1, at(12)), None);
        assert!(runs.get(1).unwrap().held && !runs.get(2).unwrap().held);
        // A longer test noted while Stop waited for its answer counts.
        runs.start(2, 5.0, 1, t0);
        assert_eq!(runs.hold(2, at(3)), Some(at(6)));
        // Noted anew when the start's answer was mistaken for a refusal.
        assert_eq!(runs.hold(3, at(4)), Some(at(4)));
        assert!(runs.get(3).unwrap().held);
        runs.set(1, None);
        assert_eq!(runs.get(1), None);
    }

    #[test]
    fn ugv_motor_test_only_on_rovers_and_boats() {
        use crate::autopilot::{ugv_motor_test, Firmware, Flavor, Kind, VehicleClass, Vtol};
        let k = |firmware, class| Kind {
            firmware,
            class,
            vtol: Vtol::No,
            flavor: Flavor::Stock,
            heli: false,
        };
        assert!(ugv_motor_test(k(Firmware::ArduPilot, VehicleClass::Rover)));
        assert!(ugv_motor_test(k(Firmware::ArduPilot, VehicleClass::Boat)));
        assert!(!ugv_motor_test(k(
            Firmware::ArduPilot,
            VehicleClass::Copter
        )));
        assert!(!ugv_motor_test(k(Firmware::ArduPilot, VehicleClass::Plane)));
        assert!(!ugv_motor_test(k(Firmware::Px4, VehicleClass::Rover)));
    }
}
