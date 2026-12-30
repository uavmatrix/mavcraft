// A QuadPlane builds its VTOL motor layout once, at boot, from Q_FRAME_CLASS,
// Q_FRAME_TYPE and Q_TILT_TYPE. A new value written to any of them does
// nothing until the autopilot restarts: the old layout still drives the lift
// motors, and a motor test spins the old frame's motors. So once one of them
// differs from the value the vehicle booted with, the app offers a reboot and
// holds the motor test.
//
// "Booted with" is per vehicle: the values when its parameters were first read
// in this session, or the value just before the first write seen. Reading the
// parameters again doesn't prove a reboot, so it only fills in what isn't known.
// A reboot the app sends (from any page) and the vehicle accepts makes the
// values now on the vehicle the booted ones, and so does its boot clock showing
// a start nobody sent: the battery was swapped, or another drone with the same
// id (most have 1) was plugged in. The autopilot may change some of
// them itself while it boots (turning Q_ENABLE on moves SCHED_LOOP_RATE from
// 50 to 300 Hz), so the first parameter list read after that reboot is taken
// as booted too, except for values written in between. Kept in localStorage, so every
// window (a popped-out Motor test too) sees the same; the main window starts
// each session afresh.
//
// The harmonic notch's harmonics (INS_HNTCH_HMNCS, any ArduPilot vehicle) are
// boot-only too and are followed here the same way, for Setup › Notch.
import { create } from "zustand";

/** Parameters that ArduPlane reads only at boot to build the VTOL motors. */
export const FRAME_BOOT_PARAMS = ["Q_FRAME_CLASS", "Q_FRAME_TYPE", "Q_TILT_TYPE"] as const;
/** Other ArduPlane parameters marked @RebootRequired that the plane setup
 *  pages write: VTOL on, tilt rotor / tailsitter on, the lift motor protocol
 *  and the loop rate. Until the reboot the old values still run. */
export const VTOL_BOOT_PARAMS = ["Q_ENABLE", "Q_TILT_ENABLE", "Q_TAILSIT_ENABLE", "Q_M_PWM_TYPE", "SCHED_LOOP_RATE"] as const;
const ALL_BOOT_PARAMS: readonly string[] = [...FRAME_BOOT_PARAMS, ...VTOL_BOOT_PARAMS];
/** The harmonic notch's harmonics: ArduPilot sets its filters up at boot, so a
 *  new value is stored at once and used after a reboot. Followed the same way
 *  (any page, any window, restarts), but asked for on Setup › Notch only: not
 *  in the frame notice or its toast. */
export const NOTCH_HARMONICS = "INS_HNTCH_HMNCS";
/** The tuning pages' other boot-only values, for the reboot note in their review. */
const TUNE_BOOT_PARAMS = ["INS_HNTCH_ENABLE", "INS_HNTC2_ENABLE", "INS_HNTC2_HMNCS", "INS_LOG_BAT_MASK"] as const;
const FOLLOWED: readonly string[] = [...ALL_BOOT_PARAMS, NOTCH_HARMONICS, ...TUNE_BOOT_PARAMS];

type Values = Record<string, number>;
type Params = Record<string, { value: number } | undefined>;

const isBootParam = (name: string) => FOLLOWED.includes(name);
/** Only the frame itself changed (the motor test would spin the old frame's motors). */
export const onlyFrameParams = (names: string[]) => names.every((n) => (FRAME_BOOT_PARAMS as readonly string[]).includes(n));

/** The boot-only frame values present in `params`. */
export function bootValues(params: Params): Values {
  const out: Values = {};
  for (const n of FOLLOWED) {
    const v = params[n]?.value;
    if (v !== undefined) out[n] = v;
  }
  return out;
}

/** The boot-only frame parameters whose value now differs from the booted one, in list order. */
export function pendingFrameParams(booted: Values | undefined, params: Params): string[] {
  if (!booted) return [];
  return ALL_BOOT_PARAMS.filter((n) => {
    const now = params[n]?.value;
    return now !== undefined && booted[n] !== undefined && now !== booted[n];
  });
}

/** Whether the vehicle stores other harmonics for its notch (`stored`) than it booted with, so runs the old ones until a reboot. */
export function harmonicsNeedReboot(booted: Values | undefined, stored: number | undefined): boolean {
  const was = booted?.[NOTCH_HARMONICS];
  return was !== undefined && stored !== undefined && was !== stored;
}

type Booted = Record<number, Values>;
/** Per vehicle, after an accepted reboot and until its parameters are read
 *  again: the boot-only parameters written in between. */
type Fresh = Record<number, string[]>;
const KEY = "mavcraft.frameBoot";
const FRESH_KEY = "mavcraft.frameBootFresh";

function load<T>(key: string): T | Record<string, never> {
  try {
    const raw = typeof localStorage === "undefined" ? null : localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : {};
  } catch {
    return {};
  }
}

export const useFrameBoot = create<{ booted: Booted; fresh: Fresh }>(() => ({ booted: load<Booted>(KEY), fresh: load<Fresh>(FRESH_KEY) }));

function keep(key: string, value: unknown) {
  try {
    if (typeof localStorage !== "undefined") localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* storage full or off: this window still knows */
  }
}

function save(booted: Booted) {
  useFrameBoot.setState({ booted });
  keep(KEY, booted);
}

function saveFresh(fresh: Fresh) {
  useFrameBoot.setState({ fresh });
  keep(FRESH_KEY, fresh);
}

// Another window learned something (a write, a reboot): take it.
if (typeof window !== "undefined") {
  window.addEventListener("storage", (e) => {
    if (e.key === KEY) useFrameBoot.setState({ booted: load<Booted>(KEY) });
    if (e.key === FRESH_KEY) useFrameBoot.setState({ fresh: load<Fresh>(FRESH_KEY) });
  });
}

const setBooted = (sysid: number, values: Values) => save({ ...useFrameBoot.getState().booted, [sysid]: values });

const kinds: Record<number, string> = {};
/** Vehicles that accepted a reboot from this window and haven't come back yet. */
const sentHere = new Set<number>();

/**
 * The vehicle at `sysid` is (now) of this kind ("ardupilot:plane"). Another
 * kind than before means another vehicle behind the same id (a copter
 * swapped for a plane, both SYSID 1): what the old one booted with says
 * nothing about it, or its own values would show as "reboot to apply".
 * Returns true when the kind changed.
 */
export function noteVehicleKind(sysid: number, kind: string): boolean {
  const was = kinds[sysid];
  kinds[sysid] = kind;
  if (was === undefined || was === kind) return false;
  const booted = { ...useFrameBoot.getState().booted };
  const fresh = { ...useFrameBoot.getState().fresh };
  delete booted[sysid];
  delete fresh[sysid];
  save(booted);
  saveFresh(fresh);
  return true;
}

/**
 * The core saw by its boot clock that `sysid` started since it was last heard,
 * or that another vehicle took its place. What it booted with is in the next
 * parameter list; until then nothing is known to wait for a reboot.
 * Returns true when this window didn't send that reboot, so it may be another vehicle.
 */
export function noteRestarted(sysid: number): boolean {
  const { fresh, booted } = useFrameBoot.getState();
  // After a reboot from the app, writes made since then still wait: keep what they changed from.
  const since = fresh[sysid] ?? [];
  setBooted(sysid, Object.fromEntries(Object.entries(booted[sysid] ?? {}).filter(([n]) => since.includes(n))));
  if (!fresh[sysid]) saveFresh({ ...fresh, [sysid]: [] });
  return !sentHere.delete(sysid);
}

/** A new app session (main window start): what the vehicles booted with is not known yet. */
export function resetFrameBoot() {
  save({});
  saveFresh({});
}

/**
 * The vehicle's parameters are in (downloaded, or from the cache after a
 * vehicle switch). They may already hold writes made since its boot, and a
 * download doesn't prove it restarted: keep what is known, fill in the rest.
 * The first list after an accepted reboot is what the vehicle booted with,
 * apart from values written since that reboot.
 */
export function noteParamsLoaded(sysid: number | null, params: Params) {
  if (sysid === null) return;
  sentHere.delete(sysid);
  const { booted, fresh } = useFrameBoot.getState();
  const known = booted[sysid] ?? {};
  const since = fresh[sysid];
  if (since === undefined) {
    setBooted(sysid, { ...bootValues(params), ...known });
    return;
  }
  const now = bootValues(params);
  for (const n of since) delete now[n];
  setBooted(sysid, { ...known, ...now });
  const rest = { ...fresh };
  delete rest[sysid];
  saveFresh(rest);
}

/**
 * A parameter changed on the vehicle (written from any page, the wizard, the
 * assistant or a file). Returns true when this write is what makes a reboot
 * needed for the frame (so the caller can say so once).
 */
export function noteParamChanged(sysid: number | null, name: string, before: number | undefined, after: number): boolean {
  if (sysid === null || !isBootParam(name) || before === undefined) return false;
  const since = useFrameBoot.getState().fresh[sysid];
  if (since !== undefined && !since.includes(name)) saveFresh({ ...useFrameBoot.getState().fresh, [sysid]: [...since, name] });
  const booted = useFrameBoot.getState().booted[sysid] ?? {};
  const was = booted[name] ?? before;
  if (booted[name] === undefined) setBooted(sysid, { ...booted, [name]: before });
  return ALL_BOOT_PARAMS.includes(name) && before === was && after !== was;
}

/**
 * A reboot was sent to `sysid`, whose parameters were `params` at that moment
 * (taken when sent, so a vehicle switch before the answer can't mix them up):
 * once it is accepted, they are what it runs, until the next parameter list
 * shows what the autopilot set itself while booting.
 */
export function trackReboot(sent: Promise<unknown>, sysid: number | null, params: Params) {
  const now = bootValues(params);
  sent.then(
    () => {
      if (sysid === null) return;
      sentHere.add(sysid);
      setBooted(sysid, now);
      saveFresh({ ...useFrameBoot.getState().fresh, [sysid]: [] });
    },
    () => {},
  );
}
