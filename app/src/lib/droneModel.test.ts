import { describe, expect, it } from "vitest";
import { droneModel, motorChannels, spinLevel } from "./droneModel";

const P = (o: Record<string, number>) => Object.fromEntries(Object.entries(o).map(([k, value]) => [k, { value }]));

describe("droneModel", () => {
  it("places an X quad's motors as the motor test counts them", () => {
    const m = droneModel({ firmware: "ardupilot", class: "copter", mav_type: 2 }, P({ FRAME_CLASS: 1, FRAME_TYPE: 1 }))!;
    expect(m.kind).toBe("copter");
    const front = m.rotors.find((r) => r.test === 1)!;
    // Motor A is front right (nose is -z), turning counter-clockwise, on output 1.
    expect(front).toMatchObject({ cw: false, out: 1, below: false });
    expect(front.x).toBeGreaterThan(0);
    expect(front.z).toBeLessThan(0);
  });
  it("counts a drone's arms from its type when nothing else is known", () => {
    const n = (mav_type: number) => droneModel({ class: "copter", mav_type })!.rotors;
    expect([15, 2, 13, 14].map((t) => n(t).length)).toEqual([3, 4, 6, 8]);
    expect(n(2).every((r) => r.test === null && r.cw === null)).toBe(true);
    // Three arms: two in front, one straight back.
    expect(n(15).filter((r) => r.z < -0.1)).toHaveLength(2);
  });
  it("uses a QuadPlane's lift motors and PX4's own geometry", () => {
    const q = droneModel({ firmware: "ardupilot", class: "plane", mav_type: 1, vtol: "yes" }, P({ Q_FRAME_CLASS: 1, Q_FRAME_TYPE: 3, ARSPD_TYPE: 1, MNT1_TYPE: 0 }))!;
    expect(q).toMatchObject({ kind: "vtol", airspeed: true, gimbal: false });
    expect(q.rotors).toHaveLength(4);
    const p = droneModel({ firmware: "px4", class: "copter", mav_type: 2 }, P({ CA_ROTOR_COUNT: 4, ...Object.fromEntries([[1, 1], [-1, -1], [1, -1], [-1, 1]].flatMap(([x, y], i) => [[`CA_ROTOR${i}_PX`, x], [`CA_ROTOR${i}_PY`, y], [`CA_ROTOR${i}_KM`, i < 2 ? 0.05 : -0.05]])) }))!;
    expect(p.rotors.map((r) => r.cw)).toEqual([false, false, true, true]);
  });
  it("has no picture for a balloon", () => {
    expect(droneModel({ class: "other", mav_type: 8 })).toBeNull();
  });
});

describe("motorChannels", () => {
  it("finds a QuadPlane's lift motors on the outputs they are on", () => {
    const m = droneModel({ firmware: "ardupilot", class: "plane", vtol: "yes" }, P({ Q_FRAME_CLASS: 1, Q_FRAME_TYPE: 1 }))!;
    const ch = motorChannels(m.rotors, P({ SERVO5_FUNCTION: 33, SERVO6_FUNCTION: 34, SERVO7_FUNCTION: 35, SERVO8_FUNCTION: 36 }), "ardupilot");
    // Test letter A (1) is motor 1, on output 5.
    expect(ch.get(1)).toBe(5);
    expect(ch.size).toBe(4);
  });
  it("turns pulses into speed", () => {
    expect([undefined, 0, 1000, 1900].map(spinLevel)).toEqual([0, 0, 0, 1]);
  });
});
