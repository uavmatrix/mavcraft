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

/** A motor test started from this page: the vehicle it runs on and when it ends by itself (ms). */
export interface UgvTestRun {
  id: number;
  sysid: number | null;
  until: number;
}

/** Slack after a test's own end for the vehicle to finish it and disarm. */
const SLACK_MS = 1000;

/**
 * The test this page started, if one may still run. Stop sends only while one
 * does: stopping ends with the rover disarming, so a rover armed otherwise,
 * or after its test has ended, is left alone.
 */
export class UgvTestTracker {
  private run: UgvTestRun | null = null;
  private seq = 0;

  /** A test of `secs` seconds is being started on `sysid`. */
  start(sysid: number | null, secs: number, now: number): UgvTestRun {
    this.run = { id: ++this.seq, sysid, until: now + secs * 1000 + SLACK_MS };
    return this.run;
  }

  /** The start of `id` was refused: it never ran. */
  failed(id: number) {
    if (this.run?.id === id) this.run = null;
  }

  /** The test that may still run, or null (a test that ended by itself is forgotten). */
  running(now: number): UgvTestRun | null {
    if (this.run && now >= this.run.until) this.run = null;
    return this.run;
  }

  /** `id` was stopped. */
  stopped(id: number) {
    if (this.run?.id === id) this.run = null;
  }
}
