// Stopping a calibration. One place knows which calibration is running and how
// to stop it on the vehicle, so the Cancel buttons, the Esc key and leaving
// Setup all behave the same.
//
// How each one stops:
// - ArduPilot 6-position accelerometer: ArduPilot has no command to abort it.
//   It keeps asking for positions until it restarts, and stores nothing before
//   the sixth position, so stopping means a reboot. We ask first.
// - ArduPilot compass: MAV_CMD_DO_CANCEL_MAG_CAL. Nothing is stored.
// - PX4 (any sensor): PREFLIGHT_CALIBRATION with every parameter zero; PX4
//   answers "[cal] calibration cancelled" and keeps the old calibration.
// - ArduCopter compass-motor calibration: any COMMAND_ACK from the GCS ends it;
//   the vehicle stops its motors and keeps what it measured so far.
// Level, simple, gyro and baro on ArduPilot finish within seconds, inside the
// command itself, and can't be interrupted; they don't show a Cancel.
import { rebootSent } from "./rebootWatch";
import { useEffect } from "react";
import i18n from "../i18n";
import { core } from "./core";
import { run } from "./actions";
import { ask, useConfirm, type Ask } from "./safety";
import { useCal, type AccelStatus } from "./calibration";
import { px4CalBusy, usePx4Cal, type Px4CalState } from "./px4";
import { useApp, type View } from "./store";
import { useWizardUi } from "./setupWizard";

export type RunningCal = { kind: "apAccel" } | { kind: "apMag" } | { kind: "apCompassMot" } | { kind: "px4"; sensor: string } | null;

/** Which calibration is running on the active vehicle. Pure. */
export function runningCal(
  firmware: string | undefined,
  accel: AccelStatus,
  magRunning: boolean,
  px4: Px4CalState,
  motRunning = false,
): RunningCal {
  if (firmware === "px4") return px4CalBusy(px4) ? { kind: "px4", sensor: px4.sensor } : null;
  if (motRunning) return { kind: "apCompassMot" };
  if (accel === "running" || accel === "starting") return { kind: "apAccel" };
  if (magRunning) return { kind: "apMag" };
  return null;
}

/** What to ask before stopping `cal`, or null to stop it straight away. Pure.
 *  `leaving`: the operator is leaving Setup, not pressing Cancel. */
export function cancelQuestion(cal: RunningCal, leaving: boolean): Ask | null {
  if (!cal) return null;
  // A reboot is never a surprise: always asked.
  if (cal.kind === "apAccel") return { key: leaving ? "calLeaveReboot" : "calStopReboot", danger: false, no: "calKeep" };
  return leaving ? { key: "calLeave", danger: false, no: "calKeep" } : null;
}

/** The calibration running now, from the stores. */
export function currentCal(): RunningCal {
  return runningCal(useApp.getState().t?.firmware ?? undefined, useCal.getState().accel.status, useCal.getState().mag.running, usePx4Cal.getState().cal, useCal.getState().mot.running);
}

/**
 * Stop the running calibration on the vehicle and put the UI back. Asks first
 * where `cancelQuestion` says so. Resolves false when the operator chose to keep
 * calibrating; true when nothing runs any more (or nothing was running).
 */
export async function cancelCalibration(leaving = false): Promise<boolean> {
  const cal = currentCal();
  if (!cal) return true;
  const q = cancelQuestion(cal, leaving);
  if (q && !(await ask(q))) return false;
  // The calibration may have ended while the question was open.
  if (!currentCal()) return true;
  const cs = useCal.getState();
  switch (cal.kind) {
    case "apAccel": {
      cs.set({ accel: { ...cs.accel, status: "cancelling" } });
      // ArduPilot stops it by restarting, so this is a reboot like any other.
      const sent = core.accelCalCancel();
      rebootSent(sent);
      const ok = await run(sent.then(() => true), "setup.cal.stoppedReboot");
      const a = useCal.getState().accel;
      if (ok === undefined) {
        // The reboot was refused: the calibration still runs on the vehicle.
        if (a.status === "cancelling") useCal.getState().set({ accel: { ...a, status: a.pos ? "running" : "starting" } });
        return false;
      }
      useCal.getState().set({ accel: { status: "cancelled", pos: 0, confirmed: 0 } });
      return true;
    }
    case "apMag": {
      const ok = await run(core.magCalCancel(0).then(() => true), "setup.cal.stopped");
      // No answer: the vehicle may still calibrate, and with autosave store new
      // offsets. Stay on it so that Cancel can be pressed again. Leaving Setup
      // is not held up by a poor link.
      if (ok === undefined && !leaving) return false;
      useCal.getState().set({ mag: { ...useCal.getState().mag, running: false, progress: {}, reports: {} } });
      return true;
    }
    case "apCompassMot": {
      // Motors stop as soon as the vehicle hears us; the result follows as a status text.
      const ok = await run(core.compassMotStop().then(() => true));
      if (ok === undefined) return false;
      const m = useCal.getState().mot;
      if (m.running) useCal.getState().set({ mot: { ...m, running: false } });
      return true;
    }
    case "px4": {
      const ok = await run(core.px4CalCancel().then(() => true));
      // PX4 confirms with "[cal] calibration cancelled"; if that never comes
      // (no answer), don't leave the page looking busy.
      const c = usePx4Cal.getState();
      if (!px4CalBusy(c.cal)) return true;
      if (ok !== undefined) c.set({ ...c.cal, status: "cancelled", current: null });
      // Refused or unanswered: the calibration is stuck inside the vehicle
      // (PX4 then refuses a reboot too). Don't hold Setup hostage: say so and
      // let the operator power-cycle it.
      else c.set({ ...c.cal, status: "failed", current: null, holdStill: false, note: i18n.t("setup.px4.cal.stuck") });
      return true;
    }
  }
}

/** Switch view, asking first when that would leave Setup mid-calibration. `also` changes with it. */
export async function goView(view: View, also: { paramFilter?: string } = {}): Promise<boolean> {
  const s = useApp.getState();
  if (s.view === "setup" && view !== "setup" && currentCal()) {
    if (!(await cancelCalibration(true))) return false;
  }
  // The sidebar's Setup always opens the Setup home, never the wizard left open
  // from the top bar chip. The wizard is entered only through its own buttons.
  if (view === "setup") useWizardUi.setState({ on: false, review: false });
  useApp.getState().set({ view, ...also });
  return true;
}

/** The Parameters page, filtered on `filter`, asking first like goView. */
export const goParams = (filter: string): Promise<boolean> => goView("params", { paramFilter: filter });

/** Whether Enter or Space confirms the position the drone is in: only a fresh
 *  press that no button, field, dialog, drawer or the palette is there to take. */
export function confirmsPosition(e: Pick<KeyboardEvent, "key" | "repeat" | "defaultPrevented" | "target">): boolean {
  if ((e.key !== "Enter" && e.key !== " ") || e.repeat || e.defaultPrevented) return false;
  const s = useApp.getState();
  if (s.paletteOpen || s.shortcutsOpen || s.drawer || s.appDrawer || useConfirm.getState().pending) return false;
  return !(e.target as Partial<Element> | null)?.closest?.("button, a, input, select, textarea, [contenteditable]");
}

/** Esc stops the calibration while `active`, unless a drawer, the palette or a
 *  dialog has the key (they close first). */
export function useCalEscape(active: boolean) {
  useEffect(() => {
    if (!active) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      const s = useApp.getState();
      if (s.paletteOpen || s.drawer || s.appDrawer) return;
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
      e.preventDefault();
      void cancelCalibration();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [active]);
}
