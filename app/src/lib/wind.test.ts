import { describe, expect, it } from "vitest";
import { fmtWindFrom, fmtWindSpeed, windOf, windRelative, windSpots, windTo } from "./wind";
import { UNIT_PRESETS } from "./units";

describe("wind", () => {
  it("is missing until the vehicle reports one", () => {
    expect(windOf(null)).toBeNull();
    expect(windOf({ has_wind: false, wind_dir: 90, wind_speed: 3 })).toBeNull();
    expect(windOf({ has_wind: true, wind_dir: NaN, wind_speed: 3 })).toBeNull();
    expect(windOf({ has_wind: true, wind_dir: -90, wind_speed: 3 })).toEqual({ from: 270, speed: 3 });
  });

  it("points where the wind blows to", () => {
    expect(windTo(270)).toBe(90);
    expect(windTo(0)).toBe(180);
    expect(windTo(200)).toBe(20);
  });

  it("is relative to the nose on the HUD", () => {
    // Flying north into a northerly: headwind, arrow down.
    expect(windRelative(0, 0)).toBe(180);
    // Flying east with a westerly behind: tailwind, arrow up.
    expect(windRelative(270, 90)).toBe(0);
    // Flying north with a westerly: blows from the left, arrow to the right.
    expect(windRelative(270, 0)).toBe(90);
  });

  it("uses the speed unit", () => {
    expect(fmtWindSpeed(5, UNIT_PRESETS.metric)).toBe("5.0 m/s");
    expect(fmtWindSpeed(5, UNIT_PRESETS.aviation)).toBe("9.7 kn");
    expect(fmtWindSpeed(5, UNIT_PRESETS.imperial)).toBe("11.2 mph");
    expect(fmtWindSpeed(5, { ...UNIT_PRESETS.metric, speed: "km/h" })).toBe("18 km/h");
  });

  it("writes the direction like a weather report", () => {
    expect(fmtWindFrom(5)).toBe("005°");
    expect(fmtWindFrom(359.7)).toBe("000°");
    expect(fmtWindFrom(270)).toBe("270°");
  });

  it("puts the arrow and speed on the upwind side, clear of the label", () => {
    const chip = { w: 44, h: 14 };
    // A westerly: left of the icon, the chip beyond the arrow.
    const w = windSpots(270, 19, chip, false);
    expect(w.arrow[0]).toBeLessThan(-19);
    expect(w.arrow[1]).toBe(0);
    expect(w.text[0]).toBeLessThan(w.arrow[0]);
    // A northerly with a label above the icon: pushed up past the label.
    const label = { x: -40, y: -19 - 4 - 16, w: 80, h: 16 };
    const n = windSpots(0, 19, chip, false, label);
    expect(n.arrow[1] + 9).toBeLessThan(label.y);
    expect(n.text[1] + 7).toBeLessThan(label.y);
    // Without a label it stays close.
    expect(windSpots(0, 19, chip, false).arrow[1]).toBe(-34);
    // Calm: just the chip, also clear of the label.
    const c = windSpots(0, 19, chip, true, label);
    expect(c.text[1] + 7).toBeLessThan(label.y);
  });

  it("keeps a calm chip off the No GPS note under the icon", () => {
    const chip = { w: 34, h: 14 };
    const note = { x: -45, y: 19 + 3, w: 90, h: 15 };
    // Wind from the south: the chip would sit right on the note.
    const near = windSpots(180, 19, chip, true);
    expect(near.text[1] - 7).toBeLessThan(note.y + note.h);
    const c = windSpots(180, 19, chip, true, [null, note]);
    expect(c.text[1] - 7).toBeGreaterThan(note.y + note.h);
    // With both a label and the note, clear of each.
    const label = { x: -40, y: -19 - 4 - 16, w: 80, h: 16 };
    const sw = windSpots(200, 19, chip, false, [label, note]);
    const tb = { l: sw.text[0] - 17, r: sw.text[0] + 17, t: sw.text[1] - 7, b: sw.text[1] + 7 };
    const clear = (b: typeof note) => tb.r < b.x || tb.l > b.x + b.w || tb.b < b.y || tb.t > b.y + b.h;
    expect(clear(note) && clear(label)).toBe(true);
  });
});
