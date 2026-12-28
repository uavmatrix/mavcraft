// "Propellers removed" (or a rover's wheels lifted): said once by the operator,
// it covers every page that spins motors, but only for the drone it was said
// of. Another drone, a new connection (another drone may be on it, with the
// same id) or arming for a flight asks again.
import { create } from "zustand";
import { shownSysid, useShownSysid } from "./fleet";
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
let test: { sysid: number | null; until: number } = { sysid: null, until: 0 };

/** Motors turn for a test on the drone shown for `ms` (0: stopped now). */
export function noteMotorTest(ms: number) {
  test = { sysid: shownSysid(), until: Date.now() + ms + LAG_MS };
}

/** ArduPilot says armed during a motor test or a motor calibration too. The
 *  hold of a motor test lasts longer than the test, so its own time counts. */
const testArmed = (sysid: number) => {
  if (test.sysid === sysid && Date.now() < test.until) return true;
  const held = useHold.getState().held;
  return held?.sysid === sysid && held.kinds.some((k) => k !== "motorTest");
};

useApp.subscribe((s, p) => {
  if (s.connected !== p.connected || s.linkUrl !== p.linkUrl) forget();
  const sysid = s.t?.sysid;
  if (!sysid || !s.t?.armed || testArmed(sysid)) return;
  const said = useSaid.getState();
  if (said.props.includes(sysid) || said.wheels.includes(sysid)) forget(sysid);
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
