// "Send to fleet" in the Plan view: which vehicles get the plan, the pattern
// options (kept between sessions), the computed plan the card and the map
// layer share, and sending it: one upload job, then one spaced start.
import { create } from "zustand";
import i18n from "../i18n";
import { core, type FleetAction, type FleetVehicle } from "./core";
import { distanceM } from "./geo";
import { definePrefs } from "./prefs";
import { useApp } from "./store";
import { registerJob, useFleet } from "./fleet";
import { fenceUnion, useGeo } from "./geofence";
import { paramValue, type Params } from "./paramNames";
import { CMD } from "./mission";
import { heightAboveHome } from "./missionSync";
import { MAX_GAP } from "./fleetPlan";
import { SYNC_DEFAULTS, planSync, returnModel, returnParams, type SyncOptions, type SyncPlan, type SyncRow } from "./missionSync";
import { errorText } from "./actions";
import { forgetVehicle } from "./planOnVehicle";
import { useSurvey } from "./surveyState";
import { useLanding } from "./landingState";
import { useDelivery } from "./deliveryState";

type Saved = Omit<SyncOptions, "speed">;
const SAVED_DEFAULTS: Saved = { pattern: SYNC_DEFAULTS.pattern, side: SYNC_DEFAULTS.side, spread: SYNC_DEFAULTS.spread, altStep: SYNC_DEFAULTS.altStep, gap: SYNC_DEFAULTS.gap, minSep: SYNC_DEFAULTS.minSep };
export const useSyncPrefs = definePrefs<Saved>("fleetMission", SAVED_DEFAULTS);

interface FleetMissionState {
  open: boolean;
  /** Vehicles picked to get the plan. */
  targets: number[];
  plan: SyncPlan | null;
  /** The upload job, then the start job (fleet job ids). */
  uploadJob: number | null;
  startJob: number | null;
  /** The plan the upload carried, so a later edit shows it needs sending again. */
  sent: string | null;
  set: (p: Partial<Omit<FleetMissionState, "set">>) => void;
}

export const useFleetMission = create<FleetMissionState>()((set) => ({
  open: false,
  targets: [],
  plan: null,
  uploadJob: null,
  startJob: null,
  sent: null,
  set: (p) => set(p),
}));

export function openFleetMission() {
  const f = useFleet.getState();
  // Start with the selected vehicles, else all of them.
  const targets = f.selection.length > 1 ? f.selection : f.vehicles.map((v) => v.sysid);
  useFleetMission.getState().set({ open: true, targets, uploadJob: null, startJob: null, sent: null });
  returns.clear();
  recompute();
}

// What the vehicles say about their Return (`returnParams`), by vehicle: read
// from each one's own link when it joins the plan, since the app holds the
// active vehicle's parameters only. One that doesn't answer is asked again
// after a while; until it does, the check takes its firmware's defaults and
// the card says so.
interface OwnReturn {
  /** What it was asked for, and as what kind of vehicle. */
  as: string;
  params: Params;
  /** Asked, and no answer: when it is asked again (Date.now() ms). */
  retry: number | null;
  /** Times it was asked. */
  tries: number;
}
const returns = new Map<number, OwnReturn>();
/** Wait before asking again, twice as long every time. */
const retryAt = (tries: number) => Date.now() + 10_000 * 2 ** Math.min(tries - 1, 5);
const returnKey = (v: FleetVehicle) => JSON.stringify([v.firmware, v.class, v.vtol, v.mav_type, v.link]);
function askReturn(v: FleetVehicle) {
  const names = returnParams(v);
  const as = returnKey(v);
  const had = returns.get(v.sysid);
  if (!names.length || (had?.as === as && (had.retry === null || Date.now() < had.retry))) return;
  // Not heard, or only over a satellite link: nothing to ask.
  const mute = v.health === "lost" || v.high_latency;
  const tries = had?.as === as ? had.tries + 1 : 1;
  const own: OwnReturn = { as, params: {}, retry: mute || tries > 1 ? retryAt(tries) : null, tries };
  returns.set(v.sysid, own);
  if (mute) return;
  const done = (got: Record<string, number>) => {
    if (returns.get(v.sysid) !== own) return;
    own.params = Object.fromEntries(Object.entries(got).map(([n, value]) => [n, { value }]));
    // The first name is the return height.
    own.retry = names[0] in got ? null : retryAt(tries);
    recompute();
  };
  core.vehicleParams(v.sysid, names).then(done, () => done({}));
}

export function closeFleetMission() {
  useFleetMission.getState().set({ open: false, plan: null });
}

/** Options with the plan speed from the Plan toolbar. */
export function syncOptions(): SyncOptions {
  const p = useSyncPrefs.getState();
  const saved = Object.fromEntries(Object.keys(SAVED_DEFAULTS).map((k) => [k, p[k as keyof Saved]])) as Saved;
  return { ...saved, speed: useApp.getState().settings.planSpeed };
}

// Vehicles move a little all the time; only a real change of where they
// stand (or of anything else) recomputes the plan.
let lastKey = "";
let lastInputs = "";
export function recompute(force = false) {
  const st = useFleetMission.getState();
  if (!st.open) return;
  const vs = useFleet.getState().vehicles.filter((v) => st.targets.includes(v.sysid));
  const mission = useApp.getState().mission;
  const zones = useGeo.getState().zones;
  const o = syncOptions();
  const { t, params, paramsOf } = useApp.getState();
  // The active one's are here already, and stay known when another becomes active.
  const active = vs.find((v) => v.sysid === paramsOf);
  if (active && Object.keys(params).length) returns.set(active.sysid, { as: returnKey(active), params, retry: null, tries: 0 });
  if (mission.some((it) => it.command === CMD.NAV_RETURN_TO_LAUNCH)) vs.forEach(askReturn);
  const back = (v: FleetVehicle) => returnModel(v, returns.get(v.sysid)?.params);
  const guessed = (v: FleetVehicle) => !!returns.get(v.sysid)?.retry;
  // The fence option is read from the active vehicle only; the others get the autopilots' default.
  const unionOn = t && fenceUnion(t.firmware, paramValue(params, "FENCE_OPTIONS", t.firmware)) ? t.sysid : null;
  const inputs = JSON.stringify([mission, zones, o, st.targets]);
  const key = JSON.stringify([
    inputs,
    unionOn,
    vs.map((v) => [back(v), guessed(v)]),
    vs.map((v) => [v.sysid, v.lat.toFixed(5), v.lon.toFixed(5), v.has_position, v.health, v.armed, v.mode, v.gps_fix, Math.round(v.battery_remaining / 5), v.home_lat.toFixed(5), v.home_lon.toFixed(5)]),
  ]);
  if (!force && key === lastKey && st.plan) return;
  lastKey = key;
  lastInputs = inputs;
  st.set({ plan: keepSentRoutes(planSync(mission, vs, o, zones, (sysid) => sysid === unionOn, back, guessed), inputs, vs) });
}

// The routes as they were sent, by vehicle, and what they were laid out from.
let sentRoutes: { inputs: string; rows: Map<number, SyncRow> } | null = null;

/**
 * Once a plan is sent, each vehicle keeps the route it was sent while it
 * flies it or still stands where it starts. The routes are laid out from
 * where the vehicles stand, so redoing them from where they are now (GPS
 * drift on the ground, then the climb) drew other routes and said the plan
 * had changed. The checks stay live, and a vehicle that drops out or comes
 * back still changes the plan.
 */
function keepSentRoutes(plan: SyncPlan, inputs: string, vs: FleetVehicle[]): SyncPlan {
  const sent = sentRoutes;
  if (!sent || inputs !== sent.inputs) return plan;
  const flying = vs.some((v) => v.armed);
  const still = [...sent.rows.values()].every((r) => {
    const v = vs.find((x) => x.sysid === r.sysid);
    const p = r.track[0];
    return !v || !p || distanceM(v.lat, v.lon, p.lat, p.lon) < STILL_M;
  });
  if (!flying && !still) return plan;
  const rows = plan.rows.map((r) => {
    const was = sent.rows.get(r.sysid);
    return was ? { ...r, items: was.items, track: was.track, dist: was.dist, time: was.time, delay: was.delay, homeAlt: was.homeAlt } : r;
  });
  return { ...plan, rows };
}
const STILL_M = 5;

useApp.subscribe((s, p) => (s.mission !== p.mission || s.settings.planSpeed !== p.settings.planSpeed) && recompute());
useFleet.subscribe((s, p) => s.vehicles !== p.vehicles && recompute());
useGeo.subscribe((s, p) => s.zones !== p.zones && recompute());
useSyncPrefs.subscribe(() => recompute());
useFleetMission.subscribe((s, p) => {
  if (s.sent === p.sent) return;
  sentRoutes = s.sent !== null && s.plan ? { inputs: lastInputs, rows: new Map(s.plan.rows.map((r) => [r.sysid, r])) } : null;
});

/** A fingerprint of what would be uploaded now. */
export function planKey(plan: SyncPlan | null) {
  return plan ? JSON.stringify(plan.rows.map((r) => [r.sysid, r.items.map((i) => [i.command, i.x, i.y, i.z, i.param1, i.param2, i.param3, i.param4, i.frame])])) : "";
}

/** Vehicles that will be sent the plan: those with nothing blocking them. */
export function sendable(plan: SyncPlan | null) {
  return plan ? plan.rows.filter((r) => !r.check.blocks.length) : [];
}

/** Write each vehicle's own mission, all at once. */
export async function uploadAll() {
  const plan = useFleetMission.getState().plan;
  const rows = sendable(plan);
  if (!rows.length) return;
  const action: FleetAction = { kind: "uploadMission", missions: rows.map((r) => [r.sysid, r.items]) };
  try {
    const id = await core.fleetRun(action, rows.map((r) => r.sysid));
    registerJob(id, "uploadMission", i18nLabel("uploadMission"), rows.map((r) => r.sysid), action);
    // What Plan wrote there before is being replaced.
    for (const r of rows) forgetVehicle(r.sysid);
    useFleetMission.getState().set({ uploadJob: id, startJob: null, sent: planKey(plan) });
  } catch (e) {
    useApp.getState().toast("error", errorText(e));
  }
}

/** Vehicles whose upload finished, in start order. */
export function uploaded(): number[] {
  const st = useFleetMission.getState();
  const job = st.uploadJob !== null ? useFleet.getState().jobs[st.uploadJob] : undefined;
  if (!job || !st.plan) return [];
  return st.plan.rows.filter((r) => job.rows[r.sysid]?.state === "done").map((r) => r.sysid);
}

/**
 * True when some vehicles got their mission and others didn't. The start
 * gaps and the separation check were worked out for all of them together,
 * so a part of the fleet doesn't start: leave the others out (which makes a
 * new plan to upload) or upload again.
 */
export function partlyUploaded(): boolean {
  const st = useFleetMission.getState();
  const job = st.uploadJob !== null ? useFleet.getState().jobs[st.uploadJob] : undefined;
  if (!job) return false;
  const want = sendable(st.plan).map((r) => r.sysid);
  const done = uploaded();
  const busy = want.some((s) => ["pending", "sending", "waiting"].includes(job.rows[s]?.state ?? "pending"));
  return !busy && done.length > 0 && done.length < want.length;
}

/** The vehicles to start: all of the plan's, once every one has its mission. */
export function startable(): number[] {
  const want = sendable(useFleetMission.getState().plan).map((r) => r.sysid);
  const done = uploaded();
  return want.length > 0 && want.every((s) => done.includes(s)) ? want : [];
}

/**
 * Whether the card offers its start slide: every vehicle has the plan as it
 * is now, and they aren't flying it already. While the start runs the slide
 * stays (busy). Once it has started any of them (`started`), it doesn't come
 * back until the plan is uploaded again, even in the moment before the fleet
 * list shows them armed; a start that started none can be tried again.
 */
export function offerStart(ready: number, changed: boolean, starting: boolean, anyArmed: boolean, started: boolean): boolean {
  return ready > 0 && !changed && (starting || (!anyArmed && !started));
}

/**
 * Start every vehicle that got its mission, one after another with the gap
 * between them: take off to the mission's takeoff height, then fly it.
 * Only from the card's slide-to-confirm.
 */
export async function startAll() {
  const st = useFleetMission.getState();
  const targets = startable();
  if (!targets.length || !st.plan) return;
  // Already flying: a second start would send takeoff to vehicles in the air.
  if (useFleet.getState().vehicles.some((v) => targets.includes(v.sysid) && v.armed)) return;
  const fallback = useApp.getState().settings.takeoffAlt;
  const alts: [number, number][] = targets.map((s) => {
    const row = st.plan!.rows.find((r) => r.sysid === s)!;
    const tk = row.items.find((it) => it.command === CMD.NAV_TAKEOFF);
    // The takeoff command climbs to a height above home, whatever frame the row uses.
    const h = tk ? heightAboveHome(tk, row.homeAlt) : 0;
    return [s, h > 0 ? h : fallback];
  });
  const action: FleetAction = { kind: "flyMission", alt: fallback, alts };
  const gap = Math.min(MAX_GAP, Math.max(0, syncOptions().gap));
  try {
    const id = await core.fleetRun(action, targets, targets.length > 1 && gap > 0 ? gap : undefined);
    registerJob(id, "flyMission", i18nLabel("flyMission"), targets, action);
    // Show each vehicle's wait for its turn.
    const job = useFleet.getState().jobs[id];
    targets.forEach((s, i) => job.rows[s] && i > 0 && gap > 0 && (job.rows[s] = { ...job.rows[s], delay: Math.round(i * gap * 10) / 10 }));
    useFleet.getState().set({ jobs: { ...useFleet.getState().jobs } });
    useFleetMission.getState().set({ startJob: id });
  } catch (e) {
    useApp.getState().toast("error", errorText(e));
  }
}

/**
 * Stop all from the card: every armed vehicle holds where it is, and every
 * vehicle still waiting for its turn to start is taken off the start (the
 * new command supersedes the waiting one; a disarmed one just stays down).
 */
export async function stopFleetMission() {
  const st = useFleetMission.getState();
  const f = useFleet.getState();
  const job = st.startJob !== null ? f.jobs[st.startJob] : undefined;
  const waiting = job ? Object.values(job.rows).filter((r) => r.state === "pending" || r.state === "waiting" || r.state === "sending").map((r) => r.sysid) : [];
  const armed = f.vehicles.filter((v) => v.armed).map((v) => v.sysid);
  const targets = [...new Set([...armed, ...waiting])];
  if (!targets.length) return;
  const action: FleetAction = { kind: "hold" };
  try {
    const id = await core.fleetRun(action, targets);
    registerJob(id, "hold", i18n.t("fleet.action.hold"), targets, action);
  } catch (e) {
    useApp.getState().toast("error", errorText(e));
  }
}

function i18nLabel(kind: "uploadMission" | "flyMission") {
  return i18n.t(`fleet.action.${kind}`);
}

// One tool on the Plan map at a time: a survey or landing being drawn closes this card.
useSurvey.subscribe((s, p) => s.shape && !p.shape && closeFleetMission());
useLanding.subscribe((s, p) => s.pattern && !p.pattern && closeFleetMission());
useDelivery.subscribe((s, p) => s.delivery && !p.delivery && closeFleetMission());
