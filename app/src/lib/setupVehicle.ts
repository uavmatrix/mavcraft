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
import { core, onCoreEvent, type CoreEvent } from "./core";
import { errorText } from "./actions";
import { ask } from "./safety";
import { shownSysid, useFleet, vehicleName } from "./fleet";
import { useApp } from "./store";
import { MOT_IDLE, magNeedsAccept, useCal } from "./calibration";
import { PX4_CAL_IDLE, px4CalBusy, usePx4Cal } from "./px4";
import { useEffect } from "react";

const t = (k: string, o?: Record<string, unknown>) => i18n.t(k, { ...o });

/** What can hold the drone: a key under `setupVehicle.what`. */
export type HoldKind = "winch" | "accel" | "level" | "simple" | "gyro" | "baro" | "compass" | "compassMot" | "motorTest" | "esc" | "radio" | "px4Cal" | "actuators" | "surfaces" | "dfu";

export { shownSysid };

/** More than one drone connected: the selector shows, and calibrations ask first. */
export function manyVehicles(): boolean {
  return useFleet.getState().vehicles.length >= 2;
}

/** How often a hold is renewed; the core lets it go 6 s after the last renewal. */
const RENEW_MS = 2000;

/**
 * This window's name for its holds. Each window, and each thing in it that
 * holds the drone, keeps its own lease in the core (`<window>:<kind>`), so one
 * window letting go never releases what another still runs.
 */
const WINDOW = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
const owner = (kind: HoldKind) => `${WINDOW}:${kind}`;

interface HoldState {
  /** The drone held, and what holds it (in this window). */
  held: { sysid: number; kinds: HoldKind[] } | null;
  /** The held drone dropped off mid-way: shown on the bar until dismissed. */
  lost: { sysid: number; name: string; kind: HoldKind } | null;
  set: (p: Partial<HoldState>) => void;
}

export const useHold = create<HoldState>((set) => ({ held: null, lost: null, set: (p) => set(p) }));

let timer: ReturnType<typeof setInterval> | null = null;
/** Burst holds: when each lets go after its last use. */
const idle: Partial<Record<HoldKind, ReturnType<typeof setTimeout>>> = {};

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
  startLossWatch();
  try {
    await core.lockActive(sysid, kind, owner(kind));
  } catch (e) {
    useApp.getState().toast("error", errorText(e));
    return false;
  }
  const now = useHold.getState().held;
  const kinds = now ? (now.kinds.includes(kind) ? now.kinds : [...now.kinds, kind]) : [kind];
  useHold.getState().set({ held: { sysid, kinds }, lost: null });
  if (!timer) timer = setInterval(() => void renew(), RENEW_MS);
  return true;
}

/** Let the drone go for `kind`. Its lease ends in the core; others held stay. */
export function releaseVehicle(kind: HoldKind) {
  const h = useHold.getState().held;
  if (!h || !h.kinds.includes(kind)) return;
  const kinds = h.kinds.filter((k) => k !== kind);
  useHold.getState().set({ held: kinds.length > 0 ? { ...h, kinds } : null });
  if (kinds.length === 0) stopTimer();
  void core.unlockActive(h.sysid, owner(kind)).catch(() => {});
}

/**
 * Stop what runs on the held drone (motors, outputs), then let it go: the
 * stop goes out while the drone is still held, so it can't reach another one.
 */
export function stopThenRelease(kind: HoldKind, stop: () => Promise<unknown>) {
  const h = useHold.getState().held;
  if (!h || !h.kinds.includes(kind)) return;
  clearTimeout(idle[kind]);
  void stop()
    .catch(() => {})
    .finally(() => releaseVehicle(kind));
}

async function renew() {
  const h = useHold.getState().held;
  if (!h) return stopTimer();
  for (const kind of h.kinds) {
    try {
      await core.lockActive(h.sysid, kind, owner(kind));
    } catch {
      // The drone dropped off (or stopped answering): whatever ran on it is over.
      if (useHold.getState().held?.sysid === h.sysid) vehicleLost(h.sysid, kind);
      return;
    }
  }
}

/** The held drone is gone: stop what ran on it here, and say so. */
export function vehicleLost(sysid: number, kind: HoldKind) {
  stopTimer();
  const h = useHold.getState().held;
  const name = vehicleName(sysid);
  useHold.getState().set({ held: null, lost: { sysid, name, kind } });
  for (const k of h?.sysid === sysid ? h.kinds : [kind]) void core.unlockActive(sysid, owner(k)).catch(() => {});
  // Nothing more is sent for it: the calibration screens go back to the start.
  const c = useCal.getState();
  c.set({
    accel: c.accel.status === "running" || c.accel.status === "starting" ? { status: "idle", pos: 0, confirmed: 0 } : c.accel,
    mag: c.mag.running || magNeedsAccept(c.mag) ? { ...c.mag, running: false, progress: {}, reports: {} } : c.mag,
    mot: c.mot.running ? MOT_IDLE : c.mot,
  });
  if (px4CalBusy(usePx4Cal.getState().cal)) usePx4Cal.getState().set({ ...PX4_CAL_IDLE });
  useApp.getState().toast("error", t("setupVehicle.lost", { name, what: t(`setupVehicle.what.${kind}`) }));
}

/** What a vehicle forgets when it restarts. An ESC calibration restarts it on purpose. */
const FORGOTTEN_AT_BOOT: HoldKind[] = ["accel", "compass", "compassMot", "px4Cal"];

/**
 * The core says a drone or link went away. The calibration screens reset on
 * the same events, which would look like a normal end and let go quietly
 * (auto-releases below wait a tick for this): record the loss first.
 */
export function onLossEvent(e: CoreEvent) {
  const h = useHold.getState().held;
  if (!h) return;
  if (e.type === "vehicleLost" && e.sysid === h.sysid) return vehicleLost(h.sysid, h.kinds[0]);
  // Back so fast that it never counted as lost, but it forgot the calibration.
  if (e.type === "vehicleRestarted" && e.sysid === h.sysid) {
    const cal = h.kinds.find((k) => FORGOTTEN_AT_BOOT.includes(k));
    if (cal) return vehicleLost(h.sysid, cal);
  }
  if (e.type === "linkClosed") {
    const vs = useFleet.getState().vehicles;
    const v = vs.find((x) => x.sysid === h.sysid);
    // The held drone's link, or the only link there is.
    if ((v && v.link === e.url) || vs.length <= 1) vehicleLost(h.sysid, h.kinds[0]);
  }
}

let watching = false;
function startLossWatch() {
  if (watching) return;
  watching = true;
  void onCoreEvent(onLossEvent).catch(() => {
    watching = false;
  });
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
// A tick later, so a lost drone (same events reset these) is recorded as lost first.
function releaseSoon(kind: HoldKind) {
  setTimeout(() => releaseVehicle(kind), 0);
}
useCal.subscribe((c, was) => {
  const accelOn = (a: typeof c.accel) => a.status === "starting" || a.status === "running" || a.status === "cancelling";
  if (accelOn(was.accel) && !accelOn(c.accel)) releaseSoon("accel");
  // Compass results waiting for Accept still belong to this drone: held until saved or dropped.
  const magOn = (m: typeof c.mag) => m.running || magNeedsAccept(m);
  if (magOn(was.mag) && !magOn(c.mag)) releaseSoon("compass");
  if (was.mot.running && !c.mot.running) releaseSoon("compassMot");
});
usePx4Cal.subscribe((c, was) => {
  if (px4CalBusy(was.cal) && !px4CalBusy(c.cal)) releaseSoon("px4Cal");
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
  for (const k of Object.keys(idle) as HoldKind[]) clearTimeout(idle[k]);
  useHold.setState({ held: null, lost: null });
}
