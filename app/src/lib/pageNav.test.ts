import { describe, expect, it, beforeEach } from "vitest";
import { backHome, keepInPageWindow, splitForPageWindow, usePageNav } from "./pageNav";
import type { PageRef } from "./pageWindows";
import { useCal } from "./calibration";
import { answer, useConfirm } from "./safety";

const logs: PageRef = { view: "tools", page: "logs" };
const tuning: PageRef = { view: "setup", page: "tuning" };

describe("splitForPageWindow", () => {
  it("keeps a Tools page in the window", () => {
    expect(splitForPageWindow({ store: "tools", patch: { page: "review" } }, logs, null)).toEqual({ go: { view: "tools", page: "review" }, paramFilter: null, rest: null });
  });
  it("keeps the Tools view with the page asked for just before", () => {
    expect(splitForPageWindow({ store: "app", patch: { view: "tools" } }, tuning, "review").go).toEqual({ view: "tools", page: "review" });
  });
  it("keeps a Setup page, with or without the view", () => {
    expect(splitForPageWindow({ store: "app", patch: { view: "setup", setupPage: "rtk" } }, logs, null)).toEqual({ go: { view: "setup", page: "rtk" }, paramFilter: null, rest: null });
    expect(splitForPageWindow({ store: "app", patch: { setupPage: "rtk" } }, tuning, null).go).toEqual({ view: "setup", page: "rtk" });
  });
  it("keeps Parameters with its filter", () => {
    expect(splitForPageWindow({ store: "app", patch: { view: "params", paramFilter: "RTL_ALT" } }, tuning, null)).toEqual({ go: { view: "params" }, paramFilter: "RTL_ALT", rest: null });
  });
  it("sends drawers and the Fly view to the main window", () => {
    expect(splitForPageWindow({ store: "app", patch: { drawer: "battery" } }, logs, null)).toEqual({ go: null, paramFilter: null, rest: { store: "app", patch: { drawer: "battery" } } });
    expect(splitForPageWindow({ store: "app", patch: { view: "fly" } }, logs, null).rest).toEqual({ store: "app", patch: { view: "fly" } });
    expect(splitForPageWindow({ store: "app", patch: { view: "setup", setupPage: "rtk", drawer: "link" } }, logs, null).rest).toEqual({ store: "app", patch: { drawer: "link" } });
  });
  it("leaves an unknown page to the main window", () => {
    expect(splitForPageWindow({ store: "tools", patch: { page: "nope" } }, logs, null).go).toBeNull();
  });
});

describe("keepInPageWindow", () => {
  beforeEach(() => backHome(logs));
  const settle = () => new Promise((r) => setTimeout(r, 0));
  it("opens Review in the Logs window and comes back with the Logs button", async () => {
    expect(keepInPageWindow({ store: "tools", patch: { page: "review" } }, logs)).toBeNull();
    expect(keepInPageWindow({ store: "app", patch: { view: "tools" } }, logs)).toBeNull();
    await settle();
    expect(usePageNav.getState().shown).toEqual({ view: "tools", page: "review" });
    keepInPageWindow({ store: "tools", patch: { page: "logs" } }, logs);
    await settle();
    expect(usePageNav.getState().shown).toBeNull();
  });
  it("asks before leaving a Setup page with a calibration running, and stays when told to", async () => {
    useCal.getState().set({ mag: { ...useCal.getState().mag, running: true } });
    useConfirm.setState({ pending: null });
    keepInPageWindow({ store: "tools", patch: { page: "logs" } }, tuning);
    await settle();
    expect(useConfirm.getState().pending).toBeTruthy();
    answer(false);
    await settle();
    expect(usePageNav.getState().shown).toBeNull();
    useCal.getState().set({ mag: { ...useCal.getState().mag, running: false } });
  });
});
