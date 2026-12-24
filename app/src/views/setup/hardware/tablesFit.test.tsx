import { expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import "../../../i18n";
import { ServoTable } from "./ServosPage";
import { SerialPage } from "./SerialPage";

// The columns are wider than a small window: they must scroll, not be cut off.
it.each([
  ["Servo outputs", () => <ServoTable chans={[1]} disabled={false} />],
  ["Serial ports", () => <SerialPage />],
])("the %s table scrolls sideways when its columns don't fit", (_name, page) => {
  const html = renderToStaticMarkup(page());
  expect(html).toMatch(/class="[^"]*overflow-x-auto[^"]*"[^>]*><div class="min-w-min">/);
});
