// Direction lines on a vehicle marker, like Mission Planner's: heading (red),
// desired heading from the nav controller (green), bearing to the current
// waypoint (orange) and GPS course over ground (black). They live inside the
// marker's own element and are turned with CSS transforms, so the map never
// redraws a path for them and their length stays the same on screen at any zoom.
// The turn radius (cyan) is an arc of the circle the vehicle would fly at its
// current speed and bank, so it is scaled to the map and redrawn on zoom.
import type { Settings } from "../lib/store";
import { unwrapDeg } from "../lib/angles";

export type LineKey = "turn" | "heading" | "nav" | "target" | "cog";

export const LINES: { k: LineKey; color: string; setting: "hlTurn" | "hlHeading" | "hlNav" | "hlTarget" | "hlCog" }[] = [
  { k: "turn", color: "#22d3ee", setting: "hlTurn" },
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
  /** Bank angle, radians (positive = right wing down). */
  roll: number;
}

export type LineCfg = Pick<Settings, "hlTurn" | "hlHeading" | "hlNav" | "hlTarget" | "hlCog" | "hlLength">;

/** Below this ground speed the GPS course is noise, so its line is hidden. */
export const COG_MIN_SPEED = 1;

/** Angle in degrees for each entry of LINES, or null when that line is hidden. */
export function lineAngles(v: LineSource | null | undefined, cfg: LineCfg): (number | null)[] {
  return LINES.map(({ k, setting }) => {
    if (!v || !cfg[setting]) return null;
    switch (k) {
      case "turn":
        return null; // an arc, see turnArc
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

/** Below this speed or bank there is no meaningful turn to draw. */
export const TURN_MIN_SPEED = 3;
export const TURN_MIN_BANK = (3 * Math.PI) / 180;
const G = 9.80665;

/** Screen pixels per metre on a Web Mercator map at this zoom and latitude. */
export function pxPerMetre(zoom: number, lat: number) {
  return (256 * 2 ** zoom) / (40075016.686 * Math.cos((lat * Math.PI) / 180));
}

/** Turn radius in metres for a coordinated turn: v² / (g · tan(bank)); null when not turning. */
export function turnRadius(groundspeed: number, roll: number): number | null {
  const bank = Math.abs(roll);
  if (!(groundspeed >= TURN_MIN_SPEED) || !(bank >= TURN_MIN_BANK) || bank > 1.4) return null;
  return (groundspeed * groundspeed) / (G * Math.tan(bank));
}

/**
 * SVG path (screen px, origin at the vehicle, y down) for the turn arc: it starts
 * at the vehicle along its heading and curves to the side it banks, for
 * `length` px of arc (at most three quarters of the circle). Null when hidden.
 */
export function turnArc(v: LineSource | null | undefined, cfg: LineCfg, pxPerM: number): string | null {
  if (!v || !cfg.hlTurn || !(pxPerM > 0)) return null;
  const rM = turnRadius(v.groundspeed, v.roll);
  if (rM === null) return null;
  const r = rM * pxPerM;
  if (r < 4 || r > 200000) return null;
  const h = (norm(v.heading) * Math.PI) / 180;
  const side = v.roll > 0 ? 1 : -1;
  // Centre: R to the right (or left) of the heading.
  const cx = side * r * Math.cos(h);
  const cy = side * r * Math.sin(h);
  const theta = Math.min(cfg.hlLength / r, 1.5 * Math.PI);
  const a = side * theta;
  // Rotate the vehicle (0,0) about the centre; positive is clockwise on screen.
  const x0 = -cx;
  const y0 = -cy;
  const ex = cx + x0 * Math.cos(a) - y0 * Math.sin(a);
  const ey = cy + x0 * Math.sin(a) + y0 * Math.cos(a);
  const f = (n: number) => n.toFixed(1);
  return `M0 0A${f(r)} ${f(r)} 0 ${theta > Math.PI ? 1 : 0} ${side > 0 ? 1 : 0} ${f(ex)} ${f(ey)}`;
}

function tenth(d: number) {
  return Math.round(d * 10) / 10;
}

function norm(d: number) {
  return Number.isFinite(d) ? ((d % 360) + 360) % 360 : 0;
}

/** The lines' markup, to put first inside a marker (centred on `cx`,`cy` px). */
export function linesHtml(cx: number, cy: number) {
  return `<div class="mvx-hl" style="left:${cx}px;top:${cy}px">${LINES.map((l) =>
    l.k === "turn"
      ? `<svg class="mvx-hl-turn" width="1" height="1" style="display:none"><path fill="none" stroke="${l.color}" stroke-width="2" stroke-dasharray="6 4"/></svg>`
      : `<i class="mvx-hl-${l.k}" style="background:${l.color};display:none"></i>`,
  ).join("")}</div>`;
}

const last = new WeakMap<Element, string>();

/**
 * Point the lines inside `marker` (its element); touches the DOM only when
 * something changed. `pxPerM` scales the turn arc (0 hides it).
 */
export function updateLines(marker: HTMLElement | null | undefined, v: LineSource | null | undefined, cfg: LineCfg, pxPerM = 0) {
  const box = marker?.querySelector(".mvx-hl") as HTMLElement | null;
  if (!box) return;
  const angles = lineAngles(v, cfg);
  const arc = turnArc(v, cfg, pxPerM);
  // A tenth of a degree: whole degrees made the far end of a long line jump a
  // couple of pixels back and forth when the heading sat on a boundary.
  const key = `${cfg.hlLength}|${angles.map((a) => (a === null ? "-" : tenth(a))).join(",")}|${arc ?? "-"}`;
  if (last.get(box) === key) return;
  last.set(box, key);
  box.style.setProperty("--hl-len", `${cfg.hlLength}px`);
  const kids = box.children;
  angles.forEach((a, i) => {
    const el = kids[i] as HTMLElement | undefined;
    if (!el) return;
    if (LINES[i].k === "turn") {
      el.style.display = arc ? "" : "none";
      if (arc) el.firstElementChild?.setAttribute("d", arc);
      return;
    }
    if (a === null) {
      el.style.display = "none";
    } else {
      el.style.display = "";
      // The lines ease between updates (CSS transition), so keep the angle
      // continuous: through north it must turn the short way, not spin.
      const prev = Number(el.dataset.rot);
      const rot = tenth(Number.isFinite(prev) ? unwrapDeg(prev, a) : a);
      if (rot !== prev) {
        el.dataset.rot = String(rot);
        el.style.transform = `rotate(${rot}deg)`;
      }
    }
  });
}
