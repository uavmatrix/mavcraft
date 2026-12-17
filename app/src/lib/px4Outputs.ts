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

/** The MAIN output timer groups the board has (`PWM_MAIN_TIMn`, 0-based), each
 *  with its own ESC protocol. None on the simulators and on boards whose
 *  outputs aren't on timers. */
export function escTimerGroups(params: Record<string, { value: number } | undefined>): number[] {
  const out: number[] = [];
  for (let i = 0; i < 16; i++) if (params[`PWM_MAIN_TIM${i}`] !== undefined) out.push(i);
  return out;
}
