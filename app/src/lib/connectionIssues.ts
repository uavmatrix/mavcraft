// What is wrong with one row of the Connections list: the reasons behind its "!".
import type { FleetVehicle } from "./core";
import { batteryIssue, linkIssue, type TabInputs, type TabIssue, type TabLevel } from "./tabState";
import { noTelemetry, type UavLink } from "./uavlink";

/** One reason: `drawer.state.<key>` with its values, or for the link itself a full key. */
export type RowIssue = TabIssue & { sysid?: number; full?: boolean };

export interface RowInputs {
  /** The vehicles heard on the link. */
  on: Pick<FleetVehicle, "sysid" | "health" | "age_ms" | "link_loss_pct" | "battery_remaining" | "battery_voltage">[];
  isUav: boolean;
  uav: UavLink | undefined;
  /** The fleet drone whose ID another drone on this link also has. */
  clash: string | null;
  prefs: TabInputs["alertPrefs"];
}

const RANK: Record<TabLevel, number> = { ok: 0, warn: 1, error: 2 };

/**
 * The reasons a row needs a look, worst first. A link that is still opening, or
 * a port nobody sends to yet, is waiting, not wrong: its row already says so.
 */
export function rowIssues({ on, isUav, uav, clash, prefs }: RowInputs): RowIssue[] {
  const out: RowIssue[] = [];
  if (isUav && uav) {
    if (uav.access === "denied") out.push({ level: "error", key: "uavlink.state.denied", full: true });
    else if (uav.state !== "connecting" && uav.access === "pending") out.push({ level: "warn", key: "uavlink.state.pending", full: true });
    else if (noTelemetry(uav) && !clash && !on.some((v) => v.health !== "ok")) out.push({ level: "warn", key: "uavlink.noTelemetry", full: true });
  }
  if (clash) out.push({ level: "warn", key: "uavlink.clash.chip", full: true, vars: { other: clash } });
  for (const v of on) {
    // Lost or silent: its last loss and battery are old news.
    if (v.health !== "ok") {
      out.push({ level: v.health === "lost" ? "error" : "warn", key: `fleet.health.${v.health}`, full: true, vars: { s: Math.round(v.age_ms / 1000) }, sysid: v.sysid });
      continue;
    }
    for (const i of [linkIssue(false, v.link_loss_pct), batteryIssue(v, prefs)]) if (i) out.push({ ...i, sysid: v.sysid });
  }
  return out.sort((a, b) => RANK[b.level] - RANK[a.level]);
}
