import { expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import "../../i18n";
import { WizardFooter } from "./Wizard";

// The page is narrow beside the 3D drone. Cut to one line, the frame step's
// "A frame change needs a reboot." was gone.
it("shows the whole hint of a step, however narrow the page is", () => {
  const m = { firmware: "ardupilot", cls: "copter", params: { FRAME_CLASS: { value: 1 } }, key: "x", rec: { reviewed: [], skipped: [], hidden: "" }, steps: ["frame", "accel"] } as never;
  const html = renderToStaticMarkup(<WizardFooter m={m} page="frame" />);
  expect(html).toContain("A frame change needs a reboot.");
  expect(html).toMatch(/data-testid="wizard-footer" class="[^"]*\bflex-wrap\b/);
  expect(html).not.toMatch(/\btruncate\b|class="[^"]* h-\[52px\]/);
});
