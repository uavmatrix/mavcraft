// How waypoints look on every map and in the height profile: a black disc with
// a ring in the route's colour and a white number. The selected one is white,
// the one being flown to is filled, and the ones already flown shrink to dots.
import { CMD } from "./mission";
import type { WpState } from "./missionProgress";

/** The route ahead, and its numbers' rings. */
export const ROUTE_COLOR = "#e040fb";
/** What the vehicle has flown. */
export const FLOWN_COLOR = "#f97316";
/** A leg or waypoint in the ground. */
export const HIT_COLOR = "#ef4b45";
export const DISC = "#111214";

export type WpKind = "wp" | "takeoff" | "land" | "look";

const LANDS: number[] = [CMD.NAV_LAND, 85 /* NAV_VTOL_LAND */];
const TAKEOFFS: number[] = [CMD.NAV_TAKEOFF, 84 /* NAV_VTOL_TAKEOFF */];

export function wpKind(command: number | undefined, look: boolean): WpKind {
  if (look) return "look";
  if (command === undefined) return "wp";
  return LANDS.includes(command) ? "land" : TAKEOFFS.includes(command) ? "takeoff" : "wp";
}

export interface WpLook {
  /** Radius of the disc with its ring, px. */
  r: number;
  ring: string;
  fill: string;
  text: string;
  /** Just a dot, no number. */
  dot: boolean;
}

export function wpLook(state: WpState, selected: boolean, kind: WpKind = "wp", buried = false): WpLook {
  // A camera target: a place off the route, so not in the route's colour.
  const color = buried ? HIT_COLOR : kind === "look" ? "#a1a1aa" : ROUTE_COLOR;
  if (selected) return { r: 14, ring: color, fill: "#ffffff", text: "#111214", dot: false };
  if (state === "flown") return { r: 5, ring: "#111214", fill: FLOWN_COLOR, text: "", dot: true };
  if (state === "next") return { r: 14, ring: color, fill: color, text: "#1a061d", dot: false };
  return { r: 11.5, ring: color, fill: buried ? color : DISC, text: "#ffffff", dot: false };
}

/** The small arrow over a takeoff and under a landing, as an SVG path around the disc's middle. */
export function wpArrow(kind: WpKind, r: number): string {
  if (kind === "takeoff") return `M-4,${-r - 1.5} L0,${-r - 6.5} L4,${-r - 1.5} Z`;
  if (kind === "land") return `M-4,${r + 1.5} L0,${r + 6.5} L4,${r + 1.5} Z`;
  return "";
}

/** The marker as an SVG, its middle at the middle of a `size` px box. */
export const WP_BOX = 44;
export function wpSvg(label: string, state: WpState, selected: boolean, kind: WpKind = "wp"): string {
  const l = wpLook(state, selected, kind);
  const h = WP_BOX / 2;
  const arrow = l.dot ? "" : wpArrow(kind, l.r);
  const w = l.dot ? 1.5 : 2.5;
  return `<svg width="${WP_BOX}" height="${WP_BOX}" viewBox="${-h} ${-h} ${WP_BOX} ${WP_BOX}" style="display:block"><circle r="${l.r + 1}" fill="rgba(0,0,0,.45)"/><circle r="${l.r - w / 2}" fill="${l.fill}" stroke="${l.ring}" stroke-width="${w}"/>${arrow ? `<path d="${arrow}" fill="${l.ring}" stroke="rgba(0,0,0,.6)" stroke-width="1" paint-order="stroke"/>` : ""}${l.dot ? "" : `<text y="0.5" text-anchor="middle" dominant-baseline="central" font-family="Inter, sans-serif" font-weight="700" font-size="${label.length > 3 ? 7.5 : label.length > 2 ? 9 : l.r > 12 ? 13 : 11}" fill="${l.text}">${label}</text>`}</svg>`;
}
