// ArduPilot's geofence only keeps to the parts in FENCE_TYPE; a plane starts with the drawn zones alone.
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import "../i18n";
import { useApp } from "../lib/store";
import { FailsafeSettings } from "./Failsafe";
import { SetupCards } from "./ParamControls";

const params = (names: Record<string, number>) => Object.fromEntries(Object.entries(names).map(([name, value], index) => [name, { name, value, ptype: 9, index }]));

/** On or off of each fence part's switch, by its label, on the Setup page or in the Safety drawer. */
function parts(values: Record<string, number>, page: boolean) {
  const row = /title="FENCE_TYPE"[^>]*>([^<]+)<.*?<button data-on="(true|false)"/g;
  return Object.fromEntries([...html(values, page, "plane").matchAll(row)].map((m) => [m[1], m[2] === "false"]));
}

function html(values: Record<string, number>, page: boolean, cls: string) {
  const patch = { vehicleSeen: true, params: params(values), t: { firmware: "ardupilot" } as never, profile: { kind: { class: cls, vtol: "no" } } as never };
  useApp.setState(patch);
  // Server rendering reads zustand's initial state.
  Object.assign(useApp.getInitialState(), patch);
  return renderToStaticMarkup(<SetupCards.Provider value={page}><FailsafeSettings /></SetupCards.Provider>);
}

describe("geofence parts", () => {
  for (const page of [true, false]) {
    it(`shows what FENCE_TYPE keeps to ${page ? "on the Setup page" : "in the drawer"}`, () => {
      const all = { FENCE_ENABLE: 1, FENCE_ALT_MAX: 100, FENCE_RADIUS: 300, FENCE_ACTION: 1 };
      expect(parts({ ...all, FENCE_TYPE: 4 }, page)).toEqual({ "Max altitude": false, Radius: false, "Keep in / Keep out": true });
      expect(parts({ ...all, FENCE_TYPE: 11 }, page)).toEqual({ "Max altitude": true, Radius: true, "Keep in / Keep out": false });
    });
  }
  it("has no ceiling for a rover, and nothing without FENCE_TYPE", () => {
    expect(parts({ FENCE_ENABLE: 1, FENCE_RADIUS: 300, FENCE_TYPE: 6 }, true)).toEqual({ Radius: true, "Keep in / Keep out": true });
    expect(parts({ FENCE_ENABLE: 1, FENCE_RADIUS: 300 }, true)).toEqual({});
  });
  for (const page of [true, false]) {
    it(`offers a sub no fence action ${page ? "on the Setup page" : "in the drawer"}: ArduSub has none`, () => {
      const all = { FENCE_ENABLE: 1, FENCE_TYPE: 7, FENCE_ALT_MAX: 100, FENCE_RADIUS: 300, FENCE_ACTION: 1 };
      expect(html(all, page, "copter")).toContain('title="FENCE_ACTION"');
      const sub = html(all, page, "sub");
      expect(sub).toContain("ArduSub only logs this");
      expect(sub).not.toContain('title="FENCE_ACTION"');
    });
  }
  it("still says when a sub's fence is off", () => {
    const off = html({ FENCE_ENABLE: 0, FENCE_TYPE: 7, FENCE_ALT_MAX: 100, FENCE_RADIUS: 300, FENCE_ACTION: 1 }, true, "sub");
    expect(off).toContain("Off: the geofence is turned off below");
    expect(off).not.toContain("ArduSub only logs this");
  });
});
