import { beforeEach, expect, it, vi } from "vitest";
import "../i18n";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("./vehicleInvoke", () => ({ invoke }));

import { useApp } from "./store";
import { applyGroundStationOrSay, stopsHeartbeat } from "./groundStation";

const forward = () => useApp.getState().settings.mavForward;

beforeEach(() => {
  invoke.mockReset().mockResolvedValue(undefined);
  useApp.setState({ toasts: [] });
  useApp.getState().setSettings({ mavForward: true, mavForwardHost: "tablet.invalid:14445" });
});

it("keeps forwarding on while the core sends", async () => {
  invoke.mockImplementation(async (cmd: string) => (cmd === "gcs_stop_forward" ? 7 : undefined));
  await applyGroundStationOrSay();
  expect(invoke).toHaveBeenCalledWith("gcs_set_forward", { target: "tablet.invalid:14445", asked: 7 });
  expect(forward()).toBe(true);
  expect(useApp.getState().toasts).toEqual([]);
});

it("only stops the core's forwarding when it is off", async () => {
  useApp.getState().setSettings({ mavForward: false });
  await applyGroundStationOrSay();
  const sent = invoke.mock.calls.map(([cmd]) => cmd);
  expect(sent).toContain("gcs_stop_forward");
  expect(sent).not.toContain("gcs_set_forward");
});

// Also at startup: it used to stay on in the drawer with nothing sent.
it("keeps forwarding to an address typed while the last one was still looked up", async () => {
  let fail: (e: unknown) => void = () => {};
  invoke.mockImplementation((_: string, a?: { target?: string }) =>
    a?.target?.includes("invalid") ? new Promise((_, no) => (fail = no)) : Promise.resolve(),
  );
  const slow = applyGroundStationOrSay();
  await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(4));
  useApp.getState().setSettings({ mavForwardHost: "10.0.0.9:14445" });
  await applyGroundStationOrSay();
  fail({ code: "badAddress", detail: "tablet.invalid:14445" });
  await slow;
  expect(forward()).toBe(true);
  expect(useApp.getState().toasts).toEqual([]);
});

it("shows forwarding off, and why, when the target can't be used", async () => {
  invoke.mockImplementation(async (cmd: string) => {
    if (cmd === "gcs_set_forward") throw { code: "badAddress", detail: "tablet.invalid:14445" };
  });
  await applyGroundStationOrSay();
  expect(forward()).toBe(false);
  expect(useApp.getState().toasts.map((x) => x.text).join()).toContain("tablet.invalid:14445");
});

it("knows which changes take our heartbeat away from the vehicles", () => {
  const now = { gcsSysid: 255, gcsHeartbeat: true, viewOnly: false };
  expect(stopsHeartbeat(now, { ...now, viewOnly: true })).toBe(true);
  expect(stopsHeartbeat(now, { ...now, gcsHeartbeat: false })).toBe(true);
  expect(stopsHeartbeat(now, { ...now, gcsSysid: 254 })).toBe(true);
  expect(stopsHeartbeat(now, now)).toBe(false);
  // PX4 follows the view-only heartbeat as well.
  expect(stopsHeartbeat({ ...now, viewOnly: true }, { ...now, viewOnly: true, gcsHeartbeat: false })).toBe(true);
  // Turning them back brings it back.
  expect(stopsHeartbeat({ ...now, viewOnly: true }, now)).toBe(false);
  expect(stopsHeartbeat({ ...now, gcsHeartbeat: false }, now)).toBe(false);
  // No heartbeat went out, or it goes on with the same ID.
  expect(stopsHeartbeat({ ...now, gcsHeartbeat: false }, { ...now, gcsHeartbeat: false, viewOnly: true })).toBe(false);
  expect(stopsHeartbeat({ ...now, gcsSysid: 253 }, { ...now, gcsSysid: 253, viewOnly: true })).toBe(false);
});
