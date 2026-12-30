// The fleet in the UI: every paired vehicle, the selection and groups, fleet
// commands with their per-vehicle progress, and new vehicles waiting to be added.
import { create } from "zustand";
import { clearAutopilotTexts, useHealth } from "./autopilotChecks";
import { useFollow } from "./follow";
import i18n from "../i18n";
import {
  core,
  onCoreEvent,
  subscribeFleet,
  type CoreEvent,
  type FleetAction,
  type FleetJobEvent,
  type FleetVehicle,
  type PairingState,
} from "./core";
import { errorText, loadProfile, popAutopilot, run } from "./actions";
import { dropVehicleTexts, endLinkLoss } from "./messageLog";
import { live, useApp, vehicleSwitches } from "./store";
import { forgetVehicle } from "./planOnVehicle";
import { keepSquawksOf } from "./transponder";
import type { TrailPoint } from "./trailLine";
import type { IconSize } from "./iconSize";
import { resetGeoForVehicle } from "./geofence";
import { isReplayLink, noteOpenLinks, useSavedFleets } from "./savedFleets";
import { setFleetDirectory, setVehicleShower, type Directory, type DirectoryLink } from "./fleetDirectory";
import { linkName, linkNamed } from "./linkNames";
import { adoptLegacyMeta, lookupMeta, metaKey, metaSysid, ownKeys, type MetaMap, type VehicleMeta } from "./vehicleMetaKey";
import { isSimLink, simNumber } from "./simLinks";
import { planAction, surfaces, type ActionKind, type Plan, type PlanOptions } from "./fleetPlan";
import { armFirstFor, openArmFirst } from "./armFirst";
import { checkLoiterRestore, forgetOldRadius, onLoiterParam } from "./loiterRadius";
import { homesResetOnArm, newHomeWatch, rememberHome } from "./homeWatch";
import { armTimer, shareArmTimers } from "./instruments";
import { fmtUnit } from "./units";
import { useKnownDrones, withNewId } from "./knownDrones";
import { linkLabel } from "./linkLabel";
import { forgetLinkNews, noteLinkBack, noteLinkLost } from "./linkNews";
import { useLogs } from "./logs";
import { focusMain, mainOnly, POPOUT } from "./popout";
import { setShownVehicle } from "./shownVehicle";
import { SLIM } from "./slimToasts";

const t = (k: string, o?: Record<string, unknown>) => i18n.t(k, { ...o });

/** Distinct, readable on the dark map; the active vehicle keeps the app orange. */
export const PALETTE = ["#ff8a3d", "#5ab0ff", "#b98cff", "#4fcf86", "#e5e070", "#ff6b9a", "#4dd4d4", "#d9a066", "#9fb4ff", "#c0c0c0"];


export type RowState = "pending" | "sending" | "waiting" | "done" | "skipped" | "failed";

export interface JobRow {
  sysid: number;
  state: RowState;
  /** The latest step, as a translation key and values. */
  text: { key: string; vars?: Record<string, string | number> };
  /** What the preview said would happen. */
  goal?: { key: string; vars?: Record<string, string | number> };
  /** Extra facts on the way (return altitude changed, ...). */
  notes: { key: string; vars?: Record<string, string | number> }[];
  attempt: number;
  started: number;
  ended?: number;
  /** Spaced start: seconds this vehicle waits for its turn. */
  delay?: number;
}

export interface Job {
  id: number;
  kind: ActionKind | "reassign";
  /** Label for the job, e.g. "RTL" or "Mode LOITER". */
  label: string;
  action?: FleetAction;
  rows: Record<number, JobRow>;
  /** Names for rows whose system id doesn't say which drone (two drones on one id). */
  names?: Record<number, string>;
  started: number;
  /** Summary toast shown. */
  reported?: boolean;
  /** The pop-up is the only answer to a command the pilot confirmed: it shows whatever the pop-up level. */
  answer?: boolean;
}

export type Dialog =
  | { kind: "preview"; action: ActionKind; targets: number[]; opts: PlanOptions; source?: string }
  | { kind: "job"; id: number }
  | { kind: "forget"; sysid: number }
  | { kind: "unpair"; sysid: number }
  | { kind: "rename"; sysid: number }
  | null;

interface FleetStore {
  vehicles: FleetVehicle[];
  /** Selected vehicles (for group commands). The active one is separate. */
  selection: number[];
  /** The map follows this vehicle (null = the active one, as before). */
  follow: number | null;
  /**
   * With two or more vehicles the map keeps them all in view (zooming out when
   * one moves away), until the user pans, zooms or picks a vehicle to follow.
   */
  fitAll: boolean;
  /** Bumped by each Fit fleet request, so a map can fit again when fitAll was already on. */
  fitRev: number;
  /** Right-click menu for a vehicle, at screen coordinates. */
  menu: { x: number; y: number; sysid: number } | null;
  modes: Record<number, string[]>;
  jobs: Record<number, Job>;
  dialog: Dialog;
  /** The Connections drawer's "Add vehicle" panel is open. */
  addDrone: boolean;
  /** A Connect ID (64 hex) handed in by a `uavcast-link:` deep link, waiting in
   * the "Add vehicle" panel (or, with nothing connected, the connect section) for
   * the user to review and confirm, until it is used, changed or closed. Only the ID
   * is taken from a link — never a name — and it never auto-connects. */
  addDronePrefill: string | null;
  /** New vehicles heard that are not in the fleet, waiting for the user to add them. */
  pairing: PairingState;
  /** New vehicles the user hid ("Not mine"), by `sysid@link`, for this session. */
  hidden: string[];
  /** A vehicle is becoming active (waiting for the core). */
  switching: number | null;
  /** Open links, the primary first. */
  links: string[];
  /** Orbits sent from the map, by sysid; shown while the vehicle is in its orbit mode. */
  orbits: Record<number, ActiveOrbit>;
  set: (p: Partial<FleetStore>) => void;
}

/** An orbit the operator sent: the circle the map draws (and lets you drag). */
export interface ActiveOrbit {
  lat: number;
  lon: number;
  radius: number;
  clockwise: boolean;
  speed: number;
  alt: number | null;
  /** The vehicle's mode while it orbits (from the core). */
  mode: string;
  /** The job that started it (a failure of an older job leaves it alone). */
  job: number;
}

/** Commands after which a vehicle no longer flies its orbit. Pointing the
 * camera, moving home or the next mission item don't end one. */
const ENDS_ORBIT: FleetAction["kind"][] = ["arm", "disarm", "takeoff", "mode", "rtl", "land", "startMission", "hold", "pause", "flyTo", "changeAlt", "vtolTransition"];

export const useFleet = create<FleetStore>((set) => ({
  vehicles: [],
  selection: [],
  follow: null,
  fitAll: true,
  fitRev: 0,
  menu: null,
  modes: {},
  jobs: {},
  dialog: null,
  addDrone: false,
  addDronePrefill: null,
  pairing: { candidates: [], free_sysid: 0, taken_sysids: [], second_links: [] },
  hidden: [],
  switching: null,
  links: [],
  orbits: {},
  set: (p) => set(p),
}));

/** Positions for the map's animation loop, updated outside React. */
export const fleetLive: { vehicles: FleetVehicle[]; trails: Record<number, TrailPoint[]>; rev: number } = {
  vehicles: [],
  trails: {},
  rev: 0,
};

// ------------------------------------------------------------------ names and colours

/** The link vehicle `sysid` is on now, if it is in the fleet. */
function linkOf(sysid: number): string | undefined {
  return useFleet.getState().vehicles.find((v) => v.sysid === sysid)?.link;
}

/**
 * The name, colour and icon size the user gave this vehicle. They belong to
 * the vehicle on its link, so another drone with the same id on another link
 * doesn't take them (vehicleMetaKey.ts).
 */
export function vehicleMetaOf(sysid: number, meta: MetaMap = useApp.getState().settings.vehicleMeta, link: string | undefined = linkOf(sysid)): VehicleMeta | undefined {
  // A demo, a simulator or a replayed log never takes a name kept by id alone: it was given to a real drone.
  if (link !== undefined && meta[sysid] && pretendLink(link)) return lookupMeta({ ...meta, [sysid]: undefined as never }, sysid, link);
  return lookupMeta(meta, sysid, link, linkNamed);
}

/** Whether what comes over this link is no real drone: the demo, a built-in simulator or a replayed log. */
function pretendLink(link: string): boolean {
  return isReplayLink(link) || isSimLink(link) || useFleet.getState().vehicles.some((v) => v.link === link && (v.sim || v.on_sim_link));
}

export function vehicleColor(sysid: number) {
  const meta = vehicleMetaOf(sysid);
  if (meta?.color) return meta.color;
  return PALETTE[(sysid - 1 + PALETTE.length) % PALETTE.length];
}

/** The active vehicle's map colour: the one picked in "Name and colour", else the app's orange. */
export const ACTIVE_COLOR = "#f97316";
export function activeVehicleColor(sysid: number) {
  return vehicleMetaOf(sysid)?.color ?? ACTIVE_COLOR;
}

/** True when the vehicle was given a name in "Name and colour". */
export function hasVehicleName(sysid: number) {
  return !!vehicleMetaOf(sysid)?.name;
}

/**
 * Whether the map labels its vehicles at all, from the "Vehicle label" setting:
 * "With a fleet" also labels a lone vehicle the user gave a name. `activeSysid`:
 * the active vehicle, if any. Every map (2D, 3D, pop-out) asks the same.
 */
export function vehicleLabelsShown(activeSysid?: number) {
  const s = useApp.getState().settings;
  if (s.vehicleLabelFields.length === 0) return false;
  return s.vehicleLabel === "always" || (s.vehicleLabel === "fleet" && (fleetLive.vehicles.length >= 2 || (activeSysid !== undefined && hasVehicleName(activeSysid))));
}

export function vehicleName(sysid: number) {
  const meta = vehicleMetaOf(sysid);
  if (meta?.name) return meta.name;
  const all = useFleet.getState().vehicles;
  const v = all.find((x) => x.sysid === sysid);
  // A built-in simulator is "Sim 2", never a name given to a link or a real drone.
  const sim = v && (v.sim || isSimLink(v.link)) ? simNumber(v.link) : null;
  if (sim !== null) return t("sim.vehicleName", { n: sim });
  // The only vehicle on a link the user named ("Acme") goes by that name.
  if (v?.link && all.filter((x) => x.link === v.link).length === 1) {
    const n = linkName(v.link);
    if (n) return n;
  }
  const cls = v ? t(`vehicleClass.${v.class}`) : t("fleet.vehicle");
  return `${cls} ${sysid}`;
}

/** The icon size for this vehicle: its own choice, else the map's default. */
export function vehicleIconSize(sysid: number): IconSize {
  const s = useApp.getState().settings;
  return vehicleMetaOf(sysid, s.vehicleMeta)?.iconSize ?? s.vehicleIconSize;
}

/** Gives the vehicle on its link a name, colour or icon size (by id alone while it isn't connected). */
export function setVehicleMeta(sysid: number, p: { name?: string; color?: string; iconSize?: IconSize }) {
  const s = useApp.getState();
  const all = s.settings.vehicleMeta;
  const link = linkOf(sysid);
  const cur = vehicleMetaOf(sysid, all, link) ?? {};
  const next = { ...all };
  if (link === undefined) {
    // Not connected now: the id's one link entry if it has one, so the change stays when it is back.
    const keyed = ownKeys(all, sysid);
    next[keyed.length === 1 && !all[sysid] ? keyed[0] : sysid] = { ...cur, ...p };
  } else {
    // Said now: once the link is closed nothing else tells it was a simulator's.
    const { sim: _, ...given } = { ...cur, ...p };
    next[metaKey(sysid, link)] = pretendLink(link) ? { ...given, sim: true } : given;
    // An entry by id alone this one took over: it would apply to other drones with this id.
    if (cur === all[sysid]) delete next[sysid];
  }
  s.setSettings({ vehicleMeta: next });
}

/** What the "Name and colour" dialog saves: the name, and the colour only when one was picked. */
export function nameVehicle(sysid: number, name: string, picked?: string) {
  setVehicleMeta(sysid, { name: name.trim() || undefined, ...(picked ? { color: picked } : {}) });
}

/** The drone on this link got a new MAVLink id: its name, colour and icon size go with it. */
export function moveVehicleMeta(sysid: number, link: string, to: number) {
  const s = useApp.getState();
  const all = s.settings.vehicleMeta;
  const own = vehicleMetaOf(sysid, all, link);
  if (!own || sysid === to) return;
  const next = { ...all, [metaKey(to, link)]: own };
  delete next[metaKey(sysid, link)];
  // Kept by id alone: it was this drone's, so not the other one's with the old id.
  if (own === all[sysid]) delete next[sysid];
  s.setSettings({ vehicleMeta: next });
}

/** The drone `sysid` on `link` now has the id `to`: what is kept about it here moves along. */
export function noteNewId(sysid: number, link: string, to: number) {
  moveVehicleMeta(sysid, link, to);
  const { list, set } = useKnownDrones.getState();
  const next = withNewId(list, link, sysid, to);
  if (next !== list) set({ list: next });
}

/** Moves names kept by id alone (older versions) to the link of the drone they were given. */
function adoptOldNames(list: FleetVehicle[]) {
  const s = useApp.getState();
  const meta = s.settings.vehicleMeta;
  if (!Object.keys(meta).some((k) => /^\d+$/.test(k))) return;
  const real = list.filter((v) => !v.sim && !v.on_sim_link && !isSimLink(v.link) && !isReplayLink(v.link));
  const next = adoptLegacyMeta(meta, real, linkNamed);
  if (next) s.setSettings({ vehicleMeta: next });
}

/**
 * Open the Connections drawer at its "Add vehicle" panel: one more vehicle next to those connected.
 * The drawer is in the main window, so a popped-out Fleet panel opens it there.
 */
export const openAddDrone = mainOnly("openAddDrone", () => {
  // With nothing connected (or the demo) the drawer's own connect section is the
  // place, and the panel would open by itself once that has connected.
  const { connected, demo } = useApp.getState();
  if (connected && !demo) useFleet.getState().set({ addDrone: true });
  useApp.getState().showDrawer("link");
  // Asked from a pop-out: the drawer is here, so come to the front.
  void focusMain();
});

/** Close that panel. A connect link waiting in it was looked at then, and doesn't open it again. */
export function closeAddDrone() {
  useFleet.getState().set({ addDrone: false, addDronePrefill: null });
}

/** True when the fleet UI is worth showing: two vehicles, or a new vehicle to add. */
export function useFleetShown() {
  const fleet = useFleet((f) => f.vehicles.length >= 2 || newVehicles(f).length > 0);
  // One vehicle and your position or a tracker: the list shows them together.
  const one = useFleet((f) => f.vehicles.length >= 1);
  const ground = useFollow((s) => s.o.ground.state !== "off" || s.o.trackers.length > 0);
  return fleet || (one && ground);
}

/** The open link the shown vehicle is heard on, else the first link: with several open, that one can be another vehicle's. */
export const vehicleLinkOf = (sysid: number | undefined, f: Pick<FleetStore, "vehicles" | "links">, first: string | null): string | null => {
  const own = f.vehicles.find((v) => v.sysid === sysid)?.link;
  return own && f.links.includes(own) ? own : first;
};

/**
 * Whether vehicle `sysid` is heard on an open link that wasn't the first one,
 * `was`: then a new first link (that one was closed) is about another vehicle.
 */
export function onOtherLink(sysid: number | undefined, was: string | null): boolean {
  const f = useFleet.getState();
  const own = f.vehicles.find((v) => v.sysid === sysid)?.link;
  return !!own && own !== was && f.links.includes(own);
}

export function useVehicleLink(): string | null {
  const sysid = useApp((s) => s.t?.sysid);
  const first = useApp((s) => s.linkUrl);
  return useFleet((f) => vehicleLinkOf(sysid, f, first));
}

// ------------------------------------------------------------------ selection and groups

export function select(sysid: number, additive: boolean) {
  const f = useFleet.getState();
  if (additive) {
    f.set({ selection: f.selection.includes(sysid) ? f.selection.filter((s) => s !== sysid) : [...f.selection, sysid] });
    return;
  }
  // One click picks a vehicle and the map follows it; clicking it again shows the whole fleet.
  if (f.selection.length === 1 && f.selection[0] === sysid) {
    f.set({ selection: [], follow: null, fitAll: true });
    return;
  }
  f.set({ selection: [sysid], follow: sysid, fitAll: false });
  // The picked vehicle becomes the active one, so the HUD, the vehicle drawers
  // and the flight buttons all show and command the vehicle you picked. Not
  // while the HUD is pinned to the active vehicle.
  if (followsPick(sysid)) void makeActive(sysid);
}

/** Picking this vehicle (one click, map or Fleet) makes it active. While a switch runs, every pick queues (the latest wins). */
export function followsPick(sysid: number) {
  const f = useFleet.getState();
  return f.vehicles.some((x) => x.sysid === sysid) && (busy !== null || activeNow() !== sysid) && !useApp.getState().settings.hudPinned && !useLogs.getState().replay;
}

/** Keep the HUD (and the active vehicle) where it is when other vehicles are picked, or let it follow again. */
export function setHudPinned(on: boolean) {
  useApp.getState().setSettings({ hudPinned: on });
}

/**
 * Make this vehicle active and keep the HUD on it. Pinned first, so a pick
 * made while the switch runs can't move it elsewhere; unpinned again if the
 * switch fails.
 */
export async function pinHudTo(sysid: number) {
  const was = useApp.getState().settings.hudPinned;
  setHudPinned(true);
  if (!(await makeActive(sysid))) setHudPinned(was);
}

/** Show the whole fleet on the map, and keep it in view. */
export function fitFleet() {
  const f = useFleet.getState();
  f.set({ follow: null, fitAll: true, fitRev: f.fitRev + 1 });
}

export function selectGroup(id: string) {
  const g = useApp.getState().settings.groups.find((x) => x.id === id);
  if (!g) return;
  const present = useFleet.getState().vehicles.map((v) => v.sysid);
  useFleet.getState().set({ selection: g.members.filter((m) => present.includes(m)) });
}

export function saveGroup(name: string, members: number[]) {
  const s = useApp.getState();
  const id = `g${Date.now().toString(36)}`;
  s.setSettings({ groups: [...s.settings.groups, { id, name, members: [...members].sort((a, b) => a - b) }] });
  s.toast("ok", t("fleet.groupSaved", { name, count: members.length }));
  return id;
}

export function toggleInGroup(id: string, sysid: number) {
  const s = useApp.getState();
  const groups = s.settings.groups.map((g) =>
    g.id !== id ? g : { ...g, members: g.members.includes(sysid) ? g.members.filter((m) => m !== sysid) : [...g.members, sysid].sort((a, b) => a - b) },
  );
  s.setSettings({ groups });
  const g = groups.find((x) => x.id === id)!;
  s.toast("ok", t(g.members.includes(sysid) ? "fleet.addedToGroup" : "fleet.removedFromGroup", { name: vehicleName(sysid), group: g.name }));
}

export function deleteGroup(id: string) {
  const s = useApp.getState();
  s.setSettings({ groups: s.settings.groups.filter((g) => g.id !== id) });
}

// ------------------------------------------------------------------ active vehicle

// Switches run one at a time and the latest request wins: clicking 2 then 1
// while 2 is still switching ends on 1, not on whichever call finishes last.
/** The vehicle the core made active, until the fleet list says so too (its `active` flags lag). */
let knownActive: number | null = null;
/** The latest vehicle asked to become active, not yet sent. */
let wanted: number | null = null;
let busy: Promise<void> | null = null;

/** The active vehicle, counting a switch the fleet list doesn't show yet. */
export function activeNow(): number | null {
  return knownActive ?? useFleet.getState().vehicles.find((v) => v.active)?.sysid ?? null;
}

/**
 * The drone Setup, Parameters and Tools act on in this window: the one the
 * fleet list marks active, which is the one the selector bar names. It is the
 * fleet list's flag, not `activeNow()`, on purpose: while a switch is under
 * way the bar still names the old drone, so writes carry the old drone
 * (lib/boundCommands.ts) and the core, already on the new one, refuses them
 * rather than letting them land on a drone the screen doesn't name yet. The
 * flag moves to the new drone as soon as the core says it switched
 * (`activeVehicle`), without waiting for the next fleet list.
 */
export function shownSysid(): number | null {
  return shownOf(useFleet.getState().vehicles, useApp.getState().t?.sysid);
}

function shownOf(vehicles: FleetVehicle[], tSysid: number | undefined): number | null {
  return vehicles.find((v) => v.active)?.sysid ?? (tSysid || null);
}

/** `shownSysid()` for components: the same identity, re-rendering when it changes. */
export function useShownSysid(): number | null {
  const fromFleet = useFleet((f) => f.vehicles.find((v) => v.active)?.sysid ?? null);
  const fromT = useApp((s) => s.t?.sysid);
  return fromFleet ?? (fromT || null);
}
setShownVehicle(shownSysid);

/** Every drone the user knows by name, for the AI assistant (lib/fleetDirectory.ts). */
export function directory(): Directory {
  const { vehicles, links: open } = useFleet.getState();
  const s = useApp.getState().settings;
  const uav = (url: string) => (url.startsWith("uavlink:") ? s.uavcastDrones.find((d) => d.id === url.slice("uavlink:".length)) : undefined);
  const link = (url: string, isOpen: boolean): DirectoryLink => {
    const d = uav(url);
    return { url, name: linkName(url) || fleetNames[url] || "", ...(d?.boardName ? { boardName: d.boardName } : {}), label: linkLabel(url), open: isOpen };
  };
  const urls = new Set(open);
  for (const v of vehicles) urls.add(v.link);
  const fleets = useSavedFleets.getState().fleets;
  // Names saved with a fleet, for links no longer in the UAVcast list or renamed links.
  const fleetNames: Record<string, string> = {};
  for (const f of fleets) {
    for (const d of f.drones) if (d.name) fleetNames[`uavlink:${d.id}`] ??= d.name;
    for (const [u, n] of Object.entries(f.names ?? {})) if (n) fleetNames[u] ??= n;
  }
  const remembered = [...new Set([...s.uavcastDrones.map((d) => `uavlink:${d.id}`), ...Object.keys(s.linkNames ?? {}), ...fleets.flatMap((f) => f.links).filter((u) => u.startsWith("uavlink:") || fleetNames[u])])].filter((u) => !urls.has(u));
  // Names from Name and colour by id: a connected drone's own, else any kept for an id not connected.
  const names: Record<number, string> = {};
  for (const v of vehicles) {
    const n = vehicleMetaOf(v.sysid, s.vehicleMeta, v.link)?.name;
    if (n) names[v.sysid] = n;
  }
  // Ids not connected now only: another link's name is no connected drone's alias.
  const connected = new Set(vehicles.map((v) => v.sysid));
  for (const [k, m] of Object.entries(s.vehicleMeta)) {
    const id = metaSysid(k);
    if (m?.name && Number.isInteger(id) && !connected.has(id)) names[id] ??= m.name;
  }
  return {
    vehicles: vehicles.map((v) => {
      const name = vehicleName(v.sysid);
      const d = uav(v.link);
      const aliases = [linkName(v.link), d?.boardName ?? "", d?.name ?? "", names[v.sysid] ?? ""].filter((a) => a && a !== name);
      return {
        sysid: v.sysid,
        compid: v.compid,
        name,
        aliases: [...new Set(aliases)],
        link: v.link,
        linkLabel: linkLabel(v.link),
        active: v.active,
        health: v.health,
        ageMs: v.age_ms,
        firmware: v.firmware,
        flavor: v.flavor,
        class: v.class,
        armed: v.armed,
        airborne: v.airborne,
        mode: v.mode,
        sim: !!(v.sim || isSimLink(v.link)),
        highLatency: v.high_latency,
        batteryRemaining: v.battery_remaining >= 0 ? v.battery_remaining : null,
        gpsFix: v.gps_fix,
        gpsSats: v.gps_sats,
        hasPosition: v.has_position,
        lat: v.lat,
        lon: v.lon,
        altRel: v.alt_rel,
      };
    }),
    links: [...[...urls].map((u) => link(u, true)), ...remembered.map((u) => link(u, false))],
    vehicleNames: names,
    fleets: fleets.map((f) => ({ name: f.name, links: [...f.links] })),
  };
}
setFleetDirectory(directory, (sysid) => useFleet.getState().vehicles.find((v) => v.sysid === sysid)?.link);
// The assistant's Show card does what a click in the Fleet panel does (fleetDirectory.ts says what that sends).
setVehicleShower(makeActive);

/** `list` with only `sysid` marked active (the core already switched to it). */
export function withActive(list: FleetVehicle[], sysid: number): FleetVehicle[] {
  if (!list.some((v) => v.sysid === sysid)) return list;
  return list.every((v) => v.active === (v.sysid === sysid)) ? list : list.map((v) => (v.active === (v.sysid === sysid) ? v : { ...v, active: v.sysid === sysid }));
}

/** Forget switch bookkeeping (links closed; tests). */
export function resetActiveSwitch() {
  knownActive = null;
  wanted = null;
}

async function drainSwitches() {
  while (wanted !== null) {
    const w = wanted;
    wanted = null;
    if (activeNow() === w || !useFleet.getState().vehicles.some((x) => x.sysid === w)) continue;
    useFleet.getState().set({ switching: w });
    const ok = await run(core.setActive(w));
    if (ok === undefined) useFleet.getState().set({ switching: null });
    else knownActive = w;
  }
}

function kickSwitches(): Promise<void> {
  if (!busy) {
    busy = drainSwitches().finally(() => {
      busy = null;
      if (wanted !== null) void kickSwitches();
    });
  }
  return busy;
}

/** Make a vehicle active. True when it is the active one once the queued switches are done. */
export async function makeActive(sysid: number) {
  if (!useFleet.getState().vehicles.some((x) => x.sysid === sysid)) return false;
  wanted = sysid;
  do await kickSwitches();
  while (busy);
  return activeNow() === sysid;
}

/** Make a vehicle active, then open a screen for it. */
export async function openFor(sysid: number, go: () => void) {
  if (await makeActive(sysid)) go();
}

// ------------------------------------------------------------------ commands

export function openPreview(action: ActionKind, targets: number[], opts: PlanOptions = {}, source?: string) {
  // One disarmed vehicle and a command that would do nothing until it is
  // armed: the same "Needs arming first" dialog as everywhere else.
  if (targets.length === 1) {
    const intent = armFirstFor(action, targets[0], opts.mode);
    if (intent) {
      useFleet.getState().set({ menu: null });
      openArmFirst({ intent, mode: action === "mode" ? opts.mode : undefined, sysid: targets[0] });
      return;
    }
  }
  useFleet.getState().set({ dialog: { kind: "preview", action, targets, opts, source }, menu: null });
}

/** What a command is called; `targets` too, since Return is Surface on a submarine. */
export function jobLabel(action: FleetAction, targets: number[] = []) {
  if (action.kind === "rtl" && surfaces(useFleet.getState().vehicles.filter((v) => targets.includes(v.sysid)))) return t("sub.mode.SURFACE");
  if (action.kind === "mode") return t("fleet.action.modeTo", { mode: t(`mode.${action.mode}`, { defaultValue: action.mode }) });
  if (action.kind === "changeSpeed") return t("fleet.action.changeSpeedTo", { speed: fmtUnit("speed", action.speed) });
  if (action.kind === "vtolTransition") return t(action.forward ? "fleet.action.vtolForward" : "fleet.action.vtolHover");
  return t(`fleet.action.${action.kind}`);
}

/** Whether a vehicle still flies the orbit it was sent: a VTOL that changed between hover and forward flight doesn't. */
export const stillOrbits = (v: FleetVehicle | undefined, o: ActiveOrbit) => !!v && v.armed && v.mode === o.mode && v.commands.orbit?.mode === o.mode;

/** Send a planned command; opens the progress view unless `quiet` (a toast reports it; "answer": one that always shows). True once it was sent. */
export async function runPlan(plan: Plan, quiet: boolean | "answer" = false): Promise<boolean> {
  return (await startPlan(plan, quiet)) !== null;
}

const goingOf = (plan: Plan) => plan.rows.filter((r) => r.impact).map((r) => r.sysid);

/** Starts the plan's job: its number, or null when nothing was sent. */
async function startPlan(plan: Plan, quiet: boolean | "answer"): Promise<number | null> {
  const targets = goingOf(plan);
  if (targets.length === 0) return null;
  try {
    const id = await core.fleetRun(plan.action, targets, plan.gap || undefined);
    registerJob(id, plan.kind, jobLabel(plan.action, targets), targets, plan.action, undefined, quiet === "answer");
    noteOrbits(plan.action, targets, id);
    // Skipped vehicles are shown too, so nobody wonders why they didn't move.
    const job = useFleet.getState().jobs[id];
    for (const r of plan.rows) {
      if (r.impact && job.rows[r.sysid]) job.rows[r.sysid] = { ...job.rows[r.sysid], goal: r.impact, delay: r.delay };
      if (!r.impact && r.skip) job.rows[r.sysid] = { sysid: r.sysid, state: "skipped", text: r.skip, notes: [], attempt: 0, started: Date.now(), ended: Date.now() };
    }
    useFleet.getState().set({ dialog: quiet ? useFleet.getState().dialog : { kind: "job", id }, jobs: { ...useFleet.getState().jobs } });
    return id;
  } catch (e) {
    useApp.getState().toast("error", errorText(e));
    return null;
  }
}

/**
 * The preview was confirmed, or Stop all was held. For one vehicle no box stays
 * open and a pop-up says how it went: the progress view would stay over the
 * flight buttons, which are what comes next. The Fleet window has none of
 * those, and shows no such pop-ups.
 */
export async function confirmPlan(plan: Plan) {
  const one = plan.rows.length === 1 && !SLIM;
  if ((await runPlan(plan, one && "answer")) && one) useFleet.getState().set({ dialog: null });
}

/**
 * Keep the map's orbit circles in step with what was sent: an orbit adds one,
 * and anything else that moves a vehicle replaces it.
 */
function noteOrbits(a: FleetAction, targets: number[], job: number) {
  const f = useFleet.getState();
  const orbits = { ...f.orbits };
  for (const s of targets) {
    const v = f.vehicles.find((x) => x.sysid === s);
    // A radius change shows once the vehicle took it (see applyJobEvent).
    if (a.kind === "orbit" && a.adjust) continue;
    if (a.kind === "orbit" && v?.commands?.orbit) orbits[s] = { lat: a.lat, lon: a.lon, radius: a.radius, clockwise: a.clockwise, speed: a.speed, alt: a.alt, mode: v.commands.orbit.mode, job };
    else if (ENDS_ORBIT.includes(a.kind)) delete orbits[s];
  }
  f.set({ orbits });
}

/** Run the same command again on the vehicles that failed. */
export async function retryFailed(job: Job) {
  if (!job.action) return;
  const failed = Object.values(job.rows)
    .filter((r) => r.state === "failed")
    .map((r) => r.sysid);
  if (!failed.length) return;
  const vs = useFleet.getState().vehicles.filter((v) => failed.includes(v.sysid));
  const a = job.action;
  const opts: PlanOptions =
    a.kind === "mode"
      ? { mode: a.mode, modes: useFleet.getState().modes }
      : a.kind === "changeSpeed"
        ? { speed: a.speed }
        : a.kind === "vtolTransition"
          ? { forward: a.forward }
        : a.kind === "orbit"
          ? { point: { lat: a.lat, lon: a.lon }, flyAlt: a.alt, orbit: { radius: a.radius, clockwise: a.clockwise, speed: a.speed, adjust: a.adjust } }
          : {};
  const plan = planAction(job.kind as ActionKind, vs, opts);
  // Send the same values as the first time, and say so in the rows.
  const alts = "alts" in a && a.alts ? new Map(a.alts) : null;
  for (const r of plan.rows) {
    const goal = job.rows[r.sysid]?.goal;
    if (r.impact && goal) r.impact = goal;
    if (alts?.has(r.sysid)) r.alt = alts.get(r.sysid);
  }
  // Aimed again on purpose: a new aim, not the late answer to the old one.
  plan.action = a.kind === "roi" ? { ...a, aims: undefined } : a;
  await runPlan(plan);
}

/** Stop all: every armed vehicle brakes or loiters where it is. */
export async function stopAll() {
  const vs = useFleet.getState().vehicles.filter((v) => v.armed);
  if (!vs.length) return;
  await confirmPlan(planAction("hold", vs));
}

const pendingEvents: Record<number, FleetJobEvent[]> = {};

/** Drones being given a new id, by job, until the job has ended. */
const idMoves = new Map<number, { link: string; to: number }>();

/**
 * Job `id` gives the drone on `link` the id `to`: its name and colour move
 * along once it is done. In the main window, so it also happens when the
 * pop-out that started it is closed meanwhile.
 */
export const moveMetaWhenDone = mainOnly("moveMetaWhenDone", (id: number, link: string, to: number) => {
  idMoves.set(id, { link, to });
  // It may have ended before this window heard about it.
  for (const e of pendingEvents[id] ?? []) finishIdMove(e);
});

function finishIdMove(e: FleetJobEvent) {
  const m = idMoves.get(e.job);
  if (!m || (e.step !== "done" && e.step !== "failed" && e.step !== "skipped")) return;
  idMoves.delete(e.job);
  if (e.step === "done") noteNewId(e.sysid, m.link, m.to);
}

export function registerJob(id: number, kind: Job["kind"], label: string, targets: number[], action?: FleetAction, names?: Record<number, string>, answer = false) {
  const now = Date.now();
  const rows: Record<number, JobRow> = {};
  for (const s of targets) rows[s] = { sysid: s, state: "pending", text: { key: "fleet.step.pending" }, notes: [], attempt: 0, started: now };
  const jobs = { ...useFleet.getState().jobs, [id]: { id, kind, label, action, rows, names, started: now, answer } };
  useFleet.getState().set({ jobs });
  for (const e of pendingEvents[id] ?? []) applyJobEvent(e);
  delete pendingEvents[id];
}

function applyJobEvent(e: FleetJobEvent) {
  const f = useFleet.getState();
  const job = f.jobs[e.job];
  if (!job) {
    (pendingEvents[e.job] ??= []).push(e);
    return;
  }
  const prev = job.rows[e.sysid] ?? { sysid: e.sysid, state: "pending" as RowState, text: { key: "fleet.step.pending" }, notes: [], attempt: 0, started: Date.now() };
  const row: JobRow = { ...prev, notes: [...prev.notes] };
  const what = (w: string) => t(`fleet.what.${w}`, { defaultValue: w });
  switch (e.step) {
    case "started":
      row.state = "sending";
      row.text = { key: "fleet.step.started" };
      break;
    case "sending":
      // Spaced start: time the command from the vehicle's turn, not the queue.
      if (prev.text.key === "fleet.step.turn") row.started = Date.now();
      row.state = "sending";
      row.attempt = e.attempt;
      row.text = e.attempt > 1 ? { key: "fleet.step.retrying", vars: { what: what(e.what), n: e.attempt } } : { key: "fleet.step.sending", vars: { what: what(e.what) } };
      break;
    case "waiting":
      row.state = "waiting";
      row.text = e.what === "turn" ? { key: "fleet.step.turn", vars: { s: row.delay ?? "?" } } : { key: "fleet.step.waiting", vars: { what: what(e.what) } };
      break;
    case "param": {
      const key = paramNoteKey(e.name);
      const r = (x: number) => Math.round(x * 10) / 10;
      row.notes.push({ key, vars: { from: e.from === null ? "?" : key === "fleet.note.param" ? r(e.from) : Math.round(e.from), to: key === "fleet.note.param" ? r(e.to) : Math.round(e.to), name: e.name } });
      void onLoiterParam(e.sysid, e.name, e.from);
      break;
    }
    case "note": {
      const mode = job.action?.kind === "mode" ? job.action.mode : "";
      const m = mode ? t(`mode.${mode}`, { defaultValue: mode }) : "";
      row.notes.push({ key: `fleet.note.${e.code}`, vars: { mode: m } });
      // Accepted, but a disarmed vehicle does nothing: say it where it is seen, also when the job runs quietly.
      if (e.code.startsWith("waitsForArming")) useApp.getState().toast("warn", t("armFirst.disarmedModeFleet", { name: vehicleName(e.sysid), mode: m }), { sysid: e.sysid });
      break;
    }
    case "done":
      // A radius change the vehicle took: the circle moves to it.
      if (job.action?.kind === "orbit" && job.action.adjust && f.orbits[e.sysid]) {
        f.set({ orbits: { ...f.orbits, [e.sysid]: { ...f.orbits[e.sysid], radius: job.action.radius } } });
      }
      if (job.action?.kind === "setHome") rememberHome(homeWatch, e.sysid, job.action.lat, job.action.lon);
      if (job.action?.kind === "setHomeCurrent") {
        const v = fleetLive.vehicles.find((x) => x.sysid === e.sysid);
        if (v?.has_position) rememberHome(homeWatch, e.sysid, v.lat, v.lon);
      }
      row.state = "done";
      row.ended = Date.now();
      row.text = { key: "fleet.step.done", vars: { s: ((row.ended - row.started) / 1000).toFixed(1) } };
      break;
    case "skipped":
      row.state = "skipped";
      row.ended = Date.now();
      // The core says only "already in mode"; the plan knew which one.
      row.text = e.reason === "alreadyInMode" ? { key: "fleet.skip.alreadyThere" } : { key: `fleet.skip.${e.reason}` };
      break;
    case "failed":
      row.state = "failed";
      row.ended = Date.now();
      if (job.kind === "loiterRadius") forgetOldRadius(e.sysid);
      // A new orbit that failed isn't flown: drop its circle, but only its
      // own (a newer orbit may have replaced it). A failed radius change
      // keeps the circle it was flying.
      if (job.action?.kind === "orbit" && !job.action.adjust && f.orbits[e.sysid]?.job === e.job) {
        const orbits = { ...f.orbits };
        delete orbits[e.sysid];
        f.set({ orbits });
      }
      row.text = { key: `fleet.fail.${e.reason}`, vars: { detail: e.detail ? `: ${e.detail}` : "" } };
      break;
  }
  const rows = { ...job.rows, [e.sysid]: row };
  const next = { ...job, rows };
  f.set({ jobs: { ...f.jobs, [e.job]: next } });
  maybeReport(next);
}

const ENDED: RowState[] = ["done", "skipped", "failed"];

/**
 * Run `action` on `targets` without opening the job dialog, and resolve with
 * each vehicle's end state once all have ended (or "failed" after `timeoutMs`).
 */
export async function runQuiet(kind: Job["kind"], action: FleetAction, targets: number[], timeoutMs = 60_000): Promise<Record<number, RowState>> {
  const id = await core.fleetRun(action, targets);
  registerJob(id, kind, jobLabel(action, targets), targets, action);
  return jobEnd(id, targets, timeoutMs);
}

/**
 * Run a plan without opening the job dialog: the vehicles that took it, once
 * all have answered. What went wrong is shown as for any fleet job.
 */
export async function runPlanQuiet(plan: Plan, timeoutMs = 60_000): Promise<number[]> {
  const id = await startPlan(plan, true);
  if (id === null) return [];
  const r = await jobEnd(id, goingOf(plan), timeoutMs);
  return goingOf(plan).filter((s) => r[s] === "done");
}

/** How a registered job ended for each vehicle; one that hasn't by then counts as failed. */
function jobEnd(id: number, targets: number[], timeoutMs: number): Promise<Record<number, RowState>> {
  return new Promise((resolve) => {
    const result = () => {
      const job = useFleet.getState().jobs[id];
      return Object.fromEntries(targets.map((s) => [s, job?.rows[s]?.state ?? "pending"])) as Record<number, RowState>;
    };
    let unsub = () => {};
    const timer = setTimeout(() => {
      unsub();
      const r = result();
      for (const s of targets) if (!ENDED.includes(r[s])) r[s] = "failed";
      resolve(r);
    }, timeoutMs);
    const check = () => {
      const r = result();
      if (!targets.every((s) => ENDED.includes(r[s]))) return;
      clearTimeout(timer);
      unsub();
      resolve(r);
    };
    unsub = useFleet.subscribe(check);
    check();
  });
}

/** "Only this flight": put a vehicle's old loiter radius back exactly; true once it took it. */
async function restoreLoiterRadius(sysid: number, radius: number): Promise<boolean> {
  const r = await runQuiet("loiterRadius", { kind: "loiterRadius", radius, exact: true }, [sysid]);
  return r[sysid] === "done";
}

export function jobCounts(job: Job) {
  const rows = Object.values(job.rows);
  const n = (s: RowState) => rows.filter((r) => r.state === s).length;
  return { total: rows.length, done: n("done"), failed: n("failed"), skipped: n("skipped"), running: rows.length - n("done") - n("failed") - n("skipped") };
}

/** One summary toast when every vehicle of a job has finished. */
function maybeReport(job: Job) {
  const c = jobCounts(job);
  if (c.running > 0 || job.reported) return;
  job.reported = true;
  const s = useApp.getState();
  const firstFail = Object.values(job.rows).find((r) => r.state === "failed");
  const kind = c.failed ? "error" : c.done ? "ok" : "info";
  const nameOf = (sysid: number) => job.names?.[sysid] ?? vehicleName(sysid);
  let text: string;
  if (c.total === 1) {
    // "Fly to · Copter 1", not "1 of 1 done": it took the command, it isn't there yet.
    const [row] = Object.values(job.rows);
    text = `${job.label} · ${nameOf(row.sysid)}`;
    // What the progress view would add: "no acknowledgement", a parameter it changed. A disarmed vehicle has its own pop-up.
    const say = row.state === "done" ? row.notes.filter((n) => !n.key.includes("waitsForArming")) : [row.text];
    if (say.length) text += `: ${say.map((n) => t(n.key, n.vars)).join(" · ")}`;
  } else {
    text = t("fleet.summary", { label: job.label, done: c.done, total: c.total });
    if (c.skipped) text += ` · ${t("fleet.summarySkipped", { n: c.skipped })}`;
    if (firstFail) text += ` · ${nameOf(firstFail.sysid)}: ${t(firstFail.text.key, firstFail.text.vars)}`;
  }
  // The open progress view already says it; the toast is for when it is closed.
  const d = useFleet.getState().dialog;
  if (d?.kind === "job" && d.id === job.id && !c.failed) return;
  // Its pop-up replaced the progress view, so it can open it: that has what failed and Retry.
  const show = { label: t("planImport.show"), run: () => useFleet.getState().set({ dialog: { kind: "job", id: job.id } }) };
  s.toast(kind, text, job.answer ? { popupFrom: "info", ...(c.failed ? { action: show } : {}) } : undefined);
}

// ------------------------------------------------------------------ pairing

/** "Two streams from the same drone" notes already shown this session. */
const twoLinksTold = new Set<string>();

export async function refreshPairing() {
  const p = await core.pairingState().catch(() => null);
  if (p) useFleet.getState().set({ pairing: p });
}

export const candidateKey = (c: { sysid: number; link: string }) => `${c.sysid}@${c.link}`;

/**
 * New vehicles to offer in the Fleet list: heard, not in the fleet, not hidden.
 * A clash on a UAVcast direct link has its own prompt (LinkClashPrompt).
 */
export function newVehicles(f: Pick<FleetStore, "pairing" | "hidden">) {
  return f.pairing.candidates.filter((c) => !(c.direct && c.clash) && !f.hidden.includes(candidateKey(c)));
}

/** "Not mine": stop offering this vehicle until MavCraft restarts. */
export function hideCandidate(c: { sysid: number; link: string }) {
  const f = useFleet.getState();
  f.set({ hidden: [...f.hidden, candidateKey(c)] });
}

export async function pairAdd(sysid: number, link: string) {
  const ok = await run(core.pairAdd(sysid, link));
  // The "joined" toast confirms it.
  if (ok !== undefined) await refreshPairing();
}

function rememberPaired(sysid: number, on: boolean) {
  const s = useApp.getState();
  const has = s.settings.paired.includes(sysid);
  if (on && !has) s.setSettings({ paired: [...s.settings.paired, sysid].sort((a, b) => a - b) });
  if (!on && has) s.setSettings({ paired: s.settings.paired.filter((x) => x !== sysid) });
}

// ------------------------------------------------------------------ bridge

let started = false;
/** This window is a pop-out: it watches, the main window acts. */
let watchOnly = false;
const modesKind: Record<number, string> = {};
let activeTurn = 0;

function forgetModes(sysid?: number) {
  const modes = { ...useFleet.getState().modes };
  for (const k of sysid === undefined ? Object.keys(modes).map(Number) : [sysid]) {
    delete modes[k];
    delete modesKind[k];
  }
  useFleet.getState().set({ modes });
}

/** Read the fleet list now, for a caller that just changed something it shows and can't wait for its next update. */
export async function refreshFleet() {
  const list = await core.fleetList().catch(() => null);
  if (list) onFleet(list);
}

/** `secondary`: a pop-out window, which only watches; the main window owns pairing. */
export async function startFleetBridge(secondary = false) {
  if (started) return;
  started = true;
  watchOnly = secondary;
  if (!secondary) shareArmTimers();
  if (!secondary) await core.setPaired(useApp.getState().settings.paired).catch(() => {});
  await subscribeFleet(onFleet);
  await onCoreEvent(onEvent);
  onFleet(await core.fleetList().catch(() => []));
  void refreshPairing();
  void refreshLinks();
}

export async function refreshLinks() {
  const info = await core.linkInfo().catch(() => null);
  if (!info) return;
  const links = info.links ?? (info.url ? [info.url] : []);
  useFleet.getState().set({ links });
  noteOpenLinks(links, info.connected, info.demo, info.simLinks);
  // Removing the first link promotes another; the connection chip follows it.
  const s = useApp.getState();
  if (info.connected && info.url !== s.linkUrl) s.set({ linkUrl: info.url });
}

/** Homes the operator set, to catch a vehicle that moves home on arming. */
const homeWatch = newHomeWatch();

/** Return-altitude parameters a fleet job sets before RTL (ArduPilot 4.6 and 4.7 names, PX4). */
const RTL_ALT_PARAMS = ["RTL_ALT", "RTL_ALT_M", "RTL_ALTITUDE", "ALT_HOLD_RTL", "RTL_RETURN_ALT"];

/** How a fleet job's parameter change is described: only return-altitude parameters say "Return altitude". */
export function paramNoteKey(name: string): string {
  if (name.includes("SYS")) return "fleet.note.sysid";
  if (name.endsWith("LOITER_RAD")) return "fleet.note.loiterRadius";
  if (RTL_ALT_PARAMS.includes(name)) return "fleet.note.rtlAlt";
  // Anything else by its name: a plane takeoff's TKOFF_ALT.
  return "fleet.note.param";
}

function onFleet(list: FleetVehicle[]) {
  // The list has caught up with the last switch (or that vehicle is gone): trust its flags again.
  if (knownActive !== null && (!list.some((v) => v.sysid === knownActive) || list.some((v) => v.active && v.sysid === knownActive))) knownActive = null;
  // A list read before the last switch still marks the old drone: keep naming the new one.
  if (knownActive !== null) list = withActive(list, knownActive);
  fleetLive.vehicles = list;
  fleetLive.rev++;
  // The Clock gadget's armed timer follows every fleet update, so arming and
  // disarming count while no Clock is drawn (another view, a hidden window).
  const now = performance.now();
  for (const v of list) armTimer(v, now);
  // Only one window writes old loiter radii back, or two jobs would race.
  if (!watchOnly) checkLoiterRestore(list, restoreLoiterRadius);
  // One window writes settings.
  if (!watchOnly) adoptOldNames(list);
  // One window warns, or every window would pop the same warning.
  if (!watchOnly) {
    for (const sysid of homesResetOnArm(homeWatch, list, Date.now())) {
      useApp.getState().toast("warn", i18n.t("fleet.warn.homeReset", { name: vehicleName(sysid) }), { sysid });
    }
  }
  for (const v of list) {
    if (!v.has_position) continue;
    const tr = (fleetLive.trails[v.sysid] ??= []);
    const last = tr[tr.length - 1];
    if (!last || Math.abs(last[0] - v.lat) + Math.abs(last[1] - v.lon) > 3e-6 || last[2] === undefined || Math.abs(last[2] - v.alt_msl) > 2) {
      tr.push([v.lat, v.lon, v.alt_msl]);
      if (tr.length > 1200) tr.splice(0, 200);
    }
  }
  const f = useFleet.getState();
  const present = new Set(list.map((v) => v.sysid));
  keepSquawksOf(present);
  const selection = f.selection.filter((s) => present.has(s));
  f.set({ vehicles: list, selection: selection.length === f.selection.length ? f.selection : selection });
  // Fetch each new vehicle's modes once, for the Mode menu and plans, and
  // again if the ID comes back as another kind of vehicle.
  for (const v of list) {
    // Flavor too: an ACFLY board first looks like PX4 and has other modes.
    const kind = `${v.firmware}/${v.class}/${v.flavor ?? "stock"}`;
    if (!f.modes[v.sysid] || modesKind[v.sysid] !== kind) {
      // Another kind of vehicle behind a fleet id: the old one's texts aren't
      // the new one's (the active vehicle's are dropped on vehicleFound).
      const was = modesKind[v.sysid];
      const active = useApp.getState().t?.sysid ?? -1;
      if (was !== undefined && was !== kind && v.sysid !== active) {
        const s = useApp.getState();
        const messages = dropVehicleTexts(s.messages, v.sysid, active);
        if (messages !== s.messages) s.set({ messages });
      }
      // ...and the plan written to the old one is not on the new one, active or not.
      if (was !== undefined && was !== kind) forgetVehicle(v.sysid);
      modesKind[v.sysid] = kind;
      useFleet.getState().set({ modes: { ...useFleet.getState().modes, [v.sysid]: [] } });
      void core
        .fleetModes(v.sysid)
        .then((ms) => {
          // An answer for a kind the vehicle no longer is would undo the newer fetch.
          if (modesKind[v.sysid] !== kind) return;
          useFleet.getState().set({ modes: { ...useFleet.getState().modes, [v.sysid]: ms.map((x) => x.name) } });
        })
        .catch(() => {});
    }
  }
}

/**
 * Whether a switch of the active vehicle leaves the plan alone in this window:
 * in the main window only while it has unsaved edits; in a pop-out always,
 * since its plan is the main window's copy and comes from there.
 */
export function keepPlanOnSwitch(dirty: boolean, popout = POPOUT) {
  return dirty || popout;
}

async function onEvent(e: CoreEvent) {
  const s = useApp.getState();
  const f = useFleet.getState();
  switch (e.type) {
    case "fleetJob":
      finishIdMove(e);
      applyJobEvent(e);
      break;
    case "activeVehicle": {
      knownActive = e.sysid;
      vehicleSwitches.n++;
      // Name the new drone everywhere now, not at the next fleet list: its
      // kept parameters can arrive right after this.
      f.set({ switching: null, vehicles: withActive(f.vehicles, e.sysid) });
      live.trail = [...(fleetLive.trails[e.sysid] ?? [])];
      live.trailRev++;
      // The plan belongs to the main window: a pop-out keeps what the main
      // window sent it (lib/missionShare.ts, lib/mapWindow.ts), and gets the
      // main window's cleared or kept plan from there.
      const keepMission = keepPlanOnSwitch(s.missionDirty);
      // Clear at once: the new vehicle's parameters may arrive while the
      // modes and messages below are still loading, and the old vehicle's
      // messages must not be taken for the new one's.
      s.set({
        vehicleSeen: true,
        vehicleLost: false,
        t: null,
        messages: [],
        params: {},
        paramsChanged: {},
        paramEdits: {},
        paramDefaults: {},
        paramProgress: null,
        paramsOf: null,
        ...(keepMission ? {} : { mission: [], selectedWp: null }),
      });
      if (!keepPlanOnSwitch(false)) resetGeoForVehicle();
      // The new vehicle's checks arrive with its events (PX4) or its next PreArm texts.
      useHealth.setState({ status: null });
      clearAutopilotTexts();
      const turn = ++activeTurn;
      s.toast("ok", t("fleet.nowActive", { name: vehicleName(e.sysid) }));
      // Drops the previous vehicle's modes at once, then loads this one's.
      void loadProfile();
      const messages = await core.statusMessages();
      // A later switch has already loaded its own.
      if (turn === activeTurn) useApp.getState().set({ messages });
      break;
    }
    case "fleetJoined":
      forgetLinkNews(e.sysid);
      endLinkLoss(e.sysid);
      // Its id is taken now: the free id offered on a clash changes.
      void refreshPairing();
      if (f.vehicles.length >= 1) {
        const sim = isSimLink(e.link) ? simNumber(e.link) : null;
        const name = vehicleMetaOf(e.sysid, s.settings.vehicleMeta, e.link)?.name ?? (sim !== null ? t("sim.vehicleName", { n: sim }) : `${t(`vehicleClass.${e.class}`)} ${e.sysid}`);
        s.toast("ok", t("fleet.joined", { name, sysid: e.sysid, link: linkLabel(e.link) }));
      }
      break;
    case "fleetLeft":
      forgetLinkNews(e.sysid);
      f.set({ selection: f.selection.filter((x) => x !== e.sysid), follow: f.follow === e.sysid ? null : f.follow });
      delete fleetLive.trails[e.sysid];
      forgetModes(e.sysid);
      break;
    case "fleetLink":
      if (e.health === "lost") {
        noteLinkLost(e.sysid);
        s.toast("warn", t("fleet.linkLost", { name: vehicleName(e.sysid) }), { sysid: e.sysid, alarm: true, linkLoss: true });
      } else if (e.health === "ok" && noteLinkBack(e.sysid)) {
        endLinkLoss(e.sysid);
        s.toast("ok", t("fleet.linkBack", { name: vehicleName(e.sysid) }));
      }
      break;
    case "fleetStatusText": {
      const m = { severity: e.severity, text: `${vehicleName(e.sysid)}: ${e.text}`, t_ms: Date.now(), from: { sysid: e.sysid, text: e.text } };
      s.set({ messages: [...s.messages.slice(-199), m] });
      popAutopilot(m);
      break;
    }
    case "fleetPaired":
      if (e.remember) rememberPaired(e.sysid, true);
      break;
    case "fleetUnpaired":
      rememberPaired(e.sysid, false);
      break;
    case "pairingChanged":
      await refreshPairing();
      break;
    case "sameVehicleTwoLinks": {
      // Once per drone and pair of links this session: a note, not a clash.
      const k = `${e.sysid}|${e.used}|${e.ignored}`;
      if (twoLinksTold.has(k)) break;
      twoLinksTold.add(k);
      s.toast("info", t("fleet.twoLinks", { name: vehicleName(e.sysid), used: linkLabel(e.used), ignored: linkLabel(e.ignored) }), { sysid: e.sysid });
      break;
    }
    case "linkAdded":
      s.toast("ok", t("fleet.linkAdded", { url: linkLabel(e.url) }));
      void refreshLinks();
      break;
    case "linkOpened":
      void refreshLinks();
      break;
    case "linkRemoved":
      s.toast(e.reason ? "warn" : "info", e.reason ? t("fleet.linkRemovedReason", { url: linkLabel(e.url), reason: e.reason }) : t("fleet.linkRemoved", { url: linkLabel(e.url) }));
      void refreshLinks();
      break;
    case "linkClosed":
      forgetModes();
      resetActiveSwitch();
      f.set({ vehicles: [], selection: [], follow: null, fitAll: true, links: [] });
      keepSquawksOf(new Set());
      fleetLive.vehicles = [];
      fleetLive.trails = {};
      break;
  }
}
