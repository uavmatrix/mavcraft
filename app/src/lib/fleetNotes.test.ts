import { describe, expect, it } from "vitest";
import { paramNoteKey } from "./fleet";

describe("fleet job parameter notes", () => {
  it("says Return altitude only for return-altitude parameters", () => {
    for (const p of ["RTL_ALT", "RTL_ALT_M", "RTL_ALTITUDE", "ALT_HOLD_RTL", "RTL_RETURN_ALT"]) expect(paramNoteKey(p)).toBe("fleet.note.rtlAlt");
    // A plane takeoff writes TKOFF_ALT: shown by its name, not as "Return altitude".
    expect(paramNoteKey("TKOFF_ALT")).toBe("fleet.note.param");
    expect(paramNoteKey("CIRCLE_RADIUS")).toBe("fleet.note.param");
    expect(paramNoteKey("WP_LOITER_RAD")).toBe("fleet.note.loiterRadius");
    expect(paramNoteKey("SYSID_THISMAV")).toBe("fleet.note.sysid");
  });
});
