import { beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.fn(async (..._args: unknown[]) => undefined as unknown);
vi.mock("@tauri-apps/api/core", () => ({ invoke: (...a: unknown[]) => invoke(...a), Channel: class {} }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));

import type { Telemetry } from "./core";
import { cancelCalibration, cancelQuestion, confirmsPosition, goParams, goView, runningCal } from "./calCancel";
import { accelLost, accelOnPos, ACCEL_FAILED, ACCEL_LOST_MS, ACCEL_RESENDS, ACCEL_SUCCESS, MOT_IDLE, useCal } from "./calibration";
import { PX4_CAL_IDLE, usePx4Cal } from "./px4";
import { onRebootSent } from "./rebootWatch";
import { answer, useConfirm } from "./safety";
import { useApp } from "./store";
import { openTools } from "./tools";

const sent = () => invoke.mock.calls.map((c) => c[0]).filter((c) => typeof c === "string" && /cal|reboot/.test(c));
const tick = () => new Promise((r) => setTimeout(r, 0));

function vehicle(firmware: "ardupilot" | "px4") {
  useApp.setState({ view: "setup", t: { sysid: 1, armed: false, firmware } as Telemetry, toasts: [] } as never);
}

beforeEach(() => {
  invoke.mockReset();
  invoke.mockImplementation(async () => undefined);
  useConfirm.setState({ pending: null });
  useCal.setState({ accel: { status: "idle", pos: 0, confirmed: 0 }, mag: { running: false, progress: {}, reports: {}, autosave: true }, mot: MOT_IDLE });
  usePx4Cal.setState({ cal: PX4_CAL_IDLE });
});

describe("runningCal", () => {
  it("finds the ArduPilot accelerometer and compass calibrations", () => {
    expect(runningCal("ardupilot", "running", false, PX4_CAL_IDLE)).toEqual({ kind: "apAccel" });
    expect(runningCal("ardupilot", "starting", false, PX4_CAL_IDLE)).toEqual({ kind: "apAccel" });
    expect(runningCal("ardupilot", "idle", true, PX4_CAL_IDLE)).toEqual({ kind: "apMag" });
    expect(runningCal("ardupilot", "cancelled", false, PX4_CAL_IDLE)).toBeNull();
    expect(runningCal("ardupilot", "done", false, PX4_CAL_IDLE)).toBeNull();
  });
  it("uses the PX4 state on PX4", () => {
    expect(runningCal("px4", "running", false, PX4_CAL_IDLE)).toBeNull();
    expect(runningCal("px4", "idle", false, { ...PX4_CAL_IDLE, status: "running", sensor: "gyro" })).toEqual({ kind: "px4", sensor: "gyro" });
  });
});

describe("cancelQuestion", () => {
  it("always asks before the reboot an ArduPilot accelerometer stop needs", () => {
    expect(cancelQuestion({ kind: "apAccel" }, false)?.key).toBe("calStopReboot");
    expect(cancelQuestion({ kind: "apAccel" }, true)?.key).toBe("calLeaveReboot");
  });
  it("stops the others at once on Cancel, and asks when leaving", () => {
    expect(cancelQuestion({ kind: "apMag" }, false)).toBeNull();
    expect(cancelQuestion({ kind: "px4", sensor: "accel" }, false)).toBeNull();
    expect(cancelQuestion({ kind: "apMag" }, true)?.key).toBe("calLeave");
  });
});

describe("accelOnPos", () => {
  const run = { status: "running" as const, pos: 2, confirmed: 2 };
  it("follows the vehicle's position requests", () => {
    expect(accelOnPos(run, 3).pos).toBe(3);
    expect(accelOnPos(run, ACCEL_SUCCESS).status).toBe("done");
    expect(accelOnPos(run, ACCEL_FAILED).status).toBe("failed");
    expect(accelOnPos({ status: "starting", pos: 0, confirmed: 0 }, 1)).toEqual({ status: "running", pos: 1, confirmed: 0 });
  });
  it("ignores the requests a stopped calibration still sends until the reboot", () => {
    const c = { status: "cancelled" as const, pos: 0, confirmed: 0 };
    expect(accelOnPos(c, 3)).toBe(c);
    const s = { ...run, status: "cancelling" as const };
    expect(accelOnPos(s, 3)).toBe(s);
  });
});

describe("accelLost", () => {
  const sampling = { status: "running" as const, pos: 2, confirmed: 2, confirmedAt: 10_000, resent: 0 };
  it("waits while the vehicle's last request crossed the confirmation", () => {
    expect(accelLost(sampling, 2, 10_000 + ACCEL_LOST_MS - 1)).toBe("wait");
  });
  it("sends a lost confirmation again when the vehicle keeps asking for the same position", () => {
    expect(accelLost(sampling, 2, 10_000 + ACCEL_LOST_MS)).toBe("resend");
  });
  it("gives the button back after a few resends", () => {
    expect(accelLost({ ...sampling, resent: ACCEL_RESENDS }, 2, 10_000 + ACCEL_LOST_MS)).toBe("ask");
  });
  it("leaves a new position, an unconfirmed one and other states alone", () => {
    expect(accelLost(sampling, 3, 99_999)).toBe("wait");
    expect(accelLost({ ...sampling, confirmed: 1 }, 2, 99_999)).toBe("wait");
    expect(accelLost({ status: "running", pos: 2, confirmed: 2 }, 2, 99_999)).toBe("wait");
    expect(accelLost({ ...sampling, status: "cancelling" }, 2, 99_999)).toBe("wait");
  });
});

describe("cancelCalibration", () => {
  it("reboots an ArduPilot accelerometer calibration only after the operator agrees", async () => {
    vehicle("ardupilot");
    useCal.getState().set({ accel: { status: "running", pos: 3, confirmed: 2 } });
    const p = cancelCalibration();
    await tick();
    expect(useConfirm.getState().pending?.key).toBe("calStopReboot");
    expect(sent()).toEqual([]);
    answer(true);
    expect(await p).toBe(true);
    expect(sent()).toEqual(["accel_cal_cancel"]);
    expect(useCal.getState().accel.status).toBe("cancelled");
  });

  it("tells what waits for a reboot that the vehicle restarts", async () => {
    vehicle("ardupilot");
    const seen = vi.fn();
    onRebootSent(seen);
    useCal.getState().set({ accel: { status: "running", pos: 3, confirmed: 2 } });
    const p = cancelCalibration();
    await tick();
    answer(true);
    await p;
    expect(seen).toHaveBeenCalledTimes(1);
  });

  it("keeps calibrating when the operator says so", async () => {
    vehicle("ardupilot");
    useCal.getState().set({ accel: { status: "running", pos: 3, confirmed: 2 } });
    const p = cancelCalibration();
    await tick();
    answer(false);
    expect(await p).toBe(false);
    expect(sent()).toEqual([]);
    expect(useCal.getState().accel).toEqual({ status: "running", pos: 3, confirmed: 2 });
  });

  it("goes back to running when the vehicle refuses the reboot", async () => {
    vehicle("ardupilot");
    invoke.mockImplementation(async (cmd) => {
      if (cmd === "accel_cal_cancel") throw { kind: "armed", message: "armed" };
      return undefined;
    });
    useCal.getState().set({ accel: { status: "running", pos: 4, confirmed: 3 } });
    const p = cancelCalibration();
    await tick();
    answer(true);
    expect(await p).toBe(false);
    expect(useCal.getState().accel.status).toBe("running");
  });

  it("cancels an ArduPilot compass calibration straight away", async () => {
    vehicle("ardupilot");
    useCal.getState().set({ mag: { running: true, progress: {}, reports: {}, autosave: true } });
    expect(await cancelCalibration()).toBe(true);
    expect(useConfirm.getState().pending).toBeNull();
    expect(sent()).toEqual(["mag_cal_cancel"]);
    expect(useCal.getState().mag.running).toBe(false);
  });

  it("stays on a compass calibration that the vehicle didn't say it stopped", async () => {
    vehicle("ardupilot");
    invoke.mockImplementation(async (cmd: unknown) => {
      if (cmd === "mag_cal_cancel") throw { code: "timeout", detail: "command" };
      return undefined;
    });
    useCal.getState().set({ mag: { running: true, progress: {}, reports: {}, autosave: true } });
    expect(await cancelCalibration()).toBe(false);
    expect(useCal.getState().mag.running).toBe(true);
    // Leaving Setup goes on.
    const p = cancelCalibration(true);
    await tick();
    answer(true);
    expect(await p).toBe(true);
    expect(useCal.getState().mag.running).toBe(false);
  });

  it("cancels any PX4 calibration on the vehicle", async () => {
    vehicle("px4");
    usePx4Cal.getState().set({ ...PX4_CAL_IDLE, status: "running", sensor: "gyro" });
    expect(await cancelCalibration()).toBe(true);
    expect(sent()).toEqual(["px4_cal_cancel"]);
    expect(usePx4Cal.getState().cal.status).toBe("cancelled");
  });

  it("lets go of a PX4 calibration the vehicle refuses to stop", async () => {
    vehicle("px4");
    invoke.mockImplementation(async (cmd: unknown) => {
      if (cmd === "px4_cal_cancel") throw { code: "rejected", message: "temporarily rejected" };
      return undefined;
    });
    usePx4Cal.getState().set({ ...PX4_CAL_IDLE, status: "running", sensor: "baro" });
    expect(await cancelCalibration()).toBe(true);
    const cal = usePx4Cal.getState().cal;
    expect(cal.status).toBe("failed");
    expect(cal.note).toMatch(/power-cycle/);
  });
});

describe("goView", () => {
  it("leaves Setup freely when nothing runs", async () => {
    vehicle("ardupilot");
    expect(await goView("fly")).toBe(true);
    expect(useApp.getState().view).toBe("fly");
  });

  it("asks before leaving Setup mid-calibration, and stays when told", async () => {
    vehicle("ardupilot");
    useCal.getState().set({ mag: { running: true, progress: {}, reports: {}, autosave: true } });
    const p = goView("fly");
    await tick();
    expect(useConfirm.getState().pending?.key).toBe("calLeave");
    answer(false);
    expect(await p).toBe(false);
    expect(useApp.getState().view).toBe("setup");
    expect(useCal.getState().mag.running).toBe(true);
  });

  it("stops the calibration on the vehicle, then leaves", async () => {
    vehicle("px4");
    usePx4Cal.getState().set({ ...PX4_CAL_IDLE, status: "running", sensor: "mag" });
    const p = goView("plan");
    await tick();
    answer(true);
    expect(await p).toBe(true);
    expect(sent()).toEqual(["px4_cal_cancel"]);
    expect(useApp.getState().view).toBe("plan");
  });
});

describe("other ways out of Setup mid-calibration", () => {
  beforeEach(() => {
    vehicle("ardupilot");
    useCal.getState().set({ mag: { running: true, progress: {}, reports: {}, autosave: true } });
    useApp.setState({ paramFilter: "" } as never);
  });
  const ways: [string, string, () => Promise<unknown>][] = [
    ["a parameter (Ctrl+K, a failed check)", "params", () => goParams("WPNAV_SPEED")],
    ["a Tools page", "tools", () => openTools("inspector")],
  ];
  for (const [name, view, go] of ways)
    it(`${name} asks first`, async () => {
      const no = go();
      await tick();
      expect(useConfirm.getState().pending?.key).toBe("calLeave");
      answer(false);
      expect(await no).toBe(false);
      expect(useApp.getState().view).toBe("setup");
      expect(useApp.getState().paramFilter).toBe("");
      expect(useCal.getState().mag.running).toBe(true);

      const yes = go();
      await tick();
      answer(true);
      expect(await yes).toBe(true);
      expect(useApp.getState().view).toBe(view);
      expect(useCal.getState().mag.running).toBe(false);
    });
});

describe("compass-motor calibration", () => {
  const calls = () => invoke.mock.calls.map((c) => c[0]);

  it("is found while it runs, and only on ArduPilot", () => {
    expect(runningCal("ardupilot", "idle", false, PX4_CAL_IDLE, true)).toEqual({ kind: "apCompassMot" });
    expect(runningCal("px4", "idle", false, PX4_CAL_IDLE, true)).toBeNull();
    expect(runningCal("ardupilot", "idle", false, PX4_CAL_IDLE, false)).toBeNull();
  });

  it("Cancel stops it on the vehicle straight away", async () => {
    vehicle("ardupilot");
    useCal.setState({ mot: { ...MOT_IDLE, running: true } });
    expect(await cancelCalibration()).toBe(true);
    expect(calls()).toContain("compassmot_stop");
    expect(useCal.getState().mot.running).toBe(false);
  });

  it("leaving Setup asks first", async () => {
    vehicle("ardupilot");
    useCal.setState({ mot: { ...MOT_IDLE, running: true } });
    const p = goView("fly");
    await tick();
    expect(useConfirm.getState().pending?.key).toBe("calLeave");
    answer(false);
    expect(await p).toBe(false);
    expect(calls()).not.toContain("compassmot_stop");
  });
});

describe("goView to Setup", () => {
  it("leaves the wizard closed so the sidebar opens the Setup home", async () => {
    const { useWizardUi } = await import("./setupWizard");
    useApp.setState({ view: "fly" } as never);
    useWizardUi.setState({ on: true, review: false });
    await goView("setup");
    expect(useWizardUi.getState().on).toBe(false);
    expect(useApp.getState().view).toBe("setup");
  });
});

describe("Enter and Space during the accelerometer calibration", () => {
  const press = (over: Partial<Record<"key" | "repeat" | "defaultPrevented" | "target", unknown>> = {}) =>
    confirmsPosition({ key: "Enter", repeat: false, defaultPrevented: false, target: null, ...over } as never);
  const inside = { closest: () => ({}) };
  beforeEach(() => {
    useApp.setState({ paletteOpen: false, shortcutsOpen: false, drawer: null, appDrawer: null } as never);
    useConfirm.setState({ pending: null });
  });

  it("confirm the position", () => {
    expect(press()).toBe(true);
    expect(press({ key: " ", target: { closest: () => null } })).toBe(true);
    expect(press({ key: "a" })).toBe(false);
  });
  it("press the focused button (Cancel) instead of confirming", () => {
    expect(press({ target: inside })).toBe(false);
  });
  it("answer the question that is open, not the calibration", () => {
    useConfirm.setState({ pending: { key: "x" } as never });
    expect(press()).toBe(false);
  });
  it("stay with the shortcuts list while it is open", () => {
    useApp.setState({ shortcutsOpen: true } as never);
    expect(press()).toBe(false);
  });
  it("do nothing while held down", () => {
    expect(press({ repeat: true })).toBe(false);
  });
});
