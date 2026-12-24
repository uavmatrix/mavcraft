import { describe, expect, it } from "vitest";
import { placeMeasure, type LogEvent } from "../../../lib/review";
import { eventMarks, fmtDelta, markAt } from "./graphDraw";
import { darken, deltaOf, pictureName } from "./picture";
import { filterEvents } from "./ReportPanel";
import { growsForward } from "./Splitter";

const events: LogEvent[] = [
  { kind: "text", t: 0, level: 6, text: "ArduCopter V4.6.2" },
  { kind: "armed", t: 10 },
  { kind: "text", t: 20, level: 4, text: "Bad AHRS" },
  { kind: "error", t: 30, subsys: 12, code: 1 },
  { kind: "event", t: 31, id: 18 },
  { kind: "disarmed", t: 40 },
];

describe("log review graph", () => {
  it("marks errors, warnings and arming, not the autopilot's chatter", () => {
    expect(eventMarks(events, 0, 100).map((m) => [m.t, m.tone, m.named])).toEqual([
      [10, "ok", true],
      [20, "warn", false],
      [30, "bad", true],
      [31, "dim", false],
      [40, "ok", true],
    ]);
    expect(eventMarks(events, 15, 25).map((m) => m.t)).toEqual([20]);
  });

  it("keeps only the named marks in a log full of warnings", () => {
    const many: LogEvent[] = Array.from({ length: 1000 }, (_, i) => ({ kind: "text", t: i, level: 4, text: "x" }));
    expect(eventMarks([...many, { kind: "armed", t: 5 }], 0, 1000).map((m) => m.tone)).toEqual(["ok"]);
  });

  it("finds the mark under the pointer", () => {
    const marks = eventMarks(events, 0, 100);
    expect(markAt(marks, 303, (t) => t * 10)?.t).toBe(30);
    expect(markAt(marks, 308, (t) => t * 10)?.t).toBe(31);
    expect(markAt(marks, 250, (t) => t * 10)).toBeNull();
  });

  it("measures from A to B, whichever was clicked first, then starts over", () => {
    let m: [number | null, number | null] = [null, null];
    m = placeMeasure(m, 50);
    expect(m).toEqual([50, null]);
    m = placeMeasure(m, 20);
    expect(m).toEqual([20, 50]);
    expect(placeMeasure(m, 70)).toEqual([70, null]);
  });

  it("takes the short way round for a heading's change", () => {
    const m = { n: 2, min: null, max: null, mean: null, a: 350, b: 10 };
    expect(deltaOf(m)).toBe(-340);
    expect(deltaOf(m, 360)).toBe(20);
    expect(deltaOf({ ...m, b: null }, 360)).toBeNull();
  });

  it("writes time differences", () => {
    expect(fmtDelta(3.42)).toBe("+3.4 s");
    expect(fmtDelta(-0.254)).toBe("−0.25 s");
    expect(fmtDelta(65)).toBe("+1:05.0");
  });

  it("filters messages by severity, time and text", () => {
    const none = { warnings: false, range: null, text: "" };
    expect(filterEvents(events, none)).toHaveLength(6);
    expect(filterEvents(events, { ...none, warnings: true }).map((e) => e.t)).toEqual([10, 20, 30, 40]);
    expect(filterEvents(events, { ...none, range: [15, 30] }).map((e) => e.t)).toEqual([20, 30]);
    expect(filterEvents(events, { ...none, text: " ahrs" }).map((e) => e.t)).toEqual([20]);
  });
});

describe("the line between two panels", () => {
  it("grows the panel before it when dragged right or down, the one after it the other way", () => {
    expect(growsForward("x", true, false)).toBe(1);
    expect(growsForward("x", false, false)).toBe(-1);
    expect(growsForward("y", true, false)).toBe(1);
    expect(growsForward("y", false, false)).toBe(-1);
  });

  it("follows the pointer in right-to-left languages, where left is after", () => {
    expect(growsForward("x", true, true)).toBe(-1);
    expect(growsForward("x", false, true)).toBe(1);
    expect(growsForward("y", true, true)).toBe(1);
  });
});

describe("log review pictures", () => {
  it("names the file after the log and the stretch shown", () => {
    expect(pictureName("2026-12-20_20-36-52.tlog", [1427.7, 1522], "png")).toBe("2026-12-20_20-36-52_23m48s-25m22s.png");
    expect(pictureName("a.b.bin", [0, 3725], "csv")).toBe("a.b_0m00s-1h02m05s.csv");
  });

  it("darkens map tiles like the page does", () => {
    // What a browser makes of .mvx-dark-tiles, worked out by hand for greys:
    // white → 0 → 0.06, black → 0.92 → 0.8696, both unchanged by the colour steps.
    const px = new Uint8ClampedArray([255, 255, 255, 255, 0, 0, 0, 255]);
    darken(px);
    expect([...px]).toEqual([15, 15, 15, 255, 222, 222, 222, 255]);
  });
});
