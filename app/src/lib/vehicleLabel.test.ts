import { describe, expect, it } from "vitest";
import i18n from "../i18n";
import { ICON_R, labelParts, orderFields, placeLabels, type LabelBox, type LabelSource } from "./vehicleLabel";

const t = i18n.t.bind(i18n);

const v: LabelSource = {
  sysid: 1,
  mode: "LOITER",
  armed: true,
  alt_rel: 42.4,
  groundspeed: 5.26,
  climb: -1.2,
  battery_remaining: 24,
  battery_voltage: 15.1,
  gps_fix: 3,
  gps_sats: 14,
  has_home: true,
  dist_to_home: 1234,
  wp_current: 3,
  wp_dist: 80,
  link_loss_pct: 2,
};

const box = (id: number, x: number, y: number, prio = 2): LabelBox => ({ id, x, y, w: 120, h: 16, wCompact: 50, prio });
const rect = (b: LabelBox, dx: number, dy: number, w: number) => ({ l: b.x + dx, t: b.y + dy, r: b.x + dx + w, b: b.y + dy + b.h });
const overlap = (a: ReturnType<typeof rect>, b: ReturnType<typeof rect>) => a.l < b.r && b.l < a.r && a.t < b.b && b.t < a.b;

describe("vehicle label values", () => {
  it("keeps the fixed reading order whatever order they were picked in", () => {
    expect(orderFields(["alt", "bogus", "name", "battery", "mode"])).toEqual(["name", "mode", "alt", "battery"]);
  });

  it("puts script values after the fixed fields, in the order picked", () => {
    expect(orderFields(["nv:rpm", "alt", "nv:temp", "name", "nv:rpm", "nv:"])).toEqual(["name", "alt", "nv:rpm", "nv:temp"]);
  });

  it("shows a script value only while the vehicle sends it", () => {
    const named = { ...v, named: [{ name: "temp", value: 31.456 }, { name: "count", value: 7, int: true }] };
    const parts = labelParts(named, ["alt", "nv:temp", "nv:count", "nv:gone"], t);
    expect(parts.map((p) => p.text)).toEqual(["42 m", "temp 31.46", "count 7"]);
    expect(labelParts(v, ["nv:temp"], t)).toEqual([]);
  });

  it("formats each value and colours a low battery", () => {
    const parts = labelParts(v, ["mode", "armed", "alt", "speed", "climb", "battery", "gps", "home", "wp", "link"], t);
    expect(parts[0]).toMatchObject({ f: "mode", text: t("mode.LOITER", { defaultValue: "LOITER" }) });
    expect(parts.slice(1).map((p) => p.text)).toEqual(["ARMED", "42 m", "5.3 m/s", "↓1.2 m/s", "24%", "14 sat", "⌂ 1.23 km", "WP3 80 m", "Link 98%"]);
    expect(parts.find((p) => p.f === "battery")?.tone).toBe("warn");
    expect(labelParts({ ...v, battery_remaining: 10 }, ["battery"], t)[0].tone).toBe("crit");
  });

  it("falls back to voltage when the battery reports no percentage", () => {
    expect(labelParts({ ...v, battery_remaining: -1 }, ["battery"], t).map((p) => p.text)).toEqual(["15.1 V"]);
    // Not twice when voltage is picked as well.
    expect(labelParts({ ...v, battery_remaining: -1 }, ["battery", "voltage"], t).map((p) => p.text)).toEqual(["15.1 V"]);
  });

  it("leaves out the distance home while there is no home", () => {
    expect(labelParts({ ...v, has_home: false, dist_to_home: 0 }, ["home"], t)).toEqual([]);
  });

  it("leaves out the waypoint outside a mission and says when GPS has no fix", () => {
    expect(labelParts({ ...v, wp_current: 0 }, ["wp"], t)).toEqual([]);
    // Returning home: 80 m is the way home, not to waypoint 3.
    expect(labelParts({ ...v, mode: "RTL", commands: { mission: "AUTO" } }, ["wp"], t)).toEqual([]);
    const gps = labelParts({ ...v, gps_fix: 1 }, ["gps"], t)[0];
    expect(gps.text).toBe("No fix");
    expect(gps.tone).toBe("crit");
  });

  it("shows only how long a silent fleet vehicle has been gone", () => {
    expect(labelParts({ ...v, health: "lost", age_ms: 12_400 }, ["mode", "alt"], t).map((p) => p.text)).toEqual(["No link 12 s"]);
    expect(labelParts({ ...v, health: "stale", age_ms: 3_000 }, ["mode"], t)).toEqual([{ f: "link", text: "No link 3 s", tone: "nolink" }]);
    expect(labelParts({ ...v, health: "ok", age_ms: 100 }, ["mode"], t)[0].f).toBe("mode");
  });

  it("gives the active vehicle's link age from the HUD watchdog, m:ss past a minute", () => {
    expect(labelParts(v, ["mode", "alt"], t, 42_000).map((p) => p.text)).toEqual(["No link 42 s"]);
    expect(labelParts(v, ["mode"], t, 125_000).map((p) => p.text)).toEqual(["No link 2:05"]);
    // Never heard a heartbeat: no age to give.
    expect(labelParts(v, ["mode"], t, Infinity).map((p) => p.text)).toEqual(["Waiting for heartbeat"]);
  });
});

describe("label placement", () => {
  it("puts a lone label above its vehicle, centred", () => {
    const p = placeLabels([box(1, 300, 300)]).get(1)!;
    expect(p).toMatchObject({ spot: "above", compact: false, hidden: false, dx: -60 });
    expect(p.dy + 16).toBeLessThanOrEqual(-ICON_R);
  });

  it("never lets labels cover each other or another vehicle in a tight fleet", () => {
    // A 4 x 3 grid, 40 px apart: far too tight for every full label.
    const boxes: LabelBox[] = [];
    for (let i = 0; i < 12; i++) boxes.push(box(i + 1, 200 + (i % 4) * 40, 200 + Math.floor(i / 4) * 40, i === 0 ? 0 : 2));
    const placed = placeLabels(boxes);
    const shown = boxes.filter((b) => !placed.get(b.id)!.hidden).map((b) => {
      const p = placed.get(b.id)!;
      return rect(b, p.dx, p.dy, p.compact ? b.wCompact : b.w);
    });
    for (let i = 0; i < shown.length; i++) for (let j = i + 1; j < shown.length; j++) expect(overlap(shown[i], shown[j])).toBe(false);
    for (const r of shown)
      for (const b of boxes) expect(overlap(r, { l: b.x - ICON_R + 2, t: b.y - ICON_R + 2, r: b.x + ICON_R - 2, b: b.y + ICON_R - 2 })).toBe(false);
    // The active vehicle (first) keeps its full label above.
    expect(placed.get(1)).toMatchObject({ spot: "above", compact: false, hidden: false });
  });

  it("moves a label below, then shrinks it to the name, before hiding it", () => {
    // Two vehicles side by side: the second can't go above (the first label is there).
    const placed = placeLabels([box(1, 300, 300, 0), box(2, 330, 300)]);
    expect(placed.get(2)!.hidden).toBe(false);
    expect(placed.get(2)!.spot).not.toBe("above");
  });

  it("flips a label inwards at the map's edge", () => {
    expect(placeLabels([box(1, 300, 10)], { w: 800, h: 600 }).get(1)!.spot).toBe("below");
    expect(placeLabels([box(1, 790, 300)], { w: 800, h: 600 }).get(1)!.spot).toBe("left");
  });

  it("always shows the active vehicle's label, even on top of another icon", () => {
    const placed = placeLabels([box(1, 300, 300, 0), box(2, 300, 270), box(3, 300, 330), box(4, 240, 300), box(5, 360, 300)]);
    expect(placed.get(1)).toMatchObject({ spot: "above", hidden: false, compact: false });
  });
});

describe("vehicle label mode", () => {
  it("names a sub's ALT_HOLD Depth hold", () => {
    const sub = { ...v, mode: "ALT_HOLD", firmware: "ardupilot", class: "sub" } as const;
    expect(labelParts(sub, ["mode"], t)[0].text).toBe("Depth hold");
    expect(labelParts({ ...v, mode: "ALT_HOLD" }, ["mode"], t)[0].text).toBe("Alt hold");
  });
});
