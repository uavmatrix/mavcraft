import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import "../i18n";
import { useApp } from "../lib/store";
import { FailsafeSettings } from "./Failsafe";
import { SetupCards } from "./ParamControls";

/** The Setup page or the Safety drawer for a plane with these parameters. */
function render(values: Record<string, number>, page: boolean) {
  const params = Object.fromEntries(Object.entries(values).map(([name, value], index) => [name, { name, value, ptype: 9, index }]));
  const patch = { vehicleSeen: true, params, t: { firmware: "ardupilot" } as never, profile: { kind: { class: "plane", vtol: "no" } } as never };
  useApp.setState(patch);
  Object.assign(useApp.getInitialState(), patch);
  return renderToStaticMarkup(<SetupCards.Provider value={page}><FailsafeSettings /></SetupCards.Provider>);
}
const PLANE = { THR_FAILSAFE: 1, FS_SHORT_ACTN: 0, FS_LONG_ACTN: 0, FS_LONG_TIMEOUT: 5 };

describe("how long the radio is lost before a plane's short failsafe", () => {
  for (const page of [true, false]) {
    const where = page ? "on the Setup page" : "in the drawer";
    it(`is RC_FS_TIMEOUT from ArduPlane 4.7, which has no FS_SHORT_TIMEOUT, ${where}`, () => {
      expect(render({ ...PLANE, RC_FS_TIMEOUT: 1 }, page)).toContain('title="RC_FS_TIMEOUT"');
    });
    it(`stays FS_SHORT_TIMEOUT on 4.6 ${where}`, () => {
      const html = render({ ...PLANE, FS_SHORT_TIMEOUT: 1.5, RC_FS_TIMEOUT: 1 }, page);
      expect(html).toContain('title="FS_SHORT_TIMEOUT"');
      expect(html).not.toContain("RC_FS_TIMEOUT");
    });
  }
});
