import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import "../i18n";
import { useApp } from "../lib/store";
import { NoBatteryMonitor } from "./Failsafe";

function render(value: number) {
  const patch = { vehicleSeen: true, params: { BATT_MONITOR: { name: "BATT_MONITOR", value, ptype: 2, index: 0 } }, t: { firmware: "ardupilot" } as never };
  useApp.setState(patch);
  Object.assign(useApp.getInitialState(), patch);
  return renderToStaticMarkup(<NoBatteryMonitor />);
}

describe("battery failsafe without its thresholds", () => {
  it("says the monitor is off only when it is", () => {
    expect(render(0)).toContain("BATT_MONITOR is 0");
    expect(render(4)).not.toContain("BATT_MONITOR is 0");
  });
});
