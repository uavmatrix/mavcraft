import { beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.fn(async (..._a: unknown[]) => undefined as unknown);
vi.mock("@tauri-apps/api/core", () => ({ invoke: (...a: unknown[]) => invoke(...a), Channel: class {} }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));

import { monitorUnread, readMonitorParams } from "./batteryParams";
import { useApp } from "./store";

const p = (name: string, value: number) => ({ name, value, ptype: 9, index: 0 });
const calls = (cmd: string) => invoke.mock.calls.filter((c) => c[0] === cmd).length;

beforeEach(() => invoke.mockReset());

describe("what switching on a battery monitor adds", () => {
  it("is missing only while the monitor is on", () => {
    expect(monitorUnread({ BATT_MONITOR: p("BATT_MONITOR", 0) }, "BATT")).toBe(false);
    expect(monitorUnread({ BATT_MONITOR: p("BATT_MONITOR", 4) }, "BATT")).toBe(true);
    expect(monitorUnread({ BATT_MONITOR: p("BATT_MONITOR", 4), BATT_LOW_VOLT: p("BATT_LOW_VOLT", 10.5) }, "BATT")).toBe(false);
    expect(monitorUnread({ BATT_MONITOR: p("BATT_MONITOR", 4), BATT_LOW_VOLT: p("BATT_LOW_VOLT", 10.5), BATT2_MONITOR: p("BATT2_MONITOR", 4) }, "BATT2")).toBe(true);
  });

  it("is read by name, without downloading everything", async () => {
    useApp.setState({ paramsOf: 1, params: { BATT2_MONITOR: p("BATT2_MONITOR", 4) } });
    invoke.mockImplementation(async (cmd) => (cmd === "read_params" ? [p("BATT2_LOW_VOLT", 10.5), p("BATT2_FS_LOW_ACT", 0)] : undefined));
    await readMonitorParams("BATT2");
    expect(monitorUnread(useApp.getState().params, "BATT2")).toBe(false);
    expect(useApp.getState().params.BATT2_FS_LOW_ACT?.value).toBe(0);
    expect(calls("refresh_params")).toBe(0);
  });

  it("is downloaded once, not over and over, from firmware that hasn't got it", async () => {
    useApp.setState({ paramsOf: 2, params: { BATT_MONITOR: p("BATT_MONITOR", 4) } });
    invoke.mockImplementation(async (cmd) => (cmd === "read_params" ? [] : undefined));
    await readMonitorParams("BATT");
    await readMonitorParams("BATT");
    expect(calls("refresh_params")).toBe(1);
  });
});
