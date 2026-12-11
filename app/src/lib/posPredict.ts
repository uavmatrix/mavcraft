// Moves the vehicle smoothly between position samples, for views redrawn at
// display rate (synthetic vision). Positions arrive 4-20 times a second; drawn
// as they come the terrain steps forward a few metres at a time. Between
// samples the position runs on with the reported velocity (dead reckoning,
// at most MAX_AHEAD_S ahead so a lost link stops it), and when a sample lands
// away from where the guess had got to, the gap closes over CORRECT_S instead
// of in one jump.

/** Stop running ahead this long after the last sample: the link may be gone. */
export const MAX_AHEAD_S = 0.5;
/** How fast a guess that was off closes onto the samples (time constant). */
export const CORRECT_S = 0.12;
/** A gap this big is a jump (new vehicle, home reset): taken at once. */
export const SNAP_M = 50;

const M_PER_DEG = 111_320;

export interface PosSample {
  /** Changes with every new position sample. */
  seq: number;
  lat: number;
  lon: number;
  /** Altitude, m; may update on its own (another message) between position samples. */
  alt: number;
  /** Velocity north, east, down, m/s. */
  vn: number;
  ve: number;
  vd: number;
}

export interface PosPredict {
  seeded: boolean;
  seq: number;
  /** The last position sample and when it arrived (ms). */
  lat: number;
  lon: number;
  at: number;
  vn: number;
  ve: number;
  /** The vertical trajectory: altitude `alt` at time `altAt` (ms), climbing at `vu`. */
  alt: number;
  altAt: number;
  /** The last altitude sample, to tell when a new one arrived. */
  altIn: number;
  vu: number;
  /** What is still to close from the last correction, m north, east, up. */
  offN: number;
  offE: number;
  offU: number;
}

export function newPosPredict(): PosPredict {
  return {
    seeded: false,
    seq: 0,
    lat: 0,
    lon: 0,
    at: 0,
    vn: 0,
    ve: 0,
    alt: 0,
    altAt: 0,
    altIn: 0,
    vu: 0,
    offN: 0,
    offE: 0,
    offU: 0,
  };
}

const mPerDegLon = (lat: number) =>
  M_PER_DEG * Math.max(0.01, Math.cos((lat * Math.PI) / 180));
const ahead = (now: number, at: number) =>
  Math.min(MAX_AHEAD_S, Math.max(0, (now - at) / 1000));
const finite = (v: number) => (Number.isFinite(v) ? v : 0);

/**
 * Where to draw the vehicle at `now` (ms), given the latest sample `s` which
 * arrived at `at` (ms). Call once per frame; `dt` is the frame time in seconds.
 *
 * A new sample is compared with where the old guess put the vehicle at the
 * moment the sample arrived (not with the last frame drawn), so samples that
 * agree with a steady speed cause no correction at all. Altitude and the
 * velocity can arrive in different messages: each rebases the vertical
 * trajectory at its arrival time before replacing its part, so neither jumps.
 */
export function stepPosPredict(
  p: PosPredict,
  s: PosSample,
  at: number,
  now: number,
  dt: number,
): { lat: number; lon: number; alt: number } {
  const vn = finite(s.vn);
  const ve = finite(s.ve);
  const vu = -finite(s.vd);
  if (!p.seeded) {
    Object.assign(p, {
      seeded: true,
      seq: s.seq,
      lat: s.lat,
      lon: s.lon,
      at,
      vn,
      ve,
      alt: s.alt,
      altAt: at,
      altIn: s.alt,
      vu,
      offN: 0,
      offE: 0,
      offU: 0,
    });
  }
  // Corrections close over time; decay first, so a new offset below starts whole.
  const k = Math.exp(-Math.max(0, dt) / CORRECT_S);
  p.offN *= k;
  p.offE *= k;
  p.offU *= k;
  if (s.seq !== p.seq) {
    // Where the old guess had the vehicle when this sample arrived.
    const t = ahead(at, p.at);
    const guessN = (p.lat - s.lat) * M_PER_DEG + p.vn * t + p.offN;
    const guessE = (p.lon - s.lon) * mPerDegLon(s.lat) + p.ve * t + p.offE;
    const far = Math.hypot(guessN, guessE) > SNAP_M;
    // Closing since the sample arrived (it may be a little before this frame).
    const since = Math.exp(-Math.max(0, now - at) / 1000 / CORRECT_S);
    p.offN = far ? 0 : guessN * since;
    p.offE = far ? 0 : guessE * since;
    p.seq = s.seq;
    p.lat = s.lat;
    p.lon = s.lon;
    p.at = at;
    p.vn = vn;
    p.ve = ve;
  }
  if (s.alt !== p.altIn) {
    // A new altitude: the old vertical guess at its arrival is the gap to close.
    const guess = p.alt + p.vu * ahead(at, p.altAt) + p.offU;
    const off = guess - s.alt;
    p.offU =
      Math.abs(off) > SNAP_M
        ? 0
        : off * Math.exp(-Math.max(0, now - at) / 1000 / CORRECT_S);
    p.alt = s.alt;
    p.altIn = s.alt;
    p.altAt = at;
  }
  if (vu !== p.vu) {
    // A new climb rate: carry the trajectory on to now's sample time, then turn.
    p.alt += p.vu * ahead(at, p.altAt);
    p.altAt = Math.max(p.altAt, at);
    p.vu = vu;
  }
  const t = ahead(now, p.at);
  const n = p.vn * t + p.offN;
  const e = p.ve * t + p.offE;
  const u = p.vu * ahead(now, p.altAt) + p.offU;
  return {
    lat: p.lat + n / M_PER_DEG,
    lon: p.lon + e / mPerDegLon(p.lat),
    alt: p.alt + u,
  };
}
