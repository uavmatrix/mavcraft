import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./speech", () => ({ beep: vi.fn(), say: vi.fn() }));
vi.mock("./windowBridge", () => ({ shareToast: vi.fn() }));

import { useMessageLog, useMessagePrefs } from "./messageLog";
import { TOAST_LINE_TTL, useApp } from "./store";
import { autopilotGroup, popAutopilot, run } from "./actions";
import { send } from "./payload";

const fleet = (sysid: number, text: string, severity = 3) => ({ severity, text: `David PI5: ${text}`, t_ms: 0, from: { sysid, text } });

beforeEach(() => {
  useMessagePrefs.getState().set({ silenced: [], muted: [], popupFrom: "info", autopilotPopupFrom: "info" });
  useMessageLog.setState({ app: [] });
  useApp.setState({ toasts: [], t: null });
});

describe("autopilotGroup", () => {
  it("folds one vehicle's texts by topic", () => {
    expect(autopilotGroup(fleet(5, "PreArm: Compass not calibrated"), 5)).toEqual({ key: "ap:5:prearm", title: "David PI5 · PreArm", line: "Compass not calibrated" });
    expect(autopilotGroup({ severity: 4, text: "Mode change to RTL failed: requires position", t_ms: 0 }, 1)).toEqual({ key: "ap:1:", title: "", line: "Mode change to RTL failed: requires position" });
  });
});

describe("grouped pop-ups", () => {
  it("show PreArm checks from one vehicle as lines of one card", () => {
    for (const x of ["Compass not calibrated", "Battery 1 unhealthy", "Fences enabled, but none selected", "Waiting for RC"]) popAutopilot(fleet(5, `PreArm: ${x}`));
    // Repeats refresh their line instead of adding one.
    popAutopilot(fleet(5, "PreArm: Compass not calibrated"));
    const { toasts } = useApp.getState();
    expect(toasts).toHaveLength(1);
    expect(toasts[0].title).toBe("David PI5 · PreArm");
    expect(toasts[0].lines?.map((l) => l.text)).toEqual(["Compass not calibrated", "Battery 1 unhealthy", "Fences enabled, but none selected", "Waiting for RC"]);
  });

  it("keep vehicles apart and drop lines that stopped repeating", () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_800_000_000_000);
    useMessagePrefs.getState().set({ critSec: 0 });
    popAutopilot(fleet(5, "PreArm: Compass not calibrated"));
    popAutopilot(fleet(6, "PreArm: Compass not calibrated"));
    expect(useApp.getState().toasts).toHaveLength(2);
    vi.setSystemTime(1_800_000_000_000 + TOAST_LINE_TTL + 1);
    popAutopilot(fleet(5, "PreArm: Waiting for RC"));
    expect(useApp.getState().toasts.find((x) => x.group === "ap:5:prearm")?.lines?.map((l) => l.text)).toEqual(["Waiting for RC"]);
    useMessagePrefs.getState().set({ critSec: 7 });
    vi.useRealTimers();
  });

  it("leave the accelerometer calibration's steps to its page", () => {
    const say = (text: string) => popAutopilot({ severity: 2, text, t_ms: 0 });
    for (const x of ["level", "on its LEFT side", "nose DOWN", "on its BACK"]) say(`Place vehicle ${x} and press any key.`);
    popAutopilot(fleet(5, "Place vehicle level and press any key.", 2));
    say("Calibration successful");
    expect(useApp.getState().toasts).toHaveLength(0);
    say("Calibration FAILED");
    expect(useApp.getState().toasts.map((x) => x.text)).toEqual(["Calibration FAILED"]);
  });

  it("silencing one line keeps the others", () => {
    popAutopilot(fleet(5, "PreArm: Compass not calibrated"));
    popAutopilot(fleet(5, "PreArm: Waiting for RC"));
    useApp.getState().dropToastLines((raw) => raw === "PreArm: Waiting for RC");
    expect(useApp.getState().toasts[0].lines?.map((l) => l.text)).toEqual(["Compass not calibrated"]);
    useApp.getState().dropToastLines(() => true);
    expect(useApp.getState().toasts).toHaveLength(0);
  });

  it("drop lines that stop repeating even when nothing else arrives", () => {
    vi.useFakeTimers();
    useMessagePrefs.getState().set({ critSec: 0 });
    popAutopilot(fleet(5, "PreArm: Compass not calibrated"));
    vi.advanceTimersByTime(20_000);
    popAutopilot(fleet(5, "PreArm: Waiting for RC"));
    vi.advanceTimersByTime(TOAST_LINE_TTL - 20_000 + 100);
    expect(useApp.getState().toasts[0].lines?.map((l) => l.text)).toEqual(["Waiting for RC"]);
    vi.advanceTimersByTime(TOAST_LINE_TTL);
    expect(useApp.getState().toasts).toHaveLength(0);
    useMessagePrefs.getState().set({ critSec: 7 });
    vi.useRealTimers();
  });

  it("bring a group to the front when it gains a text, not on a repeat", () => {
    popAutopilot(fleet(5, "PreArm: Compass not calibrated"));
    useApp.getState().toast("warn", "Something else");
    popAutopilot(fleet(5, "PreArm: Compass not calibrated"));
    expect(useApp.getState().toasts.at(-1)?.text).toBe("Something else");
    popAutopilot(fleet(5, "PreArm: Waiting for RC"));
    expect(useApp.getState().toasts.at(-1)?.group).toBe("ap:5:prearm");
  });

  it("silence the text that is left after a line is taken out", () => {
    popAutopilot(fleet(5, "PreArm: Compass not calibrated", 3));
    popAutopilot(fleet(5, "PreArm: Waiting for RC", 2));
    useApp.getState().dropToastLines((raw) => raw === "PreArm: Waiting for RC");
    const x = useApp.getState().toasts[0];
    expect([x.raw, x.severity]).toEqual(["PreArm: Compass not calibrated", 3]);
  });

  it("keeps a bounded stack", () => {
    for (let i = 0; i < 20; i++) useApp.getState().toast("warn", `Thing ${i}`);
    expect(useApp.getState().toasts.length).toBeLessThanOrEqual(8);
    expect(useApp.getState().toasts.at(-1)?.text).toBe("Thing 19");
  });
});

describe("a refused command", () => {
  const why = "Motor Test: Motor Emergency Stopped";
  const refused = () => run(Promise.reject({ code: "rejected", message: `rejected: ${why}`, detail: why }));
  const up = () => useApp.getState().toasts.map((x) => x.text);

  it("pops up once: the vehicle's own text gives way to the refusal that quotes it", async () => {
    popAutopilot({ severity: 2, text: why, t_ms: 0 });
    popAutopilot({ severity: 2, text: "PreArm: Waiting for RC", t_ms: 0 });
    await refused();
    expect(up()).toEqual(["PreArm", expect.stringContaining(why)]);
  });

  it("pops up once when the vehicle's text comes after the refusal", async () => {
    await refused();
    popAutopilot({ severity: 2, text: why, t_ms: 0 });
    popAutopilot({ severity: 2, text: "PreArm: Waiting for RC", t_ms: 0 });
    expect(up()).toEqual([expect.stringContaining(why), "PreArm"]);
  });

  it("leaves the same words from another vehicle", async () => {
    useApp.setState({ t: { sysid: 1 } as never });
    popAutopilot(fleet(2, why, 2));
    await refused();
    popAutopilot(fleet(3, why, 2));
    expect(up()).toHaveLength(3);
  });

  it("pops up once for a camera command too, which doesn't go through run()", async () => {
    popAutopilot({ severity: 2, text: why, t_ms: 0 });
    await send(() => Promise.reject({ code: "rejected", message: `rejected: ${why}`, detail: why }));
    expect(up()).toEqual([expect.stringContaining(why)]);
  });

  it("leaves the vehicle's text when it shares a card, or when the refusal has no pop-up", async () => {
    popAutopilot({ severity: 2, text: "Motor Test: RC not calibrated", t_ms: 0 });
    popAutopilot({ severity: 2, text: why, t_ms: 0 });
    await refused();
    expect(up()).toHaveLength(2);
    useApp.setState({ toasts: [] });
    popAutopilot({ severity: 2, text: why, t_ms: 0 });
    useMessagePrefs.getState().set({ popupFrom: "off" as never });
    await refused();
    expect(up()).toEqual(["Motor Test"]);
  });
});
