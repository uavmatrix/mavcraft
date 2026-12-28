import { beforeEach, describe, expect, it } from "vitest";
import { activeRows, dropVehicleTexts, groupRows, levelOf, logItemFor, popsUp, syncAutopilot, textCameAt, useMessageLog, type LogItem } from "./messageLog";
import type { Telemetry } from "./core";
import { setShownVehicle } from "./shownVehicle";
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
  it("leaves a low battery out while it is shown as it is now", () => {
    const rows = groupRows([item("Battery critical, 9 percent", 90_000, { battery: true }), item("Battery critical, 8 percent", 90_000, { battery: true, sysid: 2 })], true, 60_000);
    expect(activeRows(rows, 100_000)).toHaveLength(2);
    expect(activeRows(rows, 100_000, new Set(), null, 1).map((r) => r.item.sysid)).toEqual([2]);
  });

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

  it("drops a lost link once its vehicle was heard again, or while it is shown live", () => {
    const rows = groupRows([item("Copter 1: link lost", 90_000, { sysid: 1, linkLoss: "now" }), item("Copter 2: link lost", 91_000, { sysid: 2, linkLoss: "now" }), item("Battery low", 92_000, { sysid: 1 })], true, 60_000);
    expect(activeRows(rows, 100_000, new Set(), 1).map((r) => r.item.text)).toEqual(["Battery low", "Copter 2: link lost"]);
    const over = rows.map((r) => ({ ...r, item: { ...r.item, ...(r.item.linkLoss ? { linkLoss: "over" as const } : {}) } }));
    expect(activeRows(over, 100_000).map((r) => r.item.text)).toEqual(["Battery low"]);
  });

  it("keeps a lost link for as long as its vehicle is lost", () => {
    const rows = groupRows([item("Copter 2: link lost", 91_000, { sysid: 2, linkLoss: "now" }), item("Copter 3: link lost", 92_000, { sysid: 3, linkLoss: "now" })], true, 60_000);
    expect(activeRows(rows, 900_000, new Set(), null, null, new Set([2])).map((r) => r.item.text)).toEqual(["Copter 2: link lost"]);
    const over = rows.map((r) => ({ ...r, item: { ...r.item, linkLoss: "over" as const } }));
    expect(activeRows(over, 900_000, new Set(), null, null, new Set([2]))).toEqual([]);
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

describe("the vehicle of an autopilot text", () => {
  const text = (t: string) => ({ severity: 6, text: t, t_ms: 50 });
  const sysids = () => useMessageLog.getState().autopilot.map((i) => i.sysid);
  beforeEach(() => {
    useApp.setState({ messages: [], t: null });
    setShownVehicle(() => null);
  });

  it("is the one switched to, before its first telemetry", () => {
    setShownVehicle(() => 2);
    useApp.setState({ messages: [text("Frame: QUAD/PLUS")] });
    expect(sysids()).toEqual([2]);
  });

  it("is the one switched to, even with a late frame of the previous one", () => {
    useApp.setState({ t: { sysid: 1 } as Telemetry });
    setShownVehicle(() => 2);
    useApp.setState({ messages: [text("Frame: QUAD/PLUS")] });
    useApp.setState({ t: { sysid: 2 } as Telemetry });
    expect(sysids()).toEqual([2]);
  });

  it("is filled in with the first telemetry when it wasn't known", () => {
    const own = { severity: 6, text: "Copter 5: Ready", t_ms: Date.now(), from: { sysid: 5, text: "Ready" } };
    useApp.setState({ messages: [text("Frame: QUAD/PLUS"), own] });
    expect(sysids()).toEqual([null, 5]);
    const id = useMessageLog.getState().autopilot[0].id;
    useApp.setState({ t: { sysid: 3 } as Telemetry });
    expect(sysids()).toEqual([3, 5]);
    expect(useMessageLog.getState().autopilot[0].id).toBe(id);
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

  it("dates texts loaded after they came by their age", () => {
    const old = { severity: 2, text: "Battery 1 is low", t_ms: 1_000, age_ms: 1_200_000 };
    const later = { severity: 6, text: "Mission: 3 WP", t_ms: 601_000, age_ms: 600_000 };
    syncAutopilot([old, later], 2, 5_000_000);
    expect(logItemFor(old)!.at).toBe(3_800_000);
    expect(logItemFor(later)!.at).toBe(4_400_000);
    // One that comes now is still now.
    const fresh = { severity: 4, text: "EKF variance", t_ms: 1_201_000 };
    syncAutopilot([old, later, fresh], 2, 5_001_000);
    expect(logItemFor(fresh)!.at).toBe(5_001_000);
    expect(logItemFor(old)!.at).toBe(3_800_000);
  });

  it("is news on the HUD only when it just came", () => {
    const old = { severity: 2, text: "Battery 1 is low", t_ms: 1_000, age_ms: 1_200_000 };
    expect(textCameAt(old, 5_000)).toBe(-1_195_000);
    const fresh = { severity: 4, text: "EKF variance", t_ms: 1_201_000 };
    expect(textCameAt(fresh, 5_000)).toBe(5_000);
    // Drawn again later: the same time.
    expect(textCameAt(fresh, 9_000)).toBe(5_000);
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

describe("another vehicle behind an id", () => {
  const own = { severity: 6, text: "Angle assist", t_ms: 1000 };
  const other = { severity: 4, text: "Plane 2: Low battery", t_ms: 2e12, from: { sysid: 2, text: "Low battery" } };
  const fromOne = { severity: 4, text: "Plane 1: Angle assist", t_ms: 2e12, from: { sysid: 1, text: "Angle assist" } };

  it("drops the active vehicle's texts and those tagged with its id", () => {
    expect(dropVehicleTexts([own, other, fromOne], 1, 1)).toEqual([other]);
  });

  it("drops only a fleet vehicle's texts when it is not the active one", () => {
    expect(dropVehicleTexts([own, other, fromOne], 2, 1)).toEqual([own, fromOne]);
  });

  it("keeps the same list when nothing goes", () => {
    const list = [other];
    expect(dropVehicleTexts(list, 1, 1)).toBe(list);
  });
});
