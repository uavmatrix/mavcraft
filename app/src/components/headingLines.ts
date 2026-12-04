// Direction lines on a vehicle marker, like Mission Planner's: heading (red),
// desired heading from the nav controller (green), bearing to the current
// waypoint (orange) and GPS course over ground (black). They live inside the
// marker's own element and are turned with CSS transforms, so the map never
// redraws a path for them and their length stays the same on screen at any zoom.
import type { Settings } from "../lib/store";

export type LineKey = "heading" | "nav" | "target" | "cog";

export const LINES: { k: LineKey; color: string; setting: "hlHeading" | "hlNav" | "hlTarget" | "hlCog" }[] = [
  { k: "cog", color: "#111111", setting: "hlCog" },
  { k: "target", color: "#fb923c", setting: "hlTarget" },
  { k: "nav", color: "#22c55e", setting: "hlNav" },
  { k: "heading", color: "#ef4444", setting: "hlHeading" },
];

/** What a line needs from a vehicle: the active vehicle's telemetry and fleet entries both fit. */
export interface LineSource {
  heading: number;
  armed: boolean;
  groundspeed: number;
  has_nav: boolean;
  nav_bearing: number;
  target_bearing: number;
  wp_dist: number;
  has_cog: boolean;
  cog: number;
}

export type LineCfg = Pick<Settings, "hlHeading" | "hlNav" | "hlTarget" | "hlCog" | "hlLength">;

/** Below this ground speed the GPS course is noise, so its line is hidden. */
export const COG_MIN_SPEED = 1;

/** Angle in degrees for each entry of LINES, or null when that line is hidden. */
export function lineAngles(v: LineSource | null | undefined, cfg: LineCfg): (number | null)[] {
  return LINES.map(({ k, setting }) => {
    if (!v || !cfg[setting]) return null;
    switch (k) {
      case "heading":
        return norm(v.heading);
      // The nav controller's output only means something while the vehicle is
      // armed; on the ground it is stale and would point anywhere.
      case "nav":
        return v.has_nav && v.armed ? norm(v.nav_bearing) : null;
      case "target":
        return v.has_nav && v.armed && v.wp_dist > 0 ? norm(v.target_bearing) : null;
      case "cog":
        return v.has_cog && v.groundspeed >= COG_MIN_SPEED ? norm(v.cog) : null;
    }
  });
}

function norm(d: number) {
  return Number.isFinite(d) ? ((d % 360) + 360) % 360 : 0;
}

/** The lines' markup, to put first inside a marker (centred on `cx`,`cy` px). */
export function linesHtml(cx: number, cy: number) {
  return `<div class="mvx-hl" style="left:${cx}px;top:${cy}px">${LINES.map((l) => `<i class="mvx-hl-${l.k}" style="background:${l.color};display:none"></i>`).join("")}</div>`;
}

const last = new WeakMap<Element, string>();

/** Point the lines inside `marker` (its element); touches the DOM only when something changed. */
export function updateLines(marker: HTMLElement | null | undefined, v: LineSource | null | undefined, cfg: LineCfg) {
  const box = marker?.querySelector(".mvx-hl") as HTMLElement | null;
  if (!box) return;
  const angles = lineAngles(v, cfg);
  // Whole degrees are plenty on screen and keep the cache hit rate high.
  const key = `${cfg.hlLength}|${angles.map((a) => (a === null ? "-" : Math.round(a))).join(",")}`;
  if (last.get(box) === key) return;
  last.set(box, key);
  box.style.setProperty("--hl-len", `${cfg.hlLength}px`);
  const kids = box.children;
  angles.forEach((a, i) => {
    const el = kids[i] as HTMLElement | undefined;
    if (!el) return;
    if (a === null) {
      el.style.display = "none";
    } else {
      el.style.display = "";
      el.style.transform = `rotate(${Math.round(a)}deg)`;
    }
  });
}
