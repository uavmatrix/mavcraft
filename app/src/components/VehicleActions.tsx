// Arm/disarm, takeoff, return, land, mission start and flight modes.
import { changeMode, missionOrArm, takeoffOrArm } from "../lib/armFirst";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { core } from "../lib/core";
import { run } from "../lib/actions";
import { CONFIRM_WINDOW_MS, confirmPress } from "../lib/confirmTwice";
import { useApp } from "../lib/store";
import { setTakeoffHeight, useTakeoffHeight } from "../lib/takeoffHeight";
import { fmtAlt, fromDisplay, toDisplay, unitOf, useUnits } from "../lib/units";
import { Row } from "./ParamControls";
import { NumField } from "./settings/NumField";
import { Fold } from "./Fold";
import { SlideToConfirm } from "./SlideToConfirm";
import { CORE_SETUP_PAGES, openSetup } from "../views/SetupView";
import { shortcutPages } from "../lib/setupAvailability";
import { shouldArmNow, usePreflight } from "../lib/preflight";
import { ArmPrompt } from "./PreflightDrawer";
import { SpeedControl } from "./SpeedControl";
import { abortLanding, canAbortLanding } from "../lib/abortLanding";
import { modeLabelOf } from "../lib/modeLabel";
import { flightButtons } from "../lib/vehicleButtons";
import { armsAndTakesOffInOneStep, interlock } from "../lib/heli";

/**
 * A button that needs a second press within 3 s, for actions that move the
 * vehicle. A double click or double tap is one press: the second one counts
 * only once the new label could be read (lib/confirmTwice.ts).
 */
export function ConfirmButton({ className = "", onConfirm, children, confirmText, disabled }: { className?: string; onConfirm: () => void; children: React.ReactNode; confirmText: string; disabled?: boolean }) {
  // When it started asking for the second press; null while it shows its own label.
  const [askedAt, setAskedAt] = useState<number | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const asking = askedAt !== null;
  return (
    <button
      disabled={disabled}
      className={`${className} ${asking ? "ring-2 ring-warn" : ""}`}
      onClick={() => {
        const now = performance.now();
        const press = confirmPress(askedAt, now);
        if (press === "ignore") return;
        clearTimeout(timer.current);
        if (press === "confirm") {
          setAskedAt(null);
          onConfirm();
        } else {
          setAskedAt(now);
          timer.current = setTimeout(() => setAskedAt(null), CONFIRM_WINDOW_MS);
        }
      }}
    >
      {asking ? confirmText : children}
    </button>
  );
}

export function VehicleActions({ compact = false }: { compact?: boolean }) {
  const { t } = useTranslation();
  const s = useApp();
  const modes = useApp((s) => s.modes);
  const tel = s.t;
  // Kept in one place, not a copy: Map › Planning and the arm prompt change it too. A plane has its own.
  const alt = useTakeoffHeight();
  // In the user's altitude unit, like Map › Planning's takeoff height (the same setting, kept in metres).
  const u = useUnits();
  const [arming, setArming] = useState(false);
  const disabled = !s.vehicleSeen;
  // What each button means on this vehicle, from the core. A button that
  // doesn't apply (takeoff on a rover, anything on an unknown type) is off.
  const cmds = s.profile?.commands;
  const off = (has: unknown) => disabled || !cmds?.supported || !has;
  // No takeoff on a rover, boat or sub; Land and Return named by what they do there (Hold, Surface).
  const fb = flightButtons(s.profile);
  const modeName = (m: string) => modeLabelOf(m);
  // Mission takes the full row when the buttons would otherwise leave a gap (a rover: mission, Return, Hold).
  const missionCls = !fb.takeoff && fb.land ? "btn col-span-2" : "btn";
  // A traditional helicopter arms with the RC motor interlock off and runs the rotor up on that switch:
  // no one-click "arm and take off" (or start the mission) there, a note says how instead.
  const runup = !armsAndTakesOffInOneStep(tel?.firmware, tel?.mav_type, s.params);
  // Where the heli's RC motor interlock switch is (null when it can't be told).
  const lock = interlock(tel?.firmware, tel?.mav_type, s.params, tel?.rc);
  // Armed with the interlock off, the rotor isn't turning: ArduCopter refuses takeoff and a mission won't lift off.
  // Read from the RC switch only: a GCS aux command (function 32) can turn the interlock on with
  // the switch still low, so this warns but never blocks Takeoff or Start mission.
  const lockOff = runup && !!tel?.armed && lock !== null && !lock.on;
  const confirm = t("actions.confirm");
  const armed = tel?.armed ?? false;
  const armPrompt = usePreflight((p) => p.armPrompt) && !armed;
  const doArm = (arm: boolean) => {
    setArming(true);
    void run(core.arm(arm), arm ? "actions.armed" : "actions.disarmed").finally(() => setArming(false));
  };
  return (
    <div className={compact ? "" : "pb-3"} data-action>
      <Fold id="actions" defaultOpen bare={compact} title={t("actions.title")} summary={t(armed ? "fold.armed" : "fold.disarmed")}>
      <div className="grid grid-cols-2 gap-1.5 px-3">
        <div className="col-span-2">
          <SlideToConfirm
            key={armed ? "disarm" : "arm"}
            label={armed ? t("actions.slideDisarm") : t("actions.slideArm")}
            releaseLabel={armed ? t("actions.releaseDisarm") : t("actions.releaseArm")}
            tone={armed ? "danger" : "primary"}
            disabled={disabled}
            busy={arming}
            onConfirm={() => {
              // Open preflight items ask first (when that warning is on); arming stays one click away.
              if (armed || shouldArmNow()) doArm(!armed);
            }}
          />
          {armPrompt && <ArmPrompt onArm={() => doArm(true)} />}
        </div>
        {/* Disarmed: the button opens "Needs arming first" (arm and take off in one slide), never a takeoff that does nothing. */}
        {fb.takeoff &&
          (armed ? (
            <span className="contents" title={lockOff ? t("armFirst.heli.interlockOffTip") : undefined}>
              <ConfirmButton disabled={off(cmds?.takeoff || s.profile?.kind.vtol === "unknown")} className="btn w-full" confirmText={confirm} onConfirm={() => run(core.takeoff(alt), "actions.takingOff", { alt: fmtAlt(alt, u) })}>
                {t("actions.takeoff", { alt: fmtAlt(alt, u) })}
              </ConfirmButton>
            </span>
          ) : (
            <button className="btn" disabled={runup || off(cmds?.takeoff || s.profile?.kind.vtol === "unknown")} title={t(runup ? "armFirst.heli.body" : "armFirst.buttonTip")} onClick={() => void takeoffOrArm()} data-arm-takeoff>
              {t("armFirst.button.takeoff", { alt: fmtAlt(alt, u) })}
            </button>
          ))}
        {armed ? (
          <ConfirmButton disabled={off(cmds?.mission)} className={missionCls} confirmText={confirm} onConfirm={() => run(core.startMission(), "actions.missionStarted")}>
            {t("actions.startMission")}
          </ConfirmButton>
        ) : (
          <button className={missionCls} disabled={runup || off(cmds?.mission)} title={t(runup ? "armFirst.heli.body" : "armFirst.buttonTip")} onClick={() => void missionOrArm()} data-arm-mission>
            {t("armFirst.button.mission")}
          </button>
        )}
        <button className="btn" disabled={off(cmds?.rtl)} onClick={() => run(core.rtl())}>
          {fb.rtlMode ? modeName(fb.rtlMode) : t("actions.rtl")}
        </button>
        {/* A plane whose parameters haven't loaded: the core asks it whether it is a QuadPlane. */}
        {fb.land && (
          <button className="btn" disabled={off(cmds?.land || s.profile?.kind.vtol === "unknown")} onClick={() => run(core.land())}>
            {fb.landMode ? modeName(fb.landMode) : t("actions.land")}
          </button>
        )}
        {runup && (
          <div className="col-span-2 text-[11px] leading-snug" data-heli-runup>
            <div className="font-semibold text-warn">{t("armFirst.heli.title")}</div>
            <div className="text-dim">{t("armFirst.heli.body")}</div>
            {lock && (
              <div className="mt-1 flex items-center gap-1.5" data-heli-interlock={lock.on ? "on" : "off"}>
                <span className="text-dim">{t("armFirst.heli.interlock", { ch: lock.ch })}</span>
                <span className={`font-semibold ${lock.on ? "text-ok" : "text-warn"}`}>{t(lock.on ? "armFirst.heli.interlockOn" : "armFirst.heli.interlockOff")}</span>
              </div>
            )}
            {lockOff && <div className="mt-0.5 text-warn">{t("armFirst.heli.interlockOffTip")}</div>}
          </div>
        )}
        {canAbortLanding(cmds, tel) && (
          <button className="btn col-span-2 border-warn/60 text-warn bg-warn/10" title={t("actions.abortLandingTip")} onClick={() => void abortLanding()}>
            {t("actions.abortLanding")}
          </button>
        )}
        {armed && (
          <ConfirmButton className="btn btn-danger" confirmText={t("actions.forceConfirm")} onConfirm={() => run(core.arm(false, true), "actions.disarmed")}>
            {t("actions.forceDisarm")}
          </ConfirmButton>
        )}
      </div>
      {!compact && fb.takeoff && (
        <Row label={t("actions.takeoffAlt")}>
          {/* Commits on Enter or blur; an emptied box keeps the height (it used to save 0 m). */}
          <NumField value={toDisplay("alt", alt, u)} digits={1} min={+toDisplay("alt", 1, u).toFixed(1)} unit={unitOf("alt", u)} onCommit={(v) => setTakeoffHeight(fromDisplay("alt", v, u))} />
        </Row>
      )}
      {!compact && cmds?.speed && (
        <div className="px-3 pt-1.5 pb-1">
          <SpeedControl />
        </div>
      )}
      </Fold>
      {/* Flight modes are a flight control, not a setting: open by default
          like Actions, so changing mode never needs an extra tap to unfold. */}
      <Fold id="modes" defaultOpen title={t("actions.modes")} summary={tel?.mode ? modeLabelOf(tel.mode) : undefined}>
      {modes.length === 0 && <p className="px-3 text-xs text-dim">{t(s.vehicleSeen && s.profile && !cmds?.supported ? "actions.unsupported" : "actions.noModes")}</p>}
      {compact && modes.length > 0 && (
        <div className="px-3 pb-1.5">
          <select
            className="input w-full"
            disabled={disabled}
            value={tel?.mode ?? ""}
            onChange={(e) => {
              const mode = e.target.value;
              if (mode !== tel?.mode) void changeMode(mode);
            }}
          >
            {!modes.some((m) => m.name === tel?.mode) && <option value={tel?.mode ?? ""}>{tel?.mode ?? "—"}</option>}
            {modes.map((m) => (
              <option key={m.name} value={m.name}>
                {modeLabelOf(m.name)}
              </option>
            ))}
          </select>
        </div>
      )}
      <div className="grid grid-cols-3 gap-1 px-3">
        {(compact ? modes.filter((m) => QUICK_MODES.includes(m.name)) : modes).map((m) => (
          <button
            key={m.name}
            disabled={disabled}
            onClick={() => tel?.mode !== m.name && void changeMode(m.name)}
            className={`min-h-6 px-0.5 leading-tight rounded-[5px] text-[11px] font-medium border ${tel?.mode === m.name ? "bg-primary text-primary-fg border-primary" : "border-line bg-raised hover:brightness-110"}`}
          >
            {modeLabelOf(m.name)}
          </button>
        ))}
      </div>
      </Fold>
      {!compact && (
        <>
          <Fold id="health" title={t("health.title")}>
            <Health />
          </Fold>
          <Fold id="setup" title={t("setup.drawerTitle")}>
          <div className="grid grid-cols-3 gap-1 px-3">
            {shortcutPages(
              CORE_SETUP_PAGES.filter((p) => p !== "failsafe"),
              { fw: s.t?.firmware, cls: s.t?.class, params: s.params, wifiBridge: !!s.t?.wifi_bridge },
            ).map((p) => (
              <button key={p} className="btn h-auto min-h-6 min-w-0 py-0.5 leading-tight text-[11px] px-0.5 hyphens-auto [overflow-wrap:anywhere]" onClick={() => openSetup(p)}>
                {t(`setup.pages.${p}`)}
              </button>
            ))}
          </div>
          <div className="px-3 pt-3">
            <ConfirmButton className="btn w-full" confirmText={confirm} onConfirm={() => run(core.reboot(), "actions.rebooting")}>
              {t("actions.reboot")}
            </ConfirmButton>
          </div>
          </Fold>
        </>
      )}
    </div>
  );
}

/** Modes shown as one-click buttons on the Fly screen; the rest are in the dropdown. */
const QUICK_MODES = ["STABILIZE", "ALT_HOLD", "LOITER", "POSHOLD", "GUIDED", "AUTO", "RTL", "LAND", "BRAKE", "MANUAL", "FBWA", "CRUISE", "HOLD", "POSCTL", "ALTCTL", "MISSION"];

const SENSOR_BITS: [number, string][] = [
  [0x01, "gyro"],
  [0x02, "accel"],
  [0x04, "mag"],
  [0x08, "baro"],
  [0x20, "gps"],
  [0x2000, "motors"],
  [0x10000, "rc"],
  [0x200000, "ahrs"],
  [0x2000000, "battery"],
];

function Health() {
  const { t } = useTranslation();
  const tel = useApp((s) => s.t);
  if (!tel) return <p className="px-3 text-xs text-dim">{t("hud.noVehicle")}</p>;
  const vibe = Math.max(tel.vibe_x, tel.vibe_y, tel.vibe_z);
  const ekf = Math.max(tel.ekf_vel_var, tel.ekf_pos_var, tel.ekf_hgt_var, tel.ekf_compass_var);
  return (
    <div className="px-3">
      <div className="grid grid-cols-3 gap-1">
        {SENSOR_BITS.filter(([b]) => tel.sensors_present & b).map(([b, k]) => {
          const enabled = (tel.sensors_enabled & b) !== 0;
          const healthy = (tel.sensors_health & b) !== 0;
          const tone = !enabled ? "text-dim" : healthy ? "text-ok" : "text-bad";
          return (
            <span key={k} className={`text-[11px] px-1.5 py-0.5 rounded-sm bg-raised ${tone}`}>
              {healthy || !enabled ? "✓" : "!"} {t(`health.sensor.${k}`)}
            </span>
          );
        })}
      </div>
      <div className="grid grid-cols-2 gap-x-3 text-xs mt-2 num">
        <span className="text-dim">{t("health.ekf")}</span>
        {tel.has_ekf === false ? <span className="text-dim">—</span> : <span className={ekf < 0.5 ? "text-ok" : ekf < 0.8 ? "text-warn" : "text-bad"}>{ekf.toFixed(2)}</span>}
        <span className="text-dim">{t("health.vibe")}</span>
        <span className={vibe < 30 ? "text-ok" : vibe < 60 ? "text-warn" : "text-bad"}>
          {tel.vibe_x.toFixed(1)} / {tel.vibe_y.toFixed(1)} / {tel.vibe_z.toFixed(1)}
        </span>
        <span className="text-dim">{t("health.cpu")}</span>
        <span>{tel.cpu_load.toFixed(0)}%</span>
        <span className="text-dim">{t("health.link")}</span>
        <span>
          {tel.link_msgs_per_s.toFixed(0)}/s · {t("health.loss", { pct: tel.link_loss_pct.toFixed(1) })}
        </span>
      </div>
    </div>
  );
}
