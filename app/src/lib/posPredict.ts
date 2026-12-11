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
  /** The last sample and when it arrived (ms). */
  lat: number;
  lon: number;
  at: number;
  alt: number;
  altAt: number;
  vn: number;
  ve: number;
  vu: number;
  /** What is still to close from the last correction, m north, east, up. */
  offN: number;
  offE: number;
  offU: number;
  /** Where it was drawn last. */
  out: { lat: number; lon: number; alt: number };
}

export function newPosPredict(): PosPredict {
  return { seeded: false, seq: 0, lat: 0, lon: 0, at: 0, alt: 0, altAt: 0, vn: 0, ve: 0, vu: 0, offN: 0, offE: 0, offU: 0, out: { lat: 0, lon: 0, alt: 0 } };
}

const mPerDegLon = (lat: number) => M_PER_DEG * Math.max(0.01, Math.cos((lat * Math.PI) / 180));
const ahead = (now: number, at: number) => Math.min(MAX_AHEAD_S, Math.max(0, (now - at) / 1000));

/**
 * Where to draw the vehicle at `now` (ms), given the latest sample `s` which
 * arrived at `at` (ms). Call once per frame; `dt` is the frame time in seconds.
 */
export function stepPosPredict(p: PosPredict, s: PosSample, at: number, now: number, dt: number): { lat: number; lon: number; alt: number } {
  const ok = (v: number) => (Number.isFinite(v) ? v : 0);
  const vn = ok(s.vn);
  const ve = ok(s.ve);
  const vu = -ok(s.vd);
  if (!p.seeded) {
    Object.assign(p, { seeded: true, seq: s.seq, lat: s.lat, lon: s.lon, at, alt: s.alt, altAt: at, vn, ve, vu, offN: 0, offE: 0, offU: 0 });
  }
  if (s.seq !== p.seq) {
    // A new position: start running from it, and fade out the gap between it
    // and where the vehicle is drawn now.
    const drawn = p.out;
    const offN = (drawn.lat - s.lat) * M_PER_DEG;
    const offE = (drawn.lon - s.lon) * mPerDegLon(s.lat);
    const far = Math.hypot(offN, offE) > SNAP_M;
    p.offN = far ? 0 : offN;
    p.offE = far ? 0 : offE;
    p.seq = s.seq;
    p.lat = s.lat;
    p.lon = s.lon;
    p.at = at;
    p.vn = vn;
    p.ve = ve;
    p.vu = vu;
  }
  if (s.alt !== p.alt) {
    const offU = p.out.alt - s.alt;
    p.offU = Math.abs(offU) > SNAP_M ? 0 : offU;
    p.alt = s.alt;
    p.altAt = at;
    p.vu = vu;
  }
  const k = Math.exp(-Math.max(0, dt) / CORRECT_S);
  p.offN *= k;
  p.offE *= k;
  p.offU *= k;
  const t = ahead(now, p.at);
  const n = p.vn * t + p.offN;
  const e = p.ve * t + p.offE;
  const u = p.vu * ahead(now, p.altAt) + p.offU;
  p.out = { lat: p.lat + n / M_PER_DEG, lon: p.lon + e / mPerDegLon(p.lat), alt: p.alt + u };
  return p.out;
}
