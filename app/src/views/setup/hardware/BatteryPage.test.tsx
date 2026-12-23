import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import "../../../i18n";
import { useApp } from "../../../lib/store";
import { BatteryPage } from "./BatteryPage";

function render(values: Record<string, number>) {
  const params = Object.fromEntries(Object.entries(values).map(([name, value], index) => [name, { name, value, ptype: 9, index }]));
  const patch = { vehicleSeen: true, params, t: { firmware: "px4" } as never, profile: { kind: { firmware: "px4", class: "copter", vtol: "no" } } as never };
  useApp.setState(patch);
  // Server rendering reads zustand's initial state.
  Object.assign(useApp.getInitialState(), patch);
  return renderToStaticMarkup(<BatteryPage />);
}

describe("PX4 battery page", () => {
  it("offers a power module only where the board stores its scale", () => {
    expect(render({ BAT1_SOURCE: 0, BAT1_N_CELLS: 4, BAT1_V_DIV: 10.1, BAT1_A_PER_V: 17 })).toContain("AttoPilot 45A");
    // No analog input: 0 is the default source all the same.
    const without = render({ BAT1_SOURCE: 0, BAT1_N_CELLS: 4 });
    expect(without).toContain("BAT1_SOURCE");
    expect(without).not.toContain("AttoPilot 45A");
    expect(render({ BAT1_SOURCE: 1, BAT1_N_CELLS: 4, BAT1_V_DIV: 10.1 })).not.toContain("AttoPilot 45A");
  });
});
