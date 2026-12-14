// Mixer on iNav and Betaflight boards (Setup › Frame over MSP): where each
// motor sits and which way it spins, from its mixer weights. Both firmwares
// mix the same way: a motor with roll > 0 speeds up to roll right, so it
// sits on the left; pitch > 0 speeds up to pitch down, so it sits at the
// rear. Yaw is negated in the mixer (iNav mixer.c, Betaflight
// scaledAxisPidYaw), so yaw > 0 is a motor spinning counter-clockwise seen
// from above (Betaflight's Y4 table marks it so). iNav's
// motor_direction_inverted and Betaflight's yaw_motors_reversed flip that.
import type { MspMotorRule } from "./core";

export type Spin = "cw" | "ccw" | null;

/** Which way a motor spins seen from above, or null when it has no yaw weight. */
export function spin(r: MspMotorRule, reversed: boolean): Spin {
  if (Math.abs(r.yaw) < 0.0005) return null;
  return r.yaw > 0 !== reversed ? "ccw" : "cw";
}

export interface MotorSpot {
  /** -1..1, right positive. */
  x: number;
  /** -1..1, rear positive (down on screen with the nose up). */
  y: number;
  /** 0 for the first motor at a spot, 1.. for motors stacked under it (coaxial). */
  stack: number;
}

/** Where each motor sits, scaled so the farthest is 1 from the middle. */
export function motorSpots(rules: MspMotorRule[]): MotorSpot[] {
  const raw = rules.map((r) => ({ x: -r.roll, y: r.pitch }));
  const far = Math.max(0, ...raw.map((p) => Math.hypot(p.x, p.y)));
  const seen: { x: number; y: number }[] = [];
  return raw.map((p) => {
    const x = far > 0 ? p.x / far : 0;
    const y = far > 0 ? p.y / far : 0;
    const stack = seen.filter((q) => Math.abs(q.x - x) < 0.02 && Math.abs(q.y - y) < 0.02).length;
    seen.push({ x, y });
    return { x: round(x), y: round(y), stack };
  });
}

const round = (v: number) => Math.round(v * 1000) / 1000 || 0;

/** Settings the page reads, per firmware (CLI names; missing ones are hidden). */
export function mixerSettingNames(fw: string | null | undefined): string[] {
  return fw === "betaflight" ? ["yaw_motors_reversed"] : ["platform_type", "motor_direction_inverted", "has_flaps"];
}

/** Whether the spin direction setting is on. */
export function isReversed(fw: string | null | undefined, settings: Record<string, string | null>): boolean {
  const v = settings[fw === "betaflight" ? "yaw_motors_reversed" : "motor_direction_inverted"];
  return v === "ON";
}

/** A weight as typed: a number in -2..2 kept to 0.001 (as the board stores it), or null. */
export function parseWeight(s: string): number | null {
  const t = s.trim();
  if (t === "" || !isFinite(Number(t))) return null;
  const n = Math.round(Number(t) * 1000) / 1000;
  return n >= -2 && n <= 2 ? n || 0 : null;
}

/** Two rule tables the same to 0.001, one step either way (iNav reads weights back truncated from a float). */
export function sameRules(a: MspMotorRule[], b: MspMotorRule[]): boolean {
  const k = (r: MspMotorRule) => [r.throttle, r.roll, r.pitch, r.yaw].map((w) => Math.round(w * 1000));
  return a.length === b.length && a.every((r, i) => k(r).every((v, j) => Math.abs(v - k(b[i])[j]) <= 1));
}
