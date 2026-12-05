// Proximity radar: the active vehicle's proximity sectors and avoidance state
// as the core reports them (polled while a radar or the map overlay shows
// them), and the pure helpers the radar and the map draw with. The core
// decides what the sensors see and what the avoidance is doing; this file
// only turns it into colours, rings and words.
import { create } from "zustand";
import { core, inTauri, type AvoidState, type ProximitySector, type ProximityView } from "./core";

/** How often the radar refreshes (the vehicle sends at 5 Hz while it is open). */
export const POLL_MS = 200;
/** Default gadget size, px. */
export const RADAR_SIZE = { w: 220, h: 248 };
/** Without a margin from the vehicle, this counts as close, m. */
export const DEFAULT_MARGIN = 2;

interface ProximityStore {
  view: ProximityView | null;
}

export const useProximity = create<ProximityStore>(() => ({ view: null }));

let users = 0;
let timer: ReturnType<typeof setInterval> | null = null;

async function poll() {
  try {
    const view = await core.proximity();
    const prev = useProximity.getState().view;
    if (!prev || JSON.stringify(prev) !== JSON.stringify(view)) useProximity.setState({ view });
  } catch {
    // No core (browser preview) or the link went away: keep the last view.
  }
}

/** Keep the proximity view fresh while something shows it. Returns the stop. */
export function watchProximity(): () => void {
  users++;
  if (!timer && inTauri) {
    void poll();
    timer = setInterval(() => void poll(), POLL_MS);
  }
  return () => {
    users--;
    if (users <= 0 && timer) {
      clearInterval(timer);
      timer = null;
      users = 0;
    }
  };
}

export type Level = "bad" | "warn" | "ok" | "clear" | "unknown";

/** How close a sector is: inside the margin, inside twice the margin, further, nothing, no reading. */
export function sectorLevel(s: Pick<ProximitySector, "distance" | "known">, margin: number | null): Level {
  if (!s.known) return "unknown";
  if (s.distance === null) return "clear";
  const m = margin ?? DEFAULT_MARGIN;
  if (s.distance <= m) return "bad";
  if (s.distance <= m * 2) return "warn";
  return "ok";
}

export const LEVEL_COLOR: Record<Level, string> = {
  bad: "var(--bad)",
  warn: "var(--warn)",
  ok: "var(--primary)",
  clear: "var(--line)",
  unknown: "var(--line)",
};

const NICE = [1, 2, 3, 5, 10, 15, 20, 25, 30, 40, 50, 75, 100, 150, 200, 300, 500];

/**
 * The radar's outer ring, m. `fixed` from the gadget's menu wins; otherwise
 * it fits the sensor's range, zooming in when everything seen is close so
 * near obstacles are not squeezed into the middle.
 */
export function radarRange(v: Pick<ProximityView, "max_distance" | "closest">, fixed?: number): number {
  if (fixed && fixed > 0) return fixed;
  const max = v.max_distance > 0 ? v.max_distance : 10;
  const nice = (x: number) => NICE.find((n) => n >= x) ?? Math.ceil(x / 100) * 100;
  const full = nice(max);
  if (!v.closest) return full;
  // Close by: show four times the closest distance, at least 5 m.
  return Math.min(full, nice(Math.max(5, v.closest.distance * 4)));
}

/** Range rings: three, at round numbers inside the outer ring. */
export function rings(range: number): number[] {
  const step = NICE.find((n) => n * 3 >= range) ?? range / 3;
  const out: number[] = [];
  for (let r = step; r < range - 1e-6; r += step) out.push(r);
  out.push(range);
  return out.slice(-3);
}

/** An annular wedge as an SVG path. Angles: degrees clockwise from up. */
export function wedgePath(cx: number, cy: number, r0: number, r1: number, a0: number, a1: number): string {
  const p = (r: number, a: number) => {
    const rad = (a * Math.PI) / 180;
    return `${(cx + r * Math.sin(rad)).toFixed(2)} ${(cy - r * Math.cos(rad)).toFixed(2)}`;
  };
  const large = a1 - a0 > 180 ? 1 : 0;
  if (r0 <= 0.01) return `M${cx} ${cy}L${p(r1, a0)}A${r1} ${r1} 0 ${large} 1 ${p(r1, a1)}Z`;
  return `M${p(r0, a0)}L${p(r1, a0)}A${r1} ${r1} 0 ${large} 1 ${p(r1, a1)}L${p(r0, a1)}A${r0} ${r0} 0 ${large} 0 ${p(r0, a0)}Z`;
}

/** An arc as an SVG path. Angles: degrees clockwise from up. */
export function arcPath(cx: number, cy: number, r: number, a0: number, a1: number): string {
  const p = (a: number) => {
    const rad = (a * Math.PI) / 180;
    return `${(cx + r * Math.sin(rad)).toFixed(2)} ${(cy - r * Math.cos(rad)).toFixed(2)}`;
  };
  return `M${p(a0)}A${r} ${r} 0 ${a1 - a0 > 180 ? 1 : 0} 1 ${p(a1)}`;
}

/** Eight compass words for a body-frame angle: ahead, front right, right... */
export function directionKey(angle: number): string {
  const keys = ["ahead", "frontRight", "right", "rearRight", "behind", "rearLeft", "left", "frontLeft"];
  const a = ((angle % 360) + 360) % 360;
  return keys[Math.round(a / 45) % 8];
}

/** The state chip's colour. */
export function stateTone(s: AvoidState): "bad" | "warn" | "ok" | "dim" {
  if (s === "holding") return "bad";
  if (s === "caution" || s === "no_data") return "warn";
  if (s === "clear") return "ok";
  return "dim";
}

/** Whether there is anything to draw. */
export const hasData = (v: ProximityView | null | undefined): v is ProximityView => !!v && v.sectors.length > 0;
