import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import "../i18n";
import { useApp } from "../lib/store";
import { FailsafeSettings } from "./Failsafe";

const p = (names: Record<string, number>) => Object.fromEntries(Object.entries(names).map(([name, value], index) => [name, { name, value, ptype: 9, index }]));
const PARAMS = p({ COM_LOW_BAT_ACT: 3, NAV_RCL_ACT: 2, RTL_RETURN_ALT: 60, RTL_DESCEND_ALT: 30, RTL_LAND_DELAY: 0, RTL_TYPE: 0, MPC_LAND_SPEED: 0.7, GF_ACTION: 1, GF_MAX_HOR_DIST: 0, GF_MAX_VER_DIST: 0 });

function render(cls: string, vtol = "no") {
  const patch = { vehicleSeen: true, params: PARAMS, t: { firmware: "px4" } as never, profile: { kind: { class: cls, vtol } } as never };
  useApp.setState(patch);
  Object.assign(useApp.getInitialState(), patch);
  return renderToStaticMarkup(<FailsafeSettings />);
}

describe("PX4 failsafe page", () => {
  it("shows no return height, descent or landing for a rover", () => {
    const rover = render("rover");
    expect(rover).not.toContain("RTL_RETURN_ALT");
    expect(rover).not.toContain("RTL_DESCEND_ALT");
    expect(rover).not.toContain("RTL_LAND_DELAY");
    expect(rover).not.toContain("GF_MAX_VER_DIST");
  });
  it("keeps them for aircraft", () => {
    const copter = render("copter");
    expect(copter).toContain("RTL_RETURN_ALT");
  });
  it("shows the multicopter landing speed only where it is used", () => {
    expect(render("copter")).toContain("MPC_LAND_SPEED");
    expect(render("plane", "yes")).toContain("MPC_LAND_SPEED");
    expect(render("plane")).not.toContain("MPC_LAND_SPEED");
    expect(render("plane")).toContain("RTL_RETURN_ALT");
  });
});
