// "Propellers removed" (or a rover's wheels lifted): said once by the operator,
// it covers every page that spins motors, but only for the drone it was said
// of. Another drone, a new connection (another drone may be on it, with the
// same id) or arming for a flight asks again.
import { create } from "zustand";
import { onOtherLink, shownSysid, useFleet, useShownSysid } from "./fleet";
import { useHold } from "./setupVehicle";
import { useApp } from "./store";

/** Lifting a rover's wheels is its own confirmation: it says nothing about propellers. */
export type SafeKind = "props" | "wheels";

/** The drones it was said of. */
const useSaid = create<Record<SafeKind, number[]>>(() => ({ props: [], wheels: [] }));

const forget = (sysid?: number) =>
  useSaid.setState((s) => ({
    props: s.props.filter((n) => sysid !== undefined && n !== sysid),
    wheels: s.wheels.filter((n) => sysid !== undefined && n !== sysid),
  }));

/** A heartbeat a second: how long a drone can still say armed after a test. */
const LAG_MS = 3000;
/** ArduPilot says armed during a motor test too: when each drone's last one ends. */
const testUntil = new Map<number, number>();

/** Motors turn for a test on the drone shown for `ms` (0: stopped now). */
export function noteMotorTest(ms: number, sysid = shownSysid()) {
  if (sysid !== null) testUntil.set(sysid, Date.now() + ms + LAG_MS);
}

/** The one calibration that arms the drone. A motor test's own hold lasts longer than the test. */
const calibrating = (sysid: number, held = useHold.getState().held) => held?.sysid === sysid && held.kinds.includes("compassMot");
useHold.subscribe((s, p) => {
  const was = p.held?.sysid;
  if (was !== undefined && calibrating(was, p.held) && !calibrating(was, s.held)) noteMotorTest(0, was);
});

/** Armed, and not for a test: a flight. */
const flying = (v: { sysid: number; armed: boolean }) => v.armed && !calibrating(v.sysid) && Date.now() >= (testUntil.get(v.sysid) ?? 0);
const isSaid = (sysid: number) => Object.values(useSaid.getState()).some((ids) => ids.includes(sysid));

useApp.subscribe((s, p) => {
  if (s.connected !== p.connected) forget();
  // Drones on their own link stay when another drone's link, the first one, closes.
  else if (s.linkUrl !== p.linkUrl) for (const n of Object.values(useSaid.getState()).flat()) if (!onOtherLink(n, p.linkUrl)) forget(n);
  if (s.t && isSaid(s.t.sysid) && flying(s.t)) forget(s.t.sysid);
});
// The drones that aren't shown fly too, and one that left may come back as another.
useFleet.subscribe((s, p) => {
  if (s.vehicles === p.vehicles) return;
  for (const v of p.vehicles) {
    if (!isSaid(v.sysid)) continue;
    const now = s.vehicles.find((n) => n.sysid === v.sysid);
    if (!now || flying(now)) forget(v.sysid);
  }
});

const saidOf = (s: Record<SafeKind, number[]>, kind: SafeKind, sysid: number | null) => sysid !== null && s[kind].includes(sysid);

/** Whether the operator confirmed it for the drone shown. */
export const propsOff = (kind: SafeKind = "props") => saidOf(useSaid.getState(), kind, shownSysid());

/** `propsOff()` for components. */
export function usePropsOff(kind: SafeKind = "props"): boolean {
  const sysid = useShownSysid();
  return useSaid((s) => saidOf(s, kind, sysid));
}

export function sayPropsOff(kind: SafeKind, on: boolean) {
  const sysid = shownSysid();
  if (sysid === null) return;
  useSaid.setState((s) => ({ ...s, [kind]: [...s[kind].filter((n) => n !== sysid), ...(on ? [sysid] : [])] }));
}
