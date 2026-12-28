import { afterEach, describe, expect, it } from "vitest";
import i18n from "../i18n";
import { messageRow } from "../lib/hudLayout";
import type { HudElStyle } from "../lib/hudLayout";
import { useApp } from "../lib/store";
import { createHudPainter, hudLabels } from "./Hud";

type Drawn = { text: string; left: number; right: number; top: number; bottom: number };

/** Every text and rounded box the HUD draws, with its place: a canvas where a letter is 0.6 of the text size wide. */
function drawHud(w: number, h: number) {
  const texts: Drawn[] = [];
  const boxes: Drawn[] = [];
  let state: Record<string, unknown> = { font: "10px mono", textAlign: "left", k: 1, dx: 0, dy: 0 };
  const saved: Record<string, unknown>[] = [];
  const n = (k: string) => state[k] as number;
  const size = () => parseFloat(/([\d.]+)px/.exec(String(state.font))?.[1] ?? "10");
  const width = (t: string) => t.length * size() * 0.6;
  const at = (text: string, x: number, y: number, bw: number, bh: number): Drawn => {
    const left = x * n("k") + n("dx");
    const top = y * n("k") + n("dy");
    return { text, left, right: left + bw * n("k"), top, bottom: top + bh * n("k") };
  };
  const special: Record<string, unknown> = {
    save: () => saved.push({ ...state }),
    restore: () => (state = saved.pop() ?? state),
    translate: (x: number, y: number) => {
      state.dx = n("dx") + x * n("k");
      state.dy = n("dy") + y * n("k");
    },
    scale: (k: number) => (state.k = n("k") * k),
    measureText: (t: string) => ({ width: width(t), actualBoundingBoxAscent: size() * 0.7, actualBoundingBoxDescent: 0 }),
    fillText: (text: string, x: number, y: number) => {
      const tw = width(text);
      const left = state.textAlign === "center" ? x - tw / 2 : state.textAlign === "right" ? x - tw : x;
      texts.push(at(text, left, y - size() * 0.75, tw, size() * 0.75));
    },
    roundRect: (x: number, y: number, bw: number, bh: number) => boxes.push(at("", x, y, bw, bh)),
    createLinearGradient: () => ({ addColorStop: () => {} }),
  };
  const ctx = new Proxy(
    {},
    {
      get: (_, k: string) => special[k] ?? (k in state ? state[k] : () => undefined),
      set: (_, k: string, v) => ((state[k] = v), true),
    },
  ) as unknown as CanvasRenderingContext2D;
  createHudPainter()(ctx, w, h, performance.now(), "full", true, hudLabels(i18n.t, []), { sample: true });
  return { boxes, find: (start: string) => texts.find((d) => d.text.startsWith(start))! };
}

const apart = (a: Drawn, b: Drawn) => a.left > b.right || a.right < b.left || a.top >= b.bottom || a.bottom <= b.top;
const say = (text: string) => useApp.setState({ messages: [{ severity: 4, text, t_ms: 0 }] });
const settings = useApp.getState().settings;
const layout = (els: Record<string, HudElStyle>, hidden: string[] = []) =>
  useApp.setState({ settings: { ...settings, hudLayouts: { copter: { hidden, els, values: [] } } } as typeof settings });

const LONG = "Arming denied: Resolve system health failures first";
const WIDE = "Preflight Fail: Low remaining battery capacity, charge it before the next flight";

afterEach(() => useApp.setState({ messages: [], settings }));

describe("the last message on the HUD", () => {
  it("stays on the bottom line when it fits between the battery and the GPS", () => {
    say("Takeoff");
    const hud = drawHud(560, 360);
    expect(hud.find("Takeoff").bottom).toBe(hud.find("Bat ").bottom);
  });

  it.each([LONG, WIDE])("goes above the texts it would run over: %s", (text) => {
    say(text);
    const hud = drawHud(560, 360);
    const m = hud.find(text);
    for (const other of ["Bat ", "Bat2", "GPS", "Home", "EKF", "VIBE"]) expect(apart(m, hud.find(other)), other).toBe(true);
  });

  it("goes above the EKF and VIBE pills when they are right above one battery", () => {
    layout({}, ["battery2"]);
    say(WIDE);
    const hud = drawHud(560, 360);
    const m = hud.find(WIDE);
    for (const other of ["Bat ", "GPS", "Home", "EKF", "VIBE"]) expect(apart(m, hud.find(other)), other).toBe(true);
  });

  it("keeps off a battery text made bigger in its place", () => {
    layout({ battery: { k: 1.5 } }, ["battery2"]);
    say(LONG);
    const hud = drawHud(560, 360);
    expect(apart(hud.find(LONG), hud.find("Bat "))).toBe(true);
  });

  it("stays on the bottom line when the battery was moved away, and where the user put it", () => {
    layout({ battery: { x: 0.2, y: 0.4 }, gps: { x: 0.8, y: 0.4 } });
    say(LONG);
    expect(drawHud(560, 360).find(LONG).bottom).toBe(350);
    layout({ messages: { x: 0.5, y: 0.5 } });
    expect(drawHud(560, 360).find(LONG).bottom).toBeLessThan(200);
  });

  it("takes its background along", () => {
    layout({ messages: { bg: 0.6 } });
    say(LONG);
    const hud = drawHud(560, 360);
    const m = hud.find(LONG);
    expect(hud.boxes.some((b) => b.right - b.left > 300 && b.top <= m.top && b.bottom >= m.bottom)).toBe(true);
  });
});

describe("the line for the last message", () => {
  const lines = [
    { left: 200, right: 400 },
    { left: 100, right: 500 },
  ];
  it("is the lowest one with room, or the one above them all", () => {
    expect(messageRow(250, 350, lines)).toBe(0);
    expect(messageRow(150, 450, lines)).toBe(1);
    expect(messageRow(50, 550, lines)).toBe(2);
  });
  it("is never the bottom one on a phone", () => {
    expect(messageRow(250, 350, lines, 1)).toBe(1);
  });
});
