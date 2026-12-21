import { describe, expect, it } from "vitest";
import "../../i18n";
import { norm, numberClips, planAlert, planText, spokenMode, type PackIndex } from "./clips";

const pack = (texts: string[]): PackIndex => ({
  format: 1,
  lang: "en",
  voice: "test",
  name: "Test",
  clips: Object.fromEntries(texts.map((t, i) => [norm(t), `c${i}.mp3`])),
});

const nums = Array.from({ length: 100 }, (_, i) => String(i)).concat(Array.from({ length: 9 }, (_, i) => String((i + 1) * 100)), ["1000", "2000"]);

describe("natural voice", () => {
  it("normalises like the pack generator", () => {
    expect(norm("  Battery low,  25 percent. ")).toBe("battery low,  25 percent".replace(/\s+/g, " "));
    expect(norm("PreArm: Need 3D Fix!")).toBe("prearm: need 3d fix");
    expect(norm("¿Modo Loiter?")).toBe("modo loiter");
  });

  it("says modes by name", () => {
    expect(spokenMode("ALT_HOLD")).toBe("Altitude hold");
    expect(spokenMode("QRTL")).toBe("Q R T L");
    expect(spokenMode("NEW_MODE")).toBe("New mode");
  });

  it("plays a whole sentence when the pack has it", () => {
    const p = pack(["Battery low, 25 percent", "Battery low", "percent", ...nums]);
    expect(planAlert(p, "en", "batteryLowPct", { pct: 25 }, "Battery low, 25 percent")).toEqual([p.clips["battery low, 25 percent"]]);
  });

  it("builds a line from its pieces", () => {
    const p = pack(["Altitude", "above your limit", "metres", ...nums]);
    const files = planAlert(p, "en", "altHigh", { alt: 120, unit: "metres" }, "Altitude 120 metres, above your limit");
    expect(files).toEqual([p.clips["altitude"], p.clips["100"], p.clips["20"], p.clips["metres"], p.clips["above your limit"]]);
  });

  it("gives up on the whole line when a piece is missing", () => {
    const p = pack(["Altitude", "metres", ...nums]);
    expect(planAlert(p, "en", "altHigh", { alt: 120, unit: "metres" }, "Altitude 120 metres, above your limit")).toBeNull();
  });

  it("says thousands and decimals from number clips", () => {
    const p = pack([...nums, "point"]);
    expect(numberClips(p, "en", "1250")).toEqual([p.clips["1000"], p.clips["200"], p.clips["50"]]);
    expect(numberClips(p, "en", "305")).toEqual([p.clips["300"], p.clips["5"]]);
    expect(numberClips(p, "en", "2000")).toEqual([p.clips["2000"]]);
    expect(numberClips(p, "en", "12.5")).toEqual([p.clips["12"], p.clips["point"], p.clips["5"]]);
    expect(numberClips(p, "en", "12000")).toBeNull();
    expect(numberClips(p, "en", "-3")).toBeNull();
  });

  it("matches autopilot messages only whole", () => {
    const p = pack(["GPS Glitch"]);
    expect(planText(p, "GPS glitch")).toEqual([p.clips["gps glitch"]]);
    expect(planText(p, "GPS Glitch: bad")).toBeNull();
  });
});
