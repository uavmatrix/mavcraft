import { describe, expect, it } from "vitest";
import { modeName } from "./modes";

describe("flight mode names in Log review", () => {
  it("names a sub's ALT_HOLD as the rest of the app does", () => {
    expect(modeName("ALT_HOLD", { format: "dataflash", vehicle: "sub" })).toBe("Depth hold");
    expect(modeName("ALT_HOLD", { format: "tlog", vehicle: "sub" })).toBe("Depth hold");
    expect(modeName("ALT_HOLD", { format: "dataflash", vehicle: "copter" })).toBe("Alt hold");
    expect(modeName("NOT_A_MODE", null)).toBe("NOT_A_MODE");
  });
});
