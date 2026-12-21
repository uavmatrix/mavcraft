// Simulator: ArduPilot or PX4 SITL started from the app, like Mission
// Planner's Simulation tab. The real autopilot code flies a simulated airframe
// on this computer; the app downloads the build once (ArduPilot's official
// one; PX4 with its built-in SIH simulator, built by this project, in WSL on
// Windows), starts one vehicle or a swarm at a home picked on the Fly map,
// and connects to each over TCP.
// Plan's "Fly in simulator" starts one at the plan's home and uploads the plan.
import { invoke } from "./vehicleInvoke";
import { listen } from "@tauri-apps/api/event";
import { create } from "zustand";
import i18n from "../i18n";
import { core, type FleetAction, type MissionItem } from "./core";
import { errorText } from "./actions";
import { definePrefs } from "./prefs";
import { guarded, guardLinkChange } from "./safety";
import { fleetLive, jobLabel, registerJob, useFleet, vehicleMetaOf, vehicleName } from "./fleet";
import { metaLink, metaSysid } from "./vehicleMetaKey";
import { hasMissionPosition, missionBlocks } from "./missionReady";
import { forgetOpenLinks } from "./savedFleets";
import { isSimLink, simLinks } from "./simLinks";
import { useApp } from "./store";
import { groundElevation } from "./offline";
import { paramValue } from "./paramNames";
import { missingTakeoff, px4MissionNeeds, withTakeoff } from "./mission";
import { firstGroundHit } from "./terrainProfile";
import { goView } from "./calCancel";
import { forgetResume } from "./missionResume";
import { chooseSimHome, validPos, wrapLon, type SimHome, type SimHomeFrom } from "./simHome";

export type SimClass = "multirotor" | "plane" | "vtol" | "heli" | "rover" | "sub";
export type SimProgram = "copter" | "heli" | "plane" | "rover" | "sub" | "px4";
export type SimAutopilot = "ardupilot" | "px4";
export const SIM_AUTOPILOTS: SimAutopilot[] = ["ardupilot", "px4"];
export type SimChannel = "stable" | "beta" | "dev";
export type SimHost = "windows" | "linux-x64" | "linux-arm" | "mac" | "other";
export const SIM_CLASSES: SimClass[] = ["multirotor", "plane", "vtol", "heli", "rover", "sub"];
export const SIM_SPEEDS = [1, 2, 5, 10];

export interface SimFrame {
  model: string;
  class: SimClass;
  program: SimProgram;
  autopilot: SimAutopilot;
}

export interface SimInfo {
  host: SimHost;
  programs: SimProgram[];
  frames: SimFrame[];
  maxInstances: number;
  /** The PX4 release PX4 frames run ("v1.18.0"). */
  px4Version: string;
}

export interface SimInstance {
  instance: number;
  sysid: number;
  url: string;
  model: string;
  autopilot: SimAutopilot;
  version: string | null;
  channel: SimChannel | null;
  alive: boolean;
  pid: number;
}

/**
 * The name a running simulator goes by everywhere: the same one the Fleet
 * panel, map and top bar show ("Sim 2" = instance + 1, or the name the user
 * gave it), never its MAVLink id.
 */
export function simName(r: Pick<SimInstance, "instance" | "sysid">): string {
  if (vehicleMetaOf(r.sysid)?.name || useFleet.getState().vehicles.some((v) => v.sysid === r.sysid)) return vehicleName(r.sysid);
  return i18n.t("sim.vehicleName", { n: r.instance + 1 });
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
  /** The model's autopilot, kept so the picker shows it before the frame list loads. */
  autopilot: "ardupilot" as SimAutopilot,
  model: "quad",
  channel: "stable" as SimChannel,
  heading: 0,
  speedup: 1,
  count: 1,
  wipe: false,
  /** ArduPilot SITL command-line words ("--rate 400"). */
  extra: "",
  /** A SITL the user built; empty: download ArduPilot's. */
  binary: "",
  useBinary: false,
  /** PX4's own: parameters as NAME=VALUE, and a PX4 build of the user's
   * (bin/px4). Kept apart from ArduPilot's so switching autopilot never
   * hands one the other's words or program. */
  px4Extra: "",
  px4Binary: "",
  px4UseBinary: false,
  /** Saved home; 0,0 means none. `homeFrom` says how it was set (see simHome()). */
  lat: 0,
  lon: 0,
  /** "picked" (pin, map menu) or "plan" (Fly in simulator); "" = automatic (older versions saved here too). */
  homeFrom: "" as "" | "picked" | "plan",
  /** Home of the last real drone connected (not a simulator); 0,0 = none yet. */
  droneLat: 0,
  droneLon: 0,
});

/** Extra words and the own build for one autopilot. */
export interface SimOwn {
  extra: string;
  binary: string;
  useBinary: boolean;
}

type SimPrefs = ReturnType<typeof useSimPrefs.getState>;

/** The extra words and own build set for `autopilot`. */
export function simOwn(p: Pick<SimPrefs, "extra" | "binary" | "useBinary" | "px4Extra" | "px4Binary" | "px4UseBinary">, autopilot: SimAutopilot): SimOwn {
  return autopilot === "px4"
    ? { extra: p.px4Extra, binary: p.px4Binary, useBinary: p.px4UseBinary }
    : { extra: p.extra, binary: p.binary, useBinary: p.useBinary };
}

/** Change the extra words or own build of `autopilot` only. */
export function setSimOwn(autopilot: SimAutopilot, patch: Partial<SimOwn>) {
  const p = useSimPrefs.getState();
  if (autopilot === "px4") {
    p.set({
      ...(patch.extra !== undefined ? { px4Extra: patch.extra } : {}),
      ...(patch.binary !== undefined ? { px4Binary: patch.binary } : {}),
      ...(patch.useBinary !== undefined ? { px4UseBinary: patch.useBinary } : {}),
    });
  } else p.set(patch);
}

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

/** Frames of one class and autopilot, in the core's order (the first is the class default). */
export const framesOf = (info: SimInfo | null, c: SimClass, autopilot: SimAutopilot = "ardupilot") =>
  (info?.frames ?? []).filter((f) => f.class === c && (f.autopilot ?? "ardupilot") === autopilot);

/** Whether `c` can start here with `autopilot`: a download exists, or the user's own build is used. */
export function classAvailable(info: SimInfo | null, c: SimClass, useBinary: boolean, autopilot: SimAutopilot = "ardupilot"): boolean {
  if (!info) return false;
  const frames = framesOf(info, c, autopilot);
  if (frames.length === 0) return false;
  // On Windows PX4 runs the download in WSL; a build of the user's own can't be used.
  if (useBinary) return !(autopilot === "px4" && info.host === "windows");
  return frames.some((f) => info.programs.includes(f.program));
}

/** The autopilot of a simulator model ("px4-quadx" is PX4). */
export const autopilotOf = (info: SimInfo | null, model: string): SimAutopilot =>
  info?.frames.find((f) => f.model === model)?.autopilot ?? (model.startsWith("px4-") ? "px4" : "ardupilot");

/**
 * Switch the drawer to `autopilot`: the same class of vehicle when it has
 * one (a PX4 quad for an ArduPilot quad), else that autopilot's first class.
 */
export function pickAutopilot(info: SimInfo | null, autopilot: SimAutopilot) {
  const p = useSimPrefs.getState();
  if (!info) return p.set({ autopilot });
  const cls = info.frames.find((f) => f.model === p.model)?.class ?? "multirotor";
  const frame = framesOf(info, cls, autopilot)[0] ?? info.frames.find((f) => f.autopilot === autopilot);
  p.set({ autopilot, ...(frame ? { model: frame.model } : {}) });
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

/** Heading the simulator starts with: PX4's simulator always starts facing north. */
export function simHeading(): number {
  const p = useSimPrefs.getState();
  return autopilotOf(useSim.getState().info, p.model) === "px4" ? 0 : p.heading;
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

/** Addresses of the built-in simulators, the demo and replayed logs. */
const PRETEND_LINK = /^(tcpout:127\.0\.0\.1:|udpin:127\.0\.0\.1:|replay:)/;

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
  for (const k of Object.keys(s.vehicleMeta ?? {})) {
    // A name given on a simulator's own link is no real drone's, nor one given
    // in the demo or a replayed log. By address too: after a restart nothing
    // else tells that the link was a simulator's. A real drone heard over a
    // forwarder on this computer is among the paired ones above.
    const link = metaLink(k);
    if (link === null || !(isSimLink(link) || PRETEND_LINK.test(link))) ids.add(metaSysid(k));
  }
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
  if (opts.plan) opts = { plan: prepareSimPlan(opts.plan, simClass(), autopilotOf(sim.info, p.model)) };
  const home = simHome();
  const autopilot = autopilotOf(sim.info, p.model);
  // Every simulator of a swarm takes the plan, also those the app doesn't show.
  const own = simOwn(p, autopilot);
  const px4 = autopilot === "px4" ? px4StartExtra(own.extra, opts.plan) : { extra: own.extra, relaxed: false };
  sim.set({ starting: true, error: null, progress: null });
  let started: SimInstance[] = [];
  try {
    const alt = (await groundElevation(home.lat, home.lon).catch(() => null)) ?? 0;
    started = await simCore.start({
      model: p.model,
      lat: home.lat,
      lon: home.lon,
      alt: Math.round(alt * 10) / 10,
      heading: simHeading(),
      speedup: p.speedup,
      wipe: p.wipe,
      count: Math.max(1, Math.round(p.count)),
      extra: px4.extra,
      channel: p.channel,
      // The drawer hides the own-build choice where PX4 can't use one (Windows).
      binary: own.useBinary && !(autopilot === "px4" && sim.info?.host === "windows") ? own.binary : null,
      avoidSysids: realVehicleIds(),
    });
    for (const s of started) simLinks.set(s.url, s.sysid);
    if (px4.relaxed) useApp.getState().toast("info", i18n.t("sim.px4.landingRelaxed"));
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
  if (still() && heard()) await relaxPx4Landing(items, target);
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

/**
 * PX4 refuses a plane's or VTOL's mission without a landing (and takeoff)
 * by default (MIS_TKO_LAND_REQ), which a quick test plan rarely has. On the
 * simulator, which is ours, drop the rule for a plan it would refuse and say
 * so; a plan that meets it keeps it.
 */
async function relaxPx4Landing(items: MissionItem[], target: SimInstance) {
  if (target.autopilot !== "px4") return;
  const v = fleetLive.vehicles.find((x) => x.sysid === target.sysid && x.link === target.url);
  if (!v || v.firmware !== "px4") return;
  // The parameters the app holds are the active vehicle's.
  const app = useApp.getState();
  if (app.t?.sysid !== target.sysid) return;
  if (!px4MissionNeeds(paramValue(app.params, "MIS_TKO_LAND_REQ", "px4"), items)) return;
  try {
    await core.setParam("MIS_TKO_LAND_REQ", 0, target.sysid);
    useApp.getState().toast("info", i18n.t("sim.px4.landingRelaxed"));
  } catch (e) {
    useApp.getState().toast("warn", errorText(e));
  }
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

/**
 * Stop and Restart run one after the other. Otherwise Stop all pressed while
 * a restart is under way removes the links, the restart then opens its link
 * again, and Stop kills the simulator under it: a link left reconnecting to
 * nothing.
 */
let simOps: Promise<unknown> = Promise.resolve();
function oneAtATime<T>(op: () => Promise<T>): Promise<T> {
  const next = simOps.then(op, op);
  simOps = next.catch(() => {});
  return next;
}

/** Stop one simulator (or all): close its link first, so nothing tries to reconnect. Asks first while one of them is armed. */
export async function stopSim(instance?: number): Promise<boolean> {
  return oneAtATime(async () => {
    // What runs now, from the simulator list itself (a restart that finished
    // meanwhile has a new link; a poll during it may have left it out).
    const running = await simCore.list().catch(() => useSim.getState().running);
    const gone = running.filter((r) => instance === undefined || r.instance === instance);
    // Armed now, not when Stop was pressed: it may have armed while waiting.
    return guarded({ kind: "switchLink" }, anyArmed(gone), async () => {
      // Failures and wind injected into it go back to normal first (SITL keeps them).
      const faults = await import("./simFaults").catch(() => null);
      // All at once: timers end together and Stop all waits at most one deadline.
      await Promise.all(gone.map((r) => faults?.undoBeforeStop(r)));
      for (const r of gone) {
        await core.removeLink(r.url).catch(() => {});
        simLinks.delete(r.url);
      }
      await simCore.stop(instance).catch(() => {});
      useSim.getState().set({ running: await simCore.list().catch(() => []), pendingPlan: null });
    });
  });
}

/** Stop one simulator and start it again as the same vehicle (same frame, home, ID and parameters), then reconnect. */
export async function restartSim(instance: number): Promise<boolean> {
  return oneAtATime(async () => {
    // Stopped while waiting for its turn: nothing to restart.
    const running = await simCore.list().catch(() => useSim.getState().running);
    const r = running.find((x) => x.instance === instance);
    if (!r) return false;
    return guarded({ kind: "switchLink" }, anyArmed([r]), async () => {
      // It comes back as the same vehicle without the failures injected into it.
      await (await import("./simFaults").catch(() => null))?.undoBeforeStop(r);
      await core.removeLink(r.url).catch(() => {});
      try {
        const again = await simCore.restart(instance);
        simLinks.set(again.url, again.sysid);
        if (useApp.getState().connected) await core.addLink(again.url, false, again.sysid);
        else await core.connect(again.url, false, again.sysid);
      } catch (e) {
        // Stopped while it restarted: that's what the user asked for.
        if ((e as { code?: string } | null)?.code !== "sitl_stopped") useApp.getState().toast("error", errorText(e));
      }
      useSim.getState().set({ running: await simCore.list().catch(() => []) });
    });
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
export function prepareSimPlan(plan: MissionItem[], cls: SimClass | null, autopilot: SimAutopilot = "ardupilot"): MissionItem[] {
  const ground = cls === "rover" || cls === "sub";
  if (ground) return plan;
  const app = useApp.getState();
  let out = plan;
  // PX4 takes off by itself into a multicopter mission, but its planes and VTOLs need a takeoff item; ArduPilot's rule is missingTakeoff.
  const needsTakeoff =
    autopilot === "px4"
      ? cls !== "multirotor" && px4MissionNeeds(1, plan) !== null
      : missingTakeoff(plan, "ardupilot", cls === "plane" || cls === "vtol" ? "plane" : "copter");
  if (needsTakeoff) out = withTakeoff(plan, autopilot, cls === "vtol");
  if (autopilot === "px4") out = placePx4Takeoff(out);
  // The Plan shows what the simulator flies, when it shows this plan.
  if (out !== plan && app.mission.length > 1 && sameRoute(app.mission, plan)) {
    // A new takeoff is row 1: the picked row moves down with its item.
    const sel = app.selectedWp;
    app.set({ mission: out, missionDirty: true, selectedWp: needsTakeoff && sel !== null && sel >= 1 ? sel + 1 : sel });
  }
  if (needsTakeoff) {
    // The VTOL text names a QuadPlane (ArduPilot's); a PX4 VTOL gets the plane's.
    const key = cls === "vtol" && autopilot !== "px4" ? "sim.addedTakeoffVtol" : cls === "plane" || cls === "vtol" ? "sim.addedTakeoffPlane" : "sim.addedTakeoff";
    app.toast("info", i18n.t(key, { alt: out[1].z }));
  }
  void firstGroundHit(out, groundElevation).then((hit) => {
    if (hit) useApp.getState().toast("warn", i18n.t("sim.intoTerrain", { n: hit.seq, m: Math.max(1, Math.round(-hit.clearance)) }));
  });
  return out;
}

/** NAV_TAKEOFF and NAV_VTOL_TAKEOFF. */
const TAKEOFFS = new Set([22, 84]);

/**
 * PX4 flies a takeoff towards the takeoff's own position: one without a
 * position (0°, 0°, as Plan's Add takeoff makes it) is "far from home" and
 * refused, and home itself goes nowhere. Such takeoffs get the first
 * waypoint's position; one placed by the user is kept. Returns `items` itself
 * when nothing changed.
 */
export function placePx4Takeoff(items: MissionItem[]): MissionItem[] {
  const to = items.slice(1).find((it) => it.command === 16 && (it.x !== 0 || it.y !== 0));
  if (!to) return items;
  let changed = false;
  const out = items.map((it, i) => {
    if (i === 0 || !TAKEOFFS.has(it.command) || it.x !== 0 || it.y !== 0) return it;
    changed = true;
    return { ...it, x: to.x, y: to.y };
  });
  return changed ? out : items;
}

/**
 * The PX4 parameters a start adds to the drawer's extra field: a plan flown
 * there without a landing (or takeoff) would be refused by PX4's
 * MIS_TKO_LAND_REQ, so the simulator starts with it off, unless the user set
 * it there themselves.
 */
export function px4StartExtra(extra: string, plan: MissionItem[] | undefined): { extra: string; relaxed: boolean } {
  if (!plan || /(^|\s)MIS_TKO_LAND_REQ=/.test(extra) || px4MissionNeeds(3, plan) === null) return { extra, relaxed: false };
  return { extra: `${extra.trim()} MIS_TKO_LAND_REQ=0`.trim(), relaxed: true };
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
  const named: Record<string, string> = { manifest: "sim.stageList", sitl: "sim.stageSitl", unpack: "sim.stageUnpack", wsl: "sim.stageWsl" };
  const what = named[p.stage] ? i18n.t(named[p.stage]) : p.stage;
  if (p.total > 0) return `${what} · ${mb(p.done)} / ${mb(p.total)} MB`;
  if (p.done > 0) return `${what} · ${mb(p.done)} MB`;
  return what;
}
