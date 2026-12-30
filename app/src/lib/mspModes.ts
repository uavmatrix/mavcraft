// Mode activation ranges on iNav and Betaflight boards (Setup › Modes over
// MSP). Steps of 25 µs from 900 to 2100 µs, as both firmwares store them
// (rc_modes.h); a slot whose start isn't below its end is unused.
import type { MspModeRange, MspModeSetup } from "./core";

export const RANGE_MIN = 900;
export const RANGE_MAX = 2100;
export const RANGE_STEP = 25;
/** AUX channels offered: AUX 1-14 (channels 5-18), all that Betaflight takes and all whose live value MavCraft gets. INAV takes up to AUX 30. */
export const AUX_COUNT = 14;

/** The AUX channels a range can pick from (0 = AUX 1), with the one it already uses when that is a higher one, so a range set elsewhere shows its own channel. */
export function auxChoices(current: number): number[] {
  const all = Array.from({ length: AUX_COUNT }, (_, i) => i);
  return current < AUX_COUNT ? all : [...all, current];
}

export const UNUSED: MspModeRange = { mode: 0, aux: 0, start_us: RANGE_MIN, end_us: RANGE_MIN, linked: null };

/** The pulse width on the 25 µs grid the board keeps, within 900-2100. */
export function snap(us: number): number {
  const c = Math.min(RANGE_MAX, Math.max(RANGE_MIN, us));
  return RANGE_MIN + Math.round((c - RANGE_MIN) / RANGE_STEP) * RANGE_STEP;
}

export function isUsed(r: MspModeRange): boolean {
  return snap(r.start_us) < snap(r.end_us);
}

/** A Betaflight slot linked to another mode: it counts even without a range, and MavCraft leaves it alone. */
export function isLinked(r: MspModeRange): boolean {
  return r.linked != null;
}

/** Used or linked: not free for a new range. */
export function isTaken(r: MspModeRange): boolean {
  return isUsed(r) || isLinked(r);
}

/** The slots in use (or linked), with their slot numbers. */
export function usedSlots(s: MspModeSetup): { slot: number; range: MspModeRange }[] {
  return s.ranges.map((range, slot) => ({ slot, range })).filter((x) => isTaken(x.range));
}

export function freeSlot(s: MspModeSetup): number | null {
  const i = s.ranges.findIndex((r) => !isTaken(r));
  return i < 0 ? null : i;
}

/** A new range: ARM first if nothing arms yet, else the first mode without a range, high position of the next free AUX channel. */
export function newRange(s: MspModeSetup): MspModeRange {
  const used = usedSlots(s).map((x) => x.range).filter(isUsed);
  const arm = s.modes.find((m) => m.name === "ARM");
  const mode = arm && !used.some((r) => r.mode === arm.id) ? arm.id : (s.modes.find((m) => !used.some((r) => r.mode === m.id)) ?? s.modes[0])?.id ?? 0;
  const busy = new Set(used.map((r) => r.aux));
  let aux = 0;
  while (busy.has(aux) && aux < AUX_COUNT - 1) aux++;
  return { mode, aux, start_us: 1700, end_us: RANGE_MAX, linked: null };
}

/**
 * Whether a channel value turns the range on, as each firmware checks
 * (isRangeActive, rc_modes.c): from start up to but not including end; on
 * Betaflight a range starting at 900 or ending at 2100 is open on that side.
 */
export function inRange(us: number | undefined, r: MspModeRange, firmware: string | null | undefined): boolean {
  if (us === undefined || !isUsed(r)) return false;
  const s = snap(r.start_us);
  const e = snap(r.end_us);
  const bf = firmware === "betaflight";
  return (us >= s || (bf && s === RANGE_MIN)) && (us < e || (bf && e === RANGE_MAX));
}

/** Position on a 900-2100 µs track, 0-100 %. */
export function trackPct(us: number): number {
  return ((Math.min(RANGE_MAX, Math.max(RANGE_MIN, us)) - RANGE_MIN) / (RANGE_MAX - RANGE_MIN)) * 100;
}
