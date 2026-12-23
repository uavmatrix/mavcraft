import { beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.fn(async (..._args: unknown[]) => undefined as unknown);
let handler: ((e: { payload: unknown }) => void) | null = null;
vi.mock("@tauri-apps/api/core", () => ({ invoke: (...a: unknown[]) => invoke(...a), Channel: class {} }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (_name: string, cb: (e: { payload: unknown }) => void) => {
    handler = cb;
    return () => {};
  }),
}));

import { useApp } from "./store";
import type { Telemetry } from "./core";
import { ACCEL_LOST_MS, ACCEL_RESENDS, MOT_IDLE, startCalBridge, useCal } from "./calibration";

const asks = (pos: number) => handler!({ payload: { type: "accelCalPos", pos } });
const resends = () => invoke.mock.calls.filter((c) => c[0] === "accel_cal_next");

describe("a lost accelerometer confirmation", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
    invoke.mockClear();
    startCalBridge();
    // The operator confirmed position 2 now; the message never arrived.
    useCal.setState({ accel: { status: "running", pos: 2, confirmed: 2, confirmedAt: 100_000, resent: 0 }, mag: { running: false, progress: {}, reports: {}, autosave: true }, mot: MOT_IDLE });
  });

  it("is sent again while the vehicle keeps asking, then the button comes back", () => {
    expect(handler).not.toBeNull();
    // The vehicle asks once a second; nothing is resent within ACCEL_LOST_MS of a send.
    const sendsAt: number[] = [];
    for (let t = 1000; t <= 20_000; t += 1000) {
      vi.setSystemTime(100_000 + t);
      const before = resends().length;
      asks(2);
      if (resends().length > before) sendsAt.push(t);
      if (useCal.getState().accel.confirmed === 0) break;
    }
    expect(sendsAt).toEqual([ACCEL_LOST_MS, 2 * ACCEL_LOST_MS, 3 * ACCEL_LOST_MS]);
    expect(resends()).toHaveLength(ACCEL_RESENDS);
    expect(resends().every((c) => (c[1] as { pos: number }).pos === 2)).toBe(true);
    // Given up: Next is offered again for the same position.
    expect(useCal.getState().accel).toEqual({ status: "running", pos: 2, confirmed: 0 });
  });

  it("ends when the vehicle restarts: it won't ask again", () => {
    const restarted = (sysid: number) => handler!({ payload: { type: "vehicleRestarted", sysid } });
    useApp.setState({ t: { sysid: 1 } as Telemetry });
    restarted(2);
    expect(useCal.getState().accel.status).toBe("running");
    restarted(1);
    expect(useCal.getState().accel).toEqual({ status: "idle", pos: 0, confirmed: 0 });
    // A compass or motor calibration cut off half way leaves nothing that looks like a result.
    const report = { compass_id: 0, status: 4, autosaved: true } as never;
    useCal.setState({ mag: { running: true, progress: { 0: {} as never }, reports: {}, autosave: true }, mot: { ...MOT_IDLE, running: true, peak: 12 } });
    restarted(1);
    expect(useCal.getState().mag).toEqual({ running: false, progress: {}, reports: {}, autosave: true });
    expect(useCal.getState().mot).toEqual(MOT_IDLE);
    // A finished one stays: it asks for the restart itself.
    useCal.setState({ mag: { running: false, progress: { 0: {} as never }, reports: { 0: report }, autosave: true } });
    restarted(1);
    expect(useCal.getState().mag.reports).toEqual({ 0: report });
    // Stopped by the operator, which is a restart: the page keeps saying so.
    useCal.setState({ accel: { status: "cancelled", pos: 0, confirmed: 0 } });
    restarted(1);
    expect(useCal.getState().accel.status).toBe("cancelled");
  });

  it("isn't sent again once the vehicle moves on", () => {
    vi.setSystemTime(100_000 + 5000);
    asks(3);
    expect(resends()).toHaveLength(0);
    expect(useCal.getState().accel.pos).toBe(3);
  });
});
