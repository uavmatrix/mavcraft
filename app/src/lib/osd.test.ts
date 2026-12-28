import { describe, expect, it } from "vitest";
import {
  availableScreens,
  clampPos,
  copyLayout,
  itemWidth,
  moveItem,
  osdState,
  osdUnread,
  overlaps,
  pendingWrites,
  screenGrid,
  screenItems,
  screenListed,
} from "./osd";

type P = Record<string, { value: number }>;
const params = (o: Record<string, number>): P => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, { value: v }]));

const item = (n: number, key: string, en: number, x: number, y: number) => ({
  [`OSD${n}_${key}_EN`]: en,
  [`OSD${n}_${key}_X`]: x,
  [`OSD${n}_${key}_Y`]: y,
});

const base = params({
  OSD_TYPE: 1,
  OSD1_ENABLE: 1,
  OSD2_ENABLE: 0,
  OSD5_ENABLE: 0,
  OSD1_TXT_RES: 1,
  ...item(1, "ALTITUDE", 1, 23, 8),
  ...item(1, "BAT_VOLT", 1, 24, 1),
  ...item(1, "NEWTHING", 0, 2, 2),
  ...item(2, "ALTITUDE", 0, 1, 1),
  ...item(2, "BAT_VOLT", 1, 3, 3),
  ...item(5, "PARAM2", 1, 2, 4),
  ...item(5, "PARAM1", 1, 2, 3),
  OSD1_CHAN_MIN: 900,
});

describe("osd", () => {
  it("finds items from the parameters, catalogue first, unknown ones last", () => {
    const items = screenItems(base, 1);
    expect(items.map((i) => i.key)).toEqual(["ALTITUDE", "BAT_VOLT", "NEWTHING"]);
    expect(items[0]).toMatchObject({ prefix: "OSD1_ALTITUDE", en: true, x: 23, y: 8, group: "flight" });
    // An item the catalogue doesn't know still shows, by its name.
    expect(items[2]).toMatchObject({ en: false, sample: "NEWTHING", group: "other" });
    // CHAN_MIN is not an item.
    expect(items.some((i) => i.key === "CHAN_MIN")).toBe(false);
  });

  it("orders parameter screen slots by number", () => {
    expect(screenItems(base, 5).map((i) => i.key)).toEqual(["PARAM1", "PARAM2"]);
  });

  it("puts pending edits on top of the vehicle's values", () => {
    const [alt] = screenItems(base, 1, { OSD1_ALTITUDE_X: 5, OSD1_ALTITUDE_EN: 0 });
    expect(alt).toMatchObject({ x: 5, y: 8, en: false });
  });

  it("lists the screens the vehicle has", () => {
    expect(availableScreens(base)).toEqual([1, 2, 5]);
  });

  it("picks the grid from the OSD type and text resolution", () => {
    expect(screenGrid(base, 1)).toEqual({ cols: 30, rows: 16 });
    expect(screenGrid(base, 1, true)).toEqual({ cols: 30, rows: 13 });
    const hd = params({ OSD_TYPE: 5, OSD1_TXT_RES: 1, OSD2_TXT_RES: 2, OSD3_TXT_RES: 7 });
    expect(screenGrid(hd, 1)).toEqual({ cols: 50, rows: 18 });
    expect(screenGrid(hd, 2)).toEqual({ cols: 60, rows: 22 });
    expect(screenGrid(hd, 3)).toEqual({ cols: 30, rows: 16 });
    // NTSC is a MAX7456 thing only.
    expect(screenGrid(hd, 4, true)).toEqual({ cols: 30, rows: 16 });
    // Parameter screens are always 30×16.
    expect(screenGrid(hd, 5)).toEqual({ cols: 30, rows: 16 });
  });

  it("keeps moved items on the grid", () => {
    expect(clampPos(-3, 40, { cols: 30, rows: 16 })).toEqual({ x: 0, y: 15 });
    expect(clampPos(12.6, 3.4, { cols: 30, rows: 16 })).toEqual({ x: 13, y: 3 });
    const [alt] = screenItems(base, 1);
    expect(moveItem(alt, 31, 2, { cols: 30, rows: 16 })).toEqual({ OSD1_ALTITUDE_X: 29, OSD1_ALTITUDE_Y: 2 });
  });

  it("writes only real changes to parameters that exist", () => {
    expect(pendingWrites(base, { OSD1_ALTITUDE_X: 23, OSD1_ALTITUDE_Y: 9, OSD9_FOO_X: 1, OSD1_BAT_VOLT_EN: 0 })).toEqual([
      ["OSD1_ALTITUDE_Y", 9],
      ["OSD1_BAT_VOLT_EN", 0],
    ]);
  });

  it("copies a layout to items the other screen has", () => {
    expect(copyLayout(base, 1, 2)).toEqual({
      OSD2_ALTITUDE_EN: 1,
      OSD2_ALTITUDE_X: 23,
      OSD2_ALTITUDE_Y: 8,
      OSD2_BAT_VOLT_EN: 1,
      OSD2_BAT_VOLT_X: 24,
      OSD2_BAT_VOLT_Y: 1,
    });
    // Not between item screens and parameter screens, nor onto itself.
    expect(copyLayout(base, 1, 5)).toEqual({});
    expect(copyLayout(base, 1, 1)).toEqual({});
  });

  it("knows when a screen's items aren't listed yet", () => {
    // A 4.6 copter with screen 2 off: only the later additions of screen 2 are there.
    const p = params({ OSD1_ENABLE: 1, ...item(1, "ALTITUDE", 1, 23, 8), ...item(1, "LINK_Q", 1, 1, 1), OSD2_ENABLE: 0, ...item(2, "LINK_Q", 0, 1, 1), OSD5_ENABLE: 0 });
    expect(screenListed(p, 1)).toBe(true);
    expect(screenListed(p, 2)).toBe(false);
    expect(screenListed(p, 5)).toBe(false);
    expect(screenListed({ ...p, ...params(item(5, "PARAM1", 1, 1, 1)) }, 5)).toBe(true);
    // Copying would change the one item and leave the rest as it was.
    expect(copyLayout(p, 1, 2)).toEqual({});
  });

  it("finds shown items that overlap on a row", () => {
    const items = screenItems(
      params({ ...item(1, "ALTITUDE", 1, 10, 4), ...item(1, "CURRENT", 1, 12, 4), ...item(1, "SATS", 1, 20, 4), ...item(1, "CLK", 0, 10, 4) }),
      1,
    );
    expect([...overlaps(items)].sort()).toEqual(["ALTITUDE", "CURRENT"]);
  });

  it("measures items by their sample", () => {
    expect(itemWidth({ key: "ALTITUDE", sample: "124m" })).toBe(4);
    expect(itemWidth({ key: "HORIZON", sample: "" })).toBe(9);
    expect(itemWidth({ key: "X", sample: "" })).toBe(1);
  });

  it("tells whether the OSD is there and switched on", () => {
    expect(osdState({})).toBe("none");
    expect(osdState(params({ OSD_TYPE: 0 }))).toBe("off");
    expect(osdState(params({ OSD_TYPE: 5 }))).toBe("on");
  });
});

describe("osd spans", () => {
  it("centres the horizon and compass on their cell", async () => {
    const { itemSpan, drawnBy } = await import("./osd");
    expect(itemSpan({ key: "COMPASS", sample: "·|·N·|·E·", x: 15 })).toEqual({ start: 11, width: 9 });
    expect(itemSpan({ key: "HORIZON", sample: "", x: 14 })).toEqual({ start: 10, width: 9 });
    expect(itemSpan({ key: "ALTITUDE", sample: " 124m", x: 23 })).toEqual({ start: 23, width: 5 });
    const items = screenItems(params({ ...item(1, "ARMING", 1, 1, 1), ...item(1, "RSSI", 1, 1, 1) }), 1);
    // ARMING is drawn by an MSP OSD only.
    expect(drawnBy(items, 5).map((i) => i.key)).toEqual(["RSSI"]);
    expect(drawnBy(items, 3).map((i) => i.key)).toEqual(["ARMING", "RSSI"]);
  });

  it("doesn't flag the default compass and battery-used positions", () => {
    const items = screenItems(params({ ...item(1, "COMPASS", 1, 15, 3), ...item(1, "BATUSED", 1, 23, 3) }), 1);
    expect(overlaps(items).size).toBe(0);
  });
});

describe("osdUnread", () => {
  it("knows when the vehicle has screens or items that were never read", () => {
    expect(osdUnread(params({ OSD_TYPE: 0 }))).toBe(false);
    // Just switched on: ArduPilot lists the screens only now.
    expect(osdUnread(params({ OSD_TYPE: 5 }))).toBe(true);
    const one = { OSD_TYPE: 5, OSD1_ENABLE: 1, OSD1_ALTITUDE_EN: 1, OSD2_ENABLE: 0 };
    expect(osdUnread(params(one))).toBe(false);
    // The same for the items of a screen that was just switched on.
    expect(osdUnread(params({ ...one, OSD2_ENABLE: 1 }))).toBe(true);
    expect(osdUnread(params({ ...one, OSD2_ENABLE: 1, OSD2_ALTITUDE_EN: 1 }))).toBe(false);
  });
});
