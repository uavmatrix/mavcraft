import { create } from "zustand";
import i18n from "../i18n";
import type { MissionItem } from "./core";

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
}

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
}

export const usePlanOnVehicle = create<PlanOnVehicleState>(() => ({ synced: {}, writing: null, failed: null }));

/** The parts of an item that make it the same item on the vehicle. */
function itemKey(it: MissionItem): string {
  const n = (v: number, d: number) => (Number.isFinite(v) ? Number(v.toFixed(d)) : String(v));
  return [it.command, it.frame, n(it.param1, 4), n(it.param2, 4), n(it.param3, 4), n(it.param4, 4), n(it.x, 7), n(it.y, 7), n(it.z, 2), it.autocontinue === false ? 0 : 1].join(",");
}

/**
 * A fingerprint of the plan as the vehicle would hold it. Home (row 0) is left
 * out: ArduPilot replaces it with its own home on every write.
 */
export function planSignature(items: MissionItem[]): string {
  return items.slice(1).map(itemKey).join(";");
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
}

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
  if (s.missionId && vp.missionId && s.missionId !== vp.missionId) return { kind: "changedOnVehicle" };
  // Without an id, the count: the plan PX4 holds can differ in count from the one on screen, but PX4 sends ids.
  if (!vp.missionId && vp.total != null && vp.total !== s.count && now - s.at > SETTLE_MS) return { kind: "changedOnVehicle" };
  if (planSignature(items) !== s.sig) return { kind: "edited" };
  return { kind: "onVehicle", count: s.count, at: s.at, how: s.how };
}

export function startWrite(sysid: number) {
  usePlanOnVehicle.setState({ writing: sysid, failed: null });
}

/** The vehicle accepted `items`; `missionId` is its id for them (0 = none sent). */
export function wrote(sysid: number, items: MissionItem[], missionId: number, at = Date.now()) {
  const st = usePlanOnVehicle.getState();
  usePlanOnVehicle.setState({
    writing: st.writing === sysid ? null : st.writing,
    failed: st.failed?.sysid === sysid ? null : st.failed,
    synced: { ...st.synced, [sysid]: { sig: planSignature(items), count: Math.max(0, items.length - 1), at, missionId, how: "written" } },
  });
}

export function writeFailed(f: WriteFailure) {
  const st = usePlanOnVehicle.getState();
  usePlanOnVehicle.setState({ writing: st.writing === f.sysid ? null : st.writing, failed: f });
}

/** The plan was read from the vehicle: what is on screen is what it holds. */
export function readFrom(sysid: number, items: MissionItem[], missionId: number, at = Date.now()) {
  const st = usePlanOnVehicle.getState();
  usePlanOnVehicle.setState({
    failed: st.failed?.sysid === sysid ? null : st.failed,
    synced: { ...st.synced, [sysid]: { sig: planSignature(items), count: Math.max(0, items.length - 1), at, missionId, how: "read" } },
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
  const [code, item, reason] = Array.isArray(detail) ? detail : [String(detail ?? ""), null, null];
  const short = String(code ?? "").replace(/^MAV_MISSION_/, "");
  const key = `plan.result.${short}`;
  const what = i18n.exists(key) ? t(key) : short.toLowerCase().replace(/_/g, " ");
  const row = typeof item === "number" ? item : null;
  // Row 0 is home: name it, the rest by their number in the list.
  const where = row == null ? "" : row === 0 ? t("plan.home") : t("plan.itemN", { n: row });
  const head = where ? t("plan.refusedItem", { where, what }) : t("plan.refused", { what });
  return { text: typeof reason === "string" && reason ? `${head}: ${reason}` : head, item: row };
}
