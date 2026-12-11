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
