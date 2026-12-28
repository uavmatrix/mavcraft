import { afterEach, describe, expect, it } from "vitest";
import i18n from "../i18n";
import { useApp } from "../lib/store";
import { createHudPainter, hudLabels } from "./Hud";

/** Every text the HUD writes with its place: a canvas where a letter is 0.6 of the text size wide. */
function drawnTexts(w: number, h: number) {
  const out: { text: string; left: number; right: number; y: number }[] = [];
  const state: Record<string, unknown> = { font: "10px mono", textAlign: "left" };
  const size = () => parseFloat(/([\d.]+)px/.exec(String(state.font))?.[1] ?? "10");
  const width = (t: string) => t.length * size() * 0.6;
  const special: Record<string, unknown> = {
    measureText: (t: string) => ({ width: width(t), actualBoundingBoxAscent: size() * 0.7, actualBoundingBoxDescent: 0 }),
    fillText: (text: string, x: number, y: number) => {
      const tw = width(text);
      const left = state.textAlign === "center" ? x - tw / 2 : state.textAlign === "right" ? x - tw : x;
      out.push({ text, left, right: left + tw, y });
    },
    createLinearGradient: () => ({ addColorStop: () => {} }),
  };
  const ctx = new Proxy(state, {
    get: (s, k: string) => special[k] ?? (k in s ? s[k] : () => undefined),
    set: (s, k: string, v) => ((s[k] = v), true),
  }) as unknown as CanvasRenderingContext2D;
  createHudPainter()(ctx, w, h, performance.now(), "full", true, hudLabels(i18n.t, []), { sample: true });
  return out;
}

const say = (text: string) => useApp.setState({ messages: [{ severity: 4, text, t_ms: 0 }] });
const find = (all: ReturnType<typeof drawnTexts>, start: string) => all.find((d) => d.text.startsWith(start))!;
const LONG = "Arming denied: Resolve system health failures first";

afterEach(() => useApp.setState({ messages: [] }));

describe("the last message on the HUD", () => {
  it("stays on the bottom line when it fits between the battery and the GPS", () => {
    say("Takeoff");
    const all = drawnTexts(560, 360);
    expect(find(all, "Takeoff").y).toBe(find(all, "Bat").y);
  });

  it("goes above the battery and GPS texts that it would run over", () => {
    say(LONG);
    const all = drawnTexts(560, 360);
    const m = find(all, LONG);
    for (const d of [find(all, "Bat"), find(all, "GPS"), find(all, "Home")]) {
      const apart = m.left > d.right || m.right < d.left || Math.abs(m.y - d.y) >= 14;
      expect(apart, d.text).toBe(true);
    }
    expect(m.y).toBeLessThan(find(all, "Bat").y);
  });
});
