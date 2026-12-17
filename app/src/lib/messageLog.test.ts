import { beforeEach, describe, expect, it } from "vitest";
import { activeRows, groupRows, levelOf, logItemFor, popsUp, syncAutopilot, useMessageLog, type LogItem } from "./messageLog";
import { useApp } from "./store";

let n = 0;
const item = (text: string, at: number, o: Partial<LogItem> = {}): LogItem => ({ id: ++n, severity: 4, text, at, source: "autopilot", sysid: 1, ...o });

describe("groupRows", () => {
  it("folds repeats that are not consecutive, newest first, with the average interval", () => {
    const rows = groupRows([item("Yaw imbalance", 0), item("GPS lost", 5_000), item("Yaw imbalance", 10_000), item("Yaw imbalance", 20_000)], true, 60_000);
    expect(rows.map((r) => [r.item.text, r.count, r.every])).toEqual([
      ["Yaw imbalance", 3, 10],
      ["GPS lost", 1, null],
    ]);
  });

  it("starts a new row after the window, and keeps vehicles and sources apart", () => {
    const rows = groupRows(
      [item("A", 0), item("A", 200_000), item("A", 201_000, { sysid: 2 }), item("A", 202_000, { source: "app" })],
      true,
      60_000,
    );
    expect(rows.map((r) => r.count)).toEqual([1, 1, 1, 1]);
  });

  it("lists every item when grouping is off", () => {
    expect(groupRows([item("A", 0), item("A", 1)], false, 60_000)).toHaveLength(2);
  });
});

describe("activeRows", () => {
  it("keeps recent warnings and repeats that have not stopped", () => {
    const rows = groupRows([item("old", 0), item("info", 99_000, { severity: 6 }), item("rep", 10_000), item("rep", 50_000), item("rep", 90_000), item("new", 95_000)], true, 60_000);
    expect(activeRows(rows, 100_000).map((r) => r.item.text)).toEqual(["new", "rep"]);
    // The repeat (every 40 s) is dropped once it misses two beats.
    expect(activeRows(rows, 175_000).map((r) => r.item.text)).toEqual([]);
  });

  it("drops a PreArm refusal once its vehicle is armed", () => {
    const rows = groupRows([item("PreArm: GPS 1: Bad fix", 90_000, { sysid: 1 }), item("PreArm: Compass not calibrated", 91_000, { sysid: 2 }), item("Battery low", 92_000, { sysid: 1 })], true, 60_000);
    expect(activeRows(rows, 100_000, new Set([1])).map((r) => r.item.text)).toEqual(["Battery low", "PreArm: Compass not calibrated"]);
    expect(activeRows(rows, 100_000).map((r) => r.item.text)).toHaveLength(3);
  });

  it("drops the alarms of the vehicle another kind replaced on the same id", () => {
    const rows = groupRows([item("Leak Detected", 90_000, { sysid: 1, severity: 2 }), item("Battery low", 91_000, { sysid: 2 }), item("PreArm: Throttle below failsafe", 96_000, { sysid: 1 })], true, 60_000);
    // A copter took over SYSID 1 at 95 s: the sub's leak is over, the copter's own text stays.
    expect(activeRows(rows, 100_000, new Set(), { 1: 95_000 }).map((r) => r.item.text)).toEqual(["PreArm: Throttle below failsafe", "Battery low"]);
  });
});

describe("levels", () => {
  it("maps MAVLink severities and pop-up thresholds", () => {
    expect([0, 3, 4, 5, 7].map(levelOf)).toEqual(["critical", "critical", "warning", "info", "info"]);
    expect(popsUp(3, "critical")).toBe(true);
    expect(popsUp(4, "critical")).toBe(false);
    expect(popsUp(4, "warning")).toBe(true);
    expect(popsUp(6, "info")).toBe(true);
    expect(popsUp(0, "off")).toBe(false);
  });
});

describe("autopilot texts", () => {
  it("turns link time into the wall clock, keeping a backlog's spacing", () => {
    const a = { severity: 4, text: "first", t_ms: 1_000 };
    const b = { severity: 3, text: "second", t_ms: 4_000 };
    syncAutopilot([a, b], 7, 1_000_000);
    expect(logItemFor(a)!.at).toBe(997_000);
    expect(logItemFor(b)).toMatchObject({ at: 1_000_000, sysid: 7, source: "autopilot" });
  });

  it("uses a fleet vehicle's own id and words", () => {
    const m = { severity: 4, text: "Copter 2: Yaw imbalance", t_ms: Date.now(), from: { sysid: 2, text: "Yaw imbalance" } };
    syncAutopilot([m], 1);
    expect(logItemFor(m)).toMatchObject({ sysid: 2, text: "Yaw imbalance" });
  });
});

describe("pop-ups", () => {
  beforeEach(() => useApp.setState({ toasts: [] }));

  it("logs a warning or error and links its pop-up to the row", () => {
    useApp.getState().toast("error", "The vehicle refused: Mode change to RTL failed: requires position", { source: "command" });
    const t = useApp.getState().toasts[0];
    const logged = useMessageLog.getState().app.find((x) => x.id === t.item);
    expect(logged).toMatchObject({ source: "command", severity: 3 });
  });

  it("counts the same text instead of stacking it", () => {
    const s = useApp.getState();
    s.toast("warn", "Link lost");
    s.toast("warn", "Link lost");
    expect(useApp.getState().toasts).toHaveLength(1);
    expect(useApp.getState().toasts[0].count).toBe(2);
  });

  it("does not log confirmations", () => {
    const before = useMessageLog.getState().app.length;
    useApp.getState().toast("ok", "Saved");
    expect(useMessageLog.getState().app.length).toBe(before);
    expect(useApp.getState().toasts[0].item).toBeUndefined();
  });
});
