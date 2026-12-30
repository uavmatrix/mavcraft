import { beforeEach, expect, it, vi } from "vitest";
import "../i18n";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("./vehicleInvoke", () => ({ invoke }));

import { useApp } from "./store";
import { applyGroundStationOrSay } from "./groundStation";

const forward = () => useApp.getState().settings.mavForward;

beforeEach(() => {
  invoke.mockReset().mockResolvedValue(undefined);
  useApp.setState({ toasts: [] });
  useApp.getState().setSettings({ mavForward: true, mavForwardHost: "tablet.invalid:14445" });
});

it("keeps forwarding on while the core sends", async () => {
  await applyGroundStationOrSay();
  expect(invoke).toHaveBeenCalledWith("gcs_set_forward", { target: "tablet.invalid:14445" });
  expect(forward()).toBe(true);
  expect(useApp.getState().toasts).toEqual([]);
});

// Also at startup: it used to stay on in the drawer with nothing sent.
it("shows forwarding off, and why, when the target can't be used", async () => {
  invoke.mockImplementation(async (cmd: string) => {
    if (cmd === "gcs_set_forward") throw { code: "badAddress", detail: "tablet.invalid:14445" };
  });
  await applyGroundStationOrSay();
  expect(forward()).toBe(false);
  expect(useApp.getState().toasts.map((x) => x.text).join()).toContain("tablet.invalid:14445");
});
