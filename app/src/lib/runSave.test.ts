import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => undefined), convertFileSrc: () => "", Channel: class {} }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));

import { runSave } from "./actions";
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
});
