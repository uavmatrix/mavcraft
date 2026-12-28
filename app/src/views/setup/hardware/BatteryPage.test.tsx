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

describe("ArduPilot battery page after switching the monitor on", () => {
  const ap = (values: Record<string, number>, paramProgress: { received: number; total: number } | null = null) => {
    const params = Object.fromEntries(Object.entries(values).map(([name, value], index) => [name, { name, value, ptype: 9, index }]));
    const patch = { vehicleSeen: true, params, paramProgress, t: { firmware: "ardupilot" } as never, profile: { kind: { firmware: "ardupilot", class: "copter", vtol: "no" } } as never };
    useApp.setState(patch);
    Object.assign(useApp.getInitialState(), patch);
    return renderToStaticMarkup(<BatteryPage />);
  };
  const on = { BATT_MONITOR: 4, BATT_CAPACITY: 3300, BATT_LOW_VOLT: 10.5 };
  const started = { ...on, BATT_VOLT_PIN: 2, BATT_CURR_PIN: 3, BATT_VOLT_MULT: 10.1, BATT_AMP_PERVLT: 17, BATT_AMP_OFFSET: 0 };

  it("offers the reboot that adds the pins and scales instead of an empty calibration", () => {
    const html = ap(on);
    expect(html).toContain("Reboot now");
    expect(html).not.toContain("Pins and scale");
    expect(html).toContain('title="BATT_LOW_VOLT"');
  });

  it("shows them once the vehicle has them, and doesn't ask for a reboot while they load", () => {
    const html = ap(started);
    expect(html).not.toContain("Reboot now");
    expect(html).toContain('title="BATT_VOLT_MULT"');
    expect(ap(on, { received: 40, total: 900 })).not.toContain("Reboot now");
    useApp.setState({ paramProgress: null });
    Object.assign(useApp.getInitialState(), { paramProgress: null });
  });
});
