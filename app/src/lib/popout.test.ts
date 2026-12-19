import { afterEach, describe, expect, it, vi } from "vitest";
import { mainOnly, mainOnlyNames, mainUiPatch, runMainCommand, windowFor } from "./popout";

describe("which window this is", () => {
  it("reads the hash each pop-out is opened with", () => {
    expect(windowFor("")).toEqual({ kind: "main" });
    expect(windowFor("#hud")).toEqual({ kind: "hud" });
    expect(windowFor("#map")).toEqual({ kind: "map" });
    expect(windowFor("#gadgets=1")).toEqual({ kind: "gadgets" });
    expect(windowFor("#page=setup:tuning")).toEqual({ kind: "page", page: "setup:tuning" });
    expect(windowFor("#page=params")).toEqual({ kind: "page", page: "params" });
    expect(windowFor(`#video=${encodeURIComponent("rtsp://10.0.0.5:8554/cam?a=1")}`)).toEqual({ kind: "video", url: "rtsp://10.0.0.5:8554/cam?a=1" });
  });

  it("keeps a stream URL it cannot decode as it is", () => {
    expect(windowFor("#video=%E0%A4%A")).toEqual({ kind: "video", url: "%E0%A4%A" });
  });
});

describe("main-window UI changes", () => {
  it("lists only the keys that changed", () => {
    const prev = { view: "fly", drawer: null as string | null, other: 1 };
    expect(mainUiPatch({ ...prev, other: 2 }, prev, ["view", "drawer"])).toBeNull();
    expect(mainUiPatch({ ...prev, drawer: "video" }, prev, ["view", "drawer"])).toEqual({ drawer: "video" });
    expect(mainUiPatch({ ...prev, view: "setup", drawer: "map" }, prev, ["view", "drawer"])).toEqual({ view: "setup", drawer: "map" });
  });
});

describe("main-only commands", () => {
  it("run at once in the main window", async () => {
    const fn = vi.fn();
    const wrapped = mainOnly("test.runsHere", fn);
    await wrapped(1, "a");
    expect(fn).toHaveBeenCalledWith(1, "a");
  });

  it("run by name when a pop-out sends them", async () => {
    const fn = vi.fn();
    mainOnly("test.byName", fn);
    expect(await runMainCommand({ name: "test.byName", args: ["rtsp://x"] })).toBe(true);
    expect(fn).toHaveBeenCalledWith("rtsp://x");
    expect(await runMainCommand({ name: "test.unknown", args: [] })).toBe(false);
    expect(await runMainCommand({ name: "test.byName", args: "bad" as never })).toBe(false);
  });

  it("refuse a second command with the same name", () => {
    mainOnly("test.once", () => {});
    expect(() => mainOnly("test.once", () => {})).toThrow();
  });

  it("include opening the HUD, stream and map windows and recording", async () => {
    vi.doMock("./core", () => ({ core: {}, inTauri: false }));
    await import("./video");
    await import("./mapWindow");
    await import("./settingsIndex");
    await import("./pluginNav");
    expect(mainOnlyNames()).toEqual(expect.arrayContaining(["detachHud", "detachVideo", "detachMap", "setRecording", "revealSetting", "openPluginPage"]));
  });
});

describe("in a pop-out", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
    vi.doUnmock("@tauri-apps/api/event");
  });

  it("main-only commands are sent to the main window, not run here", async () => {
    vi.resetModules();
    vi.stubGlobal("location", { hash: "#hud" });
    const emitTo = vi.fn(async () => {});
    vi.doMock("@tauri-apps/api/event", () => ({ emitTo }));
    const p = await import("./popout");
    expect(p.POPOUT).toBe(true);
    expect(p.WINDOW.kind).toBe("hud");
    const fn = vi.fn();
    await p.mainOnly("test.sent", fn)("rtsp://cam");
    expect(fn).not.toHaveBeenCalled();
    expect(emitTo).toHaveBeenCalledWith("main", p.RUN_IN_MAIN, { name: "test.sent", args: ["rtsp://cam"] });
  });
});
