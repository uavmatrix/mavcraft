import { describe, expect, it } from "vitest";
import { NO_SWAP, swapsOnDoubleClick } from "./swapView";

/** A stand-in element whose ancestors match `inside` (selector parts). */
const at = (...inside: string[]) => ({ closest: (sel: string) => (sel.split(", ").some((p) => inside.includes(p)) ? {} : null) }) as unknown as EventTarget;

describe("swapsOnDoubleClick", () => {
  it("swaps on the picture, the HUD and the map itself", () => {
    expect(swapsOnDoubleClick(at("canvas"))).toBe(true);
    expect(swapsOnDoubleClick(at(".leaflet-tile"))).toBe(true);
    expect(swapsOnDoubleClick(null)).toBe(true);
  });
  it("leaves controls, map markers and tap to aim alone", () => {
    for (const part of ["button", "[role=slider]", "[data-no-swap]", ".leaflet-marker-icon", ".leaflet-interactive", ".leaflet-control", "[data-tap-aim]", "[data-over-target]"]) {
      expect(NO_SWAP.split(", ")).toContain(part);
      expect(swapsOnDoubleClick(at(part))).toBe(false);
    }
  });
});
