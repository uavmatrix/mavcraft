import { describe, expect, it } from "vitest";
import { newRule } from "./warnRules";
import { firingText } from "./warnRulesBridge";

describe("firingText", () => {
  it("uses the rule's own words, with the vehicle in a fleet", () => {
    const r = newRule({ key: "battery_current", value: 60, text: " Current high " });
    expect(firingText(r, null)).toBe("Current high");
    expect(firingText(r, "Drone 2")).toBe("Drone 2: Current high");
  });

  it("stays the same from one firing to the next, so repeats group and mutes stick", () => {
    const r = newRule({ key: "battery_current", cmp: "gt", value: 60, text: "" });
    const a = firingText(r, null);
    expect(a).toMatch(/> 60\.0 A$/);
    expect(firingText(r, null)).toBe(a);
  });
});
