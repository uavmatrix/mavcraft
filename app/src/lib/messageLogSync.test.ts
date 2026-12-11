import { describe, expect, it, vi } from "vitest";

vi.mock("./core", () => ({ core: {}, inTauri: false }));

import { findFocusItem, messagesPoppedOut } from "./messageLogSync";
import { rowKey, type LogItem } from "./messageLog";

const item = (id: number, text: string, o: Partial<LogItem> = {}): LogItem => ({ id, severity: 4, text, at: id, source: "app", sysid: null, ...o });

describe("Messages panel in its own window", () => {
  it("knows when the panel is popped out", () => {
    expect(messagesPoppedOut(["tools:applog", "messages"])).toBe(true);
    expect(messagesPoppedOut(["params"])).toBe(false);
  });

  it("finds the row a pop-up in the main window asked for, newest first", () => {
    const asked = item(99, "Link lost", { sysid: 1 });
    const items = [item(1, "Link lost", { sysid: 1 }), item(2, "Other"), item(3, "Link lost", { sysid: 1 })];
    expect(findFocusItem(items, { key: rowKey(asked), text: asked.text })?.id).toBe(3);
  });

  it("falls back to the text when the vehicle or source differs", () => {
    const items = [item(1, "PreArm: Compass not calibrated", { source: "autopilot", sysid: 2 })];
    expect(findFocusItem(items, { key: "app||4|PreArm: Compass not calibrated", text: "PreArm: Compass not calibrated" })?.id).toBe(1);
    expect(findFocusItem(items, { key: "x", text: "nope" })).toBeUndefined();
  });
});
