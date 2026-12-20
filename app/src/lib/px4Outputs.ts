// Which of a PX4 vehicle's outputs the GCS can drive in flight: PX4 maps
// "Offboard Actuator Set 1..6" (output functions 301..306) to any output, and
// MAV_CMD_DO_SET_ACTUATOR moves them (grippers, lights, release servos).

/** PX4 output function of Offboard Actuator Set 1. */
export const ACTUATOR_SET1 = 301;
export const ACTUATOR_SETS = 6;

/** "PWM_AUX_FUNC3" → { group: "AUX", n: 3 }. Any output driver's *_FUNCn (PWM_MAIN, PWM_AUX, UAVCAN_SV, PCA9685…). */
export function outputOf(param: string): { group: string; n: number } | null {
  const m = /^([A-Z0-9_]+?)_FUNC(\d+)$/.exec(param);
  if (!m) return null;
  return { group: m[1]!.replace(/^PWM_/, ""), n: Number(m[2]) };
}

/** Offboard actuator sets that drive at least one output, with the outputs each drives. */
export function actuatorSets(params: Record<string, { value: number } | undefined>): { index: number; outputs: string[] }[] {
  const sets = new Map<number, string[]>();
  for (const [name, p] of Object.entries(params)) {
    const out = outputOf(name);
    if (!out || !p) continue;
    const index = Math.round(p.value) - ACTUATOR_SET1 + 1;
    if (index < 1 || index > ACTUATOR_SETS) continue;
    const list = sets.get(index) ?? [];
    list.push(`${out.group} ${out.n}`);
    sets.set(index, list);
  }
  return [...sets.entries()].sort((a, b) => a[0] - b[0]).map(([index, outputs]) => ({ index, outputs: outputs.sort() }));
}

const GROUP_ORDER = ["MAIN", "AUX"];

/** Every output the vehicle has, from any driver's *_FUNCn parameter: PWM MAIN
 *  first, then PWM AUX (the FMU outputs on boards with an I/O processor), then
 *  the rest (UAVCAN_EC, SIM_GZ_EC, PCA9685…) by name. */
export function px4OutputList(params: Record<string, { value: number } | undefined>): { param: string; group: string; n: number }[] {
  const out: { param: string; group: string; n: number }[] = [];
  for (const name of Object.keys(params)) {
    const o = outputOf(name);
    if (o && params[name] !== undefined) out.push({ param: name, ...o });
  }
  const rank = (g: string) => {
    const i = GROUP_ORDER.indexOf(g);
    return i < 0 ? GROUP_ORDER.length : i;
  };
  return out.sort((a, b) => rank(a.group) - rank(b.group) || a.group.localeCompare(b.group) || a.n - b.n);
}

/** The PWM_<group>_ prefix of a PWM output group ("MAIN" → "PWM_MAIN_"), or null for other drivers. */
export function pwmPrefix(group: string): string | null {
  return group === "MAIN" || group === "AUX" ? `PWM_${group}_` : null;
}

/** The PWM output timer groups the vehicle has (PWM_MAIN_TIMn, PWM_AUX_TIMn),
 *  each setting the protocol of its outputs. n starts at 0, like PX4's. */
export function px4TimerGroups(params: Record<string, { value: number } | undefined>): { group: "MAIN" | "AUX"; n: number }[] {
  const out: { group: "MAIN" | "AUX"; n: number }[] = [];
  for (const name of Object.keys(params)) {
    const m = /^PWM_(MAIN|AUX)_TIM(\d+)$/.exec(name);
    if (m && params[name] !== undefined) out.push({ group: m[1] as "MAIN" | "AUX", n: Number(m[2]) });
  }
  return out.sort((a, b) => (a.group === b.group ? a.n - b.n : a.group === "MAIN" ? -1 : 1));
}

/** PX4 output functions Motor 1..12. */
export const MOTOR1_FUNC = 101;
/** Motors of the rover mixers, which have no CA_ROTOR_COUNT (CA_AIRFRAME 5 Ackermann, 6 differential, 13 mecanum). */
const ROVER_MOTORS: Record<number, number> = { 5: 1, 6: 2, 13: 4 };

/**
 * How many motors the PX4 motor test offers: the rotor count of rotor mixers,
 * the fixed count of a rover mixer, else the highest motor an output drives
 * (4 when nothing says).
 */
export function px4MotorCount(params: Record<string, { value: number } | undefined>, fallback = 4): number {
  const rotors = params.CA_ROTOR_COUNT?.value;
  if (rotors !== undefined) return rotors;
  const rover = ROVER_MOTORS[params.CA_AIRFRAME?.value ?? -1];
  if (rover !== undefined) return rover;
  let most = 0;
  for (const { param } of px4OutputList(params)) {
    const f = Math.round(params[param]!.value);
    if (f >= MOTOR1_FUNC && f < MOTOR1_FUNC + 12) most = Math.max(most, f - MOTOR1_FUNC + 1);
  }
  return most || fallback;
}
