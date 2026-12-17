// ArduRover's and a boat's own motor test (Rover/motor_test.cpp). The test
// numbers are AP_MotorsUGV's, not the multicopter layout's: 1 throttle,
// 2 steering, 3 throttle left, 4 throttle right. Each drives the outputs
// whose SERVOn_FUNCTION is the named function or the matching omni motor
// (Motor1-4). 5 (mainsail) is refused by ArduRover 4.6, so it isn't offered.
import type { Param } from "./core";

export type UgvOutputName = "throttle" | "steering" | "throttleLeft" | "throttleRight" | "motor";

export interface UgvOutput {
  /** MAV_CMD_DO_MOTOR_TEST param1. */
  test: 1 | 2 | 3 | 4;
  /** How the vehicle uses it: a named function, or an omni motor (Motor `test`). */
  name: UgvOutputName;
  /** The servo outputs (SERVOn) it drives. */
  servos: number[];
}

/** test -> [named function, omni motor function] (SRV_Channel::Aux_servo_function_t). */
const FUNCTIONS: [UgvOutput["test"], UgvOutputName, number, number][] = [
  [1, "throttle", 70, 33],
  [2, "steering", 26, 34],
  [3, "throttleLeft", 73, 35],
  [4, "throttleRight", 74, 36],
];

/** The motor test outputs this rover or boat has, from its SERVOn_FUNCTION parameters. */
export function ugvMotorOutputs(params: Record<string, Pick<Param, "value"> | undefined>): UgvOutput[] {
  const fn: [number, number][] = [];
  for (let n = 1; n <= 32; n++) {
    const v = params[`SERVO${n}_FUNCTION`]?.value;
    if (v !== undefined) fn.push([n, v]);
  }
  const out: UgvOutput[] = [];
  for (const [test, name, named, motor] of FUNCTIONS) {
    const servos = fn.filter(([, f]) => f === named || f === motor).map(([n]) => n);
    if (!servos.length) continue;
    out.push({ test, name: fn.some(([, f]) => f === named) ? name : "motor", servos });
  }
  return out;
}
