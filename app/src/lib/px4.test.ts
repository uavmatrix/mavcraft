import { describe, expect, it, vi } from "vitest";
import {
  airframeClassOf,
  px4CalAfterSwitch,
  airframeGroups,
  airframeLayout,
  bitsSet,
  checkValue,
  enumOptions,
  PX4_CAL_IDLE,
  checkPx4CalStalled,
  notePx4CalStep,
  PX4_CAL_STALL_MS,
  px4CalReduce,
  px4CalStalled,
  px4ModeSlot,
  rotorLayout,
  unitLabel,
  newPx4CalAttempt,
  usePx4Cal,
  watchPx4CalStart,
  type Px4CalState,
} from "./px4";
import type { Px4CalStep } from "./core";
import params from "./px4/params.json";
import frames from "./px4/airframes.json";

const run = (steps: Px4CalStep[], from: Px4CalState = PX4_CAL_IDLE) => steps.reduce(px4CalReduce, from);

describe("px4CalReduce", () => {
  it("walks the six-side accelerometer flow", () => {
    let s = run([{ kind: "started", sensor: "accel" }, { kind: "pending", sides: ["back", "front", "left", "right", "up", "down"] }]);
    expect(s.status).toBe("running");
    expect(s.pending).toHaveLength(6);
    expect(s.done).toHaveLength(0);
    s = run([{ kind: "detected", side: "down" }, { kind: "progress", pct: 17 }], s);
    expect(s.current).toBe("down");
    expect(s.pct).toBe(17);
    s = run([{ kind: "sideDone", side: "down" }, { kind: "pending", sides: ["back", "front", "left", "right", "up"] }], s);
    expect(s.done).toEqual(["down"]);
    expect(s.current).toBeNull();
    s = run([{ kind: "done", sensor: "accel" }], s);
    expect(s.status).toBe("done");
    expect(s.done).toHaveLength(6);
  });

  it("tracks compass rotation per side", () => {
    const s = run([
      { kind: "started", sensor: "mag" },
      { kind: "detected", side: "left" },
      { kind: "sideProgress", side: "left", pct: 50 },
    ]);
    expect(s.current).toBe("left");
    expect(s.sidePct).toBe(50);
  });

  it("reports failures, cancels, motion and ESC battery steps", () => {
    expect(run([{ kind: "started", sensor: "gyro" }, { kind: "failed", reason: "reading sensor" }]).note).toBe("reading sensor");
    expect(run([{ kind: "started", sensor: "mag" }, { kind: "cancelled" }]).status).toBe("cancelled");
    expect(run([{ kind: "started", sensor: "accel" }, { kind: "holdStill" }]).holdStill).toBe(true);
    const esc = run([{ kind: "started", sensor: "esc" }, { kind: "connectBattery" }]);
    expect(esc.battery).toBe("connect");
    expect(run([{ kind: "batteryConnected" }], esc).battery).toBe("connected");
  });

  it("ignores unknown sides", () => {
    const s = run([{ kind: "started", sensor: "accel" }, { kind: "detected", side: "sideways" }]);
    expect(s.current).toBeNull();
  });
});

describe("px4ModeSlot", () => {
  it("splits the calibrated range in six", () => {
    expect(px4ModeSlot(1000)).toBe(1);
    expect(px4ModeSlot(1165)).toBe(1);
    expect(px4ModeSlot(1170)).toBe(2);
    expect(px4ModeSlot(1500)).toBe(4);
    expect(px4ModeSlot(2000)).toBe(6);
    expect(px4ModeSlot(2100)).toBe(6);
  });
  it("honours reversed channels and custom ranges", () => {
    expect(px4ModeSlot(1000, 1000, 2000, true)).toBe(6);
    expect(px4ModeSlot(1100, 1100, 1900)).toBe(1);
    expect(px4ModeSlot(1900, 1100, 1900)).toBe(6);
  });
});

describe("geometry", () => {
  it("reads the rotor layout from CA_ROTOR parameters", () => {
    const p: Record<string, { value: number }> = {
      CA_ROTOR_COUNT: { value: 4 },
      CA_ROTOR0_PX: { value: 1 },
      CA_ROTOR0_PY: { value: 1 },
      CA_ROTOR1_PX: { value: -1 },
      CA_ROTOR1_PY: { value: -1 },
      CA_ROTOR2_PX: { value: 1 },
      CA_ROTOR2_PY: { value: -1 },
      CA_ROTOR2_KM: { value: -0.05 },
      CA_ROTOR3_PX: { value: -1 },
      CA_ROTOR3_PY: { value: 1 },
      CA_ROTOR3_KM: { value: -0.05 },
    };
    const l = rotorLayout(p)!;
    expect(l.map((m) => Math.round(m.angle))).toEqual([45, -135, -45, 135]);
    expect(l.map((m) => m.cw)).toEqual([false, false, true, true]);
    expect(rotorLayout({ CA_ROTOR_COUNT: { value: 4 } })).toBeNull();
  });

  it("draws only lift rotors: no VTOL pusher, no fixed-wing motor", () => {
    const v = (x: number) => ({ value: x });
    // Standard VTOL (PX4 SIH): four lift rotors, rotor 4 a pusher at the tail.
    const vtol: Record<string, { value: number }> = { CA_AIRFRAME: v(2), CA_ROTOR_COUNT: v(5) };
    [[0.2, 0.2], [-0.2, -0.2], [0.2, -0.2], [-0.2, 0.2], [-0.3, 0]].forEach(([x, y], i) => {
      vtol[`CA_ROTOR${i}_PX`] = v(x);
      vtol[`CA_ROTOR${i}_PY`] = v(y);
      vtol[`CA_ROTOR${i}_AX`] = v(i === 4 ? 1 : 0);
      vtol[`CA_ROTOR${i}_AZ`] = v(i === 4 ? 0 : -1);
    });
    expect(rotorLayout(vtol)!.map((m) => m.out)).toEqual([1, 2, 3, 4]);
    // Non-unit axes keep their direction: (0, 0, -0.1) is still a lift rotor.
    vtol.CA_ROTOR0_AZ = v(-0.1);
    vtol.CA_ROTOR4_AX = v(0.1);
    vtol.CA_ROTOR4_AZ = v(-0.01);
    expect(rotorLayout(vtol)!.map((m) => m.out)).toEqual([1, 2, 3, 4]);
    // Fixed-wing with one motor in the nose.
    expect(rotorLayout({ CA_AIRFRAME: v(1), CA_ROTOR_COUNT: v(1), CA_ROTOR0_PX: v(0.3) })).toBeNull();
  });

  it("previews airframes from the bundled list", () => {
    const quad = (frames.airframes as { id: number }[]).find((a) => a.id === 4001) as Parameters<typeof airframeLayout>[0];
    expect(airframeLayout(quad)).toHaveLength(4);
    const groups = airframeGroups(frames.airframes as Parameters<typeof airframeGroups>[0]);
    expect(groups[0][0]).toBe("Copter");
  });

  it("opens an unknown airframe on the vehicle's own kind", () => {
    const names = airframeGroups(frames.airframes as Parameters<typeof airframeGroups>[0]).map(([c]) => c);
    for (const [cls, vtol, want] of [["plane", "no", "Plane"], ["plane", "yes", "VTOL"], ["copter", "unknown", "Copter"], ["rover", "no", "Rover"]] as const) {
      expect(airframeClassOf(cls, vtol)).toBe(want);
      expect(names).toContain(want);
    }
    expect(airframeClassOf("other", "no")).toBeNull();
  });
});

describe("metadata", () => {
  const meta = params.params as Record<string, Parameters<typeof checkValue>[0]>;
  it("bundles the parameters the setup pages use", () => {
    for (const n of ["SYS_AUTOSTART", "COM_FLTMODE1", "RC_MAP_FLTMODE", "NAV_RCL_ACT", "CA_ROTOR0_PX", "PWM_MAIN_FUNC1", "PWM_MAIN_TIM0", "BAT_LOW_THR", "GF_ACTION"]) {
      expect(meta[n], n).toBeDefined();
    }
  });
  it("checks ranges and integers", () => {
    expect(checkValue(meta.BAT_LOW_THR, 0.2)).toBeNull();
    expect(checkValue(meta.BAT_LOW_THR, 0.9)).toBe("range");
    expect(checkValue(meta.SYS_AUTOSTART, 4001.5)).toBe("integer");
    expect(checkValue(undefined, 1e9)).toBeNull();
  });
  it("turns enums and bitmasks into labels", () => {
    expect(enumOptions(meta.GF_ACTION)?.find((o) => o.v === 3)?.label).toMatch(/Return/);
    expect(bitsSet({ g: "", t: "m", b: { "0": "A", "2": "C" } }, 5)).toEqual(["A", "C"]);
    expect(unitLabel("us")).toBe("µs");
  });
});

describe("px4CalAfterSwitch", () => {
  it("clears the last drone's finished result", () => {
    for (const status of ["done", "failed", "cancelled"] as const) {
      expect(px4CalAfterSwitch({ ...PX4_CAL_IDLE, status, pct: 100 })).toEqual(PX4_CAL_IDLE);
    }
  });
  it("keeps a calibration that is starting or running", () => {
    for (const status of ["starting", "running"] as const) {
      const s = { ...PX4_CAL_IDLE, status, pct: 40 };
      expect(px4CalAfterSwitch(s)).toBe(s);
    }
  });
});

describe("watchPx4CalStart", () => {
  it("puts an ESC or airspeed calibration the vehicle never started back to idle", () => {
    vi.useFakeTimers();
    try {
      for (const sensor of ["esc", "airspeed"]) {
        const a = newPx4CalAttempt();
        usePx4Cal.getState().set({ ...PX4_CAL_IDLE, status: "starting", sensor });
        let told = 0;
        watchPx4CalStart(a, () => told++, 5000);
        vi.advanceTimersByTime(4999);
        expect(usePx4Cal.getState().cal.status).toBe("starting");
        vi.advanceTimersByTime(1);
        expect(usePx4Cal.getState().cal).toEqual(PX4_CAL_IDLE);
        expect(told).toBe(1);
      }
    } finally {
      vi.useRealTimers();
    }
  });
  it("leaves a calibration that started", () => {
    vi.useFakeTimers();
    try {
      const a = newPx4CalAttempt();
      usePx4Cal.getState().set({ ...PX4_CAL_IDLE, status: "starting", sensor: "esc" });
      let told = 0;
      watchPx4CalStart(a, () => told++, 5000);
      usePx4Cal.getState().set(px4CalReduce(usePx4Cal.getState().cal, { kind: "started", sensor: "esc" }));
      vi.advanceTimersByTime(6000);
      expect(usePx4Cal.getState().cal.status).toBe("running");
      expect(told).toBe(0);
    } finally {
      vi.useRealTimers();
      usePx4Cal.getState().set({ ...PX4_CAL_IDLE });
    }
  });
  it("an older watch leaves a retry whose command is still waiting for its answer", () => {
    vi.useFakeTimers();
    try {
      let told = 0;
      const a = newPx4CalAttempt();
      usePx4Cal.getState().set({ ...PX4_CAL_IDLE, status: "starting", sensor: "baro" });
      watchPx4CalStart(a, () => told++, 5000);
      vi.advanceTimersByTime(3000);
      // Cancelled and started again: B's command hasn't been answered yet, so no watch of its own.
      const b = newPx4CalAttempt();
      usePx4Cal.getState().set({ ...PX4_CAL_IDLE, status: "starting", sensor: "gyro" });
      vi.advanceTimersByTime(2500);
      expect(usePx4Cal.getState().cal).toMatchObject({ status: "starting", sensor: "gyro" });
      expect(told).toBe(0);
      // B accepted, then silent: its own watch ends it.
      watchPx4CalStart(b, () => told++, 5000);
      vi.advanceTimersByTime(5000);
      expect(usePx4Cal.getState().cal.status).toBe("idle");
      expect(told).toBe(1);
    } finally {
      vi.useRealTimers();
      usePx4Cal.getState().set({ ...PX4_CAL_IDLE });
    }
  });
});

describe("px4CalStalled", () => {
  const running = (sensor: string): Px4CalState => ({ ...PX4_CAL_IDLE, status: "running", sensor });
  it("gives up on a self-running calibration the vehicle went quiet in (baro hanging PX4's commander)", () => {
    expect(px4CalStalled(running("baro"), 1000, 1000 + PX4_CAL_STALL_MS - 1)).toBe(false);
    expect(px4CalStalled(running("baro"), 1000, 1000 + PX4_CAL_STALL_MS)).toBe(true);
    expect(px4CalStalled(running("gyro"), 0, PX4_CAL_STALL_MS)).toBe(true);
  });
  it("leaves calibrations that wait for the operator, and finished ones", () => {
    for (const sensor of ["accel", "mag", "esc", "airspeed"]) expect(px4CalStalled(running(sensor), 0, 10 * PX4_CAL_STALL_MS)).toBe(false);
    expect(px4CalStalled({ ...running("baro"), status: "done" }, 0, 10 * PX4_CAL_STALL_MS)).toBe(false);
  });
  it("fails the screen with a reason once stalled", () => {
    usePx4Cal.getState().set(running("baro"));
    notePx4CalStep(5000);
    expect(checkPx4CalStalled(5000 + 1000)).toBe(false);
    expect(usePx4Cal.getState().cal.status).toBe("running");
    expect(checkPx4CalStalled(5000 + PX4_CAL_STALL_MS)).toBe(true);
    const c = usePx4Cal.getState().cal;
    expect(c.status).toBe("failed");
    expect(c.note).not.toBe("");
    usePx4Cal.getState().set({ ...PX4_CAL_IDLE });
  });
});
