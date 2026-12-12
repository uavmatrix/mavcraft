import { describe, expect, it, vi } from "vitest";

vi.mock("./core", () => ({ core: {}, inTauri: false }));

import { openPageMenu, pageKey, pageOfLabel, pageTitle, pageWindowLabel, parsePageKey, usePageWindows } from "./pageWindows";
import { mainOnlyNames } from "./popout";
import { SETUP_PAGES } from "./setupPages";
import { TOOLS_PAGES } from "./tools";

describe("page windows", () => {
  it("know Setup, Tools and Parameters pages", () => {
    expect(parsePageKey("params")).toEqual({ view: "params" });
    expect(parsePageKey("messages")).toEqual({ view: "messages" });
    expect(parsePageKey("fleet")).toEqual({ view: "fleet" });
    expect(parsePageKey("tools:applog")).toEqual({ view: "tools", page: "applog" });
    expect(parsePageKey("tools:inspector")).toEqual({ view: "tools", page: "inspector" });
    expect(parsePageKey("setup:tuningGraph")).toEqual({ view: "setup", page: "tuningGraph" });
    for (const p of TOOLS_PAGES) expect(parsePageKey(`tools:${p}`)).not.toBeNull();
    for (const p of SETUP_PAGES) expect(parsePageKey(`setup:${p}`)).toEqual({ view: "setup", page: p });
  });

  it("refuse anything else", () => {
    for (const k of ["", "fly", "plan", "tools:nope", "setup:nope", "setup:", "setup:a-b", "params:x", "tools:inspector:x", "setup:inspector", "tools:frame", "setup:tuning_x", null, 3]) expect(parsePageKey(k)).toBeNull();
  });

  it("give each page its own window label, and read it back", () => {
    for (const key of ["params", "messages", "fleet", "tools:shell", "tools:applog", "setup:tuningNotch"]) {
      const label = pageWindowLabel(key);
      expect(label).toMatch(/^page-[A-Za-z-]+$/);
      expect(pageOfLabel(label)).toBe(key);
      expect(pageKey(parsePageKey(key)!)).toBe(key);
    }
    expect(pageWindowLabel("tools:shell")).not.toBe(pageWindowLabel("tools:inspector"));
    for (const other of ["main", "hud-1", "map-1", "video-abc", "gadgets-1", "page-tools-nope"]) expect(pageOfLabel(other)).toBeNull();
  });

  it("are named as the navigation names them", () => {
    expect(pageTitle({ view: "tools", page: "inspector" })).not.toMatch(/pages\./);
    expect(pageTitle({ view: "setup", page: "tuning" })).not.toMatch(/pages\./);
    expect(pageTitle({ view: "params" })).not.toMatch(/nav\./);
    expect(pageTitle({ view: "messages" })).toBe("Messages");
    expect(pageTitle({ view: "fleet" })).toBe("Fleet");
    expect(pageTitle({ view: "tools", page: "applog" })).toBe("App log");
  });

  it("open from a pop-out through the main window", () => {
    expect(mainOnlyNames()).toContain("openPageWindow");
  });

  it("open a menu at the pointer on right-click", () => {
    const e = { preventDefault: vi.fn(), stopPropagation: vi.fn(), clientX: 40, clientY: 90 };
    openPageMenu(e, "tools:logs");
    expect(e.preventDefault).toHaveBeenCalled();
    expect(usePageWindows.getState().menu).toEqual({ x: 40, y: 90, key: "tools:logs" });
  });

  it("track which pages are open, once each", () => {
    const s = usePageWindows.getState();
    s.opened("params");
    s.opened("params");
    s.opened("tools:shell");
    expect(usePageWindows.getState().open).toEqual(["params", "tools:shell"]);
    usePageWindows.getState().closed("params");
    expect(usePageWindows.getState().open).toEqual(["tools:shell"]);
  });
});
