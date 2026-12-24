// The drones this computer has been connected to, so the Start screen can show
// them before anything is connected: name, kind, how it looks, when it was last
// heard and what its setup still misses. Kept on this computer only.
import { droneModel, type DroneModel } from "./droneModel";
import type { FleetVehicle } from "./core";
import { frameIcon } from "../components/vehicleIcon";
import { activeVehicleColor, hasVehicleName, useFleet, vehicleName } from "./fleet";
import { linkName } from "./linkNames";
import { useLogbook } from "./logbook";
import { useLogs } from "./logs";
import { definePrefs } from "./prefs";
import { isReplayLink, useSavedFleets } from "./savedFleets";
import type { SetupPage } from "./setupPages";
import { stepsLeft } from "./setupParts";
import { wizardSteps } from "./setupWizard";
import { isSimLink } from "./simLinks";
import { useApp } from "./store";
import { UAVLINK_PREFIX, isUavlink } from "./uavlink";

export interface KnownDrone {
  link: string;
  sysid: number;
  /** Its own name, or "" when it goes by its link's name (read when shown: the user can change it) or has none. */
  name: string;
  /** Its map icon ("quad", "vtol"…), for the kind in words. */
  icon: string;
  class: string;
  model: DroneModel | null;
  color: string;
  /** Last heard, ms since epoch. */
  seen: number;
  /** Battery then, percent; -1 when it wasn't known. */
  battery: number;
  /** Its key in the logbook, or "". */
  aircraft: string;
  /** Setup its parameters showed was missing. */
  setup: SetupPage[];
}

const MAX = 24;

export const useKnownDrones = definePrefs("knownDrones", {
  list: [] as KnownDrone[],
  /** Links taken off the Start screen by an earlier version, until a drone is heard there again. Now removing a drone removes its connection. */
  hidden: [] as string[],
});

const same = (a: Pick<KnownDrone, "link" | "sysid">, b: Pick<KnownDrone, "link" | "sysid">) => a.link === b.link && a.sysid === b.sysid;

/**
 * `list` with what was just seen of these drones, last heard first. What a new
 * look doesn't know (its parameters aren't read yet) stays as it was.
 */
export function noteDrones(list: KnownDrone[], now: (Omit<KnownDrone, "model" | "setup"> & Partial<Pick<KnownDrone, "model" | "setup">>)[]): KnownDrone[] {
  const out = [...list];
  for (const d of now) {
    const i = out.findIndex((x) => same(x, d));
    const old = i >= 0 ? out[i] : undefined;
    // Another kind of drone behind the same id and link: nothing of the old one holds.
    const kept = old && old.icon === d.icon ? old : undefined;
    const next: KnownDrone = {
      ...d,
      battery: d.battery >= 0 ? d.battery : (kept?.battery ?? -1),
      aircraft: d.aircraft || (kept?.aircraft ?? ""),
      model: d.model ?? kept?.model ?? null,
      setup: d.setup ?? kept?.setup ?? [],
    };
    if (i >= 0) out[i] = next;
    else out.push(next);
  }
  return out.sort((a, b) => b.seen - a.seen).slice(0, MAX);
}

/** `list` after the drone `from` on `link` was given the id `to`: still one drone, not a second one beside the old id. */
export function withNewId(list: KnownDrone[], link: string, from: number, to: number): KnownDrone[] {
  if (from === to || !list.some((d) => same(d, { link, sysid: from }))) return list;
  // Heard with its new id already: only the old one goes.
  if (list.some((d) => same(d, { link, sysid: to }))) return list.filter((d) => !same(d, { link, sysid: from }));
  return list.map((d) => (same(d, { link, sysid: from }) ? { ...d, sysid: to } : d));
}

/**
 * `list` without the UAVcast drones whose connection is gone (`kept`: every
 * link still remembered). Earlier versions left the drone on the Start
 * screen when it was removed in Connections.
 */
export const withoutOrphans = (list: KnownDrone[], kept: string[]): KnownDrone[] => list.filter((d) => !isUavlink(d.link) || kept.includes(d.link));

export interface StartEntry {
  link: string;
  drone: KnownDrone | null;
}

/**
 * What the Start screen offers, the drones connected last time first. A UDP
 * port that only listens says nothing about a drone, so it is left out until
 * one was heard there or the user named it.
 */
export function startEntries(o: { known: KnownDrone[]; lastOpen: string[]; recent: string[]; uavcast: string[]; hidden: string[]; named: (link: string) => boolean }): StartEntry[] {
  const known = [...o.known].sort((a, b) => b.seen - a.seen);
  const links = [...new Set([...o.lastOpen, ...known.map((d) => d.link), ...o.recent, ...o.uavcast])].filter((u) => !isReplayLink(u));
  return links.flatMap((link): StartEntry[] => {
    const on = known.filter((d) => d.link === link);
    if (on.length) return on.map((drone) => ({ link, drone }));
    if (o.hidden.includes(link)) return [];
    return isUavlink(link) || o.named(link) || !/^udp(in)?:/.test(link) ? [{ link, drone: null }] : [];
  });
}

/** `entries` in the order their links have in `order`; links that aren't in it come last. */
export function inOrder(entries: StartEntry[], order: string[]): StartEntry[] {
  const at = (e: StartEntry) => (order.includes(e.link) ? order.indexOf(e.link) : order.length);
  return [...entries].sort((a, b) => at(a) - at(b));
}

/**
 * What to call a drone beside the others in `all`: its plain name, with its
 * system id when another drone would be called the same ("Quadcopter 7"). A
 * name the user gave it stays as it is; one given to its link too, unless
 * several drones go by that link's name.
 */
export function numberedName(e: StartEntry, all: StartEntry[], plain: (e: StartEntry) => string, named: (link: string) => boolean): string {
  const name = plain(e);
  const d = e.drone;
  if (!d || d.name) return name;
  return all.some((o) => o.drone && (o.link === e.link || !named(e.link)) && o.drone.sysid !== d.sysid && plain(o) === name) ? `${name} ${d.sysid}` : name;
}

/** Drones on one link last heard within this long of each other were there together, ms. */
const TOGETHER_MS = 120_000;

/**
 * The drones a saved fleet connects, in its order. A link stands for one drone
 * until several were heard there together the last time; one that was there
 * before that (another drone on the same radio) doesn't count.
 */
export function fleetDrones(links: string[], known: KnownDrone[]): StartEntry[] {
  return links.flatMap((link): StartEntry[] => {
    const on = known.filter((d) => d.link === link);
    if (!on.length) return [{ link, drone: null }];
    const last = Math.max(...on.map((d) => d.seen));
    return on
      .filter((d) => last - d.seen < TOGETHER_MS)
      .sort((a, b) => a.sysid - b.sysid)
      .map((drone) => ({ link, drone }));
  });
}

/**
 * The name to keep for a drone shown as `shown`: "" when that is only its
 * link's name, or its type and number on a link without one. Several drones on
 * a named link are told apart by type and number.
 */
export const ownName = (shown: string, given: boolean, link: string) => (given || (link && shown !== link) ? shown : "");

/** The real drones heard now. The one in use has its parameters here; the others are known by their type. */
function heardNow(): Parameters<typeof noteDrones>[1] {
  const s = useApp.getState();
  if (!s.connected || s.demo || useLogs.getState().replay) return [];
  const book = useLogbook.getState().view;
  // A link just closed can still have its vehicle in the list for a moment.
  const open = useFleet.getState().links;
  const real = (v: FleetVehicle) => v.link && (!open.length || open.includes(v.link)) && !v.sim && !v.on_sim_link && !isSimLink(v.link) && !isReplayLink(v.link) && v.health === "ok";
  return useFleet
    .getState()
    .vehicles.filter(real)
    .map((v) => {
      // Its own parameters, all of them: a half read list would call finished setup unfinished.
      const params = s.paramsOf === v.sysid && !s.paramProgress && Object.keys(s.params).length ? s.params : null;
      const kind = { firmware: v.firmware, class: v.class, mav_type: v.mav_type, vtol: v.vtol };
      return {
        link: v.link,
        sysid: v.sysid,
        name: ownName(vehicleName(v.sysid), hasVehicleName(v.sysid), linkName(v.link)),
        icon: frameIcon(v.class, v.mav_type, v.vtol) ?? "",
        class: v.class,
        color: activeVehicleColor(v.sysid),
        seen: Date.now(),
        battery: v.battery_remaining,
        aircraft: book?.fleet[v.sysid] ?? "",
        ...(params
          ? { model: droneModel(kind, params), setup: stepsLeft(wizardSteps({ firmware: v.firmware, class: v.class, vtol: v.vtol, sysid: v.sysid }, params), v.firmware, params) as SetupPage[] }
          : {}),
        // Without parameters: its type, unless a better look was kept.
        ...(params || useKnownDrones.getState().list.some((d) => d.link === v.link && d.sysid === v.sysid && d.model) ? {} : { model: droneModel(kind) }),
      };
    });
}

/** Keep the list up to date while drones are connected. Main window only. */
export function startKnownDrones() {
  const known = useKnownDrones.getState();
  const { recentLinks, uavcastDrones, lastLink } = useApp.getState().settings;
  const { lastOpen, fleets } = useSavedFleets.getState();
  const list = withoutOrphans(known.list, [...uavcastDrones.map((d) => UAVLINK_PREFIX + d.id), ...recentLinks, lastLink, ...lastOpen, ...fleets.flatMap((f) => f.links)]);
  if (list.length < known.list.length) known.set({ list });
  const note = () => {
    const now = heardNow();
    if (!now.length) return;
    const { list, hidden, set } = useKnownDrones.getState();
    set({ list: noteDrones(list, now), hidden: hidden.filter((u) => !now.some((d) => d.link === u)) });
  };
  const id = setInterval(note, 10_000);
  // Seen for less than that: when its parameters are in, too.
  const off = useApp.subscribe((s, p) => {
    if (p.paramProgress && !s.paramProgress) setTimeout(note, 500);
  });
  return () => {
    clearInterval(id);
    off();
  };
}
