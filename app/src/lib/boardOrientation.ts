// Board orientation pictures: what AHRS_ORIENTATION / COMPASS_ORIENT /
// SENS_BOARD_ROT / CAL_MAGn_ROT values mean, drawn as a flight controller on a
// vehicle so nobody has to decode "Roll 180 Yaw 90".
//
// ArduPilot and PX4 share one rotation table (PX4 copied ArduPilot's). A
// rotation turns a sensor (board) vector into a body vector:
//   body = Rz(yaw) · Ry(pitch) · Rx(roll) · board      (NED, right-handed)
// so ROTATION_YAW_90 is a board whose arrow points to the vehicle's right.

export type Vec3 = [number, number, number];
type Mat3 = [Vec3, Vec3, Vec3];

/** Euler angles in degrees, applied roll, then pitch, then yaw. */
export interface Euler {
  roll: number;
  pitch: number;
  yaw: number;
}

/** ArduPilot `Rotation` enum (AP_Math/rotations.h); PX4 has 0..40 of it. */
export const ROTATIONS: Record<number, Euler> = {
  0: e(0, 0, 0),
  1: e(0, 0, 45),
  2: e(0, 0, 90),
  3: e(0, 0, 135),
  4: e(0, 0, 180),
  5: e(0, 0, 225),
  6: e(0, 0, 270),
  7: e(0, 0, 315),
  8: e(180, 0, 0),
  9: e(180, 0, 45),
  10: e(180, 0, 90),
  11: e(180, 0, 135),
  12: e(0, 180, 0),
  13: e(180, 0, 225),
  14: e(180, 0, 270),
  15: e(180, 0, 315),
  16: e(90, 0, 0),
  17: e(90, 0, 45),
  18: e(90, 0, 90),
  19: e(90, 0, 135),
  20: e(270, 0, 0),
  21: e(270, 0, 45),
  22: e(270, 0, 90),
  23: e(270, 0, 135),
  24: e(0, 90, 0),
  25: e(0, 270, 0),
  26: e(0, 180, 90),
  27: e(0, 180, 270),
  28: e(90, 90, 0),
  29: e(180, 90, 0),
  30: e(270, 90, 0),
  31: e(90, 180, 0),
  32: e(270, 180, 0),
  33: e(90, 270, 0),
  34: e(180, 270, 0),
  35: e(270, 270, 0),
  36: e(90, 180, 90),
  37: e(90, 0, 270),
  38: e(90, 68.8, 293.3),
  39: e(0, 315, 0),
  40: e(90, 315, 0),
  41: e(0, 7, 0),
  42: e(45, 0, 0),
  43: e(315, 0, 0),
};

function e(roll: number, pitch: number, yaw: number): Euler {
  return { roll, pitch, yaw };
}

/** Picker groups, most common first. Values a firmware lacks are filtered out by the caller. */
export const ROTATION_GROUPS: { key: "flat" | "flipped" | "side" | "standing" | "odd"; ids: number[] }[] = [
  { key: "flat", ids: [0, 1, 2, 3, 4, 5, 6, 7] },
  { key: "flipped", ids: [8, 9, 10, 11, 12, 13, 14, 15] },
  { key: "side", ids: [16, 17, 18, 19, 20, 21, 22, 23, 37, 26, 27, 36, 42, 43] },
  { key: "standing", ids: [24, 25, 28, 29, 30, 31, 32, 33, 34, 35, 39, 40, 41, 38] },
];

/** The short technical name ("Roll 180 Yaw 90"), the same words every GCS uses. */
export function rotationName(id: number): string {
  const r = ROTATIONS[id];
  if (!r) return String(id);
  const parts: string[] = [];
  if (r.roll) parts.push(`Roll ${fmt(r.roll)}`);
  if (r.pitch) parts.push(`Pitch ${fmt(r.pitch)}`);
  if (r.yaw) parts.push(`Yaw ${fmt(r.yaw)}`);
  return parts.length ? parts.join(" ") : "None";
}

const fmt = (d: number) => String(Math.round(d * 10) / 10);
const rad = (d: number) => (d * Math.PI) / 180;

export function eulerMatrix(roll: number, pitch: number, yaw: number): Mat3 {
  const [cr, sr] = [Math.cos(roll), Math.sin(roll)];
  const [cp, sp] = [Math.cos(pitch), Math.sin(pitch)];
  const [cy, sy] = [Math.cos(yaw), Math.sin(yaw)];
  // Rz(yaw) · Ry(pitch) · Rx(roll)
  return [
    [cy * cp, cy * sp * sr - sy * cr, cy * sp * cr + sy * sr],
    [sy * cp, sy * sp * sr + cy * cr, sy * sp * cr - cy * sr],
    [-sp, cp * sr, cp * cr],
  ];
}

export function rotationMatrix(id: number): Mat3 {
  const r = ROTATIONS[id] ?? ROTATIONS[0];
  return eulerMatrix(rad(r.roll), rad(r.pitch), rad(r.yaw));
}

export function mul(m: Mat3, v: Vec3): Vec3 {
  return [
    m[0][0] * v[0] + m[0][1] * v[1] + m[0][2] * v[2],
    m[1][0] * v[0] + m[1][1] * v[1] + m[1][2] * v[2],
    m[2][0] * v[0] + m[2][1] * v[1] + m[2][2] * v[2],
  ];
}

function mulM(a: Mat3, b: Mat3): Mat3 {
  const col = (j: number): Vec3 => [b[0][j], b[1][j], b[2][j]];
  const c = [0, 1, 2].map((j) => mul(a, col(j)));
  return [
    [c[0][0], c[1][0], c[2][0]],
    [c[0][1], c[1][1], c[2][1]],
    [c[0][2], c[1][2], c[2][2]],
  ];
}

export type Dir = "forward" | "back" | "right" | "left" | "up" | "down" | "forwardRight" | "forwardLeft" | "backRight" | "backLeft" | "other";

/** Body NED vector → a plain direction word. */
export function dirOf(v: Vec3): Dir {
  const [x, y, z] = v.map((n) => (Math.abs(n) < 0.2 ? 0 : Math.sign(n)));
  if (z !== 0 && x === 0 && y === 0) return z < 0 ? "up" : "down";
  if (z !== 0) return "other";
  if (x > 0) return y > 0 ? "forwardRight" : y < 0 ? "forwardLeft" : "forward";
  if (x < 0) return y > 0 ? "backRight" : y < 0 ? "backLeft" : "back";
  return y > 0 ? "right" : y < 0 ? "left" : "other";
}

/** Where the board's arrow points and which way its top (component side) faces, on the vehicle. */
export function describeRotation(id: number): { arrow: Dir; top: Dir } {
  const m = rotationMatrix(id);
  return { arrow: dirOf(mul(m, [1, 0, 0])), top: dirOf(mul(m, [0, 0, -1])) };
}

// ── Picture ──────────────────────────────────────────────────────────────

export interface BoardPictureOpts {
  /** Board rotation on the vehicle: a rotation id, or a yaw-only angle in degrees (ACFLY). */
  rotation: number | { yawDeg: number };
  /** Vehicle attitude in radians (live check). Yaw is ignored: the view follows the nose. */
  attitude?: { roll: number; pitch: number };
  vehicle?: "copter" | "plane" | "rover" | "none";
  size?: number;
  /** Draw the "FRONT" word by the nose. */
  label?: string;
  /** Arrow / accent colour. */
  accent?: string;
  /** "iso" (behind, above) for pickers; "side" (more from the right, lower) shows pitch better in the live check. */
  view?: "iso" | "side";
}

const BOARD: Vec3 = [0.42, 0.3, 0.055];

export function boardMatrix(rotation: BoardPictureOpts["rotation"]): Mat3 {
  return typeof rotation === "number" ? rotationMatrix(rotation) : eulerMatrix(0, 0, rad(rotation.yawDeg));
}

/** An SVG string of the flight controller on the vehicle, seen from behind and above. */
export function boardPictureSvg(o: BoardPictureOpts): string {
  const size = o.size ?? 120;
  const accent = o.accent ?? "#f97316";
  const R = boardMatrix(o.rotation);
  const A = o.attitude ? eulerMatrix(o.attitude.roll, o.attitude.pitch, 0) : eulerMatrix(0, 0, 0);
  // Camera: behind, a little to the right, above; the nose points up and to the right.
  const side = o.view === "side";
  const az = rad(side ? 62 : 30);
  const el = rad(side ? 24 : 40);
  const view = (p: Vec3): { x: number; y: number; d: number } => {
    const w = mul(A, p);
    const x1 = w[0] * Math.cos(az) - w[1] * Math.sin(az);
    const y1 = w[0] * Math.sin(az) + w[1] * Math.cos(az);
    return { x: y1, y: w[2] * Math.cos(el) - x1 * Math.sin(el), d: x1 * Math.cos(el) + w[2] * Math.sin(el) };
  };
  const viewDir = (n: Vec3) => {
    const w = mul(A, n);
    const x1 = w[0] * Math.cos(az) - w[1] * Math.sin(az);
    return x1 * Math.cos(el) + w[2] * Math.sin(el);
  };
  const scale = size / (side ? 2.6 : 2.5);
  const cx = size / 2 - (side ? size * 0.12 : 0);
  const cy = size / 2 + size * 0.04;
  const pt = (p: Vec3) => {
    const v = view(p);
    return `${(cx + v.x * scale).toFixed(1)},${(cy + v.y * scale).toFixed(1)}`;
  };
  const poly = (ps: Vec3[]) => ps.map(pt).join(" ");
  const out: string[] = [];
  const sw = Math.max(1, size / 110);

  // Vehicle frame in the body XY plane (z = 0), drawn first.
  const veh = o.vehicle ?? "copter";
  const frameStroke = "#8a8a8a";
  const frameFill = "rgba(140,140,140,0.12)";
  const vehicleItems: string[] = [];
  if (veh === "copter") {
    const arm = 0.8;
    for (const [sx, sy] of [
      [1, 1],
      [1, -1],
      [-1, 1],
      [-1, -1],
    ]) {
      const end: Vec3 = [(sx * arm) / Math.SQRT2, (sy * arm) / Math.SQRT2, 0];
      vehicleItems.push(`<polyline points="${poly([[0, 0, 0], end])}" stroke="${frameStroke}" stroke-width="${sw * 2.2}" stroke-linecap="round" fill="none"/>`);
      const ring: Vec3[] = [];
      for (let i = 0; i < 20; i++) {
        const a = (i / 20) * Math.PI * 2;
        ring.push([end[0] + 0.26 * Math.cos(a), end[1] + 0.26 * Math.sin(a), 0]);
      }
      const front = sx > 0;
      vehicleItems.push(`<polygon points="${poly(ring)}" fill="${front ? "rgba(249,115,22,0.10)" : frameFill}" stroke="${front ? accent : frameStroke}" stroke-opacity="${front ? 0.55 : 0.6}" stroke-width="${sw}"/>`);
    }
  } else if (veh === "plane") {
    vehicleItems.push(`<polygon points="${poly([[0.95, 0, 0], [0.8, 0.07, 0], [-0.9, 0.05, 0], [-0.9, -0.05, 0], [0.8, -0.07, 0]])}" fill="${frameFill}" stroke="${frameStroke}" stroke-width="${sw}"/>`);
    vehicleItems.push(`<polygon points="${poly([[0.3, 1.1, 0], [0.12, 1.1, 0], [0.0, 0, 0], [0.12, -1.1, 0], [0.3, -1.1, 0], [0.42, 0, 0]])}" fill="${frameFill}" stroke="${frameStroke}" stroke-width="${sw}"/>`);
    vehicleItems.push(`<polygon points="${poly([[-0.65, 0.4, 0], [-0.75, 0.4, 0], [-0.9, 0, 0], [-0.75, -0.4, 0], [-0.65, -0.4, 0], [-0.6, 0, 0]])}" fill="${frameFill}" stroke="${frameStroke}" stroke-width="${sw}"/>`);
  } else if (veh === "rover") {
    vehicleItems.push(`<polygon points="${poly([[0.85, 0.42, 0], [-0.75, 0.42, 0], [-0.75, -0.42, 0], [0.85, -0.42, 0]])}" fill="${frameFill}" stroke="${frameStroke}" stroke-width="${sw}"/>`);
    for (const [wx, wy] of [
      [0.55, 0.5],
      [0.55, -0.5],
      [-0.45, 0.5],
      [-0.45, -0.5],
    ]) {
      vehicleItems.push(`<polygon points="${poly([[wx + 0.18, wy + 0.06, 0], [wx - 0.18, wy + 0.06, 0], [wx - 0.18, wy - 0.06, 0], [wx + 0.18, wy - 0.06, 0]])}" fill="${frameStroke}" fill-opacity="0.5"/>`);
    }
  }
  if (veh !== "none") {
    // Nose chevron + word, ahead of the vehicle.
    vehicleItems.push(
      `<polyline points="${poly([[0.95, 0.22, 0], [1.18, 0, 0], [0.95, -0.22, 0]])}" stroke="${accent}" stroke-width="${sw * 2}" stroke-linecap="round" stroke-linejoin="round" fill="none"/>`,
    );
    if (o.label) {
      const v = view([1.42, 0, 0]);
      vehicleItems.push(
        `<text x="${(cx + v.x * scale).toFixed(1)}" y="${(cy + v.y * scale + 3).toFixed(1)}" text-anchor="middle" font-size="${Math.max(8, size / 16).toFixed(1)}" font-weight="600" fill="${accent}" font-family="Inter, system-ui, sans-serif">${o.label}</text>`,
      );
    }
  }

  // Board: a flat box, sitting on the frame (lifted so its lowest corner touches it).
  const [a, b, c] = BOARD;
  const corners: Vec3[] = [];
  for (const sx of [1, -1]) for (const sy of [1, -1]) for (const sz of [1, -1]) corners.push(mul(R, [sx * a, sy * b, sz * c]));
  const lift = Math.max(...corners.map((p) => p[2])) + 0.02;
  const B = (p: Vec3): Vec3 => {
    const q = mul(R, p);
    return [q[0], q[1], q[2] - lift];
  };
  const faces: { n: Vec3; pts: Vec3[]; kind: "top" | "bottom" | "side"; axis?: number }[] = [
    { n: [0, 0, -1], kind: "top", pts: [[a, b, -c], [a, -b, -c], [-a, -b, -c], [-a, b, -c]] },
    { n: [0, 0, 1], kind: "bottom", pts: [[a, b, c], [-a, b, c], [-a, -b, c], [a, -b, c]] },
    { n: [1, 0, 0], kind: "side", axis: 0, pts: [[a, b, c], [a, -b, c], [a, -b, -c], [a, b, -c]] },
    { n: [-1, 0, 0], kind: "side", axis: 0, pts: [[-a, b, c], [-a, b, -c], [-a, -b, -c], [-a, -b, c]] },
    { n: [0, 1, 0], kind: "side", axis: 1, pts: [[a, b, c], [a, b, -c], [-a, b, -c], [-a, b, c]] },
    { n: [0, -1, 0], kind: "side", axis: 1, pts: [[a, -b, c], [-a, -b, c], [-a, -b, -c], [a, -b, -c]] },
  ];
  const arrow = (z: number): Vec3[] => [
    [-0.27, 0.045, z],
    [0.1, 0.045, z],
    [0.1, 0.13, z],
    [0.33, 0, z],
    [0.1, -0.13, z],
    [0.1, -0.045, z],
    [-0.27, -0.045, z],
  ];
  const boardItems: string[] = [];
  const visible = faces
    .map((f) => ({ f, facing: viewDir(mul(R, f.n)) }))
    .filter((x) => x.facing < -1e-3)
    .sort((p, q) => q.facing - p.facing);
  for (const { f, facing } of visible) {
    const light = 0.55 + 0.45 * Math.min(1, -facing);
    if (f.kind === "top") {
      boardItems.push(`<polygon points="${poly(f.pts.map(B))}" fill="#1d1d1f" stroke="#cfcfcf" stroke-opacity="0.8" stroke-width="${sw}" stroke-linejoin="round"/>`);
      boardItems.push(`<polygon points="${poly(arrow(-c).map(B))}" fill="${accent}" stroke="${accent}" stroke-width="${sw * 0.6}" stroke-linejoin="round"/>`);
    } else if (f.kind === "bottom") {
      boardItems.push(`<polygon points="${poly(f.pts.map(B))}" fill="#4a4a4e" stroke="#cfcfcf" stroke-opacity="0.8" stroke-width="${sw}" stroke-linejoin="round"/>`);
      // The arrow seen through the board, dashed: still says where it points.
      boardItems.push(
        `<polygon points="${poly(arrow(c).map(B))}" fill="none" stroke="${accent}" stroke-opacity="0.85" stroke-dasharray="${sw * 2.5} ${sw * 2}" stroke-width="${sw}" stroke-linejoin="round"/>`,
      );
    } else {
      const g = Math.round(70 + 60 * light);
      boardItems.push(`<polygon points="${poly(f.pts.map(B))}" fill="rgb(${g},${g},${g + 4})" stroke="#cfcfcf" stroke-opacity="0.5" stroke-width="${sw * 0.7}" stroke-linejoin="round"/>`);
    }
  }
  // Seen from below (steep live tilt) the frame is in front of the board.
  const frameInFront = viewDir([0, 0, -1]) > 0;
  out.push(...(frameInFront ? boardItems : vehicleItems), ...(frameInFront ? vehicleItems : boardItems));
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}" role="img">${out.join("")}</svg>`;
}

// ── Live check ───────────────────────────────────────────────────────────

/** Down (gravity) in the body frame for a roll/pitch in radians. */
export function downInBody(roll: number, pitch: number): Vec3 {
  return [-Math.sin(pitch), Math.sin(roll) * Math.cos(pitch), Math.cos(roll) * Math.cos(pitch)];
}

/**
 * The vehicle sits level but the autopilot reads it as tilted: the orientation
 * is likely wrong. Returns the tilt in degrees when over `limitDeg`, else null.
 */
export function levelMismatch(roll: number, pitch: number, limitDeg = 30): number | null {
  const d = downInBody(roll, pitch);
  const tilt = (Math.acos(Math.max(-1, Math.min(1, d[2]))) * 180) / Math.PI;
  return tilt > limitDeg ? Math.round(tilt) : null;
}

/**
 * Find the rotation that makes the autopilot's reading match the real pose.
 * `set` is the rotation the autopilot uses now; `samples` are its roll/pitch
 * (radians) while the vehicle was really at `truth` roll/pitch (radians, e.g.
 * level, then nose down). Returns candidates ordered best first, with the
 * worst angle error in degrees.
 */
export function detectRotation(
  set: number,
  samples: { read: { roll: number; pitch: number }; truth: { roll: number; pitch: number } }[],
  ids: number[] = Object.keys(ROTATIONS).map(Number),
): { id: number; errDeg: number }[] {
  const Rs = rotationMatrix(set);
  // Board-frame gravity from the reading: g_board = Rsetᵀ · g_bodyRead.
  const t = (m: Mat3): Mat3 => [
    [m[0][0], m[1][0], m[2][0]],
    [m[0][1], m[1][1], m[2][1]],
    [m[0][2], m[1][2], m[2][2]],
  ];
  const RsT = t(Rs);
  const res = ids
    .filter((id) => ROTATIONS[id])
    .map((id) => {
      const Rx = rotationMatrix(id);
      let worst = 0;
      for (const s of samples) {
        const gBoard = mul(RsT, downInBody(s.read.roll, s.read.pitch));
        const predicted = mul(Rx, gBoard);
        const want = downInBody(s.truth.roll, s.truth.pitch);
        const dot = predicted[0] * want[0] + predicted[1] * want[1] + predicted[2] * want[2];
        worst = Math.max(worst, (Math.acos(Math.max(-1, Math.min(1, dot))) * 180) / Math.PI);
      }
      return { id, errDeg: Math.round(worst * 10) / 10 };
    });
  return res.sort((p, q) => p.errDeg - q.errDeg || p.id - q.id);
}

/** Exposed for tests. */
export const _internal = { mulM };
