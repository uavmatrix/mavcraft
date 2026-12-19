import { describe, expect, it } from "vitest";
import { LIMIT_RANGES, limitsPayload, useAgentPrefs } from "./agentControl";

// The limits the settings accept must be the ones the core enforces
// (Limits::clamped in crates/mavcraft-agent/src/policy.rs), or the operator
// would see a value that isn't the one in force.
describe("agent control limits", () => {
  it("match the core's clamps", () => {
    const files = import.meta.glob("../../../crates/mavcraft-agent/src/policy.rs", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
    const rust = Object.values(files)[0] ?? "";
    const clamps = new Map<string, [number, number]>();
    for (const m of rust.matchAll(/(\w+): c\(self\.\w+, ([\d.]+), ([\d.]+),/g)) {
      const camel = m[1].replace(/_(\w)/g, (_: string, ch: string) => ch.toUpperCase());
      clamps.set(camel, [Number(m[2]), Number(m[3])]);
    }
    expect(clamps.size).toBe(Object.keys(LIMIT_RANGES).length);
    for (const [key, range] of Object.entries(LIMIT_RANGES)) {
      expect(clamps.get(key), key).toEqual([...range]);
    }
  });
});

describe("limits for flying plugins", () => {
  it("send every limit the core takes, and nothing else", () => {
    expect(Object.keys(limitsPayload(useAgentPrefs.getState())).sort()).toEqual(Object.keys(LIMIT_RANGES).sort());
  });
});
