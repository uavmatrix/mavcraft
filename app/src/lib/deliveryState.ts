// The package delivery being edited in the Plan view, and putting it into the
// mission. Like a landing it stays editable after it is inserted: while its
// rows are untouched, "Update" replaces them. Deliveries already in the
// mission (written here, downloaded or opened from a file) can be picked up
// for editing one at a time.
import { create } from "zustand";
import type { MissionItem } from "./core";
import { CMD, renumber } from "./mission";
import { definePrefs } from "./prefs";
import { live, useApp } from "./store";
import { useGeo } from "./geofence";
import { currentVehicle, useSurvey } from "./surveyState";
import { useLanding } from "./landingState";
import { DELIVERY_SETTINGS, blockAt, defaultDelivery, deliveryBlocks, deliveryItems, methodsFor, winchTiming, type Delivery, type DeliverySettings, type DropMethod } from "./delivery";
import type { LatLon, SurveyVehicle } from "./survey";

export interface DeliveryPrefs extends DeliverySettings {
  /** The method a new delivery starts with. */
  method: DropMethod;
}

export const useDeliveryPrefs = definePrefs<DeliveryPrefs>("delivery", { ...DELIVERY_SETTINGS, method: "place" });

interface Block {
  start: number;
  rows: string;
}

interface DeliveryState {
  delivery: Delivery | null;
  block: Block | null;
  set: (p: Partial<Omit<DeliveryState, "set">>) => void;
}

export const useDelivery = create<DeliveryState>()((set) => ({
  delivery: null,
  block: null,
  set: (p) => set(p),
}));

/** Compare rows by what the vehicle gets, not by sequence numbers. */
function strip(it: MissionItem) {
  return [it.command, it.frame, it.param1, it.param2, it.param3, it.param4, it.x, it.y, it.z];
}
const rowsOf = (items: MissionItem[]) => JSON.stringify(items.map(strip));
const params = () => (useApp.getState().vehicleSeen ? useApp.getState().params : null);

/** Deliveries already in the store's mission. */
export function missionDeliveries() {
  return deliveryBlocks(useApp.getState().mission);
}

/** Open the delivery tool with a new delivery at `at`. */
export function startDelivery(v: SurveyVehicle | null, at: LatLon) {
  const methods = methodsFor(v);
  if (!methods.length) return;
  // One tool on the map at a time.
  useSurvey.getState().set({ shape: null, block: null });
  useLanding.getState().set({ pattern: null, block: null });
  const pref = useDeliveryPrefs.getState().method;
  const s = useApp.getState().settings;
  useDelivery.getState().set({ delivery: defaultDelivery(at, methods.includes(pref) ? pref : methods[0], s.defaultWpAlt || 30), block: null });
}

/** Edit delivery `i` of the mission (as missionDeliveries lists them). */
export function editDelivery(i: number) {
  const found = missionDeliveries()[i];
  if (!found) return;
  useSurvey.getState().set({ shape: null, block: null });
  useLanding.getState().set({ pattern: null, block: null });
  useDeliveryPrefs.getState().set({ frame: found.frame });
  const mission = useApp.getState().mission;
  useDelivery.getState().set({ delivery: found.delivery, block: { start: found.start, rows: rowsOf(mission.slice(found.start, found.start + found.count)) } });
}

/** Open the card for the delivery that mission row `row` belongs to. Returns false if it is not in one. */
export function editDeliveryAt(row: number): boolean {
  const mission = useApp.getState().mission;
  const b = blockAt(deliveryBlocks(mission), row);
  if (!b) return false;
  const k = missionDeliveries().findIndex((f) => f.start === b.start);
  if (k < 0) return false;
  editDelivery(k);
  return true;
}

/** The first row of the delivery being edited, while its rows are in the mission untouched (maps draw the card's own marker for it instead). */
export function editedBlockStart(mission: MissionItem[]): number | null {
  const st = useDelivery.getState();
  if (!st.delivery || !st.block) return null;
  const ins = deliveryInsertion(mission, st.block);
  return ins.remove > 0 ? ins.at : null;
}

export function cancelDelivery() {
  useDelivery.getState().set({ delivery: null, block: null });
}

// Fence/rally editing, surveys and landings take over the map: put the delivery away.
useGeo.subscribe((g, prev) => {
  if (g.layer !== prev.layer && g.layer !== "mission") cancelDelivery();
});
useSurvey.subscribe((s, prev) => {
  if (s.shape && !prev.shape) cancelDelivery();
});
useLanding.subscribe((s, prev) => {
  if (s.pattern && !prev.pattern) cancelDelivery();
});

/** Where the delivery's rows go: in place of its own untouched rows, else at the end (before a closing Return). */
export function deliveryInsertion(mission: MissionItem[], block: Block | null): { at: number; remove: number } {
  if (block) {
    const n = (JSON.parse(block.rows) as unknown[]).length;
    const now = mission.slice(block.start, block.start + n);
    if (now.length === n && rowsOf(now) === block.rows) return { at: block.start, remove: n };
    // Moved as a whole (rows dragged, or rows added or deleted above it): found where it went, if only once.
    const at: number[] = [];
    for (let i = 1; i + n <= mission.length; i++) if (rowsOf(mission.slice(i, i + n)) === block.rows) at.push(i);
    if (at.length === 1) return { at: at[0], remove: n };
  }
  const last = mission[mission.length - 1];
  if (mission.length > 1 && last && (last.command === CMD.NAV_RETURN_TO_LAUNCH || last.command === CMD.NAV_LAND)) return { at: mission.length - 1, remove: 0 };
  return { at: Math.max(1, mission.length), remove: 0 };
}

/** The delivery placed in the mission. */
export function placeDelivery(mission: MissionItem[], d: Delivery, s: DeliverySettings, v: SurveyVehicle, block: Block | null, p: Parameters<typeof winchTiming>[0]): { mission: MissionItem[]; block: Block } {
  const base = mission.length ? mission : [homeItem()];
  const { at, remove } = deliveryInsertion(base, block);
  const items = deliveryItems(d, s, v, winchTiming(p));
  const next = renumber([...base.slice(0, at), ...items, ...base.slice(at + remove)]);
  return { mission: next, block: { start: at, rows: rowsOf(next.slice(at, at + items.length)) } };
}

/** Insert (or update) the delivery in the store's mission. */
export function commitDelivery(): { ok: boolean; count: number; updated: boolean } {
  const st = useDelivery.getState();
  const { v } = currentVehicle();
  if (!st.delivery || !v || !methodsFor(v).includes(st.delivery.method)) return { ok: false, count: 0, updated: false };
  const app = useApp.getState();
  const updated = !!st.block && deliveryInsertion(app.mission, st.block).remove > 0;
  const r = placeDelivery(app.mission, st.delivery, useDeliveryPrefs.getState(), v, st.block, params());
  useDeliveryPrefs.getState().set({ method: st.delivery.method });
  // Done: the delivery now lives in the mission, with its own marker on every map and one group in the table.
  st.set({ delivery: null, block: null });
  app.set({ mission: r.mission, missionDirty: true, selectedWp: r.block.start });
  return { ok: true, count: (JSON.parse(r.block.rows) as unknown[]).length, updated };
}

function homeItem(): MissionItem {
  const t = live.t;
  return {
    seq: 0,
    frame: 0,
    command: CMD.NAV_WAYPOINT,
    param1: 0,
    param2: 0,
    param3: 0,
    param4: 0,
    x: t?.has_home ? t.home_lat : (t?.lat ?? 0),
    y: t?.has_home ? t.home_lon : (t?.lon ?? 0),
    z: 0,
  };
}
