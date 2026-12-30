import { create } from "zustand";
import i18n from "../i18n";
import type { MissionItem, Telemetry } from "./core";

const t = i18n.t.bind(i18n);

/**
 * Whether the plan on screen is the one on the vehicle, and how the last
 * Write went. Shown next to Write in the Plan toolbar (PlanSyncChip), so a
 * write is confirmed where it was pressed, without a pop-up.
 */

/** What we last put on (or read from) a vehicle. */
export interface Synced {
  /** planSignature of the plan at the time. */
  sig: string;
  /** Items without home. */
  count: number;
  /** Date.now() of the write or read. */
  at: number;
  /** The vehicle's id for the plan (MISSION_ACK opaque_id / MISSION_CURRENT.mission_id), 0 = not known. */
  missionId: number;
  how: "written" | "read";
  /** It has a landing sequence (DO_LAND_START): ArduPlane's Land flies that one, and is refused without. */
  landing: boolean;
}

/** MAV_CMD_DO_LAND_START */
const LAND_START = 189;

/** A write that the vehicle refused or that did not finish. */
export interface WriteFailure {
  sysid: number;
  /** Plain words: what went wrong, with the vehicle's own reason when it gave one. */
  text: string;
  /** Plan row the vehicle refused (home is 0), when it said. */
  item: number | null;
}

interface PlanOnVehicleState {
  /** Per system id. */
  synced: Record<number, Synced>;
  /** System id being written to, or null. */
  writing: number | null;
  failed: WriteFailure | null;
  /** Bumped when links close: what was learned before is about another connection. */
  epoch: number;
}

export const usePlanOnVehicle = create<PlanOnVehicleState>(() => ({ synced: {}, writing: null, failed: null, epoch: 0 }));

/** The parts of an item that make it the same item on the vehicle. */
function itemKey(it: MissionItem): string {
  const n = (v: number, d: number) => (Number.isFinite(v) ? Number(v.toFixed(d)) : String(v));
  // A yaw that isn't set (null) is 0 once it has been on a vehicle.
  const p4 = it.param4 ?? 0;
  return [it.command, it.frame, n(it.param1, 4), n(it.param2, 4), n(it.param3, 4), n(p4, 4), n(it.x, 7), n(it.y, 7), n(it.z, 2), it.autocontinue === false ? 0 : 1].join(",");
}

/**
 * A fingerprint of the plan as the vehicle would hold it. Home (row 0) is left
 * out: ArduPilot replaces it with its own home on every write.
 */
export function planSignature(items: MissionItem[]): string {
  return items.slice(1).map(itemKey).join(";");
}

/** MISSION_CURRENT.mission_state: the vehicle holds no mission. */
const NO_MISSION = 1;

/**
 * Whether the vehicle itself says it holds no mission. ArduPilot sends no
 * item count then, so this is the only sign of an erased plan. Not taken
 * from PX4, which is told apart by its plan id.
 */
export const saysNoMission = (v: { firmware?: string | null; mission_state?: number } | null | undefined): boolean => !!v && v.firmware !== "px4" && v.mission_state === NO_MISSION;

/**
 * Whether `sysid` holds exactly this plan, so that a row number here means
 * the same item there. `empty`: the vehicle says it holds no mission
 * ([`saysNoMission`]), so the plan written to it is gone.
 */
export function holdsPlan(synced: PlanOnVehicleState["synced"], sysid: number | undefined, items: MissionItem[], empty = false, now = Date.now()): boolean {
  const s = sysid === undefined ? undefined : synced[sysid];
  if (!s || s.sig !== planSignature(items)) return false;
  return !(empty && s.count > 0 && now - s.at > SETTLE_MS);
}

export type SyncView =
  | { kind: "writing" }
  | { kind: "failed"; failure: WriteFailure }
  /** The vehicle holds exactly this plan. */
  | { kind: "onVehicle"; count: number; at: number; how: "written" | "read" }
  /** Changed here since it was written or read. */
  | { kind: "edited" }
  /** Someone else (another ground station, a script) replaced the plan on the vehicle. */
  | { kind: "changedOnVehicle" }
  /** Nothing known about this vehicle's plan. */
  | { kind: "unknown" };

/** After a write or read, the vehicle's own counts may still be the old plan's for a moment, ms. */
export const SETTLE_MS = 3000;

/** What the vehicle says about the plan it holds (MISSION_CURRENT). */
export interface VehiclePlan {
  /** mission_id: PX4 and newer autopilots; 0 when not sent. */
  missionId: number;
  /** Items without home (total), null when not sent. */
  total: number | null;
  /** The vehicle says it holds no mission ([`saysNoMission`]). */
  empty?: boolean;
}

/** What `t` says about the plan its vehicle holds. */
export const vehiclePlan = (t: Pick<Telemetry, "firmware" | "mission_id" | "mission_total" | "mission_state"> | null | undefined): VehiclePlan => ({
  missionId: t?.mission_id ?? 0,
  total: t?.mission_total ?? null,
  empty: saysNoMission(t),
});

/**
 * What the chip shows for `items` against vehicle `sysid`. A plan replaced
 * from elsewhere shows by its id where the vehicle sends one, else by its
 * item count (ArduPilot sends no id).
 */
export function syncView(items: MissionItem[], sysid: number | null | undefined, vp: VehiclePlan, st: PlanOnVehicleState, now = Date.now()): SyncView {
  if (sysid == null) return { kind: "unknown" };
  if (st.writing === sysid) return { kind: "writing" };
  if (st.failed?.sysid === sysid) return { kind: "failed", failure: st.failed };
  const s = st.synced[sysid];
  if (!s) return { kind: "unknown" };
  // Telemetry can still carry the old plan's id or count for a moment after a write or read.
  const settled = now - s.at > SETTLE_MS;
  if (settled && s.missionId && vp.missionId && s.missionId !== vp.missionId) return { kind: "changedOnVehicle" };
  // Erased from here, and it holds a plan again.
  if (settled && !s.count && vp.total) return { kind: "changedOnVehicle" };
  // Without an id, the count: the plan PX4 holds can differ in count from the one on screen, but PX4 sends ids.
  if (settled && !vp.missionId && vp.total != null && vp.total !== s.count) return { kind: "changedOnVehicle" };
  // It says it holds no mission: erased from elsewhere, or another aircraft now answers on this id.
  if (settled && s.count && vp.empty) return { kind: "changedOnVehicle" };
  // Nothing on the vehicle (erased) and nothing on screen: nothing to say.
  if (!s.count && items.length < 2) return { kind: "unknown" };
  if (planSignature(items) !== s.sig) return { kind: "edited" };
  return { kind: "onVehicle", count: s.count, at: s.at, how: s.how };
}

/** Whether the mission `t`'s vehicle holds is known to have no landing sequence. Not when it was replaced from elsewhere, or isn't known, and not when the vehicle says nothing about its mission: a swap from elsewhere wouldn't show. */
export function lacksLanding(t: (Pick<Telemetry, "sysid"> & Parameters<typeof vehiclePlan>[0]) | null | undefined, st = usePlanOnVehicle.getState(), now = Date.now()): boolean {
  const s = t ? st.synced[t.sysid] : undefined;
  if (!t || !s?.count || s.landing || st.writing === t.sysid) return false;
  const vp = vehiclePlan(t);
  return (vp.total != null || vp.missionId !== 0) && syncView([], t.sysid, vp, { ...st, failed: null }, now).kind === "edited";
}

/** Start a write to `sysid`; pass what it returns to `wrote` or `writeFailed`. */
export function startWrite(sysid: number): number {
  usePlanOnVehicle.setState({ writing: sysid, failed: null });
  return usePlanOnVehicle.getState().epoch;
}

/** Links closed: forget what each vehicle held (a new link may bring another aircraft on the same id). */
export function forgetVehicles() {
  usePlanOnVehicle.setState((st) => ({ synced: {}, writing: null, failed: null, epoch: st.epoch + 1 }));
}

/** Another aircraft answers on `sysid` now (a copter swapped for a plane on the same id): what the old one held says nothing about it. */
export function forgetVehicle(sysid: number) {
  const st = usePlanOnVehicle.getState();
  if (!(sysid in st.synced) && st.failed?.sysid !== sysid) return;
  const synced = { ...st.synced };
  delete synced[sysid];
  usePlanOnVehicle.setState({ synced, failed: st.failed?.sysid === sysid ? null : st.failed });
}

/** The vehicle accepted `items`; `missionId` is its id for them (0 = none sent). */
export function wrote(sysid: number, items: MissionItem[], missionId: number, at = Date.now(), epoch = usePlanOnVehicle.getState().epoch) {
  const st = usePlanOnVehicle.getState();
  // Finished on a link that has since closed.
  if (epoch !== st.epoch) return;
  usePlanOnVehicle.setState({
    writing: st.writing === sysid ? null : st.writing,
    failed: st.failed?.sysid === sysid ? null : st.failed,
    synced: { ...st.synced, [sysid]: { sig: planSignature(items), count: Math.max(0, items.length - 1), at, missionId, how: "written", landing: items.some((it) => it.command === LAND_START) } },
  });
}

export function writeFailed(f: WriteFailure, epoch = usePlanOnVehicle.getState().epoch) {
  const st = usePlanOnVehicle.getState();
  if (epoch !== st.epoch) return;
  usePlanOnVehicle.setState({ writing: st.writing === f.sysid ? null : st.writing, failed: f });
}

/** The plan was read from the vehicle: what is on screen is what it holds. */
export function readFrom(sysid: number, items: MissionItem[], missionId: number, at = Date.now(), epoch = usePlanOnVehicle.getState().epoch) {
  const st = usePlanOnVehicle.getState();
  if (epoch !== st.epoch) return;
  usePlanOnVehicle.setState({
    failed: st.failed?.sysid === sysid ? null : st.failed,
    synced: { ...st.synced, [sysid]: { sig: planSignature(items), count: Math.max(0, items.length - 1), at, missionId, how: "read", landing: items.some((it) => it.command === LAND_START) } },
  });
}

export function dismissFailure() {
  usePlanOnVehicle.setState({ failed: null });
}

/**
 * Plain words for a refused plan upload. `detail` is the core's
 * MissionRejected: [MAV_MISSION result, plan row or null, the vehicle's own text or null].
 */
export function missionRefusalText(detail: unknown): { text: string; item: number | null } {
  // The app shell sends a non-string detail as JSON text.
  let d = detail;
  if (typeof d === "string" && d.startsWith("[")) {
    try {
      d = JSON.parse(d);
    } catch {
      /* not JSON: shown as it is */
    }
  }
  const [code, item, reason] = Array.isArray(d) ? d : [String(d ?? ""), null, null];
  const short = String(code ?? "").replace(/^MAV_MISSION_/, "");
  const key = `plan.result.${short}`;
  const what = i18n.exists(key) ? t(key) : short.toLowerCase().replace(/_/g, " ");
  const row = typeof item === "number" ? item : null;
  // Row 0 is home: name it, the rest by their number in the list.
  const where = row == null ? "" : row === 0 ? t("plan.home") : t("plan.itemN", { n: row });
  const head = where ? t("plan.refusedItem", { where, what }) : t("plan.refused", { what });
  return { text: typeof reason === "string" && reason ? `${head}: ${reason}` : head, item: row };
}
