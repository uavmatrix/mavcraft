// While Setup, Parameters and Tools wait for the drone they now name to send
// its parameters, they show that instead of a page: never the previous
// drone's values (or none at all) under the new drone's name.
import { create } from "zustand";

/** What the pages show for the drone named `target`. */
export type ParamsWait =
  | { kind: "ready" }
  /** Its parameters aren't here yet; `received`/`total` while they download (total 0: not known yet). */
  | { kind: "loading"; sysid: number; received: number; total: number }
  /** Nothing has arrived for a while: offer to ask again, or to show the page without them. */
  | { kind: "stalled"; sysid: number; received: number; total: number };

export interface WaitInput {
  /** Drones connected. With one, the pages wait only while its parameters are coming in. */
  vehicles: number;
  /** The drone a switch is under way to, before the core says it switched. */
  switching: number | null;
  /** The drone the selector bar names. */
  shown: number | null;
  /** The drone whose parameters the pages have. */
  paramsOf: number | null;
  progress: { received: number; total: number } | null;
  /** The user chose to see this drone's pages without its parameters. */
  dismissed: number | null;
  /** Nothing new for longer than `STALL_MS`. */
  stalled: boolean;
}

/** No parameters, and no progress, for this long: offer Retry. */
export const STALL_MS = 12_000;

export function paramsWait(i: WaitInput): ParamsWait {
  const sysid = i.vehicles < 2 ? i.shown : (i.switching ?? i.shown);
  if (sysid === null) return { kind: "ready" };
  if (i.vehicles < 2) {
    // One drone: say so in the middle of the page while its list downloads, instead
    // of an empty page. Nothing asked yet (or a drone without MAVLink parameters): show the page.
    if (i.paramsOf === sysid || i.dismissed === sysid || !i.progress) return { kind: "ready" };
    return { kind: i.stalled ? "stalled" : "loading", sysid, received: i.progress.received, total: i.progress.total };
  }
  if (i.switching === null && i.paramsOf === sysid) return { kind: "ready" };
  if (i.switching === null && i.dismissed === sysid) return { kind: "ready" };
  const received = i.progress?.received ?? 0;
  const total = i.progress?.total ?? 0;
  return { kind: i.stalled && i.switching === null ? "stalled" : "loading", sysid, received, total };
}

/** "Show page anyway" for one drone, until another becomes the one shown. */
export const useParamsWait = create<{ dismissed: number | null; set: (p: { dismissed: number | null }) => void }>((set) => ({
  dismissed: null,
  set: (p) => set(p),
}));
