// Every settings section can go back to its defaults, or is listed here with why not.
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import "../i18n";
import { DEFAULT_SETTINGS, useApp, type DrawerId } from "../lib/store";
import { useFleet } from "../lib/fleet";
import { Drawer } from "./Drawers";

/** Sections without the link: they hold what the user added, or have no settings of their own. */
const NONE = [
  // Keys, addresses and styles the user typed in; empty by default.
  "map.tokens", "map.mapbox", "map.custom",
  // The user's own areas, streams, texts and rules.
  "map.offline", "video.source", "video.sources", "alerts.silenced", "alerts.muted", "alerts.warnRules",
  // A smaller limit deletes stored tiles at once, which Undo couldn't bring back.
  "map.cache",
];

function html(id: DrawerId, settings: object = {}): string {
  const patch = { drawer: id, settings: { ...DEFAULT_SETTINGS, ...settings } };
  useApp.setState(patch);
  // Server rendering reads zustand's initial state.
  Object.assign(useApp.getInitialState(), patch);
  return renderToStaticMarkup(<Drawer side="right" />);
}
/** Each section's markup, by its id. */
const sections = (s: string) => Object.fromEntries(s.split('data-fold="').slice(1).map((x) => [x.slice(0, x.indexOf('"')), x]));

describe("Reset to defaults", () => {
  for (const id of ["map", "video", "alerts"] as DrawerId[])
    it(`${id} drawer: every section has it, or a reason not to`, () => {
      const all = sections(html(id));
      expect(Object.keys(all).length).toBeGreaterThan(4);
      const without = Object.keys(all).filter((k) => !all[k].includes('data-testid="reset-section"'));
      expect(without.filter((k) => !NONE.includes(k))).toEqual([]);
      expect(NONE.filter((k) => k in all && !without.includes(k))).toEqual([]);
    });

  it("is dimmed at the defaults, and lights up only where something was changed", () => {
    const changed = (s: string) => [...s.matchAll(/data-testid="reset-section" data-changed="(\w+)"/g)].map((m) => m[1] === "true");
    // ADS-B source, gliders and proximity warning each have their own.
    expect(changed(sections(html("map"))["map.adsb"])).toEqual([false, false, false]);
    expect(changed(sections(html("map", { adsbWarnDist: 10_000 }))["map.adsb"])).toEqual([false, false, true]);
    expect(changed(sections(html("map", { adsbRadiusKm: 100 }))["map.adsb"])).toEqual([true, false, false]);
  });

  it("leaves the ground station ID alone while any drone is armed, not only the active one", () => {
    const button = () => {
      const s = sections(html("link", { gcsSysid: 200 }))["link.advanced"];
      const at = s.indexOf('data-testid="reset-section"');
      return s.slice(at, s.indexOf("</button>", at));
    };
    const fleet = (armed: boolean) => {
      const patch = { vehicles: [{ sysid: 1, active: true, armed: false }, { sysid: 2, active: false, armed }] } as never;
      useFleet.setState(patch);
      Object.assign(useFleet.getInitialState(), patch);
    };
    fleet(false);
    expect(button()).toContain('data-changed="true"');
    expect(button()).not.toContain("disabled=");
    fleet(true);
    expect(button()).toContain("disabled=");
  });
});
