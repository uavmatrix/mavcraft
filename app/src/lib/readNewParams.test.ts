import { beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.fn(async (..._a: unknown[]) => undefined as unknown);
vi.mock("@tauri-apps/api/core", () => ({ invoke: (...a: unknown[]) => invoke(...a), Channel: class {} }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));

import { readNewParams } from "./actions";
import { useApp, vehicleSwitches } from "./store";

const p = (name: string, value: number) => ({ name, value, ptype: 6, index: 0 });

beforeEach(() => {
  invoke.mockReset();
  useApp.setState({ params: { CHUTE_ENABLED: p("CHUTE_ENABLED", 1) } });
});

describe("reading the parameters a switch added", () => {
  it("adds them to the page without a full download", async () => {
    invoke.mockImplementation(async (cmd) => (cmd === "read_params" ? [p("CHUTE_TYPE", 10), p("CHUTE_ALT_MIN", 10)] : undefined));
    expect(await readNewParams(["CHUTE_TYPE", "CHUTE_ALT_MIN", "CHUTE_OPTIONS"], ["CHUTE_TYPE"])).toBe("ok");
    expect(Object.keys(useApp.getState().params).sort()).toEqual(["CHUTE_ALT_MIN", "CHUTE_ENABLED", "CHUTE_TYPE"]);
    expect(invoke.mock.calls.some((c) => c[0] === "refresh_params")).toBe(false);
  });

  it("says so when a needed one didn't come", async () => {
    invoke.mockImplementation(async () => []);
    expect(await readNewParams(["CHUTE_TYPE"])).toBe("missing");
  });

  it("drops them when another drone became active meanwhile", async () => {
    invoke.mockImplementation(async () => {
      vehicleSwitches.n++;
      return [p("CHUTE_TYPE", 10)];
    });
    expect(await readNewParams(["CHUTE_TYPE"])).toBe("stale");
    expect(useApp.getState().params.CHUTE_TYPE).toBeUndefined();
  });
});
