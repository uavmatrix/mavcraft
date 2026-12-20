import { describe, expect, it } from "vitest";
import { frameLayoutParams, frameSetup } from "./frameSetup";

describe("frameSetup", () => {
  it("uses copter frames only on copters", () => {
    expect(frameSetup("copter", "no").cls?.labels).toBe("frameClass");
    expect(frameSetup("copter", "no").diagram).toBe(true);
  });

  it("gives rovers and boats their own FRAME_CLASS meanings and no motor diagram", () => {
    for (const c of ["rover", "boat"] as const) {
      const f = frameSetup(c, "no");
      expect(f.cls).toEqual({ param: "FRAME_CLASS", values: [0, 1, 2, 3], labels: "roverFrameClass", live: true });
      expect(f.diagram).toBe(false);
      expect(frameLayoutParams(f, { FRAME_CLASS: { value: 1 }, FRAME_TYPE: { value: 0 } })).toBeNull();
    }
  });

  it("uses Q_FRAME_CLASS for a QuadPlane and nothing for a plain plane", () => {
    const q = frameSetup("plane", "yes");
    expect(q.cls?.param).toBe("Q_FRAME_CLASS");
    expect(q.tilt?.param).toBe("Q_TILT_TYPE");
    expect(frameLayoutParams(q, { Q_FRAME_CLASS: { value: 1 }, Q_FRAME_TYPE: { value: 1 } })).toEqual({ fc: 1, ft: 1 });
    expect(frameSetup("plane", "no")).toEqual({ cls: null, type: null, diagram: false });
  });

  it("uses FRAME_CONFIG on a sub", () => {
    expect(frameSetup("sub", "no").cls?.param).toBe("FRAME_CONFIG");
    expect(frameSetup("sub", "no").type).toBeNull();
  });

  it("says Reboot to apply only where ArduPilot needs one", () => {
    // ArduRover swaps rover/boat/balance bot live; its FRAME_TYPE needs a reboot.
    for (const c of ["rover", "boat"] as const) {
      expect(frameSetup(c, "no").cls?.live).toBe(true);
      expect(frameSetup(c, "no").type).not.toHaveProperty("live");
    }
    // Copter FRAME_CLASS, Sub FRAME_CONFIG and Q_FRAME_CLASS are @RebootRequired.
    expect(frameSetup("copter", "no").cls?.live).toBeUndefined();
    expect(frameSetup("sub", "no").cls?.live).toBeUndefined();
    expect(frameSetup("plane", "yes").cls?.live).toBeUndefined();
  });
});
