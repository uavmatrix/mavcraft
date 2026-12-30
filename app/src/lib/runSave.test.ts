import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => undefined), convertFileSrc: () => "", Channel: class {} }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));

import { runPlanSave, runSave } from "./actions";
import { useApp } from "./store";

const kinds = () => useApp.getState().toasts.map((x) => x.kind);

describe("saving through a dialog", () => {
  beforeEach(() => useApp.setState({ toasts: [] }));

  it("says it was saved when a file was picked", async () => {
    expect(await runSave(Promise.resolve(true), "plan.saved")).toBe(true);
    expect(kinds()).toEqual(["ok"]);
  });

  it("says nothing when the dialog was cancelled", async () => {
    expect(await runSave(Promise.resolve(false), "plan.saved")).toBe(false);
    expect(kinds()).toEqual([]);
  });

  it("says why it failed", async () => {
    expect(await runSave(Promise.reject(new Error("disk full")), "plan.saved")).toBe(false);
    expect(kinds()).toEqual(["error"]);
  });

  it("warns when a plan's file has no room for its fence and rally points", async () => {
    expect(await runPlanSave(Promise.resolve(true))).toBe(true);
    expect(useApp.getState().toasts.map((x) => [x.kind, x.text])).toEqual([["warn", expect.stringContaining(".waypoints")]]);
    useApp.setState({ toasts: [] });
    expect(await runPlanSave(Promise.resolve(false))).toBe(true);
    expect(kinds()).toEqual(["ok"]);
    useApp.setState({ toasts: [] });
    expect(await runPlanSave(Promise.resolve(null))).toBe(false);
    expect(kinds()).toEqual([]);
  });
});
