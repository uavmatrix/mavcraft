import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import "../../../i18n";
import { useApp } from "../../../lib/store";
import { Px4ArmingPage, Px4ModesPage } from "./ModesPage";

const p = (names: Record<string, number>) => Object.fromEntries(Object.entries(names).map(([name, value], index) => [name, { name, value, ptype: 9, index }]));
const PARAMS = p({ RC_MAP_FLTMODE: 0, RC_MAP_ARM_SW: 0, RC_MAP_GEAR_SW: 0, RC_MAP_TRANS_SW: 0, COM_DISARM_LAND: 2, MIS_TAKEOFF_ALT: 2.5, MPC_XY_CRUISE: 5 });

function put(cls: string, vtol = "no") {
  const patch = { vehicleSeen: true, params: PARAMS, t: { firmware: "px4" } as never, profile: { kind: { class: cls, vtol } } as never };
  useApp.setState(patch);
  Object.assign(useApp.getInitialState(), patch);
}

describe("PX4 modes and arming pages", () => {
  it("leave out aircraft-only switches and settings on a rover", () => {
    put("rover");
    const modes = renderToStaticMarkup(<Px4ModesPage />);
    expect(modes).toContain("RC_MAP_ARM_SW");
    expect(modes).not.toContain("RC_MAP_GEAR_SW");
    expect(modes).not.toContain("RC_MAP_TRANS_SW");
    const arming = renderToStaticMarkup(<Px4ArmingPage />);
    expect(arming).toContain("COM_DISARM_LAND");
    expect(arming).not.toContain("MIS_TAKEOFF_ALT");
    expect(arming).not.toContain("MPC_XY_CRUISE");
  });
  it("show the transition switch only on a VTOL", () => {
    put("copter");
    expect(renderToStaticMarkup(<Px4ModesPage />)).not.toContain("RC_MAP_TRANS_SW");
    expect(renderToStaticMarkup(<Px4ArmingPage />)).toContain("MIS_TAKEOFF_ALT");
    put("plane", "yes");
    const vtol = renderToStaticMarkup(<Px4ModesPage />);
    expect(vtol).toContain("RC_MAP_TRANS_SW");
    expect(vtol).toContain("RC_MAP_GEAR_SW");
  });
});
