// A QuadPlane builds its VTOL motor layout once, at boot, from Q_FRAME_CLASS,
// Q_FRAME_TYPE and Q_TILT_TYPE. A new value written to any of them does
// nothing until the autopilot restarts: the old layout still drives the lift
// motors, and a motor test spins the old frame's motors. So once one of them
// differs from the value the vehicle booted with, the app offers a reboot and
// holds the motor test.
//
// "Booted with" is per vehicle: the values when its parameters were downloaded
// from it, or the value just before the first write seen. A reboot the app sends
// (from anywhere) makes the values now on the vehicle the booted ones.
import { create } from "zustand";

/** Parameters that ArduPlane reads only at boot to build the VTOL motors. */
export const FRAME_BOOT_PARAMS = ["Q_FRAME_CLASS", "Q_FRAME_TYPE", "Q_TILT_TYPE"] as const;

type Values = Record<string, number>;
type Params = Record<string, { value: number } | undefined>;

const isBootParam = (name: string) => (FRAME_BOOT_PARAMS as readonly string[]).includes(name);

/** The boot-only frame values present in `params`. */
export function bootValues(params: Params): Values {
  const out: Values = {};
  for (const n of FRAME_BOOT_PARAMS) {
    const v = params[n]?.value;
    if (v !== undefined) out[n] = v;
  }
  return out;
}

/** The boot-only frame parameters whose value now differs from the booted one, in list order. */
export function pendingFrameParams(booted: Values | undefined, params: Params): string[] {
  if (!booted) return [];
  return FRAME_BOOT_PARAMS.filter((n) => {
    const now = params[n]?.value;
    return now !== undefined && booted[n] !== undefined && now !== booted[n];
  });
}

export const useFrameBoot = create<{ booted: Record<number, Values> }>(() => ({ booted: {} }));

const setBooted = (sysid: number, values: Values) => useFrameBoot.setState((s) => ({ booted: { ...s.booted, [sysid]: values } }));

/**
 * The vehicle's parameters are in. `fresh`: downloaded from the vehicle (they
 * are what it runs with, unless written since boot by another app); otherwise
 * from the cache, which may already hold this session's writes: then keep what
 * is known and fill in only what isn't.
 */
export function noteParamsLoaded(sysid: number | null, params: Params, fresh: boolean) {
  if (sysid === null) return;
  const now = bootValues(params);
  const known = useFrameBoot.getState().booted[sysid];
  setBooted(sysid, fresh || !known ? now : { ...now, ...known });
}

/**
 * A parameter changed on the vehicle (written from any page, the wizard, the
 * assistant or a file). Returns true when this write is what makes a reboot
 * needed (so the caller can say so once).
 */
export function noteParamChanged(sysid: number | null, name: string, before: number | undefined, after: number): boolean {
  if (sysid === null || !isBootParam(name) || before === undefined) return false;
  const booted = useFrameBoot.getState().booted[sysid] ?? {};
  const was = booted[name] ?? before;
  if (booted[name] === undefined) setBooted(sysid, { ...booted, [name]: before });
  return before === was && after !== was;
}

/** The vehicle restarted (or accepted a reboot): what it holds now is what it runs. */
export function markBooted(sysid: number | null, params: Params) {
  if (sysid === null) return;
  setBooted(sysid, bootValues(params));
}

/** The vehicle a reboot goes to, and its parameters as they are now: once the reboot is accepted, they are what it runs. */
export function trackReboot(sent: Promise<unknown>, sysid: number | null, params: () => Params) {
  sent.then(
    () => markBooted(sysid, params()),
    () => {},
  );
}
