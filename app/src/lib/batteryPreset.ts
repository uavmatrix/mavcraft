// A battery sensor's scales that wait for a reboot. ArduPilot adds an analog
// monitor's scale parameters only when it starts, so the ones a picked sensor
// needs are written once the vehicle has restarted, whatever page is open by
// then. They belong to one flight controller, known by its serial number: the
// next vehicle often has the same system id, and its scales are its own.
// Kept in localStorage, so a sensor picked in a page's own window counts too;
// the main window starts each session afresh and does the writing.
import { useEffect } from "react";
import { create } from "zustand";
import { run } from "./actions";
import { core } from "./core";
import { refreshLogbook, useLogbook } from "./logbook";
import { fleetKey } from "./setupWizard";
import { useApp } from "./store";

export interface BattPreset {
  /** The flight controller's key in the logbook ("fc:…"). */
  of: string;
  /** "BATT", "BATT2", … */
  pre: string;
  /** The monitor type written with it: another one picked since makes the scales wrong. */
  monitor: number;
  /** The sensor's name. */
  name: string;
  writes: [string, number][];
}

const KEY = "mavcraft.battPresets";

function load(): BattPreset[] {
  try {
    const raw = typeof localStorage === "undefined" ? null : localStorage.getItem(KEY);
    return raw ? (JSON.parse(raw) as BattPreset[]) : [];
  } catch {
    return [];
  }
}

export const useBattPresets = create<{ list: BattPreset[] }>(() => ({ list: load() }));

function save(list: BattPreset[]) {
  useBattPresets.setState({ list });
  try {
    if (typeof localStorage !== "undefined") localStorage.setItem(KEY, JSON.stringify(list));
  } catch {
    /* storage full or off: this window still knows */
  }
}

if (typeof window !== "undefined") {
  window.addEventListener("storage", (e) => {
    if (e.key === KEY) useBattPresets.setState({ list: load() });
  });
}

const without = (of: string, pre: string) => useBattPresets.getState().list.filter((p) => p.of !== of || p.pre !== pre);

/** The scales `p` wait for its vehicle's reboot, in place of those of an earlier pick. */
export const keepBattPreset = (p: BattPreset) => save([...without(p.of, p.pre), p]);

/** Nothing waits for this monitor any more (another sensor was picked). */
export function dropBattPreset(of: string, pre: string) {
  const list = without(of, pre);
  if (list.length !== useBattPresets.getState().list.length) save(list);
}

const serialKey = (sysid: number) => {
  const key = fleetKey(useLogbook.getState().view, sysid);
  return key?.startsWith("fc:") ? key : null;
};

/** The key of the flight controller on this system id, asked for now; null when it doesn't say, "asking" while its answer is on its way. */
export async function boardKey(sysid: number): Promise<string | null> {
  await refreshLogbook();
  return useLogbook.getState().view?.asking?.includes(sysid) ? "asking" : serialKey(sysid);
}

/** The same, waiting a few seconds for the answer. */
export async function boardKeySoon(sysid: number, tries = 10): Promise<string | null> {
  for (let i = 0; i < tries; i++) {
    const key = await boardKey(sysid);
    if (key !== "asking") return key;
    await new Promise((r) => setTimeout(r, RETRY_MS));
  }
  return null;
}

/** The sensor whose scales wait for a reboot of the vehicle shown, if any. */
export function useWaitingPreset(sysid: number | undefined, pre: string): BattPreset | undefined {
  const of = useLogbook((s) => (sysid === undefined ? undefined : fleetKey(s.view, sysid)));
  return useBattPresets((s) => s.list.find((p) => p.of === of && p.pre === pre));
}

const has = (p: BattPreset, params: Record<string, unknown>) => p.writes.every(([k]) => params[k] !== undefined);

const RETRY_MS = 500;
let busy = false;
/** Write the scales that waited for the vehicle shown. Returns "again" when it hasn't said yet who it is, or another call is at it. */
export async function finishBattPresets(): Promise<"again" | void> {
  const ready = () => {
    const s = useApp.getState();
    // Not in flight: the voltage the failsafe looks at would jump.
    if (!s.t || s.t.armed || s.paramProgress || s.paramsOf !== s.t.sysid) return [];
    return useBattPresets.getState().list.filter((p) => has(p, s.params));
  };
  if (!ready().length) return;
  if (busy) return "again";
  busy = true;
  try {
    const sysid = useApp.getState().t!.sysid;
    const of = await boardKey(sysid);
    if (of === "asking") return "again";
    // Its parameters may be gone or another vehicle's by now: look again.
    for (const p of ready().filter((x) => x.of === of && useApp.getState().t?.sysid === sysid)) {
      const right = useApp.getState().params[`${p.pre}_MONITOR`]?.value === p.monitor;
      // A write that fails keeps waiting: it is tried again when the parameters are read again.
      if (right && (await run(core.setParams(p.writes, sysid), "hardware.battery.presetApplied", { name: p.name })) === undefined) continue;
      // Another sensor picked meanwhile waits on.
      if (useBattPresets.getState().list.includes(p)) dropBattPreset(p.of, p.pre);
    }
  } finally {
    busy = false;
  }
}

/** Try until nothing waits for the vehicle shown that can be written now. Returns how to stop. */
export function keepFinishing(): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stop = false;
  const go = async () => {
    if ((await finishBattPresets()) === "again" && !stop) timer = setTimeout(() => void go(), RETRY_MS);
  };
  void go();
  return () => {
    stop = true;
    clearTimeout(timer);
  };
}

/** What an earlier session left is gone. */
let fresh = false;

/** Finish what waits, from the main window. Mounted once, in the top bar. */
export function useFinishBattPresets() {
  const waiting = useBattPresets((s) => s.list);
  const params = useApp((s) => (waiting.length ? s.params : null));
  const loading = useApp((s) => !!s.paramProgress);
  const armed = useApp((s) => !!s.t?.armed);
  useEffect(() => {
    if (!fresh) save([]);
    fresh = true;
  }, []);
  useEffect(() => {
    if (waiting.length && !loading && !armed) return keepFinishing();
  }, [waiting, params, loading, armed]);
}
