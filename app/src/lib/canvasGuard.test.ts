import { describe, expect, it } from "vitest";
import { guardCanvas } from "./canvasGuard";

/** Leaflet's L.Canvas in miniature: the parts the guard wraps. */
function fakeCanvas() {
  const calls: string[] = [];
  const proto = {
    _redraw(this: { _ctx?: { clearRect: () => void }; _redrawRequest?: number | null }) {
      this._redrawRequest = null;
      this._ctx!.clearRect();
      calls.push("drawn");
    },
    _destroyContainer(this: { _ctx?: unknown }) {
      delete this._ctx;
    },
  };
  return { proto, calls };
}

describe("guardCanvas", () => {
  it("skips a redraw after the renderer left its map instead of throwing", () => {
    const { proto, calls } = fakeCanvas();
    const r = Object.create(proto);
    r._ctx = { clearRect: () => {} };
    r._redrawRequest = 7;
    r._destroyContainer();
    expect(() => r._redraw()).toThrow(); // Leaflet as shipped
    guardCanvas(proto);
    expect(() => r._redraw()).not.toThrow();
    expect(calls).toEqual([]);
  });

  it("still draws while it has a context, and forgets a cancelled frame", () => {
    const { proto, calls } = fakeCanvas();
    guardCanvas(proto);
    guardCanvas(proto); // twice is harmless
    const r = Object.create(proto);
    r._ctx = { clearRect: () => {} };
    r._redraw();
    expect(calls).toEqual(["drawn"]);
    r._redrawRequest = 12;
    r._destroyContainer();
    expect(r._redrawRequest).toBeNull();
  });
});
