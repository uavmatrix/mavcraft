import { afterEach, expect, it, vi } from "vitest";
import { watchCanvasSize } from "./canvasSize";

afterEach(() => vi.unstubAllGlobals());

it("resizes on a new screen density too, each time, and stops", () => {
  const queries: { text: string; on: Set<() => void> }[] = [];
  const disconnect = vi.fn();
  const win = {
    devicePixelRatio: 1,
    matchMedia: (text: string) => {
      const q = { text, on: new Set<() => void>() };
      queries.push(q);
      return { addEventListener: (_: string, f: () => void) => q.on.add(f), removeEventListener: (_: string, f: () => void) => q.on.delete(f) };
    },
  };
  vi.stubGlobal("window", win);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect = disconnect; });
  const resize = vi.fn();
  const stop = watchCanvasSize({} as HTMLElement, resize);
  const change = (dpr: number) => {
    const now = queries.at(-1)!;
    win.devicePixelRatio = dpr;
    [...now.on].forEach((f) => f());
  };
  change(1.5);
  change(2);
  expect(resize).toHaveBeenCalledTimes(2);
  expect(queries.map((q) => q.text)).toEqual(["(resolution: 1dppx)", "(resolution: 1.5dppx)", "(resolution: 2dppx)"]);
  stop();
  expect(disconnect).toHaveBeenCalled();
  expect(queries.every((q) => q.on.size === 0)).toBe(true);
});
