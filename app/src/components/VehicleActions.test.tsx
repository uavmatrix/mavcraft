import { afterAll, describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import "../i18n";
import { FoldScope } from "./Fold";
import { VehicleActions } from "./VehicleActions";
import { useApp } from "../lib/store";
import type { VehicleProfile } from "../lib/core";
import { sampleTelemetry } from "../lib/hudLayout";

const drawer = () =>
  renderToStaticMarkup(
    <FoldScope.Provider value="vehicle">
      <VehicleActions />
    </FoldScope.Provider>,
  );

describe("Vehicle drawer sections", () => {
  // Flight modes are a flight control: folding them away by default meant an
  // extra tap to change mode (and the app smoke test could not find Guided).
  it("opens Actions and Flight modes by default, folds the rest", () => {
    const html = drawer();
    const open = (id: string) => new RegExp(`data-fold="vehicle\\.${id}" data-open="true"`).test(html);
    expect(open("actions")).toBe(true);
    expect(open("modes")).toBe(true);
    expect(open("health")).toBe(false);
    expect(open("setup")).toBe(false);
  });
});

describe("traditional helicopter", () => {
  const profile: VehicleProfile = {
    kind: { firmware: "ardupilot", class: "copter", vtol: "no" },
    modes: [],
    commands: { supported: true, rtl: "RTL", land: { type: "mode", mode: "LAND" }, hold: "LOITER", mission: "AUTO", takeoff: "guided_nav_takeoff", takeoff_mode: null, aux_functions: true, follow: null, orbit: null, pause_in: [], change_alt: true, speed: "ground", speed_modes: [], go_around: false },
  };
  // Server rendering reads zustand's initial state, so the test sets both (and puts them back).
  const initial = { ...useApp.getInitialState() };
  afterAll(() => {
    useApp.setState(initial);
    Object.assign(useApp.getInitialState(), initial);
  });
  const set = (heli: boolean) => {
    const patch = {
      vehicleSeen: true,
      t: { ...sampleTelemetry(0), sysid: 1, firmware: "ardupilot", class: "copter", armed: false, cpu_load: 20, link_loss_pct: 0, link_msgs_per_s: 40, vibe_x: 5, vibe_y: 5, vibe_z: 5 },
      profile,
      params: heli ? { H_RSC_MODE: { value: 1 }, H_SW_TYPE: { value: 0 } } : { FRAME_CLASS: { value: 1 } },
    } as never;
    useApp.setState(patch);
    Object.assign(useApp.getInitialState(), patch);
  };
  const button = (html: string, attr: string) => html.match(new RegExp(`<button[^>]*${attr}[^>]*>`))?.[0] ?? "";

  // ArduCopter heli refuses to arm with the RC motor interlock on and can't lift off until it is on and the rotor has run up.
  it("offers no one-click arm and take off, and says how to run up the rotor", () => {
    set(true);
    const html = drawer();
    expect(button(html, "data-arm-takeoff")).toContain("disabled");
    expect(button(html, "data-arm-mission")).toContain("disabled");
    expect(html).toContain("data-heli-runup");
  });

  it("keeps arm and take off on a multicopter", () => {
    set(false);
    const html = drawer();
    expect(button(html, "data-arm-takeoff")).not.toContain("disabled");
    expect(html).not.toContain("data-heli-runup");
  });
});
