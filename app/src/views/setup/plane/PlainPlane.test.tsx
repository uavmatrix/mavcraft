import { afterEach, describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import i18n from "../../../i18n";
import { useApp } from "../../../lib/store";
import { useWizardUi } from "../../../lib/setupWizard";
import { EscPage } from "../MotorsPage";
import { VtolPage } from "./PlanePages";

function put(cls: string, names: Record<string, number>) {
  const params = Object.fromEntries(Object.entries(names).map(([name, value], index) => [name, { name, value, ptype: 9, index }]));
  const patch = { vehicleSeen: true, params, t: { firmware: "ardupilot", class: cls } as never, profile: { kind: { class: cls, vtol: "no" } } as never };
  useApp.setState(patch);
  Object.assign(useApp.getInitialState(), patch);
}
const wizard = (on: boolean) => {
  useWizardUi.setState({ on });
  Object.assign(useWizardUi.getInitialState(), { on });
};
afterEach(() => wizard(false));

describe("setup pages on a plain fixed-wing", () => {
  it("show no ESC protocol title without a protocol setting", () => {
    put("plane", { Q_ENABLE: 0 });
    expect(renderToStaticMarkup(<EscPage />)).not.toContain(i18n.t("setup.esc.protocol"));
    put("copter", { MOT_PWM_TYPE: 0 });
    expect(renderToStaticMarkup(<EscPage />)).toContain(i18n.t("setup.esc.protocol"));
  });
  it("say press Next about VTOL only in the wizard, which has that button", () => {
    put("plane", { Q_ENABLE: 0 });
    expect(renderToStaticMarkup(<VtolPage />)).not.toContain(i18n.t("plane.vtol.no"));
    wizard(true);
    expect(renderToStaticMarkup(<VtolPage />)).toContain(i18n.t("plane.vtol.no"));
  });
});
