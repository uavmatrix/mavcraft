// Which drone Setup, Parameters and Tools act on, and keeping them on it.
//
// They act on the active vehicle. This module:
// * names it (`shownSysid`, the selector bar in components/SetupVehicleBar.tsx),
// * tells the core which drone each vehicle-changing command is for
//   (lib/boundCommands.ts): if another drone is active by the time it goes
//   out, the core refuses it and sends nothing,
// * asks before a calibration or motor test, naming the drone, when more than
//   one drone is connected (`confirmOnVehicle`),
// * holds the drone while a calibration or motor test runs (`holdVehicle`):
//   the core refuses to switch away until it ends, in every window. If the
//   drone drops off, the calibration stops here instead of carrying on with
//   another drone.
import { create } from "zustand";
import i18n from "../i18n";
import { core } from "./core";
import { errorText } from "./actions";
import { ask } from "./safety";
import { shownSysid, useFleet, vehicleName } from "./fleet";
import { useApp } from "./store";
import { MOT_IDLE, useCal } from "./calibration";
import { PX4_CAL_IDLE, px4CalBusy, usePx4Cal } from "./px4";
import { useEffect } from "react";

const t = (k: string, o?: Record<string, unknown>) => i18n.t(k, { ...o });

/** What can hold the drone: a key under `setupVehicle.what`. */
export type HoldKind = "accel" | "level" | "simple" | "gyro" | "baro" | "compass" | "compassMot" | "motorTest" | "esc" | "radio" | "px4Cal" | "actuators";

export { shownSysid };

/** More than one drone connected: the selector shows, and calibrations ask first. */
export function manyVehicles(): boolean {
  return useFleet.getState().vehicles.length >= 2;
}

/** How often a hold is renewed; the core lets it go 6 s after the last renewal. */
const RENEW_MS = 2000;

interface HoldState {
  /** The drone held, and what holds it (in this window). */
  held: { sysid: number; kinds: HoldKind[] } | null;
  /** The held drone dropped off mid-way: shown on the bar until dismissed. */
  lost: { sysid: number; name: string; kind: HoldKind } | null;
  set: (p: Partial<HoldState>) => void;
}

export const useHold = create<HoldState>((set) => ({ held: null, lost: null, set: (p) => set(p) }));

let timer: ReturnType<typeof setInterval> | null = null;

function stopTimer() {
  if (timer) clearInterval(timer);
  timer = null;
}

/**
 * Hold the shown drone for `kind`. False (and a message) when there is no
 * drone, or the core can't hold it (another window holds another drone).
 */
export async function holdVehicle(kind: HoldKind): Promise<boolean> {
  const sysid = shownSysid();
  if (sysid === null) return false;
  const h = useHold.getState().held;
  if (h && h.sysid !== sysid) return false;
  try {
    await core.lockActive(sysid, kind);
  } catch (e) {
    useApp.getState().toast("error", errorText(e));
    return false;
  }
  const kinds = h ? (h.kinds.includes(kind) ? h.kinds : [...h.kinds, kind]) : [kind];
  useHold.getState().set({ held: { sysid, kinds }, lost: null });
  if (!timer) timer = setInterval(() => void renew(), RENEW_MS);
  return true;
}

/** Let the drone go for `kind`; the last one out releases it in the core. */
export function releaseVehicle(kind: HoldKind) {
  const h = useHold.getState().held;
  if (!h || !h.kinds.includes(kind)) return;
  const kinds = h.kinds.filter((k) => k !== kind);
  if (kinds.length > 0) {
    useHold.getState().set({ held: { ...h, kinds } });
    return;
  }
  useHold.getState().set({ held: null });
  stopTimer();
  void core.unlockActive(h.sysid).catch(() => {});
}

async function renew() {
  const h = useHold.getState().held;
  if (!h) return stopTimer();
  try {
    await core.lockActive(h.sysid, h.kinds[0]);
  } catch {
    // The drone dropped off (or the link closed): whatever ran on it is over.
    vehicleLost(h.sysid, h.kinds[0]);
  }
}

/** The held drone is gone: stop what ran on it here, and say so. */
export function vehicleLost(sysid: number, kind: HoldKind) {
  stopTimer();
  const name = vehicleName(sysid);
  useHold.getState().set({ held: null, lost: { sysid, name, kind } });
  // Nothing more is sent for it: the calibration screens go back to the start.
  const c = useCal.getState();
  c.set({
    accel: c.accel.status === "running" || c.accel.status === "starting" ? { status: "idle", pos: 0, confirmed: 0 } : c.accel,
    mag: c.mag.running ? { ...c.mag, running: false } : c.mag,
    mot: c.mot.running ? MOT_IDLE : c.mot,
  });
  if (px4CalBusy(usePx4Cal.getState().cal)) usePx4Cal.getState().set({ ...PX4_CAL_IDLE });
  useApp.getState().toast("error", t("setupVehicle.lost", { name, what: t(`setupVehicle.what.${kind}`) }));
}

/**
 * Before a calibration or motor test: with more than one drone connected,
 * ask, naming the drone. Then hold it (unless `hold` is false: a one-shot
 * command that is bound to the drone anyway). False when cancelled or not held.
 */
export async function beginOnVehicle(kind: HoldKind, hold = true): Promise<boolean> {
  const sysid = shownSysid();
  if (sysid === null) return false;
  if (manyVehicles()) {
    const ok = await ask({
      key: "onVehicle",
      vars: { name: vehicleName(sysid), id: sysid, what: t(`setupVehicle.what.${kind}`) },
      danger: kind === "motorTest",
      vehicle: sysid,
    });
    if (!ok) return false;
    // It changed while the question was open: don't start on another drone.
    if (shownSysid() !== sysid) {
      useApp.getState().toast("error", t("setupVehicle.changed", { name: vehicleName(sysid) }));
      return false;
    }
  }
  return hold ? holdVehicle(kind) : true;
}

/** Keep holding while `on`; let go when it turns off or the page closes. */
export function useHeldWhile(kind: HoldKind, on: boolean) {
  useEffect(() => {
    if (!on) releaseVehicle(kind);
  }, [kind, on]);
  useEffect(() => () => releaseVehicle(kind), [kind]);
}

const idle: Partial<Record<HoldKind, ReturnType<typeof setTimeout>>> = {};

/**
 * Motor tests come in short bursts: ask once, hold the drone while the page is
 * in use, and let it go `ms` after the last burst (or when the page closes).
 */
export async function burstOnVehicle(kind: HoldKind, ms = 30000): Promise<boolean> {
  const h = useHold.getState().held;
  const ok = h?.kinds.includes(kind) && h.sysid === shownSysid() ? true : await beginOnVehicle(kind);
  if (!ok) return false;
  clearTimeout(idle[kind]);
  idle[kind] = setTimeout(() => releaseVehicle(kind), ms);
  return true;
}

// Calibrations end on the vehicle's word (done, failed, cancelled): let the drone go then.
useCal.subscribe((c, was) => {
  const accelOn = (a: typeof c.accel) => a.status === "starting" || a.status === "running" || a.status === "cancelling";
  if (accelOn(was.accel) && !accelOn(c.accel)) releaseVehicle("accel");
  if (was.mag.running && !c.mag.running) releaseVehicle("compass");
  if (was.mot.running && !c.mot.running) releaseVehicle("compassMot");
});
usePx4Cal.subscribe((c, was) => {
  if (px4CalBusy(was.cal) && !px4CalBusy(c.cal)) releaseVehicle("px4Cal");
});

/** The drone the selector would switch to, unless something holds this one. Text of the refusal, or null. */
export function switchBlocked(): string | null {
  const h = useHold.getState().held;
  if (!h) return null;
  return t("setupVehicle.lockedTip", { name: vehicleName(h.sysid), what: t(`setupVehicle.what.${h.kinds[0]}`) });
}

/** Forget holds (tests). */
export function resetHolds() {
  stopTimer();
  useHold.setState({ held: null, lost: null });
}
