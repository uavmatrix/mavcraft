import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./core", () => ({ core: {}, inTauri: false }));

import { APP_UI_KEYS, applyMainUi, forwardToMain, mergeRecording, overlayOpen } from "./windowBridge";
import type { MainUi } from "./popout";
import { useApp } from "./store";
import { useTools } from "./tools";
import { useConfirm } from "./safety";
import { useMapTools } from "./mapTools";
import { openSetup } from "../views/SetupView";

const tick = () => new Promise((r) => setTimeout(r, 0));

describe("a pop-out forwards main-window UI to the main window", () => {
  let sent: MainUi[];
  let stop: () => void;
  beforeEach(() => {
    stop?.();
    useApp.setState({ view: "fly", drawer: null, appDrawer: null, setupPage: "frame", paramFilter: "" });
    sent = [];
    stop = forwardToMain({ name: "app", store: useApp, keys: APP_UI_KEYS }, (m) => sent.push(m));
  });
  afterAll(() => stop());

  it("sends an opened drawer and keeps its own copy closed", async () => {
    useApp.getState().openDrawer("video");
    expect(useApp.getState().drawer).toBeNull();
    await tick();
    expect(sent).toEqual([{ store: "app", patch: { drawer: "video" } }]);
    // A toggle always means "open" over there, not "close" the second time.
    useApp.getState().openDrawer("video");
    await tick();
    expect(sent[1]).toEqual({ store: "app", patch: { drawer: "video" } });
  });

  it("sends a Setup page and its view together", async () => {
    openSetup("joystick");
    await tick();
    expect(sent).toEqual([{ store: "app", patch: { view: "setup", setupPage: "joystick" } }]);
    expect(useApp.getState().view).toBeNull();
  });

  it("sends the Fly view and Setup's first page too", async () => {
    openSetup("frame");
    useApp.getState().set({ view: "fly" });
    await tick();
    expect(sent).toEqual([{ store: "app", patch: { view: "fly", setupPage: "frame" } }]);
  });

  it("leaves other state in this window", async () => {
    useApp.getState().set({ paletteOpen: true });
    await tick();
    expect(sent).toEqual([]);
    expect(useApp.getState().paletteOpen).toBe(true);
    useApp.getState().set({ paletteOpen: false });
  });
});

describe("the main window applies it", () => {
  beforeEach(() => {
    useApp.setState({ view: "fly", drawer: null, appDrawer: null, drawerPinned: false, setupPage: "frame", paramFilter: "" });
  });

  it("opens a drawer on its own side", async () => {
    await applyMainUi({ store: "app", patch: { drawer: "video" } });
    expect(useApp.getState().drawer).toBe("video");
    await applyMainUi({ store: "app", patch: { drawer: "help" } });
    expect(useApp.getState().appDrawer).toBe("help");
  });

  it("goes to a Setup page", async () => {
    useApp.setState({ drawer: "map" });
    await applyMainUi({ store: "app", patch: { view: "setup", setupPage: "radio" } });
    expect(useApp.getState().view).toBe("setup");
    expect(useApp.getState().setupPage).toBe("radio");
    // Like openSetup: an unpinned drawer makes room for the page.
    expect(useApp.getState().drawer).toBeNull();
  });

  it("filters parameters", async () => {
    await applyMainUi({ store: "app", patch: { view: "params", paramFilter: "RTL_ALT" } });
    expect(useApp.getState().view).toBe("params");
    expect(useApp.getState().paramFilter).toBe("RTL_ALT");
  });

  it("opens a Tools page", async () => {
    await applyMainUi({ store: "tools", patch: { page: "logs" } });
    expect(useTools.getState().page).toBe("logs");
  });

  it("ignores what it doesn't know", async () => {
    expect(await applyMainUi({ store: "nope", patch: { view: "plan" } })).toBe(false);
    expect(useApp.getState().view).toBe("fly");
  });
});

describe("Esc in a pop-out", () => {
  it("closes an open menu or dialog before leaving full screen", () => {
    useApp.setState({ paletteOpen: false, videoMenu: null, addCamera: null });
    expect(overlayOpen()).toBe(false);
    useApp.setState({ videoMenu: { x: 1, y: 1 } });
    expect(overlayOpen()).toBe(true);
    useApp.setState({ videoMenu: null });
    useConfirm.setState({ pending: { key: "arm", resolve: () => {} } as never });
    expect(overlayOpen()).toBe(true);
    useConfirm.setState({ pending: null });
    useMapTools.setState({ menu: { x: 0, y: 0, lat: 0, lon: 0 } as never });
    expect(overlayOpen()).toBe(true);
    useMapTools.setState({ menu: null });
  });
});

describe("recording shared between windows", () => {
  it("merges what each window records", () => {
    const a = { since: 1, path: "/a.mkv" };
    const b = { since: 2, path: "/b.mkv" };
    expect(mergeRecording({ main: { "rtsp://a": a }, "video-01": { "udp://b": b } })).toEqual({ "rtsp://a": a, "udp://b": b });
    expect(mergeRecording({})).toEqual({});
  });
});
