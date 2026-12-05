// Map icons for vehicles, one per frame, drawn top-down in a 40x40 box with
// the nose up: a coloured outline on dark glass, or a filled silhouette with a
// dark outline (Map drawer setting). Markers rotate the whole icon to the heading.
import type { VehicleClass, Vtol } from "../lib/core";
import type { VehicleIconStyle } from "../lib/store";

export type FrameIcon = "quad" | "tri" | "hexa" | "octo" | "heli" | "plane" | "vtol" | "rover" | "boat" | "sub" | "balloon" | "rocket" | "airship" | "arrow";

// MAV_TYPE values the map tells apart.
const MAV = {
  COAXIAL: 3,
  HELICOPTER: 4,
  HEXAROTOR: 13,
  OCTOROTOR: 14,
  TRICOPTER: 15,
  VTOL_FIRST: 19, // VTOL_TAILSITTER_DUOROTOR .. VTOL_RESERVED5 (25)
  VTOL_LAST: 25,
  AIRSHIP: 7,
  FREE_BALLOON: 8,
  ROCKET: 9,
  DODECAROTOR: 29,
  DECAROTOR: 35,
};

/** The icon for a vehicle, from its class, MAV_TYPE (ArduCopter reports the frame class there) and VTOL flag. */
export function frameIcon(cls: VehicleClass | null | undefined, mavType: number | undefined, vtol: Vtol | undefined): FrameIcon {
  switch (cls) {
    case "copter":
      if (mavType === MAV.HELICOPTER || mavType === MAV.COAXIAL) return "heli";
      if (mavType === MAV.TRICOPTER) return "tri";
      if (mavType === MAV.HEXAROTOR) return "hexa";
      if (mavType === MAV.OCTOROTOR || mavType === MAV.DECAROTOR || mavType === MAV.DODECAROTOR) return "octo";
      return "quad";
    case "plane": {
      const vtolType = mavType !== undefined && mavType >= MAV.VTOL_FIRST && mavType <= MAV.VTOL_LAST;
      return vtol === "yes" || vtolType ? "vtol" : "plane";
    }
    case "rover":
      return "rover";
    case "boat":
      return "boat";
    case "sub":
      return "sub";
    default:
      if (mavType === MAV.FREE_BALLOON) return "balloon";
      if (mavType === MAV.ROCKET) return "rocket";
      if (mavType === MAV.AIRSHIP) return "airship";
      return "arrow";
  }
}

type Role = "body" | "arm" | "rotor" | "blade" | "wheel" | "detail";
type Shape =
  | { t: "path"; d: string; role: Role }
  | { t: "line"; x1: number; y1: number; x2: number; y2: number; role: Role }
  | { t: "circle"; cx: number; cy: number; r: number; role: Role; front?: boolean }
  | { t: "rect"; x: number; y: number; w: number; h: number; role: Role };

const r1 = (n: number) => Math.round(n * 10) / 10;
const at = (deg: number, r: number): [number, number] => [r1(20 + r * Math.sin((deg * Math.PI) / 180)), r1(20 - r * Math.cos((deg * Math.PI) / 180))];

const ARROW = "M20 10 L26.5 28 L20 23.5 L13.5 28 Z";
const BIG_ARROW = "M20 3 L31 33 L20 26 L9 33 Z";
const PLANE = "M20 3 L22 7.5 L22 14 L37 20.5 L37 24 L22 21.5 L21.5 30.5 L26.5 33.5 L26.5 36 L20 34.5 L13.5 36 L13.5 33.5 L18.5 30.5 L18 21.5 L3 24 L3 20.5 L18 14 L18 7.5 Z";

/** n rotors on arms around a small arrow; the two front rotors are brighter. */
function multi(n: number, r: number, rr: number, off: number): Shape[] {
  const s: Shape[] = [];
  const pts = Array.from({ length: n }, (_, i) => at(off + (i * 360) / n, r));
  for (const [x, y] of pts) s.push({ t: "line", x1: 20, y1: 20, x2: x, y2: y, role: "arm" });
  pts.forEach(([x, y], i) => {
    const a = (off + (i * 360) / n) % 360;
    s.push({ t: "circle", cx: x, cy: y, r: rr, role: "rotor", front: a < 90 || a > 270 });
  });
  s.push({ t: "path", d: ARROW, role: "body" });
  return s;
}

const FRAMES: Record<FrameIcon, Shape[]> = {
  quad: multi(4, 13.5, 6, 45),
  tri: multi(3, 13.5, 6, 60),
  hexa: multi(6, 13.5, 4.8, 30),
  octo: multi(8, 14, 3.9, 22.5),
  heli: [
    { t: "line", x1: 20, y1: 22, x2: 20, y2: 36.5, role: "arm" },
    { t: "line", x1: 16, y1: 35.5, x2: 24, y2: 35.5, role: "arm" },
    { t: "circle", cx: 20, cy: 15, r: 13, role: "rotor" },
    { t: "path", d: "M20 4.5 C24.5 4.5 25.5 11 25 17 C24.5 22 22.5 25 20 25 C17.5 25 15.5 22 15 17 C14.5 11 15.5 4.5 20 4.5 Z", role: "body" },
    { t: "line", x1: 8, y1: 8, x2: 32, y2: 22, role: "blade" },
    { t: "line", x1: 32, y1: 8, x2: 8, y2: 22, role: "blade" },
  ],
  plane: [{ t: "path", d: PLANE, role: "body" }],
  vtol: [
    { t: "line", x1: 9.5, y1: 9, x2: 9.5, y2: 32, role: "arm" },
    { t: "line", x1: 30.5, y1: 9, x2: 30.5, y2: 32, role: "arm" },
    { t: "circle", cx: 9.5, cy: 9, r: 5, role: "rotor", front: true },
    { t: "circle", cx: 30.5, cy: 9, r: 5, role: "rotor", front: true },
    { t: "circle", cx: 9.5, cy: 32, r: 5, role: "rotor" },
    { t: "circle", cx: 30.5, cy: 32, r: 5, role: "rotor" },
    { t: "path", d: PLANE, role: "body" },
  ],
  rover: [
    { t: "rect", x: 9, y: 9.5, w: 5, h: 8, role: "wheel" },
    { t: "rect", x: 26, y: 9.5, w: 5, h: 8, role: "wheel" },
    { t: "rect", x: 9, y: 25, w: 5, h: 8, role: "wheel" },
    { t: "rect", x: 26, y: 25, w: 5, h: 8, role: "wheel" },
    { t: "path", d: "M20 4 L27.5 11 L27.5 34 L12.5 34 L12.5 11 Z", role: "body" },
  ],
  boat: [
    { t: "path", d: "M20 2.5 C26.5 9 28 17 27.5 36 L12.5 36 C12 17 13.5 9 20 2.5 Z", role: "body" },
    { t: "path", d: "M16.5 19 L23.5 19 L23.5 27 L16.5 27 Z", role: "detail" },
  ],
  sub: [
    { t: "line", x1: 11.5, y1: 33, x2: 28.5, y2: 33, role: "arm" },
    { t: "path", d: "M20 2.5 C24.5 6 25.5 11 25.5 17 L25.5 30 C25.5 34 23 37 20 37 C17 37 14.5 34 14.5 30 L14.5 17 C14.5 11 15.5 6 20 2.5 Z", role: "body" },
    { t: "path", d: "M20 10 C22 10 22.5 12 22.5 14 L22.5 18 C22.5 20 21.5 21 20 21 C18.5 21 17.5 20 17.5 18 L17.5 14 C17.5 12 18 10 20 10 Z", role: "detail" },
  ],
  balloon: [
    { t: "line", x1: 12.5, y1: 24, x2: 18, y2: 32, role: "arm" },
    { t: "line", x1: 27.5, y1: 24, x2: 22, y2: 32, role: "arm" },
    { t: "path", d: "M20 2.5 C27.5 2.5 32.5 8 32.5 15 C32.5 21.5 27 26.5 20 27.5 C13 26.5 7.5 21.5 7.5 15 C7.5 8 12.5 2.5 20 2.5 Z", role: "body" },
    { t: "rect", x: 16.5, y: 31, w: 7, h: 6, role: "detail" },
  ],
  rocket: [
    { t: "path", d: "M20 2 C24 6 25 12 25 20 L25 28.5 L31 35 L31 37.5 L25 34.5 L15 34.5 L9 37.5 L9 35 L15 28.5 L15 20 C15 12 16 6 20 2 Z", role: "body" },
    { t: "circle", cx: 20, cy: 14, r: 2.6, role: "detail" },
  ],
  airship: [
    { t: "path", d: "M15 31 L11 37.5 L29 37.5 L25 31 Z", role: "arm" },
    { t: "path", d: "M20 2.5 C26.5 2.5 28.5 11 28.5 19.5 C28.5 28 26.5 36 20 36 C13.5 36 11.5 28 11.5 19.5 C11.5 11 13.5 2.5 20 2.5 Z", role: "body" },
    { t: "rect", x: 17.5, y: 15, w: 5, h: 9, role: "detail" },
  ],
  arrow: [{ t: "path", d: BIG_ARROW, role: "body" }],
};

/** Icons drawn upright whatever the heading: a balloon has no nose. */
export const fixedUpright = (f: FrameIcon) => f === "balloon";

const GLASS = "rgba(10,10,10,0.72)";

function el(s: Shape, attrs: Record<string, string | number>): string {
  const a = Object.entries(attrs)
    .map(([k, v]) => `${k}="${v}"`)
    .join(" ");
  switch (s.t) {
    case "line":
      return `<line x1="${s.x1}" y1="${s.y1}" x2="${s.x2}" y2="${s.y2}" stroke-linecap="round" ${a}/>`;
    case "circle":
      return `<circle cx="${s.cx}" cy="${s.cy}" r="${s.r}" ${a}/>`;
    case "rect":
      return `<rect x="${s.x}" y="${s.y}" width="${s.w}" height="${s.h}" rx="1.2" ${a}/>`;
    default:
      return `<path d="${s.d}" stroke-linejoin="round" ${a}/>`;
  }
}

const DARK = "#0a0a0a";

function drawSolid(s: Shape, c: string): string {
  const front = "front" in s && s.front;
  switch (s.role) {
    case "arm":
      return el(s, { stroke: DARK, "stroke-width": 4.5 }) + el(s, { stroke: c, "stroke-width": 2 });
    case "rotor":
      return el(s, { fill: c, "fill-opacity": front ? 0.6 : 0.35, stroke: DARK, "stroke-width": 3.2 }) + el(s, { fill: "none", stroke: c, "stroke-width": 1.4 });
    case "blade":
      return el(s, { stroke: DARK, "stroke-width": 3.2 }) + el(s, { stroke: c, "stroke-width": 1.4 });
    case "wheel":
      return el(s, { fill: "#2a2a2a", stroke: DARK, "stroke-width": 1.5 });
    case "detail":
      return el(s, { fill: DARK, "fill-opacity": 0.45 });
    default:
      return el(s, { fill: c, stroke: DARK, "stroke-width": 2 });
  }
}

function drawOutline(s: Shape, c: string): string {
  switch (s.role) {
    case "arm":
      return el(s, { stroke: "rgba(10,10,10,0.7)", "stroke-width": 4 }) + el(s, { stroke: c, "stroke-width": 1.5 });
    case "rotor":
      return el(s, { fill: "rgba(10,10,10,0.6)", stroke: c, "stroke-width": 1.5, "stroke-opacity": "front" in s && s.front ? 1 : 0.7 });
    case "blade":
      return el(s, { stroke: c, "stroke-width": 1.3 });
    case "wheel":
      return el(s, { fill: "rgba(10,10,10,0.75)", stroke: c, "stroke-width": 1.3 });
    case "detail":
      return el(s, { fill: "none", stroke: c, "stroke-width": 1.2 });
    default:
      return el(s, { fill: GLASS, stroke: c, "stroke-width": 2 });
  }
}

const cache = new Map<string, string>();

/** The icon's SVG markup, nose up, `size` px square. */
export function vehicleIconSvg(frame: FrameIcon, color: string, size: number, style: VehicleIconStyle = "outline"): string {
  const key = `${frame}|${color}|${size}|${style}`;
  let svg = cache.get(key);
  if (!svg) {
    const draw = style === "solid" ? drawSolid : drawOutline;
    const body = FRAMES[frame].map((s) => draw(s, color)).join("");
    svg = `<svg viewBox="0 0 40 40" width="${size}" height="${size}" style="overflow:visible" data-frame="${frame}">${body}</svg>`;
    cache.set(key, svg);
  }
  return svg;
}
