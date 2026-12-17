import { describe, expect, it } from "vitest";
import { modeShown } from "./modeShown";

describe("modeShown", () => {
  it("leaves out the mode of a vehicle without modes (balloon, rocket)", () => {
    expect(modeShown({ mode: "UNKNOWN", firmware: "generic" })).toBe(false);
    expect(modeShown({ mode: "UNKNOWN", firmware: null })).toBe(false);
    expect(modeShown({ mode: "", firmware: "ardupilot" })).toBe(false);
    expect(modeShown(null)).toBe(false);
  });
  it("shows an autopilot's mode, even one the core can't name", () => {
    expect(modeShown({ mode: "LOITER", firmware: "ardupilot" })).toBe(true);
    expect(modeShown({ mode: "UNKNOWN", firmware: "ardupilot" })).toBe(true);
  });
});
