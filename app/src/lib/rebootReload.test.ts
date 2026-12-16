import { describe, expect, it } from "vitest";
import type { LinkHealth } from "./core";
import { rebootAndReload } from "./rebootReload";

/** A fake vehicle whose link health follows a script, one entry per sleep. */
function vehicle(script: (LinkHealth | undefined)[], refreshFails = 0) {
  let step = 0;
  const calls: string[] = [];
  let fails = refreshFails;
  return {
    calls,
    deps: {
      reboot: async () => void calls.push("reboot"),
      health: () => script[Math.min(step, script.length - 1)],
      refresh: async () => {
        calls.push(`refresh@${step}`);
        if (fails-- > 0) throw new Error("busy");
      },
      sleep: async () => void step++,
    },
  };
}

describe("rebootAndReload", () => {
  it("reads the parameters once the vehicle went away and came back", async () => {
    const v = vehicle(["ok", "ok", "lost", "lost", undefined, "ok"]);
    expect(await rebootAndReload(v.deps)).toBe(true);
    expect(v.calls).toEqual(["reboot", "refresh@6"]);
  });

  it("retries the download while the vehicle is still starting", async () => {
    const v = vehicle(["ok", "stale", "ok"], 2);
    expect(await rebootAndReload(v.deps)).toBe(true);
    expect(v.calls).toEqual(["reboot", "refresh@3", "refresh@4", "refresh@5"]);
  });

  it("goes on after a while when the link never looked down", async () => {
    const v = vehicle(["ok"]);
    expect(await rebootAndReload(v.deps)).toBe(true);
    expect(v.calls).toEqual(["reboot", "refresh@31"]);
  });

  it("gives up when the vehicle doesn't come back", async () => {
    const v = vehicle(["ok", "lost"]);
    expect(await rebootAndReload(v.deps)).toBe(false);
    expect(v.calls).toEqual(["reboot"]);
  });
});
