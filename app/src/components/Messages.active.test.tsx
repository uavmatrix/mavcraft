import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import "../i18n";
import { useApp } from "../lib/store";
import { groupRows, type LogItem, type Silence } from "../lib/messageLog";
import { ActiveNow } from "./Messages";

function render(battery_remaining: number, items: LogItem[] = [], vehicleLost = false, silences: Silence[] = []) {
  const patch = { connected: true, vehicleSeen: true, vehicleLost, t: { sysid: 1, armed: true, gps_fix: 6, gps_sats: 12, battery_remaining, battery_voltage: 12.6 } as never };
  useApp.setState(patch);
  Object.assign(useApp.getInitialState(), patch);
  return renderToStaticMarkup(<ActiveNow rows={groupRows(items, true, 60_000)} silences={silences} onPick={() => {}} />);
}

describe("Active now and the battery", () => {
  it("keeps a critical battery in view long after its alert was logged", () => {
    const html = render(4, [{ id: 1, severity: 1, text: "Battery critical, 14 percent", at: Date.now() - 120_000, source: "alert", sysid: 1, battery: true }]);
    expect(html).toContain("Battery critical, 4 percent");
    expect(html).not.toContain("14 percent");
    expect(html).not.toContain("Nothing needs attention");
  });

  it("shows that the pilot silenced it, at whatever percentage", () => {
    const silence: Silence = { text: "Battery critical, 14 percent", sysid: 1, until: Date.now() + 240_000 } as Silence;
    expect(render(4, [], false, [silence])).toContain("data-silenced");
    expect(render(4)).not.toContain("data-silenced");
  });

  it("says nothing about a battery that is fine, unknown or was last heard before the link was lost", () => {
    expect(render(80)).toContain("Nothing needs attention");
    expect(render(-1)).toContain("Nothing needs attention");
    expect(render(4, [], true)).not.toContain("Battery critical");
  });
});
