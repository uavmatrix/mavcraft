import { afterEach, describe, expect, it, vi } from "vitest";
import i18n from "../i18n";
import { core, type Param } from "../lib/core";
import { pickItem, type PaletteItem } from "../lib/palette";
import { useApp } from "../lib/store";
import { commandItem } from "./CommandPalette";

const params = { WPNAV_SPEED: { name: "WPNAV_SPEED", value: 1000, ptype: 9, index: 0 } } as unknown as Record<string, Param>;
const live: PaletteItem = { id: "live.gps_hdop", group: "live", label: "HDOP", live: "gps_hdop", run: () => useApp.getState().showDrawer("status") };

afterEach(() => vi.restoreAllMocks());

describe("the buttons beside a typed command", () => {
  it("opens Params without writing the typed value", () => {
    const write = vi.spyOn(core, "setParam");
    const item = commandItem(i18n.t, { kind: "param", name: "WPNAV_SPEED", value: 600 }, params, new Map())!;
    pickItem(item, "open", () => {});
    expect(write).not.toHaveBeenCalled();
    expect(useApp.getState()).toMatchObject({ view: "params", paramFilter: "WPNAV_SPEED" });
    // The box beside it holds what was typed, not the value the vehicle has.
    expect(item.value).toBe(600);
  });

  it("opens Status without pinning the value", () => {
    const pinned: string[] = [];
    const item = commandItem(i18n.t, { kind: "pin", query: "hdop" }, params, new Map([[live.id, live]]))!;
    const before = useApp.getState().settings.gadgets;
    pickItem(item, "open", (k) => pinned.push(k));
    expect(pinned).toEqual([]);
    expect(useApp.getState().settings.gadgets).toBe(before);
    expect(useApp.getState().drawer).toBe("status");
    pickItem(item, "pin", (k) => pinned.push(k));
    expect(pinned).toEqual(["gps_hdop"]);
  });
});
