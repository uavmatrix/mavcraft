// Failures and wind for the built-in simulator: GPS loss or glitch, baro,
// compass, motor, battery and RC failures, and wind with gusts and
// turbulence, injected live through ArduPilot SITL's own SIM_* parameters,
// now or on a timer. The core only writes SIM_* names, and only to a SITL
// this app started, on its own link: never to a real drone (a real
// autopilot has no SIM_* parameters either).
import { invoke } from "./vehicleInvoke";
import { create } from "zustand";
import i18n from "../i18n";
import { errorText } from "./actions";
import { definePrefs } from "./prefs";
import { fleetLive } from "./fleet";
import { useApp } from "./store";
import { useSim, type SimInstance } from "./sitl";

export type FaultId = "gpsLoss" | "gpsGlitch" | "gpsJam" | "baroFail" | "baroDrift" | "compassFail" | "motorFail" | "battery" | "rcLoss";
export const FAULTS: FaultId[] = ["gpsLoss", "gpsGlitch", "gpsJam", "baroFail", "baroDrift", "compassFail", "motorFail", "battery", "rcLoss"];

export type BatteryLevel = "low" | "critical" | "empty";
/** Resting volts per cell the simulated battery drops to (SITL sets its charge from this). */
export const BATTERY_CELL_V: Record<BatteryLevel, number> = { low: 3.6, critical: 3.45, empty: 3.2 };

/** What the user set for a failure (only the ones that apply are read). */
export interface FaultOptions {
  /** GPS glitch: metres the position jumps north. */
  glitchM: number;
  /** Baro drift, m/s. */
  driftMs: number;
  /** Motor (servo output) 1-8 that fails. */
  motor: number;
  /** Thrust left on that motor, % (0 = dead). */
  thrustPct: number;
  battery: BatteryLevel;
}

export const FAULT_DEFAULTS: FaultOptions = { glitchM: 30, driftMs: 0.5, motor: 1, thrustPct: 0, battery: "low" };

/**
 * What differs between SITL builds: ArduPilot 4.7 moved the GPS settings to
 * SIM_GPS1_* (enable instead of disable, GLTCH instead of GLITCH).
 */
export interface SimCtx {
  /** 4.6 and older: SIM_GPS_DISABLE exists. */
  oldGps: boolean;
  /** SIM_BATT_VOLTAGE at start (full pack), to restore and count cells. */
  battV: number;
  /** Latitude now, for metres → degrees. */
  lat: number;
}

export type Values = [string, number][];

const M_PER_DEG = 111_320;

/** SIM_* values that inject a failure. */
export function faultValues(id: FaultId, o: FaultOptions, c: SimCtx): Values {
  const gps = c.oldGps ? "SIM_GPS_" : "SIM_GPS1_";
  switch (id) {
    case "gpsLoss":
      return c.oldGps ? [["SIM_GPS_DISABLE", 1]] : [["SIM_GPS1_ENABLE", 0]];
    case "gpsGlitch": {
      // X is latitude, Y longitude, both in degrees.
      const deg = clamp(o.glitchM, 1, 5000) / M_PER_DEG;
      return [[`${gps}${c.oldGps ? "GLITCH" : "GLTCH"}_X`, round7(deg)]];
    }
    case "gpsJam":
      return [[`${gps}JAM`, 1]];
    case "baroFail":
      // Every barometer, or ArduPilot just switches to the next one.
      return [
        ["SIM_BARO_DISABLE", 1],
        ["SIM_BAR2_DISABLE", 1],
      ];
    case "baroDrift": {
      const d = clamp(o.driftMs, -5, 5);
      return [
        ["SIM_BARO_DRIFT", d],
        ["SIM_BAR2_DRIFT", d],
      ];
    }
    case "compassFail":
      return [
        ["SIM_MAG1_FAIL", 1],
        ["SIM_MAG2_FAIL", 1],
        ["SIM_MAG3_FAIL", 1],
      ];
    case "motorFail": {
      const m = Math.round(clamp(o.motor, 1, 8));
      return [
        ["SIM_ENGINE_MUL", clamp(o.thrustPct, 0, 100) / 100],
        ["SIM_ENGINE_FAIL", 1 << (m - 1)],
      ];
    }
    case "battery":
      return [["SIM_BATT_VOLTAGE", round2(cells(c.battV) * BATTERY_CELL_V[o.battery])]];
    case "rcLoss":
      // 1: no pulses at all (a dead receiver), so the RC failsafe acts.
      return [["SIM_RC_FAIL", 1]];
  }
}

/** SIM_* values that end a failure (SITL's defaults). */
export function clearValues(id: FaultId, c: SimCtx): Values {
  const gps = c.oldGps ? "SIM_GPS_" : "SIM_GPS1_";
  switch (id) {
    case "gpsLoss":
      return c.oldGps ? [["SIM_GPS_DISABLE", 0]] : [["SIM_GPS1_ENABLE", 1]];
    case "gpsGlitch":
      return [[`${gps}${c.oldGps ? "GLITCH" : "GLTCH"}_X`, 0]];
    case "gpsJam":
      return [[`${gps}JAM`, 0]];
    case "baroFail":
      return [
        ["SIM_BARO_DISABLE", 0],
        ["SIM_BAR2_DISABLE", 0],
      ];
    case "baroDrift":
      return [
        ["SIM_BARO_DRIFT", 0],
        ["SIM_BAR2_DRIFT", 0],
      ];
    case "compassFail":
      return [
        ["SIM_MAG1_FAIL", 0],
        ["SIM_MAG2_FAIL", 0],
        ["SIM_MAG3_FAIL", 0],
      ];
    case "motorFail":
      return [
        ["SIM_ENGINE_FAIL", 0],
        ["SIM_ENGINE_MUL", 1],
      ];
    case "battery":
      // A full pack again (SITL resets its charge when this changes).
      return [["SIM_BATT_VOLTAGE", round2(cells(c.battV) * 4.2)]];
    case "rcLoss":
      return [["SIM_RC_FAIL", 0]];
  }
}

/** LiPo cells of a full pack's voltage (12.6 V → 3). */
export function cells(fullV: number): number {
  return Math.max(1, Math.round((fullV > 0 ? fullV : 12.6) / 4.2));
}

// ------------------------------------------------------------------ wind

export interface Wind {
  /** m/s. */
  speed: number;
  /** Where it blows from, 0-359°. */
  dir: number;
  /** Turbulence, m/s. */
  turb: number;
  /** Gusts on top of the speed, m/s (0 = none); the app adds them. */
  gust: number;
  /** Updraft (+) or downdraft (−) angle, °. */
  vert: number;
}

export const CALM: Wind = { speed: 0, dir: 180, turb: 0, gust: 0, vert: 0 };
export const WIND_PRESETS: Record<"calm" | "breeze" | "windy" | "storm", Wind> = {
  calm: CALM,
  breeze: { speed: 4, dir: 270, turb: 0.5, gust: 0, vert: 0 },
  windy: { speed: 9, dir: 270, turb: 1.5, gust: 4, vert: 0 },
  storm: { speed: 15, dir: 270, turb: 3, gust: 8, vert: 0 },
};

/** SIM_WIND_* values for a wind, with `gusting` adding the gust now. */
export function windValues(w: Wind, gusting = false): Values {
  return [
    ["SIM_WIND_SPD", round2(clamp(w.speed + (gusting ? w.gust : 0), 0, 60))],
    ["SIM_WIND_DIR", ((Math.round(w.dir) % 360) + 360) % 360],
    ["SIM_WIND_TURB", round2(clamp(w.turb, 0, 20))],
    ["SIM_WIND_DIR_Z", round2(clamp(w.vert, -90, 90))],
  ];
}

/** Seconds until the next gust and how long it blows: 6-15 s apart, 2-4 s long. */
export function nextGust(rand: () => number = Math.random): { in: number; for: number } {
  return { in: 6 + rand() * 9, for: 2 + rand() * 2 };
}

// ------------------------------------------------------------------ live state

/** A failure on one simulator: waiting to start, or on. */
export interface ActiveFault {
  id: FaultId;
  opts: FaultOptions;
  state: "pending" | "on";
  /** ms epoch when it starts (pending) or ends by itself (on); null: until cleared. */
  at: number | null;
  /** Seconds it lasts once on (0 = until cleared). */
  lasts: number;
  /** ms epoch it came on. */
  since?: number;
}

interface SimFaultState {
  /** By instance. */
  faults: Record<number, ActiveFault[]>;
  wind: Record<number, Wind>;
  /** Writes in flight by instance, for a spinner. */
  busy: Record<number, number>;
  ctx: Record<number, SimCtx>;
  set: (p: Partial<SimFaultState>) => void;
}

export const useSimFaults = create<SimFaultState>((set) => ({
  faults: {},
  wind: {},
  busy: {},
  ctx: {},
  set: (p) => set(p),
}));

/** What the user picked last time (options of each failure, start/lasts), kept between runs. */
export const useSimFaultPrefs = definePrefs("simFaults", {
  ...FAULT_DEFAULTS,
  fault: "gpsLoss" as FaultId,
  /** Start after this many seconds (0 = now). */
  delay: 0,
  /** Clear after this many seconds (0 = until cleared). */
  lasts: 0,
  wind: CALM as Wind,
  /**
   * SIM_* names set away from SITL's default on each simulator (simIdentity()), so a failure
   * the app could not clear (it closed) is cleared at the next start: SITL
   * keeps parameters between runs.
   */
  left: {} as Record<string, string[]>,
  /** Each simulator's full-pack SIM_BATT_VOLTAGE, read before a battery failure lowered it. */
  battFull: {} as Record<string, number>,
});

export const simParams = {
  read: (instance: number, names: string[]) => invoke<{ name: string; value: number | null }[]>("sitl_params_read", { instance, names }),
  write: (instance: number, values: Values) => invoke<{ name: string; value: number | null }[]>("sitl_params_write", { instance, values }),
};

/** The fleet vehicle a running simulator is, if it has joined. */
export function simVehicle(r: SimInstance) {
  return fleetLive.vehicles.find((v) => v.sysid === r.sysid && v.link === r.url);
}

/** Failures and wind work on ArduPilot SITL only (PX4 SIH has no SIM_* parameters). */
export function canInject(r: SimInstance): boolean {
  // PX4's SIH has no SIM_ settings: ArduPilot simulators only.
  if (r.autopilot === "px4") return false;
  const v = simVehicle(r);
  return !!r.alive && !!v && v.firmware === "ardupilot";
}

const timers = new Map<string, ReturnType<typeof setTimeout>>();
const key = (instance: number, what: string) => `${instance}:${what}`;
function clearTimer(k: string) {
  const t = timers.get(k);
  if (t !== undefined) clearTimeout(t);
  timers.delete(k);
}

/**
 * Who a simulator is between runs: SITL keeps parameters per model, slot and
 * system id (its own folder), so leftovers are kept by the same.
 */
export const simIdentity = (r: Pick<SimInstance, "model" | "instance" | "sysid">) => `${r.model}:${r.instance}:${r.sysid}`;

/** What a simulator build names its settings, read from it (no state kept). */
async function readCtx(r: SimInstance): Promise<SimCtx> {
  const lat = simVehicle(r)?.lat ?? 0;
  const got = await simParams.read(r.instance, ["SIM_GPS_DISABLE", "SIM_BATT_VOLTAGE"]);
  const v = (n: string) => got.find((g) => g.name === n)?.value ?? null;
  return { oldGps: v("SIM_GPS_DISABLE") !== null, battV: v("SIM_BATT_VOLTAGE") ?? 12.6, lat };
}

async function context(r: SimInstance): Promise<SimCtx> {
  const lat = simVehicle(r)?.lat ?? 0;
  const known = useSimFaults.getState().ctx[r.instance];
  if (known) return { ...known, lat };
  const ctx = await readCtx(r);
  // A failed battery's lowered voltage isn't the full pack: use the one read before.
  const p = useSimFaultPrefs.getState();
  const k = simIdentity(r);
  if (p.left[k]?.includes("SIM_BATT_VOLTAGE") && p.battFull[k]) ctx.battV = p.battFull[k];
  else p.set({ battFull: { ...p.battFull, [k]: ctx.battV } });
  const s = useSimFaults.getState();
  s.set({ ctx: { ...s.ctx, [r.instance]: ctx } });
  return ctx;
}

function markLeft(r: SimInstance, names: string[], on: boolean) {
  const p = useSimFaultPrefs.getState();
  const k = simIdentity(r);
  const now = new Set(p.left[k] ?? []);
  for (const n of names) {
    if (on) now.add(n);
    else now.delete(n);
  }
  const left = { ...p.left };
  if (now.size) left[k] = [...now].sort();
  else delete left[k];
  p.set({ left });
}

/** "ok"; "missing": this build has none of the names (nothing changed); "error": some may have changed. */
type WriteResult = "ok" | "missing" | "error";

async function write(r: SimInstance, values: Values): Promise<WriteResult> {
  const s = useSimFaults.getState();
  s.set({ busy: { ...s.busy, [r.instance]: (s.busy[r.instance] ?? 0) + 1 } });
  try {
    const got = await simParams.write(r.instance, values);
    const missing = got.filter((g) => g.value === null).map((g) => g.name);
    if (missing.length === values.length) {
      useApp.getState().toast("warn", i18n.t("simFaults.notInBuild", { names: missing.join(", ") }));
      return "missing";
    }
    return "ok";
  } catch (e) {
    useApp.getState().toast("error", i18n.t("simFaults.failed", { error: errorText(e) }));
    return "error";
  } finally {
    const b = useSimFaults.getState().busy;
    useSimFaults.getState().set({ busy: { ...b, [r.instance]: Math.max(0, (b[r.instance] ?? 1) - 1) } });
  }
}

function setFaults(instance: number, f: (list: ActiveFault[]) => ActiveFault[]) {
  const s = useSimFaults.getState();
  s.set({ faults: { ...s.faults, [instance]: f(s.faults[instance] ?? []) } });
}

const findFault = (instance: number, id: FaultId) => (useSimFaults.getState().faults[instance] ?? []).find((f) => f.id === id);

/** Whether failure `id` is on (or may be: a write that failed part way) on `instance`. */
export const faultOn = (instance: number, id: FaultId) => findFault(instance, id)?.state === "on";

function running(r: SimInstance): SimInstance | null {
  return useSim.getState().running.find((x) => x.instance === r.instance && x.pid === r.pid && x.alive) ?? null;
}

// ------------------------------------------------------------------ baro drift

/**
 * SITL adds the barometer drift up while it runs and keeps the height offset
 * when the rate goes back to 0 (until it restarts). The app follows the
 * offset so Clear can drift it back to none.
 */
interface Drift {
  /** m/s now. */
  rate: number;
  since: number;
  /** Offset built up before `since`, m. */
  bias: number;
}
const drifts = new Map<number, Drift>();

/** The offset SITL holds now, m. */
export function driftBias(d: Drift | undefined, now = Date.now()): number {
  return d ? d.bias + (d.rate * (now - d.since)) / 1000 : 0;
}

/** Drift rate and seconds to undo an offset of `bias` m: at least 1 m/s (or 1/300 of it), at most 5 m/s. */
export function driftBack(bias: number): { rate: number; secs: number } {
  const speed = Math.min(5, Math.max(1, Math.abs(bias) / 300));
  return { rate: -Math.sign(bias) * speed, secs: Math.abs(bias) / speed };
}

function setDriftRate(instance: number, rate: number) {
  const now = Date.now();
  drifts.set(instance, { rate, since: now, bias: driftBias(drifts.get(instance), now) });
}

// ------------------------------------------------------------------ failures

/** Turn a failure on now. */
async function turnOn(r: SimInstance, id: FaultId, opts: FaultOptions, lasts: number) {
  // A waiting failure that can't start goes away with a word, not a row
  // stuck at "starts in 0 s".
  // This call's own waiting row, if any: a newer one set meanwhile stays.
  const at = findFault(r.instance, id);
  const mine = at?.state === "pending" ? at : null;
  const dropPending = () => setFaults(r.instance, (l) => l.filter((f) => f !== mine));
  if (!running(r) || !canInject(r)) {
    dropPending();
    useApp.getState().toast("warn", i18n.t("simFaults.notAnswering", { what: faultLabel(id, opts), name: i18n.t("sim.vehicleName", { n: r.sysid }) }));
    return;
  }
  let ctx: SimCtx;
  try {
    ctx = await context(r);
  } catch (e) {
    // Reading its settings failed (a log replays, the link went): nothing was changed.
    dropPending();
    useApp.getState().toast("error", i18n.t("simFaults.failed", { error: errorText(e) }));
    return;
  }
  const values = faultValues(id, opts, ctx);
  setFaults(r.instance, (l) => [...l.filter((f) => f.id !== id), { id, opts, state: "on", at: lasts > 0 ? Date.now() + lasts * 1000 : null, lasts, since: Date.now() }]);
  // Before writing: the app may close part way, and SITL keeps what it got.
  markLeft(r, values.map(([n]) => n), true);
  if (id === "baroDrift") clearTimer(key(r.instance, "baroBack"));
  const res = await write(r, values);
  if (res === "missing") {
    setFaults(r.instance, (l) => l.filter((f) => f.id !== id));
    return;
  }
  // Part of it may be on after an error: the row stays, so Clear can undo it.
  if (id === "baroDrift") setDriftRate(r.instance, faultValues(id, opts, ctx)[0][1]);
  if (res === "ok") useApp.getState().toast("warn", i18n.t("simFaults.injected", { what: faultLabel(id, opts), name: i18n.t("sim.vehicleName", { n: r.sysid }) }));
  if (lasts > 0) {
    const k = key(r.instance, id);
    clearTimer(k);
    timers.set(
      k,
      setTimeout(() => void clearFault(r, id), lasts * 1000),
    );
  }
}

/**
 * Inject failure `id` into simulator `r`: now, or after `delay` seconds; it
 * clears by itself after `lasts` seconds (0: until cleared). A failure that
 * is already on is left as it is (Clear it first).
 */
export async function injectFault(r: SimInstance, id: FaultId, opts: FaultOptions, delay = 0, lasts = 0) {
  if (faultOn(r.instance, id)) return;
  const k = key(r.instance, id);
  clearTimer(k);
  if (delay > 0) {
    setFaults(r.instance, (l) => [...l.filter((f) => f.id !== id), { id, opts, state: "pending", at: Date.now() + delay * 1000, lasts }]);
    timers.set(
      k,
      setTimeout(() => void turnOn(r, id, opts, lasts), delay * 1000),
    );
    return;
  }
  await turnOn(r, id, opts, lasts);
}

/** End failure `id` (or cancel it while it waits). The row stays until the simulator confirms. */
export async function clearFault(r: SimInstance, id: FaultId) {
  const was = findFault(r.instance, id);
  if (!was) return;
  clearTimer(key(r.instance, id));
  const drop = () => setFaults(r.instance, (l) => l.filter((f) => f !== was));
  if (was.state === "pending" || !running(r)) return drop();
  const ctx = await context(r);
  const values = clearValues(id, ctx);
  const done = () => {
    drop();
    useApp.getState().toast("info", i18n.t("simFaults.cleared", { what: faultLabel(id, was.opts), name: i18n.t("sim.vehicleName", { n: r.sysid }) }));
  };
  if (id === "baroDrift") {
    const bias = driftBias(drifts.get(r.instance));
    if (Math.abs(bias) > 0.5) {
      // Drift back the other way until the height reads true again.
      const back = driftBack(bias);
      if ((await write(r, faultValues("baroDrift", { ...was.opts, driftMs: back.rate }, ctx))) !== "ok") return;
      setDriftRate(r.instance, back.rate);
      const k = key(r.instance, "baroBack");
      clearTimer(k);
      timers.set(
        k,
        setTimeout(async () => {
          timers.delete(k);
          if (running(r) && (await write(r, values)) === "ok") {
            setDriftRate(r.instance, 0);
            markLeft(r, values.map(([n]) => n), false);
          }
        }, back.secs * 1000),
      );
      return done();
    }
  }
  if ((await write(r, values)) !== "ok") return;
  if (id === "baroDrift") setDriftRate(r.instance, 0);
  markLeft(r, values.map(([n]) => n), false);
  done();
}

/** End every failure on `r` (and cancel the waiting ones). */
export async function clearAllFaults(r: SimInstance) {
  for (const f of useSimFaults.getState().faults[r.instance] ?? []) await clearFault(r, f.id);
}

// ------------------------------------------------------------------ wind

const WIND_NAMES = ["SIM_WIND_SPD", "SIM_WIND_TURB", "SIM_WIND_DIR_Z"];
const isCalm = (w: Wind) => w.speed === 0 && w.turb === 0 && w.gust === 0 && w.vert === 0;

/** Set the wind on `r`; gusts come and go on a timer while `w.gust` > 0. */
export async function setWind(r: SimInstance, w: Wind) {
  const k = key(r.instance, "gust");
  clearTimer(k);
  const s = useSimFaults.getState();
  // No wind is shown as set until the simulator has it (so Set wind can be retried).
  const wind = { ...s.wind };
  delete wind[r.instance];
  s.set({ wind });
  // Kept before writing: a write cut short still leaves wind in SITL.
  markLeft(r, WIND_NAMES, true);
  if ((await write(r, windValues(w))) !== "ok") return;
  if (isCalm(w)) markLeft(r, WIND_NAMES, false);
  const now = useSimFaults.getState();
  now.set({ wind: { ...now.wind, [r.instance]: w } });
  if (w.gust > 0) gustLoop(r, w);
}

function gustLoop(r: SimInstance, w: Wind) {
  const k = key(r.instance, "gust");
  const g = nextGust();
  timers.set(
    k,
    setTimeout(async () => {
      if (!running(r) || useSimFaults.getState().wind[r.instance] !== w) return;
      await simParams.write(r.instance, [windValues(w, true)[0]]).catch(() => undefined);
      timers.set(
        k,
        setTimeout(async () => {
          if (!running(r) || useSimFaults.getState().wind[r.instance] !== w) return;
          await simParams.write(r.instance, [windValues(w)[0]]).catch(() => undefined);
          gustLoop(r, w);
        }, g.for * 1000),
      );
    }, g.in * 1000),
  );
}

/** Forget a simulator that stopped: its timers end with it. */
export function forgetSim(instance: number) {
  for (const k of [...timers.keys()]) if (k.startsWith(`${instance}:`)) clearTimer(k);
  drifts.delete(instance);
  const s = useSimFaults.getState();
  const drop = <T,>(m: Record<number, T>) => Object.fromEntries(Object.entries(m).filter(([i]) => Number(i) !== instance)) as Record<number, T>;
  s.set({ faults: drop(s.faults), wind: drop(s.wind), ctx: drop(s.ctx), busy: drop(s.busy) });
}

/** SITL's default for each SIM_* name the app sets (to undo leftovers). */
export function defaultOf(name: string, c: SimCtx): number | null {
  if (name.startsWith("SIM_WIND_")) return windValues(CALM).find(([n]) => n === name)?.[1] ?? null;
  for (const id of FAULTS) {
    const v = clearValues(id, c).find(([n]) => n === name);
    if (v) return v[1];
  }
  return null;
}

const handled = new Set<string>();

/**
 * Watch the running simulators: clear failures left on from an earlier run
 * (SITL keeps parameters), and drop the state of ones that stopped.
 */
export function watchSimFaults() {
  const check = (list: SimInstance[]) => {
    const live = new Set(list.filter((r) => r.alive).map((r) => r.instance));
    for (const i of Object.keys(useSimFaults.getState().faults).map(Number)) if (!live.has(i)) forgetSim(i);
    for (const r of list) {
      const k = `${r.instance}:${r.pid}`;
      if (!r.alive || handled.has(k)) continue;
      handled.add(k);
      forgetSim(r.instance);
      if (useSimFaultPrefs.getState().left[simIdentity(r)]?.length) void undoLeftovers(r);
    }
  };
  check(useSim.getState().running);
  return useSim.subscribe((s, prev) => {
    if (s.running !== prev.running) check(s.running);
  });
}

async function undoLeftovers(r: SimInstance) {
  // Wait (up to 2 min) until the vehicle has joined and answers.
  const until = Date.now() + 120_000;
  while (Date.now() < until && running(r) && !canInject(r)) await new Promise((ok) => setTimeout(ok, 2000));
  if (!running(r) || !canInject(r)) return;
  const names = useSimFaultPrefs.getState().left[simIdentity(r)] ?? [];
  const ctx = await context(r).catch(() => null);
  if (!ctx) return;
  const values = names.map((n) => [n, defaultOf(n, ctx)] as const).filter((v): v is [string, number] => v[1] !== null);
  if (values.length && (await write(r, values)) === "ok") markLeft(r, values.map(([n]) => n), false);
}

/**
 * A simulator is about to stop or restart: end its timers (a waiting failure,
 * gusts, the baro drift-back) and put back every SIM_* value the app changed,
 * while its link still answers. SITL keeps parameters across runs, so
 * otherwise the next run boots with GPS off, a dead motor or a storm until
 * the vehicle has joined and `undoLeftovers` catches up. Best effort, at most
 * `ms`: what is still left is undone on the next run as before.
 */
export async function undoBeforeStop(r: SimInstance, ms = 4000) {
  forgetSim(r.instance);
  const k = simIdentity(r);
  const names = useSimFaultPrefs.getState().left[k] ?? [];
  if (!names.length || !running(r) || !canInject(r)) return;
  // Past the deadline the simulator may already be stopped or restarted as
  // another process: an answer that comes late changes nothing.
  let late = false;
  const still = () => !late && !!running(r);
  const undo = async () => {
    // Read without keeping it: the instance number may soon be another process.
    const ctx = await readCtx(r);
    if (!still()) return;
    const values = names.map((n) => [n, defaultOf(n, ctx)] as const).filter((v): v is [string, number] => v[1] !== null);
    if (!values.length) return;
    const res = await write(r, values);
    // Forget only what was put back: a name this build doesn't know stays for next time.
    if (res === "ok" && !late) markLeft(r, values.map(([n]) => n), false);
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([undo().catch(() => undefined), new Promise<void>((ok) => (timer = setTimeout(ok, ms)))]);
  late = true;
  clearTimeout(timer);
}

/** "GPS lost", "Motor 2 at 0 %"... */
export function faultLabel(id: FaultId, o: FaultOptions): string {
  const t = i18n.t.bind(i18n);
  switch (id) {
    case "gpsGlitch":
      return t("simFaults.label.gpsGlitch", { m: Math.round(o.glitchM) });
    case "baroDrift":
      return t("simFaults.label.baroDrift", { v: o.driftMs });
    case "motorFail":
      return t("simFaults.label.motorFail", { n: Math.round(o.motor), pct: Math.round(o.thrustPct) });
    case "battery":
      return t(`simFaults.label.battery.${o.battery}`);
    default:
      return t(`simFaults.label.${id}`);
  }
}

function clamp(v: number, lo: number, hi: number) {
  return Math.min(hi, Math.max(lo, Number.isFinite(v) ? v : lo));
}
const round2 = (v: number) => Math.round(v * 100) / 100;
const round7 = (v: number) => Math.round(v * 1e7) / 1e7;
