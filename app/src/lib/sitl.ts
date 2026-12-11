// Simulator: ArduPilot SITL started from the app, like Mission Planner's
// Simulation tab. The real autopilot code flies a simulated airframe on this
// computer; the app downloads the official build once, starts one vehicle or
// a swarm at a home picked on the Fly map, and connects to each over TCP.
// Plan's "Fly in simulator" starts one at the plan's home and uploads the plan.
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { create } from "zustand";
import i18n from "../i18n";
import { core, type MissionItem } from "./core";
import { errorText } from "./actions";
import { definePrefs } from "./prefs";
import { guardLinkChange } from "./safety";
import { forgetOpenLinks, simLinks } from "./savedFleets";
import { live, useApp } from "./store";
import { groundElevation } from "./offline";
import { goView } from "./calCancel";

export type SimClass = "multirotor" | "plane" | "vtol" | "heli" | "rover" | "sub";
export type SimProgram = "copter" | "heli" | "plane" | "rover" | "sub";
export type SimChannel = "stable" | "beta" | "dev";
export type SimHost = "windows" | "linux-x64" | "linux-arm" | "other";
export const SIM_CLASSES: SimClass[] = ["multirotor", "plane", "vtol", "heli", "rover", "sub"];
export const SIM_SPEEDS = [1, 2, 5, 10];

export interface SimFrame {
  model: string;
  class: SimClass;
  program: SimProgram;
}

export interface SimInfo {
  host: SimHost;
  programs: SimProgram[];
  frames: SimFrame[];
  maxInstances: number;
}

export interface SimInstance {
  instance: number;
  sysid: number;
  url: string;
  model: string;
  version: string | null;
  channel: SimChannel | null;
  alive: boolean;
  pid: number;
}

export interface SimProgress {
  stage: string;
  done: number;
  total: number;
  vehicle: number;
  of: number;
}

/** What the user picked last time; kept between runs. */
export const useSimPrefs = definePrefs("sim", {
  model: "quad",
  channel: "stable" as SimChannel,
  heading: 0,
  speedup: 1,
  count: 1,
  wipe: false,
  extra: "",
  /** A SITL the user built; empty: download ArduPilot's. */
  binary: "",
  useBinary: false,
  /** Home; NaN-free: 0,0 means "not picked yet" (the map centre is used). */
  lat: 0,
  lon: 0,
});

interface SimState {
  info: SimInfo | null;
  running: SimInstance[];
  starting: boolean;
  progress: SimProgress | null;
  error: string | null;
  /** Plan to upload once the simulated vehicle answers (Plan › Fly in simulator). */
  pendingPlan: MissionItem[] | null;
  /** Plan › Fly in simulator: the plan the next start uploads. */
  planToFly: MissionItem[] | null;
  set: (p: Partial<SimState>) => void;
}

export const useSim = create<SimState>((set) => ({
  info: null,
  running: [],
  starting: false,
  progress: null,
  error: null,
  pendingPlan: null,
  planToFly: null,
  set: (p) => set(p),
}));

export const simCore = {
  info: () => invoke<SimInfo>("sitl_info"),
  list: () => invoke<SimInstance[]>("sitl_list"),
  output: (instance: number) => invoke<string[]>("sitl_output", { instance }),
  start: (req: Record<string, unknown>) => invoke<SimInstance[]>("sitl_start", { req }),
  stop: (instance?: number) => invoke<void>("sitl_stop", { instance }),
  pickBinary: () => invoke<string | null>("sitl_pick_binary"),
};

let bridged = false;
/** Load what this computer can run and listen for download progress. Safe to call often. */
export async function startSimBridge() {
  if (bridged) return;
  bridged = true;
  try {
    const [info, running] = await Promise.all([simCore.info(), simCore.list()]);
    useSim.getState().set({ info, running });
    for (const r of running) simLinks.add(r.url);
    await listen<SimProgress>("sitl-progress", (e) => useSim.getState().set({ progress: e.payload }));
  } catch {
    bridged = false;
  }
}

/** Frames of one class, in the core's order (the first is the class default). */
export const framesOf = (info: SimInfo | null, c: SimClass) => (info?.frames ?? []).filter((f) => f.class === c);

/** Whether `c` can start here: a download exists, or the user's own build is used. */
export function classAvailable(info: SimInfo | null, c: SimClass, useBinary: boolean): boolean {
  if (!info) return false;
  if (useBinary) return true;
  return framesOf(info, c).some((f) => info.programs.includes(f.program));
}

/** Where the home pin is: the picked spot, else the Fly map's centre, else the vehicle. */
export function simHome(): { lat: number; lon: number } {
  const p = useSimPrefs.getState();
  if (p.lat !== 0 || p.lon !== 0) return { lat: p.lat, lon: p.lon };
  if (live.mapCenter) return { lat: live.mapCenter[0], lon: live.mapCenter[1] };
  const t = useApp.getState().t;
  if (t && (t.lat !== 0 || t.lon !== 0)) return { lat: t.lat, lon: t.lon };
  return { lat: 0, lon: 0 };
}

export function setSimHome(lat: number, lon: number) {
  useSimPrefs.getState().set({ lat: round7(lat), lon: round7(lon) });
}
const round7 = (v: number) => Math.round(v * 1e7) / 1e7;

/** Running simulators' links. */
export const isSimLink = (url: string | null | undefined) => !!url && simLinks.has(url);

/**
 * Start the simulator with the saved options (count vehicles) and connect to
 * each one. The first replaces the current link unless simulators are
 * already connected; the others join next to it.
 */
export async function startSim(opts: { plan?: MissionItem[] } = {}): Promise<boolean> {
  const sim = useSim.getState();
  if (sim.starting) return false;
  if (!opts.plan && sim.planToFly) opts = { plan: sim.planToFly };
  const p = useSimPrefs.getState();
  const home = simHome();
  const app = useApp.getState();
  const addToSims = app.connected && isSimLink(app.linkUrl);
  let ok = false;
  const go = async () => {
    sim.set({ starting: true, error: null, progress: null, pendingPlan: opts.plan ?? null });
    try {
      const alt = (await groundElevation(home.lat, home.lon).catch(() => null)) ?? 0;
      const started = await simCore.start({
        model: p.model,
        lat: home.lat,
        lon: home.lon,
        alt: Math.round(alt * 10) / 10,
        heading: p.heading,
        speedup: p.speedup,
        wipe: p.wipe,
        count: Math.max(1, Math.round(p.count)),
        extra: p.extra,
        channel: p.channel,
        binary: p.useBinary ? p.binary : null,
      });
      for (const s of started) simLinks.add(s.url);
      // Remember where it started, so the pin stays there.
      setSimHome(home.lat, home.lon);
      const [first, ...rest] = started;
      if (first) {
        if (addToSims) await core.addLink(first.url, true);
        else {
          // A simulator replaces the link set: next start doesn't reopen it.
          forgetOpenLinks();
          if (useApp.getState().connected) await core.disconnect().catch(() => {});
          await core.connect(first.url, true);
        }
      }
      for (const s of rest) await core.addLink(s.url, true);
      useSim.getState().set({ running: await simCore.list() });
      useApp.getState().toast("ok", i18n.t("sim.started", { count: started.length }));
      ok = true;
    } catch (e) {
      const msg = errorText(e);
      useSim.getState().set({ error: msg, pendingPlan: null });
      useApp.getState().toast("error", msg);
    } finally {
      useSim.getState().set({ starting: false, progress: null });
    }
  };
  if (app.connected && !addToSims) await guardLinkChange(go);
  else await go();
  if (ok) useSim.getState().set({ planToFly: null });
  if (ok && opts.plan) void uploadWhenReady(opts.plan);
  return ok;
}

/**
 * Plan › Fly in simulator: put the home pin on the plan's home, open Fly with
 * the Simulator drawer, and upload the plan once the started vehicle answers.
 */
export async function flyPlanInSim(items: MissionItem[]) {
  const pos = items.find((it, i) => (i === 0 || it.command === 16 || it.command === 22) && (it.x !== 0 || it.y !== 0));
  if (pos) setSimHome(pos.x, pos.y);
  useSim.getState().set({ planToFly: items });
  if (!(await goView("fly"))) return;
  useApp.getState().showDrawer("sim");
}

/**
 * Wait (up to two minutes) for the simulated vehicle and its parameters, then
 * write the plan to it. Right after boot ArduPilot can still refuse a mission
 * (MAV_MISSION_NO_SPACE while its storage starts), so a refusal is retried.
 */
async function uploadWhenReady(items: MissionItem[]) {
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const still = () => useSim.getState().pendingPlan === items;
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    if (!still()) return;
    const s = useApp.getState();
    if (s.vehicleSeen && isSimLink(s.linkUrl) && !s.paramProgress && Object.keys(s.params).length > 0) break;
    await sleep(500);
  }
  let last: unknown = null;
  for (let attempt = 0; attempt < 6 && still(); attempt++) {
    try {
      await core.missionUpload(items);
      useSim.getState().set({ pendingPlan: null });
      useApp.getState().set({ mission: items, missionDirty: false });
      useApp.getState().toast("ok", i18n.t("sim.planUploaded", { count: items.length - 1 }));
      return;
    } catch (e) {
      last = e;
      await sleep(3000);
    }
  }
  if (!still()) return;
  useSim.getState().set({ pendingPlan: null });
  if (last) useApp.getState().toast("error", errorText(last));
}

/** Stop one simulator (or all): close its link first, so nothing tries to reconnect. */
export async function stopSim(instance?: number) {
  const running = useSim.getState().running;
  const gone = running.filter((r) => instance === undefined || r.instance === instance);
  const app = useApp.getState();
  const stop = async () => {
    for (const r of gone) {
      await core.removeLink(r.url).catch(() => {});
      simLinks.delete(r.url);
    }
    await simCore.stop(instance).catch(() => {});
    useSim.getState().set({ running: await simCore.list().catch(() => []), pendingPlan: null });
  };
  // Stopping a flying simulated vehicle is a link change like any other.
  if (app.connected && gone.some((r) => r.url === app.linkUrl)) await guardLinkChange(stop);
  else await stop();
}

/** Stop and start one simulator again with the same frame and home. */
export async function restartSim(instance: number) {
  const r = useSim.getState().running.find((x) => x.instance === instance);
  if (!r) return;
  await stopSim(instance);
  const p = useSimPrefs.getState();
  const prev = { model: p.model, count: p.count };
  p.set({ model: r.model, count: 1 });
  try {
    await startSim();
  } finally {
    useSimPrefs.getState().set(prev);
  }
}

/** Refresh the list (a simulator may have exited by itself). */
export async function refreshSims() {
  const running = await simCore.list().catch(() => null);
  if (running) useSim.getState().set({ running });
}

/** "12.3 / 40.1 MB" or a percent, for the download line. */
export function progressText(p: SimProgress): string {
  if (p.stage === "launch") return i18n.t("sim.launching", { n: p.vehicle, of: p.of });
  const mb = (n: number) => (n / 1e6).toFixed(1);
  const what = p.stage === "manifest" ? i18n.t("sim.stageList") : p.stage === "sitl" ? i18n.t("sim.stageSitl") : p.stage;
  if (p.total > 0) return `${what} · ${mb(p.done)} / ${mb(p.total)} MB`;
  if (p.done > 0) return `${what} · ${mb(p.done)} MB`;
  return what;
}
