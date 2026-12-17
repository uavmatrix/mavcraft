import { beforeEach, describe, expect, it } from "vitest";
import { useApp } from "./store";
import { checkHudWindows, forgetHudWindow, hudBeat, hudWindows, noteHudWindow, onSomeMonitor, STALE_MS } from "./hudGuard";
import { HUD_LABEL, hudOut, mainPanelOut, videoWindowLabel } from "./video";

const notMin = () => false;

describe("never losing the HUD", () => {
  beforeEach(() => {
    useApp.setState({ hudDetached: false, hudStale: [], detached: [] } as never);
    useApp.getState().setSettings({ videoAutoStart: true, videoUrl: "rtsp://main", videoWindowHud: false, videoWindowHudFor: {} } as never);
  });

  it("brings the HUD back when its window stops answering, and hides it again when it answers", () => {
    useApp.setState({ hudDetached: true } as never);
    noteHudWindow(HUD_LABEL, 0);
    hudBeat(HUD_LABEL, 0);
    expect(checkHudWindows(STALE_MS - 1, notMin)).toEqual([]);
    expect(hudOut(useApp.getState())).toBe(true);
    expect(checkHudWindows(STALE_MS + 1, notMin)).toEqual([HUD_LABEL]);
    expect(hudOut(useApp.getState())).toBe(false);
    // Said once, not on every check.
    expect(checkHudWindows(STALE_MS + 2000, notMin)).toEqual([]);
    hudBeat(HUD_LABEL, STALE_MS + 2500);
    expect(hudOut(useApp.getState())).toBe(true);
  });

  it("watches the main stream's window while it has the HUD over it", () => {
    useApp.getState().setSettings({ videoWindowHudFor: { "rtsp://main": true } });
    useApp.setState({ detached: ["rtsp://main"] } as never);
    const label = videoWindowLabel("rtsp://main");
    expect(hudWindows()).toEqual([label]);
    noteHudWindow(label, 0);
    hudBeat(label, 0);
    expect(checkHudWindows(STALE_MS + 1, notMin)).toEqual([label]);
    // Lost: the Fly panel comes back.
    expect(mainPanelOut(useApp.getState())).toBe(false);
    // Still watched while lost, so it can come back.
    expect(hudWindows()).toEqual([label]);
  });

  it("keeps the HUD in the main window until a new window answers, without a message", () => {
    useApp.setState({ hudDetached: true } as never);
    noteHudWindow(HUD_LABEL, 0);
    // A busy computer can take a long time to start a new window: the HUD stays here meanwhile.
    expect(hudOut(useApp.getState())).toBe(false);
    expect(checkHudWindows(STALE_MS * 20, notMin)).toEqual([]);
    expect(hudOut(useApp.getState())).toBe(false);
    // Its first beat: the HUD is out.
    hudBeat(HUD_LABEL, STALE_MS * 20);
    expect(hudOut(useApp.getState())).toBe(true);
    // From then on, silence counts.
    expect(checkHudWindows(STALE_MS * 21 + 1, notMin)).toEqual([HUD_LABEL]);
  });

  it("forgets a closed window", () => {
    useApp.setState({ hudDetached: true } as never);
    noteHudWindow(HUD_LABEL, 0);
    forgetHudWindow(HUD_LABEL);
    expect(useApp.getState().hudStale).toEqual([]);
  });

  it("leaves a minimized window alone", () => {
    useApp.setState({ hudDetached: true } as never);
    noteHudWindow(HUD_LABEL, 0);
    expect(checkHudWindows(STALE_MS * 3, () => true)).toEqual([]);
    expect(checkHudWindows(STALE_MS * 3 + 1000, notMin)).toEqual([]);
  });

  it("knows a window that sits on no monitor", () => {
    const mons = [
      { position: { x: 0, y: 0 }, size: { width: 1920, height: 1080 } },
      { position: { x: 1920, y: 0 }, size: { width: 1920, height: 1080 } },
    ];
    expect(onSomeMonitor({ x: 2000, y: 100 }, { width: 800, height: 600 }, mons)).toBe(true);
    expect(onSomeMonitor({ x: 4000, y: 100 }, { width: 800, height: 600 }, mons)).toBe(false);
    // Only a sliver showing counts as lost.
    expect(onSomeMonitor({ x: 3800, y: 100 }, { width: 800, height: 600 }, mons)).toBe(false);
    expect(onSomeMonitor({ x: 100, y: -560 }, { width: 800, height: 600 }, mons)).toBe(false);
  });
});
