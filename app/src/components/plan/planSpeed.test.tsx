// The plan's speed only counts its times: a vehicle flies its own until the
// mission sets one. Where points are placed and edited nothing may promise it.
import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import "../../i18n";
import type { MissionItem } from "../../lib/core";
import { useApp } from "../../lib/store";
import { MapHint } from "./MapHint";
import { usePointCard } from "../../lib/planMap";
import { PointCard, type PointEdits } from "./PointCard";

// The page with the map and its number field: only what a field is given matters here.
vi.mock("../../views/PlanView", () => ({ NumInput: ({ value }: { value: number | null }) => <input value={value ?? ""} readOnly /> }));

const row = (seq: number, command: number, o: Partial<MissionItem> = {}): MissionItem => ({ seq, frame: 3, command, param1: 0, param2: 0, param3: 0, param4: 0, x: 48 + seq / 100, y: 15, z: 30, ...o });

/** What the speed field of point `i` shows. */
function speedField(items: MissionItem[], i: number) {
  // The server render reads a store's first state: change that one.
  Object.assign(usePointCard.getInitialState(), { open: true });
  Object.assign(useApp.getInitialState().settings, { planSpeed: 3 });
  const html = renderToStaticMarkup(<PointCard {...({ items } as PointEdits)} i={i} />);
  const tile = html.slice(html.indexOf("Speed to here"));
  return tile.slice(0, tile.indexOf("/>"));
}

describe("the speed in Plan", () => {
  it("is empty on a point's card until the mission sets one", () => {
    expect(speedField([row(0, 16), row(1, 16), row(2, 16)], 2)).toContain('value=""');
    expect(speedField([row(0, 16), row(1, 16), row(2, 178, { param1: 1, param2: 8, frame: 2 }), row(3, 16)], 3)).toContain('value="8"');
  });
  it("isn't among what each new point gets", () => {
    Object.assign(useApp.getInitialState().settings, { planSpeed: 3, defaultWpAlt: 30 });
    const html = renderToStaticMarkup(<MapHint />);
    expect(html).toContain("30 m");
    expect(html).not.toContain("m/s");
  });
});
