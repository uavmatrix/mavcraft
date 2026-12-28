import { beforeEach, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import "../../../i18n";
import { useApp } from "../../../lib/store";
import { sampleTelemetry } from "../../../lib/hudLayout";
import { GimbalPage } from "./GimbalPage";
import { RemoteIdPage } from "./RemoteIdPage";
import { FlowPage } from "./SensorPages";
import { TransponderPage } from "./TransponderPage";

const asked = vi.hoisted(() => [] as { on: boolean; names: string[] }[]);
vi.mock("./common", async (load) => ({
  ...(await load<typeof import("./common")>()),
  useAdded: (on: boolean, names: string[]) => void asked.push({ on, names }),
}));

beforeEach(() => void (asked.length = 0));

/** The page of a vehicle that has every parameter starting with `prefix`, with the switch at `value`. */
function page(Page: () => React.ReactNode, prefix: string, sw: string, value: number) {
  const params = new Proxy({} as Record<string, unknown>, {
    get: (_, n) => (typeof n === "string" && n.startsWith(prefix) ? { name: n, value: n === sw ? value : 0, ptype: 9, index: 0 } : undefined),
  });
  const state = { connected: true, vehicleSeen: true, t: { ...sampleTelemetry(Date.now()), sysid: 1, firmware: "ardupilot" }, params, paramsOf: 1 } as never;
  // Server rendering reads zustand's initial state, not the current one.
  Object.assign(useApp.getInitialState(), state);
  return renderToStaticMarkup(<Page />);
}

// ArduPilot lists these settings only once the switch is on: a page that doesn't
// ask for them then stays half empty until every parameter is read again.
it.each([
  ["Gimbal", GimbalPage, "MNT1_", "MNT1_TYPE"],
  ["Transponder", TransponderPage, "ADSB_", "ADSB_TYPE"],
  ["Remote ID", RemoteIdPage, "DID_", "DID_ENABLE"],
  ["Optical flow", FlowPage, "FLOW_", "FLOW_TYPE"],
] as const)("%s asks for every setting it shows once it is switched on", (_, Page, prefix, sw) => {
  const html = page(Page, prefix, sw, 1);
  const shown = [...html.matchAll(/title="([A-Z0-9_]+)"/g)].map((m) => m[1]).filter((n) => n.startsWith(prefix) && n !== sw);
  expect(shown.length).toBeGreaterThan(3);
  expect(asked).toHaveLength(1);
  expect(asked[0].on).toBe(true);
  expect(shown.filter((n) => !asked[0].names.includes(n))).toEqual([]);

  page(Page, prefix, sw, 0);
  expect(asked[1].on).toBe(false);
});
