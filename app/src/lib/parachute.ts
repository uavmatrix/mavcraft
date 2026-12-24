// Parachute setup and state: which output releases it, whether it is ready,
// and what the art and the Fly view show. ArduPilot CHUTE_* (servo output
// function 27, relay function 3, RC aux functions 21-23); PX4 releases a
// parachute on flight termination (output function 401, or a MAVLink
// parachute with COM_PARACHUTE). The commands are in the core (parachute.rs).
import type { Telemetry } from "./core";

type Params = Record<string, { value: number } | undefined>;

/** SERVOn_FUNCTION of the release output. */
export const SERVO_FN = 27;
/** RELAYn_FUNCTION of the parachute relay (ArduPilot 4.5+). */
export const RELAY_FN = 3;
/** CHUTE_TYPE of a servo release; 0..3 are relays. */
export const TYPE_SERVO = 10;
/** RC aux functions (RCn_OPTION). */
export const AUX_ENABLE = 21;
export const AUX_RELEASE = 22;
export const AUX_3POS = 23;
/** PX4 output function "Parachute". */
export const PX4_FN = 401;

/** CHUTE_OPTIONS bits. */
export const OPT_HOLD_OPEN = 0;
export const OPT_SKIP_DISARM = 1;

export type Mechanism = "servo" | "relay";

export const mechanismOf = (type: number | undefined): Mechanism => (type === TYPE_SERVO ? "servo" : "relay");

/** Relays exist as RELAYn_FUNCTION (4.5+); before, CHUTE_TYPE picks relay 0..3. */
export const relayFunctions = (p: Params) => p.RELAY1_FUNCTION !== undefined;

/** 1-based relays the vehicle has (RELAYn_FUNCTION present). */
export function relays(p: Params): number[] {
  const out: number[] = [];
  for (let n = 1; n <= 16; n++) if (p[`RELAY${n}_FUNCTION`] !== undefined) out.push(n);
  return out;
}

/** The release output as the parameters set it: a servo channel or a relay (1-based), 0 when none. */
export function releaseOutput(p: Params): { kind: Mechanism; n: number } {
  const type = p.CHUTE_TYPE?.value;
  if (mechanismOf(type) === "servo") {
    for (let n = 1; n <= 32; n++) if (p[`SERVO${n}_FUNCTION`]?.value === SERVO_FN) return { kind: "servo", n };
    return { kind: "servo", n: 0 };
  }
  if (relayFunctions(p)) {
    for (let n = 1; n <= 16; n++) if (p[`RELAY${n}_FUNCTION`]?.value === RELAY_FN) return { kind: "relay", n };
    return { kind: "relay", n: 0 };
  }
  const t = type ?? 0;
  return { kind: "relay", n: t >= 0 && t <= 3 ? t + 1 : 0 };
}

export type Problem = "off" | "noOutput" | "noPin" | "samePwm" | "noAltMin";

/**
 * What stops the parachute from working (or makes it risky), most important
 * first. "off" and "noOutput"/"noPin" mean it won't release at all (ArduPilot
 * also refuses to arm with no output: "Chute has no channel/relay").
 */
export function problems(p: Params): Problem[] {
  const out: Problem[] = [];
  if (p.CHUTE_ENABLED?.value !== 1) out.push("off");
  const o = releaseOutput(p);
  if (o.n === 0) out.push("noOutput");
  else if (o.kind === "relay" && relayFunctions(p) && (p[`RELAY${o.n}_PIN`]?.value ?? 0) === -1) out.push("noPin");
  if (o.kind === "servo" && p.CHUTE_SERVO_ON && p.CHUTE_SERVO_OFF && p.CHUTE_SERVO_ON.value === p.CHUTE_SERVO_OFF.value) out.push("samePwm");
  if (p.CHUTE_ALT_MIN && p.CHUTE_ALT_MIN.value <= 0) out.push("noAltMin");
  return out;
}

/** Problems that stop it from releasing (the rest are warnings). */
export const blocking = (list: Problem[]): Problem[] => list.filter((x) => x !== "noAltMin" && x !== "samePwm");

/** The picture's state. */
export type ChuteArt = "off" | "packed" | "testing" | "released";

export function artState(p: Params, t: Pick<Telemetry, "chute"> | null | undefined, testing: boolean): ChuteArt {
  if (t?.chute?.released) return "released";
  if (testing) return "testing";
  return blocking(problems(p)).length ? "off" : "packed";
}

/** Whether the release output reads its release position now (servo near CHUTE_SERVO_ON, relay on). */
export function outputReleased(p: Params, t: Pick<Telemetry, "servo" | "relay_on"> | null | undefined): boolean | null {
  if (!t) return null;
  const o = releaseOutput(p);
  if (o.n === 0) return null;
  if (o.kind === "relay") return (t.relay_on & (1 << (o.n - 1))) !== 0;
  const pwm = t.servo[o.n - 1];
  const on = p.CHUTE_SERVO_ON?.value;
  const off = p.CHUTE_SERVO_OFF?.value;
  if (!pwm || on === undefined || off === undefined || on === off) return null;
  return Math.abs(pwm - on) < Math.abs(pwm - off);
}

/** The PX4 outputs set to Parachute ("AUX 6"), from any driver's *_FUNCn. */
export function px4ChuteOutputs(p: Params): string[] {
  const out: string[] = [];
  for (const [name, v] of Object.entries(p)) {
    const m = /^([A-Z0-9_]+?)_FUNC(\d+)$/.exec(name);
    if (m && v?.value === PX4_FN) out.push(name);
  }
  return out.sort();
}

/** Whether the Fly view offers a Parachute button for this vehicle: ArduPilot with it switched on and an output. */
export function canRelease(fw: string | null | undefined, p: Params): boolean {
  return fw === "ardupilot" && p.CHUTE_ENABLED?.value === 1 && blocking(problems(p)).length === 0;
}
