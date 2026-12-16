// MAVLink inspector logic: names for senders and filtering of the groups.
// Kept out of the page so it can be tested.
import type { MsgGroup } from "./tools";
import { linkLabel } from "./linkLabel";

/** "MAV_TYPE_QUADROTOR" → "Quadrotor", "MAV_TYPE_FIXED_WING" → "Fixed wing". */
export function prettyType(t: string | null | undefined): string {
  if (!t) return "";
  const s = t.replace(/^MAV_TYPE_/, "").replace(/_/g, " ").toLowerCase();
  return s.charAt(0).toUpperCase() + s.slice(1);
}

const AUTOPILOTS: Record<string, string> = {
  MAV_AUTOPILOT_ARDUPILOTMEGA: "ArduPilot",
  MAV_AUTOPILOT_PX4: "PX4",
  MAV_AUTOPILOT_GENERIC: "Generic",
  MAV_AUTOPILOT_INVALID: "",
};

/** "MAV_AUTOPILOT_ARDUPILOTMEGA" → "ArduPilot"; no autopilot → "". */
export function prettyAutopilot(a: string | null | undefined): string {
  if (!a) return "";
  if (a in AUTOPILOTS) return AUTOPILOTS[a];
  const s = a.replace(/^MAV_AUTOPILOT_/, "").replace(/_/g, " ").toLowerCase();
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/** Messages per second over a group. */
export function groupHz(g: MsgGroup): number {
  return g.messages.reduce((a, m) => a + m.hz, 0);
}

/**
 * The groups to show: our own sent messages only with `showGcs`, and only the
 * messages whose name or id matches `q`. A term that matches the sender itself
 * (its kind, type, link as URL or as shown, or "sys:comp") keeps all of its messages. Empty groups
 * are left out.
 */
export function filterGroups(groups: MsgGroup[], q: string, showGcs: boolean, kindLabel: (kind: string) => string = (k) => k): MsgGroup[] {
  const term = q.trim().toLowerCase();
  const out: MsgGroup[] = [];
  for (const g of groups) {
    if (g.out && !showGcs) continue;
    if (!term) {
      out.push(g);
      continue;
    }
    const sender = [kindLabel(g.kind), g.kind, prettyType(g.mav_type), prettyAutopilot(g.autopilot), g.link, linkLabel(g.link), `${g.sysid}:${g.compid}`]
      .join(" ")
      .toLowerCase();
    if (sender.includes(term)) {
      out.push(g);
      continue;
    }
    const messages = g.messages.filter((m) => m.name.toLowerCase().includes(term) || String(m.id) === term);
    if (messages.length) out.push({ ...g, messages });
  }
  return out;
}
