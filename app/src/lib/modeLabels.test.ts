// Every flight mode the core knows has a name in the UI: buttons, the top bar
// and previews show `mode.<NAME>`, and a missing one shows the raw enum
// ("MOTOR_DETECT") to the pilot.
import { describe, expect, it } from "vitest";
import en from "../locales/en.json";

const rust = import.meta.glob<string>("../../../crates/mavcraft-core/src/{autopilot,acfly}.rs", { eager: true, query: "?raw", import: "default" });

describe("mode labels", () => {
  it("cover every ArduPilot and ACFLY mode in the core's mode tables", () => {
    expect(Object.keys(rust).length).toBe(2);
    const names = new Set<string>();
    for (const text of Object.values(rust)) for (const m of text.matchAll(/\(\s*\d+,\s*"([A-Z0-9_ ]+)"\s*\)/g)) names.add(m[1]);
    expect(names.size).toBeGreaterThan(30);
    const labels = (en as unknown as { mode: Record<string, string> }).mode;
    expect([...names].filter((n) => !labels[n]).sort()).toEqual([]);
  });
});
