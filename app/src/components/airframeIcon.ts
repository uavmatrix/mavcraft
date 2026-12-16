// Airframe picture icons: one clean top-down glyph per kind of airframe, nose
// up, drawn in a 40x40 box. Used by the PX4 airframe picker cards. Same shape
// language as the map's vehicle icons (vehicleIcon.ts), but drawn as line art
// in the current text colour so they read on both themes; the nose rotors /
// leading parts take the accent colour.
import type { Airframe } from "../lib/px4";

export type AirframeGlyph =
  | "quadX"
  | "quadPlus"
  | "quadH"
  | "tri"
  | "hexaX"
  | "hexaPlus"
  | "octoX"
  | "octoPlus"
  | "coaxHexa"
  | "coaxOcto"
  | "coaxDodeca"
  | "heli"
  | "plane"
  | "planeV"
  | "wing"
  | "vtol"
  | "tiltrotor"
  | "tailsitter"
  | "rover"
  | "ackermann"
  | "mecanum"
  | "tracked"
  | "torpedo"
  | "rov"
  | "airship"
  | "autogyro"
  | "balloon"
  | "spacecraft"
  | "unknown";

type Role = "body" | "arm" | "rotor" | "blade" | "wheel" | "detail";
type Shape =
  | { t: "path"; d: string; role: Role; front?: boolean }
  | { t: "line"; x1: number; y1: number; x2: number; y2: number; role: Role; front?: boolean }
  | { t: "circle"; cx: number; cy: number; r: number; role: Role; front?: boolean }
  | { t: "rect"; x: number; y: number; w: number; h: number; role: Role; rx?: number; front?: boolean };

const r1 = (n: number) => Math.round(n * 10) / 10;
const at = (deg: number, r: number): [number, number] => [r1(20 + r * Math.sin((deg * Math.PI) / 180)), r1(20 - r * Math.cos((deg * Math.PI) / 180))];
const isFront = (deg: number) => {
  const a = ((deg % 360) + 360) % 360;
  return a < 90 || a > 270;
};

const HUB = { t: "circle", cx: 20, cy: 20, r: 4.2, role: "body" } as const;
const NOSE = { t: "path", d: "M20 15.2 L22.2 19 L17.8 19 Z", role: "detail", front: true } as const;

/** n arms around a hub, a rotor on each; `coax` draws a second, smaller disc for the lower rotor. */
function multi(n: number, offset: number, arm = 13.5, rotor = 6, coax = false): Shape[] {
  const s: Shape[] = [];
  const pts = Array.from({ length: n }, (_, i) => offset + (i * 360) / n);
  for (const a of pts) {
    const [x1, y1] = at(a, 4.2);
    const [x2, y2] = at(a, arm - rotor);
    s.push({ t: "line", x1, y1, x2, y2, role: "arm" });
  }
  for (const a of pts) {
    const [x, y] = at(a, arm);
    s.push({ t: "circle", cx: x, cy: y, r: rotor, role: "rotor", front: isFront(a) });
    if (coax) s.push({ t: "circle", cx: x, cy: y, r: r1(rotor * 0.55), role: "detail", front: isFront(a) });
  }
  s.push(HUB, NOSE);
  return s;
}

// Fuselages and wings, top view, nose up.
const PLANE =
  "M20 3.5 C21.4 3.5 22 5.5 22 8 L22 14.5 L36.5 18.5 L36.5 22 L22 20.5 L21.6 30 L26.5 32.5 L26.5 35 L20 34 L13.5 35 L13.5 32.5 L18.4 30 L18 20.5 L3.5 22 L3.5 18.5 L18 14.5 L18 8 C18 5.5 18.6 3.5 20 3.5 Z";
const PLANE_V =
  "M20 3.5 C21.4 3.5 22 5.5 22 8 L22 14.5 L36.5 18.5 L36.5 22 L22 20.5 L21.6 29.5 L28 35.5 L26.2 36.8 L20 32.5 L13.8 36.8 L12 35.5 L18.4 29.5 L18 20.5 L3.5 22 L3.5 18.5 L18 14.5 L18 8 C18 5.5 18.6 3.5 20 3.5 Z";
const WING = "M20 7 C21.5 7 22.5 8.5 23.5 10.5 L37 25 L37 29 L28.5 27.5 L23 31 L17 31 L11.5 27.5 L3 29 L3 25 L16.5 10.5 C17.5 8.5 18.5 7 20 7 Z";
const FUSE = "M20 4 C21.2 4 21.8 6 21.8 8.5 L21.8 33 L20 35 L18.2 33 L18.2 8.5 C18.2 6 18.8 4 20 4 Z";

const wheel = (x: number, y: number, w = 5, h = 8, front = false): Shape => ({ t: "rect", x, y, w, h, rx: 1.4, role: "wheel", front });
/** A wheel turned by `deg` around its centre, as a path. */
function turned(cx: number, cy: number, deg: number, w = 5, h = 8, front = false): Shape {
  const a = (deg * Math.PI) / 180;
  const c = Math.cos(a);
  const s = Math.sin(a);
  const p = [
    [-w / 2, -h / 2],
    [w / 2, -h / 2],
    [w / 2, h / 2],
    [-w / 2, h / 2],
  ].map(([x, y]) => `${r1(cx + x * c - y * s)} ${r1(cy + x * s + y * c)}`);
  return { t: "path", d: `M${p.join(" L")} Z`, role: "wheel", front };
}

const GLYPHS: Record<AirframeGlyph, Shape[]> = {
  quadX: multi(4, 45),
  quadPlus: multi(4, 0),
  quadH: [
    { t: "line", x1: 9, y1: 9, x2: 9, y2: 31, role: "arm" },
    { t: "line", x1: 31, y1: 9, x2: 31, y2: 31, role: "arm" },
    { t: "rect", x: 9, y: 16, w: 22, h: 8, rx: 2.5, role: "body" },
    { t: "circle", cx: 9, cy: 9, r: 5.5, role: "rotor", front: true },
    { t: "circle", cx: 31, cy: 9, r: 5.5, role: "rotor", front: true },
    { t: "circle", cx: 9, cy: 31, r: 5.5, role: "rotor" },
    { t: "circle", cx: 31, cy: 31, r: 5.5, role: "rotor" },
    { t: "path", d: "M20 16.8 L22.2 20.6 L17.8 20.6 Z", role: "detail", front: true },
  ],
  tri: multi(3, 60, 13.5, 6.2),
  hexaX: multi(6, 30, 14, 4.9),
  hexaPlus: multi(6, 0, 14, 4.9),
  octoX: multi(8, 22.5, 14.5, 3.9),
  octoPlus: multi(8, 0, 14.5, 3.9),
  coaxHexa: multi(3, 60, 13.5, 6.2, true),
  coaxOcto: multi(4, 45, 13.5, 6, true),
  coaxDodeca: multi(6, 30, 14, 4.9, true),
  heli: [
    { t: "line", x1: 20, y1: 23, x2: 20, y2: 36.5, role: "arm" },
    { t: "line", x1: 16.5, y1: 35.5, x2: 23.5, y2: 35.5, role: "arm" },
    { t: "path", d: "M20 6.5 C23.5 6.5 24.5 11.5 24.2 16.5 C24 21 22.5 24.5 20 24.5 C17.5 24.5 16 21 15.8 16.5 C15.5 11.5 16.5 6.5 20 6.5 Z", role: "body" },
    { t: "circle", cx: 20, cy: 15.5, r: 13, role: "rotor" },
    { t: "line", x1: 9.5, y1: 8, x2: 30.5, y2: 23, role: "blade" },
    { t: "line", x1: 30.5, y1: 8, x2: 9.5, y2: 23, role: "blade" },
    { t: "path", d: "M18.6 8.5 C19 7.8 21 7.8 21.4 8.5", role: "detail", front: true },
  ],
  plane: [
    { t: "path", d: PLANE, role: "body" },
    { t: "line", x1: 17, y1: 4.2, x2: 23, y2: 4.2, role: "blade", front: true },
  ],
  planeV: [
    { t: "path", d: PLANE_V, role: "body" },
    { t: "line", x1: 17, y1: 4.2, x2: 23, y2: 4.2, role: "blade", front: true },
  ],
  wing: [
    { t: "path", d: WING, role: "body" },
    { t: "line", x1: 20, y1: 10.5, x2: 20, y2: 27, role: "detail" },
    { t: "line", x1: 16.5, y1: 33, x2: 23.5, y2: 33, role: "blade" },
  ],
  vtol: [
    { t: "line", x1: 10, y1: 8, x2: 10, y2: 32, role: "arm" },
    { t: "line", x1: 30, y1: 8, x2: 30, y2: 32, role: "arm" },
    { t: "path", d: PLANE, role: "body" },
    { t: "circle", cx: 10, cy: 8, r: 4.6, role: "rotor", front: true },
    { t: "circle", cx: 30, cy: 8, r: 4.6, role: "rotor", front: true },
    { t: "circle", cx: 10, cy: 32, r: 4.6, role: "rotor" },
    { t: "circle", cx: 30, cy: 32, r: 4.6, role: "rotor" },
  ],
  tiltrotor: [
    { t: "path", d: FUSE, role: "body" },
    { t: "path", d: "M4 17 L36 17 L36 21.5 L4 21.5 Z", role: "body" },
    { t: "path", d: "M13 31.5 L27 31.5 L27 34 L13 34 Z", role: "body" },
    { t: "line", x1: 9, y1: 17, x2: 9, y2: 11, role: "arm" },
    { t: "line", x1: 31, y1: 17, x2: 31, y2: 11, role: "arm" },
    { t: "line", x1: 3, y1: 10.5, x2: 15, y2: 10.5, role: "blade", front: true },
    { t: "line", x1: 25, y1: 10.5, x2: 37, y2: 10.5, role: "blade", front: true },
    { t: "path", d: "M6 13.5 A3.5 3.5 0 0 1 12 13.5", role: "detail" },
    { t: "path", d: "M28 13.5 A3.5 3.5 0 0 1 34 13.5", role: "detail" },
  ],
  tailsitter: [
    { t: "path", d: "M20 13 C21.5 13 22.5 13.8 23.5 15 L36.5 27 L36.5 31 L28 29.5 L23 32 L17 32 L12 29.5 L3.5 31 L3.5 27 L16.5 15 C17.5 13.8 18.5 13 20 13 Z", role: "body" },
    { t: "line", x1: 12, y1: 21.5, x2: 12, y2: 15, role: "arm" },
    { t: "line", x1: 28, y1: 21.5, x2: 28, y2: 15, role: "arm" },
    { t: "circle", cx: 12, cy: 9.5, r: 5.5, role: "rotor", front: true },
    { t: "circle", cx: 28, cy: 9.5, r: 5.5, role: "rotor", front: true },
  ],
  rover: [
    wheel(7, 7, 5, 9, true),
    wheel(28, 7, 5, 9, true),
    wheel(7, 24, 5, 9),
    wheel(28, 24, 5, 9),
    { t: "line", x1: 12, y1: 11.5, x2: 28, y2: 11.5, role: "arm" },
    { t: "line", x1: 12, y1: 28.5, x2: 28, y2: 28.5, role: "arm" },
    { t: "rect", x: 13.5, y: 5, w: 13, h: 30, rx: 3, role: "body" },
    { t: "path", d: "M20 7.8 L22.4 11.8 L17.6 11.8 Z", role: "detail", front: true },
  ],
  ackermann: [
    turned(9.5, 11.5, -18, 5, 9, true),
    turned(30.5, 11.5, -18, 5, 9, true),
    wheel(7, 24, 5, 9),
    wheel(28, 24, 5, 9),
    { t: "path", d: "M14.5 5 L25.5 5 C27 5 27.5 6 27.5 7.5 L27.5 33 C27.5 34.2 27 35 25.5 35 L14.5 35 C13 35 12.5 34.2 12.5 33 L12.5 7.5 C12.5 6 13 5 14.5 5 Z", role: "body" },
    { t: "path", d: "M15 10.5 L25 10.5 L24 15 L16 15 Z", role: "detail", front: true },
    { t: "rect", x: 16, y: 21, w: 8, h: 9, rx: 1.5, role: "detail" },
  ],
  mecanum: [
    { t: "rect", x: 12.5, y: 6, w: 15, h: 28, rx: 2.5, role: "body" },
    wheel(6, 6.5, 6, 10, true),
    wheel(28, 6.5, 6, 10, true),
    wheel(6, 23.5, 6, 10),
    wheel(28, 23.5, 6, 10),
    { t: "line", x1: 7.5, y1: 14.5, x2: 10.5, y2: 8.5, role: "detail" },
    { t: "line", x1: 32.5, y1: 14.5, x2: 29.5, y2: 8.5, role: "detail" },
    { t: "line", x1: 7.5, y1: 25.5, x2: 10.5, y2: 31.5, role: "detail" },
    { t: "line", x1: 32.5, y1: 25.5, x2: 29.5, y2: 31.5, role: "detail" },
    { t: "path", d: "M20 9 L22.4 13 L17.6 13 Z", role: "detail", front: true },
  ],
  tracked: [
    { t: "rect", x: 6, y: 4.5, w: 7, h: 31, rx: 3.5, role: "wheel" },
    { t: "rect", x: 27, y: 4.5, w: 7, h: 31, rx: 3.5, role: "wheel" },
    ...[10, 15, 20, 25, 30].flatMap((y) => [
      { t: "line", x1: 7.5, y1: y, x2: 11.5, y2: y, role: "detail" } as Shape,
      { t: "line", x1: 28.5, y1: y, x2: 32.5, y2: y, role: "detail" } as Shape,
    ]),
    { t: "rect", x: 14.5, y: 8, w: 11, h: 24, rx: 2, role: "body" },
    { t: "path", d: "M20 10.8 L22.4 14.8 L17.6 14.8 Z", role: "detail", front: true },
  ],
  torpedo: [
    { t: "path", d: "M14 31 L9.5 36.5 L14.5 35 Z", role: "detail" },
    { t: "path", d: "M26 31 L30.5 36.5 L25.5 35 Z", role: "detail" },
    { t: "path", d: "M20 3 C23.5 3 25.5 7 25.5 12 L25.5 31 C25.5 34.5 23 37 20 37 C17 37 14.5 34.5 14.5 31 L14.5 12 C14.5 7 16.5 3 20 3 Z", role: "body" },
    { t: "path", d: "M16.5 8.5 C18 5.8 22 5.8 23.5 8.5", role: "detail", front: true },
    { t: "line", x1: 14.5, y1: 26, x2: 25.5, y2: 26, role: "detail" },
  ],
  rov: [
    { t: "rect", x: 9, y: 5, w: 22, h: 30, rx: 4, role: "body" },
    { t: "circle", cx: 20, cy: 12, r: 4, role: "detail", front: true },
    { t: "circle", cx: 14.5, cy: 21, r: 3.3, role: "rotor" },
    { t: "circle", cx: 25.5, cy: 21, r: 3.3, role: "rotor" },
    turned(7, 9, 45, 4, 6.5, true),
    turned(33, 9, -45, 4, 6.5, true),
    turned(7, 31, -45, 4, 6.5),
    turned(33, 31, 45, 4, 6.5),
  ],
  airship: [
    { t: "path", d: "M15.5 30 L10 36.5 L15 36 Z", role: "detail" },
    { t: "path", d: "M24.5 30 L30 36.5 L25 36 Z", role: "detail" },
    { t: "path", d: "M20 3 C26.5 3 29 10 29 19 C29 28 26 36 20 36 C14 36 11 28 11 19 C11 10 13.5 3 20 3 Z", role: "body" },
    { t: "rect", x: 17.5, y: 14, w: 5, h: 9, rx: 1.5, role: "detail" },
    { t: "line", x1: 10, y1: 18.5, x2: 6, y2: 18.5, role: "arm" },
    { t: "line", x1: 30, y1: 18.5, x2: 34, y2: 18.5, role: "arm" },
    { t: "circle", cx: 4.5, cy: 18.5, r: 2.8, role: "rotor", front: true },
    { t: "circle", cx: 35.5, cy: 18.5, r: 2.8, role: "rotor", front: true },
  ],
  autogyro: [
    { t: "path", d: "M20 7 C22.8 7 23.8 11 23.6 16 L23 27 L20 29 L17 27 L16.4 16 C16.2 11 17.2 7 20 7 Z", role: "body" },
    { t: "line", x1: 20, y1: 29, x2: 20, y2: 34, role: "arm" },
    { t: "line", x1: 14.5, y1: 35.5, x2: 25.5, y2: 35.5, role: "blade" },
    { t: "circle", cx: 20, cy: 18, r: 14.5, role: "rotor" },
    { t: "line", x1: 7, y1: 11.5, x2: 33, y2: 24.5, role: "blade" },
    { t: "path", d: "M18.4 9.5 C19 8.6 21 8.6 21.6 9.5", role: "detail", front: true },
  ],
  balloon: [
    { t: "line", x1: 13.5, y1: 25, x2: 18, y2: 32, role: "arm" },
    { t: "line", x1: 26.5, y1: 25, x2: 22, y2: 32, role: "arm" },
    { t: "path", d: "M20 3 C27 3 32 8.5 32 15 C32 21.5 26.5 26.5 20 27.5 C13.5 26.5 8 21.5 8 15 C8 8.5 13 3 20 3 Z", role: "body" },
    { t: "path", d: "M20 3 C16.5 7 15.5 12 16 16 C16.5 21 18 25 20 27.5", role: "detail" },
    { t: "path", d: "M20 3 C23.5 7 24.5 12 24 16 C23.5 21 22 25 20 27.5", role: "detail" },
    { t: "rect", x: 16.5, y: 31.5, w: 7, h: 5.5, rx: 1, role: "body" },
  ],
  spacecraft: [
    { t: "rect", x: 9, y: 9, w: 22, h: 22, rx: 3, role: "body" },
    { t: "rect", x: 14, y: 14, w: 12, h: 12, rx: 1.5, role: "detail" },
    { t: "path", d: "M13 9 L11.5 5 L16.5 5 L15 9", role: "arm", front: true },
    { t: "path", d: "M25 9 L23.5 5 L28.5 5 L27 9", role: "arm", front: true },
    { t: "path", d: "M13 31 L11.5 35 L16.5 35 L15 31", role: "arm" },
    { t: "path", d: "M25 31 L23.5 35 L28.5 35 L27 31", role: "arm" },
    { t: "path", d: "M9 13 L5 11.5 L5 16.5 L9 15", role: "arm" },
    { t: "path", d: "M9 25 L5 23.5 L5 28.5 L9 27", role: "arm" },
    { t: "path", d: "M31 13 L35 11.5 L35 16.5 L31 15", role: "arm" },
    { t: "path", d: "M31 25 L35 23.5 L35 28.5 L31 27", role: "arm" },
  ],
  unknown: [
    { t: "circle", cx: 20, cy: 20, r: 15, role: "rotor" },
    { t: "path", d: "M20 9 L27 29 L20 24.5 L13 29 Z", role: "body", front: true },
  ],
};

/** The glyph that fits a PX4 airframe: its class, then the type, name and id range. */
export function airframeGlyph(a: Pick<Airframe, "id" | "class" | "type" | "name"> & { rotors?: unknown[] }): AirframeGlyph {
  const type = a.type.toLowerCase();
  const name = a.name.toLowerCase();
  const n = Array.isArray(a.rotors) ? a.rotors.length : 0;
  switch (a.class) {
    case "Copter":
      if (type.includes("heli")) return "heli";
      if (type.includes("dodeca")) return "coaxDodeca";
      if (type.includes("coax") || type.includes("cox")) return type.includes("octo") ? "coaxOcto" : type.includes("hexa") ? "coaxHexa" : "coaxDodeca";
      if (type.includes("tri")) return "tri";
      if (type.includes("octo")) return type.includes("+") ? "octoPlus" : "octoX";
      if (type.includes("hexa")) return type.includes("+") ? "hexaPlus" : "hexaX";
      if (type.includes("quad")) return type.includes("+") ? "quadPlus" : type.includes(" h") ? "quadH" : "quadX";
      if (n >= 8) return "octoX";
      if (n === 6) return "hexaX";
      if (n === 3) return "tri";
      return "quadX";
    case "Plane":
      if (type.includes("wing")) return "wing";
      if (/[av]-tail/.test(type)) return "planeV";
      return "plane";
    case "VTOL":
      if (type.includes("tailsitter")) return "tailsitter";
      if (type.includes("tilt")) return "tiltrotor";
      return "vtol";
    case "Rover":
      if (name.includes("track")) return "tracked";
      if (name.includes("mecanum") || (a.id >= 52000 && a.id < 53000)) return "mecanum";
      if (name.includes("ackermann") || (a.id >= 51000 && a.id < 52000)) return "ackermann";
      return "rover";
    case "Underwater Robot":
      if (type.includes("6 dof") || name.includes("rov")) return "rov";
      return "torpedo";
    case "Airship":
      return "airship";
    case "Autogyro":
      return "autogyro";
    case "Balloon":
      return "balloon";
    case "Spacecraft":
      return "spacecraft";
    default:
      return "unknown";
  }
}

export const AIRFRAME_GLYPHS = Object.keys(GLYPHS) as AirframeGlyph[];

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
      return `<rect x="${s.x}" y="${s.y}" width="${s.w}" height="${s.h}" rx="${s.rx ?? 1.2}" ${a}/>`;
    default:
      return `<path d="${s.d}" stroke-linejoin="round" stroke-linecap="round" ${a}/>`;
  }
}

/** Line art in `color`, with the front parts in `accent`. */
function draw(s: Shape, color: string, accent: string): string {
  const c = s.front ? accent : color;
  switch (s.role) {
    case "arm":
      return el(s, { fill: "none", stroke: c, "stroke-width": 1.6 });
    case "rotor":
      return el(s, { fill: c, "fill-opacity": 0.1, stroke: c, "stroke-width": 1.5 });
    case "blade":
      return el(s, { fill: "none", stroke: c, "stroke-width": 1.8 });
    case "wheel":
      return el(s, { fill: c, "fill-opacity": 0.28, stroke: c, "stroke-width": 1.3 });
    case "detail":
      return s.t === "path" && s.d.endsWith("Z") && s.front
        ? el(s, { fill: c, stroke: "none" })
        : el(s, { fill: "none", stroke: c, "stroke-width": 1.2, "stroke-opacity": s.front ? 1 : 0.75 });
    default:
      return el(s, { fill: c, "fill-opacity": 0.12, stroke: c, "stroke-width": 1.6 });
  }
}

const cache = new Map<string, string>();

/** The glyph's SVG markup, `size` px square. Colours default to the text colour and the theme's primary. */
export function airframeIconSvg(glyph: AirframeGlyph, size: number, color = "currentColor", accent = "var(--primary)"): string {
  const key = `${glyph}|${size}|${color}|${accent}`;
  let svg = cache.get(key);
  if (!svg) {
    const body = (GLYPHS[glyph] ?? GLYPHS.unknown).map((s) => draw(s, color, accent)).join("");
    svg = `<svg viewBox="0 0 40 40" width="${size}" height="${size}" aria-hidden="true" data-glyph="${glyph}">${body}</svg>`;
    cache.set(key, svg);
  }
  return svg;
}
