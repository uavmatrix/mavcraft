import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import "../i18n";

vi.mock("../lib/platform", async (load) => ({ ...(await load<typeof import("../lib/platform")>()), isMobile: true, isPhone: true }));
const { StartView } = await import("./StartView");

it("has Add a drone beside Find vehicle on a phone, once", () => {
  const html = renderToStaticMarkup(<StartView />);
  expect(html.match(/data-testid="[\w-]+"/g)?.slice(1, 3)).toEqual(['data-testid="start-connect"', 'data-testid="start-add"']);
  expect(html.match(/start-add/g)).toHaveLength(1);
});
