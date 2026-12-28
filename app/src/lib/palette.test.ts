import { describe, expect, it } from "vitest";
import de from "../locales/de.json";
import en from "../locales/en.json";
import { VIEW_WORDS, match, parseCommand, pushRecent, search, splitRanges, suggest, type PaletteItem } from "./palette";

const item = (id: string, group: PaletteItem["group"], label: string, extra: Partial<PaletteItem> = {}): PaletteItem => ({ id, group, label, run: () => {}, ...extra });

describe("match", () => {
  it("matches word starts and returns the ranges to highlight", () => {
    const m = match("batt volt", "Battery voltage");
    expect(m?.ranges).toEqual([
      [0, 4],
      [8, 12],
    ]);
  });

  it("finds a word start inside a parameter name", () => {
    expect(match("low", "BATT_LOW_VOLT")?.ranges).toEqual([[5, 8]]);
  });

  it("needs every word", () => {
    expect(match("batt rpm", "Battery voltage")).toBeNull();
  });

  it("uses keywords without highlighting them", () => {
    const m = match("fs", "Battery failsafe", "fs failsafe");
    expect(m).not.toBeNull();
    expect(m!.ranges).toEqual([]);
  });

  it("finds another form of a keyword, as people type it", () => {
    const radio = en.setup.kw.radio;
    for (const q of ["radio calibration", "rc calibration", "calibrating radio"]) expect(match(q, "Radio", radio), q).not.toBeNull();
    expect(match("compass calibration", "Compass", en.setup.kw.compass)).not.toBeNull();
    expect(match("motor testing", "Motor test", en.setup.kw.motors)).not.toBeNull();
    expect(match("Kompass Kalibrierung", "Kompass", de.setup.kw.compass)).not.toBeNull();
    // In the name too, highlighted.
    expect(match("flashing", "Flash firmware")?.ranges).toEqual([[0, 5]]);
    // Not any word that starts alike.
    expect(match("radio calculation", "Radio", radio)).toBeNull();
    expect(match("station", "Radio", "sticks")).toBeNull();
  });

  it("knows the views by the words other ground stations use", () => {
    expect(match("parameters", "Params", VIEW_WORDS.params)).not.toBeNull();
    expect(match("full parameter list", "Params", VIEW_WORDS.params)).not.toBeNull();
    expect(match("mission planning", "Plan", VIEW_WORDS.plan)).not.toBeNull();
  });

  it("falls back to letters in order", () => {
    expect(match("bvolt", "Battery voltage")?.ranges).toEqual([
      [0, 1],
      [8, 12],
    ]);
    expect(match("bxyz", "Battery voltage")).toBeNull();
    expect(match("btry", "Battery voltage")?.ranges).toEqual([
      [0, 1],
      [2, 3],
      [5, 7],
    ]);
  });

  it("ranks a label that starts with the query above one that only contains it", () => {
    expect(match("gps", "GPS satellites")!.score).toBeGreaterThan(match("gps", "Show GPS")!.score);
  });
});

describe("vehicle commands", () => {
  it("are found by their own words, not by another form that could put one on top", () => {
    const land = item("mode.LAND", "modes", "Switch to Land", { keywords: "change mode LAND", vehicle: true });
    const autoLogs = item("tools.autoLogs", "tools", "Download logs by itself", { keywords: "log auto download landing" });
    expect(search([land, autoLogs], "landing").flatMap((s) => s.hits.map((h) => h.item.id))).toEqual(["tools.autoLogs"]);
    expect(search([land, autoLogs], "land")[0].hits[0].item.id).toBe("mode.LAND");
  });
});

describe("splitRanges", () => {
  it("splits text into plain and matched parts", () => {
    expect(splitRanges("Battery", [[0, 4]])).toEqual([
      { s: "Batt", hit: true },
      { s: "ery", hit: false },
    ]);
  });
});

describe("search", () => {
  const items = [
    item("view.fly", "views", "Fly"),
    item("drawer.safety", "settings", "Battery failsafe", { crumb: "Safety" }),
    item("live.battery_voltage", "live", "Battery voltage", { live: "battery_voltage" }),
    ...Array.from({ length: 9 }, (_, i) => item(`param.BATT_P${i}`, "params", `BATT_P${i}`, { param: `BATT_P${i}` })),
  ];

  it("groups hits and puts the group with the best hit first", () => {
    const s = search(items, "battery failsafe");
    expect(s.map((x) => x.group)).toEqual(["settings"]);
    const t = search(items, "batt");
    // Live values come before settings in the group order; parameters sink.
    expect(t.map((x) => x.group)).toEqual(["live", "settings", "params"]);
    expect(search(items, "BATT_P3")[0].hits[0].item.id).toBe("param.BATT_P3");
  });

  it("cuts long groups and says how many matched", () => {
    const p = search(items, "batt").find((x) => x.group === "params")!;
    expect(p.hits).toHaveLength(4);
    expect(p.total).toBe(9);
    const all = search(items, "batt", new Set(["params"])).find((x) => x.group === "params")!;
    expect(all.hits).toHaveLength(9);
  });
});

describe("pushRecent", () => {
  it("moves a repeat to the front and caps the list", () => {
    expect(pushRecent(["a", "b", "c"], "B", 3)).toEqual(["B", "a", "c"]);
    expect(pushRecent(["a", "b", "c"], "d", 3)).toEqual(["d", "a", "b"]);
  });
});

describe("parseCommand", () => {
  const modes = ["STABILIZE", "LOITER", "LAND", "AUTO", "GUIDED"];
  const has = (n: string) => n === "BATT_LOW_VOLT";

  it("reads a mode by prefix", () => {
    expect(parseCommand("mode loi", modes, has)).toEqual({ kind: "mode", mode: "LOITER" });
    expect(parseCommand("mode land", modes, has)).toEqual({ kind: "mode", mode: "LAND" });
    expect(parseCommand("mode warp", modes, has)).toBeNull();
  });

  it("reads altitudes, takeoff and waypoints", () => {
    expect(parseCommand("alt 30", modes, has)).toEqual({ kind: "alt", alt: 30 });
    expect(parseCommand("takeoff 12,5", modes, has)).toEqual({ kind: "takeoff", alt: 12.5 });
    expect(parseCommand("takeoff 0", modes, has)).toBeNull();
    expect(parseCommand("wp 3", modes, has)).toEqual({ kind: "wp", seq: 3 });
  });

  it("reads speeds", () => {
    expect(parseCommand("speed 8", modes, has)).toEqual({ kind: "speed", speed: 8 });
    expect(parseCommand("spd 12,5", modes, has)).toEqual({ kind: "speed", speed: 12.5 });
    expect(parseCommand("airspeed 22", modes, has)).toEqual({ kind: "speed", speed: 22 });
    expect(parseCommand("speed 0", modes, has)).toBeNull();
    expect(parseCommand("speed fast", modes, has)).toBeNull();
    expect(parseCommand("speed", modes, has)).toBeNull();
  });

  it("sets only parameters the vehicle has", () => {
    expect(parseCommand("set BATT_LOW_VOLT 14.2", modes, has)).toEqual({ kind: "param", name: "BATT_LOW_VOLT", value: 14.2 });
    expect(parseCommand("batt_low_volt=14", modes, has)).toEqual({ kind: "param", name: "BATT_LOW_VOLT", value: 14 });
    expect(parseCommand("set NOPE 1", modes, has)).toBeNull();
  });

  it("reads pin, and leaves plain searches alone", () => {
    expect(parseCommand("pin hdop", modes, has)).toEqual({ kind: "pin", query: "hdop" });
    expect(parseCommand("battery", modes, has)).toBeNull();
    expect(parseCommand("alt", modes, has)).toBeNull();
  });
});

describe("suggest", () => {
  const base = { connected: true, armed: false, flying: false, mode: "STABILIZE", auto: false, warnings: [] };

  it("offers a way to connect when there is no link", () => {
    expect(suggest({ ...base, connected: false })[0]).toBe("drawer.link");
  });

  it("offers preflight and arm on the ground", () => {
    expect(suggest(base)).toEqual(["drawer.preflight", "arm", "takeoff"]);
  });

  it("offers the ways home while flying, and warnings first", () => {
    expect(suggest({ ...base, armed: true, flying: true, auto: true, warnings: ["vibe_z"] })).toEqual(["live.vibe_z", "rtl", "hold", "land"]);
  });
});
