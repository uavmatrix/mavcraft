import { beforeEach, describe, expect, it, vi } from "vitest";
import { cancelDraw, drawClick, drawHover, drawPreview, finishDraw, startDraw, undoDraw, useDraw, type DrawShape } from "./mapDraw";
import { useGeo } from "./geofence";

const P = [
  { lat: 60, lon: 7 },
  { lat: 60.01, lon: 7 },
  { lat: 60.01, lon: 7.02 },
  { lat: 60, lon: 7.02 },
];
const never = () => false;
const on = (q: { lat: number; lon: number }) => (p: { lat: number; lon: number }) => p.lat === q.lat && p.lon === q.lon;
function begin(shape: DrawShape) {
  const done = vi.fn();
  startDraw({ tool: "grid", shape, color: "#f60", done });
  return done;
}

describe("drawing on the map", () => {
  beforeEach(() => void cancelDraw());

  it("makes an area of the clicked corners, finished on the first one", () => {
    const done = begin("area");
    for (const p of P) expect(drawClick(p, never)).toBe(true);
    drawClick(P[0], on(P[0]));
    expect(done).toHaveBeenCalledWith(P);
    expect(useDraw.getState().job).toBeNull();
  });

  it("finishes on a double-click, but not before there are enough points", () => {
    const done = begin("line");
    drawClick(P[0], never);
    drawClick(P[0], on(P[0]));
    expect(done).not.toHaveBeenCalled();
    drawClick(P[1], never);
    drawClick(P[1], on(P[1]));
    expect(done).toHaveBeenCalledWith([P[0], P[1]]);
  });

  it("does not finish an area of two corners", () => {
    const done = begin("area");
    drawClick(P[0], never);
    drawClick(P[1], never);
    finishDraw();
    expect(done).not.toHaveBeenCalled();
  });

  it("puts no second corner on the first of only two", () => {
    const done = begin("area");
    drawClick(P[0], never);
    drawClick(P[1], never);
    expect(drawClick(P[0], on(P[0]))).toBe(true);
    drawClick(P[2], never);
    drawClick(P[0], on(P[0]));
    expect(done).toHaveBeenCalledWith([P[0], P[1], P[2]]);
  });

  it("takes two clicks for a circle and one for a spot", () => {
    const circle = begin("circle");
    drawClick(P[0], never);
    drawHover(P[1]);
    expect(drawPreview(useDraw.getState()).circle?.r).toBeGreaterThan(1000);
    drawClick(P[1], never);
    expect(circle).toHaveBeenCalledWith([P[0], P[1]]);
    const spot = begin("spot");
    drawClick(P[2], never);
    expect(spot).toHaveBeenCalledWith([P[2]]);
  });

  it("undoes point by point, then puts the tool away", () => {
    begin("area");
    drawClick(P[0], never);
    undoDraw();
    expect(useDraw.getState()).toMatchObject({ pts: [] });
    expect(useDraw.getState().job).not.toBeNull();
    undoDraw();
    expect(useDraw.getState().job).toBeNull();
  });

  it("leaves clicks alone when nothing is drawn, and stops when another list opens", () => {
    expect(drawClick(P[0], never)).toBe(false);
    begin("area");
    useGeo.setState({ layer: "fence" });
    expect(useDraw.getState().job).toBeNull();
    useGeo.setState({ layer: "mission" });
  });
});
