// Simulator: ArduPilot SITL started from the app, like Mission Planner's
// Simulation tab. The real autopilot code flies a simulated airframe on this
// computer; the app downloads the official build once, starts one vehicle or
// a swarm at a home picked on the Fly map, and connects to each over TCP.
// Plan's "Fly in simulator" starts one at the plan's home and uploads the plan.
import { invoke } from "./vehicleInvoke";
import { listen } from "@tauri-apps/api/event";
import { create } from "zustand";
import i18n from "../i18n";
import { core, type FleetAction, type MissionItem } from "./core";
import { errorText } from "./actions";
import { definePrefs } from "./prefs";
import { guarded, guardLinkChange } from "./safety";
import { fleetLive, jobLabel, registerJob, useFleet, vehicleName } from "./fleet";
import { hasMissionPosition, missionBlocks } from "./missionReady";
import { forgetOpenLinks } from "./savedFleets";
import { isSimLink, simLinks } from "./simLinks";
import { useApp } from "./store";
import { groundElevation } from "./offline";
import { paramValue } from "./paramNames";
import { missingTakeoff, withTakeoff } from "./mission";
import { firstGroundHit } from "./terrainProfile";
import { goView } from "./calCancel";
import { forgetResume } from "./missionResume";
import { chooseSimHome, validPos, wrapLon, type SimHome, type SimHomeFrom } from "./simHome";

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
  /** Saved home; 0,0 means none. `homeFrom` says how it was set (see simHome()). */
  lat: 0,
  lon: 0,
  /** "picked" (pin, map menu) or "plan" (Fly in simulator); "" = automatic (older versions saved here too). */
  homeFrom: "" as "" | "picked" | "plan",
  /** Home of the last real drone connected (not a simulator); 0,0 = none yet. */
  droneLat: 0,
  droneLon: 0,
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
  restart: (instance: number) => invoke<SimInstance>("sitl_restart", { instance }),
  pickBinary: () => invoke<string | null>("sitl_pick_binary"),
};

let bridged = false;
/** Load what this computer can run and listen for download progress. Safe to call often. */
export async function startSimBridge() {
  trackDroneHome();
  if (bridged) return;
  bridged = true;
  try {
    const [info, running] = await Promise.all([simCore.info(), simCore.list()]);
    useSim.getState().set({ info, running });
    for (const r of running) simLinks.set(r.url, r.sysid);
    await listen<SimProgress>("sitl-progress", (e) => useSim.getState().set({ progress: e.payload }));
    // Failures and wind: clear ones left on from an earlier run, forget stopped simulators.
    void import("./simFaults").then((m) => m.watchSimFaults());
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

/** Real drones in contact now with a home (not simulators, not lost, not demo mode). */
function liveDrones() {
  if (useApp.getState().demo) return [];
  return fleetLive.vehicles.filter((v) => v.has_home && v.health !== "lost" && !isSimLink(v.link) && validPos({ lat: v.home_lat, lon: v.home_lon }));
}

/** Home of the connected real drone (the active one first), not a simulator's. */
function liveDroneHome(): { lat: number; lon: number } | null {
  const vs = liveDrones();
  const v = vs.find((x) => x.active) ?? vs[0];
  return v ? { lat: v.home_lat, lon: v.home_lon } : null;
}

/**
 * Where the simulator starts. A spot the user picked (pin, map menu, plan)
 * wins; otherwise the connected drone's home, then the home of the last drone
 * connected (kept between runs), then a fixed town. See lib/simHome.ts.
 */
export function simHome(): SimHome {
  const p = useSimPrefs.getState();
  return chooseSimHome({
    saved: { lat: p.lat, lon: p.lon, from: p.homeFrom },
    droneHome: liveDroneHome(),
    lastDroneHome: { lat: p.droneLat, lon: p.droneLon },
  });
}

let tracking = false;
/**
 * Remember the home of the drone connected last, so the simulator can start
 * there after a restart. A drone that joins later takes over from the ones
 * already connected; the remembered one is followed while it stays in contact.
 */
export function trackDroneHome() {
  if (tracking) return;
  tracking = true;
  const seen = new Set<string>();
  let latest: string | null = null;
  const check = () => {
    const vs = liveDrones();
    const key = (v: (typeof vs)[number]) => `${v.sysid}@${v.link}`;
    for (const v of vs) {
      if (!seen.has(key(v))) latest = key(v);
    }
    // Drones out of contact can join again later as "new".
    for (const k of [...seen]) if (!vs.some((v) => key(v) === k)) seen.delete(k);
    for (const v of vs) seen.add(key(v));
    const v = vs.find((x) => key(x) === latest);
    if (!v) return;
    const p = useSimPrefs.getState();
    const lat = round7(v.home_lat);
    const lon = round7(v.home_lon);
    if (lat !== p.droneLat || lon !== p.droneLon) p.set({ droneLat: lat, droneLon: lon });
  };
  setInterval(check, 5000);
  check();
}

/** Set the home: picked by the user unless said otherwise. */
export function setSimHome(lat: number, lon: number, from: "picked" | "plan" = "picked") {
  // The map lets you pan past ±180°: wrap, or the spot would be refused as invalid.
  useSimPrefs.getState().set({ lat: round7(lat), lon: round7(wrapLon(lon)), homeFrom: from });
}

/** Forget the picked spot: the home follows the drone again. */
/** Where the simulator would start once the picked spot is forgotten ("drone", "lastDrone" or "town"). */
export function autoSimHomeFrom(): SimHomeFrom {
  const p = useSimPrefs.getState();
  return chooseSimHome({ saved: { lat: 0, lon: 0, from: "" }, droneHome: liveDroneHome(), lastDroneHome: { lat: p.droneLat, lon: p.droneLon } }).from;
}

export function autoSimHome() {
  useSimPrefs.getState().set({ homeFrom: "" });
}

export type { SimHomeFrom };
const round7 = (v: number) => Math.round(v * 1e7) / 1e7;

/** Running simulators' links. */
export { isSimLink };

/**
 * System ids of real vehicles this app knows: in the fleet or offered now,
 * remembered as paired, given a name or colour, or picked as a video's
 * vehicle. No simulator gets one of them: names, colours and video picks are
 * kept by system id, so a simulator with a real drone's id would look like it.
 */
export function realVehicleIds(): number[] {
  const s = useApp.getState().settings;
  const f = useFleet.getState();
  // The ground station's own id is no vehicle's either.
  const ids = new Set<number>([...s.paired, s.gcsSysid]);
  for (const k of Object.keys(s.vehicleMeta ?? {})) ids.add(Number(k));
  for (const v of Object.values(s.videoVehicle ?? {})) ids.add(v);
  for (const v of f.vehicles) if (!v.sim && !isSimLink(v.link)) ids.add(v.sysid);
  for (const c of f.pairing.candidates) if (!isSimLink(c.link)) ids.add(c.sysid);
  return [...ids].filter((n) => Number.isInteger(n) && n >= 1 && n <= 250).sort((a, b) => a - b);
}

/**
 * Start the simulator with the saved options (count vehicles) and connect to
 * each one. The first replaces the current link unless simulators are
 * already connected (asked first while anything is armed); the others join
 * next to it.
 */
export async function startSim(opts: { plan?: MissionItem[] } = {}): Promise<boolean> {
  const sim = useSim.getState();
  if (sim.starting) return false;
  if (!opts.plan && sim.planToFly) opts = { plan: sim.planToFly };
  const p = useSimPrefs.getState();
  // Prepared for the model it starts as now, not the one picked when the plan came.
  if (opts.plan) opts = { plan: prepareSimPlan(opts.plan, simClass()) };
  const home = simHome();
  sim.set({ starting: true, error: null, progress: null });
  let started: SimInstance[] = [];
  try {
    const alt = (await groundElevation(home.lat, home.lon).catch(() => null)) ?? 0;
    started = await simCore.start({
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
      avoidSysids: realVehicleIds(),
    });
    for (const s of started) simLinks.set(s.url, s.sysid);
    // A fresh simulator has flown nothing: no "Resume mission" left over from
    // an earlier vehicle with its system id.
    forgetResume(started.map((s) => s.sysid));
    const [first, ...rest] = started;
    // Decided now, not before the download: the links may have changed meanwhile.
    const app = useApp.getState();
    // Each link takes its own simulator only (by system id), never another sender.
    if (app.connected && isSimLink(app.linkUrl)) await core.addLink(first.url, false, first.sysid);
    else {
      const replace = async () => {
        // A simulator replaces the link set: next start doesn't reopen it.
        forgetOpenLinks();
        if (useApp.getState().connected) await core.disconnect().catch(() => {});
        await core.connect(first.url, false, first.sysid);
      };
      const ok = app.connected ? await guardLinkChange(replace) : (await replace(), true);
      if (!ok) {
        // Kept the current link: the new simulators go again.
        for (const s of started) {
          simLinks.delete(s.url);
          await simCore.stop(s.instance).catch(() => {});
        }
        useSim.getState().set({ running: await simCore.list().catch(() => []) });
        return false;
      }
    }
    for (const s of rest) await core.addLink(s.url, false, s.sysid);
    useSim.getState().set({ running: await simCore.list(), planToFly: null });
    useApp.getState().toast("ok", i18n.t("sim.started", { count: started.length }));
  } catch (e) {
    const msg = errorText(e);
    useSim.getState().set({ error: msg });
    useApp.getState().toast("error", msg);
    return false;
  } finally {
    useSim.getState().set({ starting: false, progress: null });
  }
  if (opts.plan && started[0]) void uploadWhenReady(opts.plan, started[0]);
  return true;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Wait (up to two minutes) for the started simulator's vehicle, then write the
 * plan to it, and only to it (by its system id, whichever vehicle is active).
 * Right after boot ArduPilot can still refuse a mission (MAV_MISSION_NO_SPACE
 * while its storage starts), so a failure is retried.
 */
async function uploadWhenReady(items: MissionItem[], target: SimInstance) {
  useSim.getState().set({ pendingPlan: items });
  const still = () => useSim.getState().pendingPlan === items && useSim.getState().running.some((r) => r.instance === target.instance && r.sysid === target.sysid);
  const heard = () => fleetLive.vehicles.some((v) => v.sysid === target.sysid && v.link === target.url);
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline && still() && !(heard() && !useApp.getState().paramProgress)) await sleep(500);
  // Give its mission storage a moment after boot.
  if (still() && heard()) await sleep(2000);
  let failed = !heard();
  for (let attempt = 0; attempt < 6 && still() && heard(); attempt++) {
    const action: FleetAction = { kind: "uploadMission", missions: [[target.sysid, items]] };
    try {
      const id = await core.fleetRun(action, [target.sysid]);
      registerJob(id, "uploadMission", jobLabel(action), [target.sysid], action);
      let state = "pending";
      const until = Date.now() + 30_000;
      while (Date.now() < until && still()) {
        state = useFleet.getState().jobs[id]?.rows[target.sysid]?.state ?? "pending";
        if (state === "done" || state === "failed" || state === "skipped") break;
        await sleep(300);
      }
      if (state === "done") {
        useSim.getState().set({ pendingPlan: null });
        const app = useApp.getState();
        if (app.t?.sysid === target.sysid) app.set({ mission: items, missionDirty: false });
        app.toast("ok", i18n.t("sim.planUploaded", { count: items.length - 1 }));
        await enableAutoland(items, target);
        void announceReady(target);
        return;
      }
      failed = true;
    } catch {
      failed = true;
    }
    await sleep(3000);
  }
  if (useSim.getState().pendingPlan !== items) return;
  useSim.getState().set({ pendingPlan: null });
  if (failed) useApp.getState().toast("error", i18n.t("sim.planFailed"));
}

/** MAV_CMD_DO_LAND_START: where a landing sequence begins. */
const DO_LAND_START = 189;

/**
 * ArduPlane refuses to arm with a landing sequence in its mission while
 * RTL_AUTOLAND is 0 ("PreArm: DO_LAND_START set and RTL_AUTOLAND disable"),
 * and a plan made without the vehicle can't have set it. On the simulator,
 * which is ours, turn it on (2: Return flies the landing sequence) and say so.
 */
async function enableAutoland(items: MissionItem[], target: SimInstance) {
  if (!items.some((it) => it.command === DO_LAND_START)) return;
  // Still our simulator on its own link, and the vehicle whose parameters the app holds.
  const v = fleetLive.vehicles.find((x) => x.sysid === target.sysid && x.link === target.url);
  if (!v || !isSimLink(v.link) || !useSim.getState().running.some((r) => r.sysid === target.sysid && r.url === target.url)) return;
  if (v.firmware !== "ardupilot" || v.class !== "plane") return;
  const app = useApp.getState();
  if (app.t?.sysid !== target.sysid) {
    app.toast("warn", i18n.t("sim.autolandOff"));
    return;
  }
  // Only "off" (0) is refused with a landing sequence; 1-3 are the user's choice of how Return lands.
  if (paramValue(app.params, "RTL_AUTOLAND", "ardupilot") !== 0) return;
  // A QuadPlane that returns in VTOL (Q_RTL_MODE) won't arm with RTL_AUTOLAND set either: leave it to the user.
  const qRtl = paramValue(app.params, "Q_ENABLE", "ardupilot") === 1 ? paramValue(app.params, "Q_RTL_MODE", "ardupilot") : 0;
  if (qRtl !== undefined && qRtl !== 0) {
    app.toast("warn", i18n.t("sim.autolandOff"));
    return;
  }
  try {
    // ArduPilot answers a refused write with the old value.
    const got = await core.setParam("RTL_AUTOLAND", 2, target.sysid);
    if (got === 2) app.toast("info", i18n.t("sim.autolandSet"));
    else app.toast("warn", i18n.t("sim.autolandOff"));
  } catch (e) {
    app.toast("warn", i18n.t("sim.autolandFailed", { error: errorText(e) }));
  }
}

/** MAV_SYS_STATUS_PREARM_CHECK: the autopilot's pre-arm checks pass. */
const PREARM_CHECK = 1 << 28;

/**
 * Say once when the simulated vehicle can start its mission: its position
 * estimate uses GPS (about 40 s after start; AUTO is refused before) and its
 * pre-arm checks pass ("Gyros inconsistent" right after start). Up to two minutes.
 */
async function announceReady(target: SimInstance) {
  const until = Date.now() + 120_000;
  while (Date.now() < until && useSim.getState().running.some((r) => r.instance === target.instance && r.sysid === target.sysid)) {
    const t = useApp.getState().t;
    if (t?.sysid === target.sysid) {
      if (t.armed) return;
      const prearm = (t.sensors_present & PREARM_CHECK) === 0 || (t.sensors_health & PREARM_CHECK) !== 0;
      if (prearm && missionBlocks(t).length === 0 && hasMissionPosition(t)) {
        useApp.getState().toast("ok", i18n.t("sim.readyToFly", { name: vehicleName(target.sysid) }));
        return;
      }
    }
    await sleep(1000);
  }
}

/** Any of these simulated vehicles armed now. */
const anyArmed = (gone: SimInstance[]) => fleetLive.vehicles.some((v) => v.armed && gone.some((g) => g.sysid === v.sysid && g.url === v.link));

/** Stop one simulator (or all): close its link first, so nothing tries to reconnect. Asks first while one of them is armed. */
export async function stopSim(instance?: number): Promise<boolean> {
  const gone = useSim.getState().running.filter((r) => instance === undefined || r.instance === instance);
  const stop = async () => {
    for (const r of gone) {
      await core.removeLink(r.url).catch(() => {});
      simLinks.delete(r.url);
    }
    await simCore.stop(instance).catch(() => {});
    useSim.getState().set({ running: await simCore.list().catch(() => []), pendingPlan: null });
  };
  return guarded({ kind: "switchLink" }, anyArmed(gone), stop);
}

/** Stop one simulator and start it again as the same vehicle (same frame, home, ID and parameters), then reconnect. */
export async function restartSim(instance: number): Promise<boolean> {
  const r = useSim.getState().running.find((x) => x.instance === instance);
  if (!r) return false;
  return guarded({ kind: "switchLink" }, anyArmed([r]), async () => {
    await core.removeLink(r.url).catch(() => {});
    try {
      const again = await simCore.restart(instance);
      simLinks.set(again.url, again.sysid);
      if (useApp.getState().connected) await core.addLink(again.url, false, again.sysid);
      else await core.connect(again.url, false, again.sysid);
    } catch (e) {
      useApp.getState().toast("error", errorText(e));
    }
    useSim.getState().set({ running: await simCore.list().catch(() => []) });
  });
}

/** The class of vehicle the simulator starts as (the model picked in the drawer). */
function simClass(): SimClass | null {
  const { info } = useSim.getState();
  const model = useSimPrefs.getState().model;
  return info?.frames.find((f) => f.model === model)?.class ?? null;
}

/**
 * Plan › Fly in simulator: home the sim at the plan's start and open the
 * drawer. The plan's home row becomes that spot too (a plan made without a
 * vehicle has none, 0°, 0°). The rest waits for Start, when the model is
 * final (prepareSimPlan).
 */
export async function flyPlanInSim(items: MissionItem[]) {
  const pos = items.find((it, i) => (i === 0 || it.command === 16 || it.command === 22) && (it.x !== 0 || it.y !== 0));
  if (pos) setSimHome(pos.x, pos.y, "plan");
  let plan = items;
  if (pos && plan[0] && plan[0].x === 0 && plan[0].y === 0) plan = [{ ...plan[0], x: pos.x, y: pos.y }, ...plan.slice(1)];
  useSim.getState().set({ planToFly: plan });
  if (!(await goView("fly"))) return;
  useApp.getState().showDrawer("sim");
}

/** Same rows as far as flying goes (home row and numbering aside). */
function sameRoute(a: MissionItem[], b: MissionItem[]): boolean {
  const key = (items: MissionItem[]) => JSON.stringify(items.slice(1).map(({ seq: _s, ...rest }) => rest));
  return a.length === b.length && key(a) === key(b);
}

/**
 * The plan as the simulator will fly it, for the model it starts as: an
 * aircraft plan without a takeoff gets one (a VTOL takeoff on a QuadPlane),
 * since ArduCopter won't start it from the ground; and a flight route that
 * runs into the ground is pointed out, as the simulator flies over real
 * terrain and crashes there like a drone would. Ground and water vehicles
 * get neither. The plan given is left as it was (the user's own items).
 */
export function prepareSimPlan(plan: MissionItem[], cls: SimClass | null): MissionItem[] {
  const ground = cls === "rover" || cls === "sub";
  if (ground) return plan;
  const app = useApp.getState();
  let out = plan;
  if (missingTakeoff(plan, "ardupilot", cls === "plane" || cls === "vtol" ? "plane" : "copter")) {
    out = withTakeoff(plan, "ardupilot", cls === "vtol");
    // The Plan shows what the simulator flies, when it shows this plan.
    if (app.mission.length > 1 && sameRoute(app.mission, plan)) {
      // Row 1 is the new takeoff: the picked row moves down with its item.
      const sel = app.selectedWp;
      app.set({ mission: out, missionDirty: true, selectedWp: sel !== null && sel >= 1 ? sel + 1 : sel });
    }
    app.toast("info", i18n.t(cls === "vtol" ? "sim.addedTakeoffVtol" : cls === "plane" ? "sim.addedTakeoffPlane" : "sim.addedTakeoff", { alt: out[1].z }));
  }
  void firstGroundHit(out, groundElevation).then((hit) => {
    if (hit) useApp.getState().toast("warn", i18n.t("sim.intoTerrain", { n: hit.seq, m: Math.max(1, Math.round(-hit.clearance)) }));
  });
  return out;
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
