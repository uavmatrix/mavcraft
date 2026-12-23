import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import "../i18n";
import { DetachedMap } from "./DetachedMap";

vi.mock("./FlyMap", () => ({ FlyMap: () => null }));
vi.mock("./WindowShell", () => ({ PopoutShell: ({ children }: { children: React.ReactNode }) => <main>{children}</main> }));

it("keeps the 2D/3D switch and + Gadget in one row, so none covers the other", () => {
  const html = renderToStaticMarkup(<DetachedMap />);
  const chip = html.indexOf("data-view3d");
  const add = html.indexOf("data-add-gadget");
  expect(chip).toBeGreaterThan(0);
  expect(add).toBeGreaterThan(chip);
  // Neither is placed on its own: the row does it.
  expect(/class="[^"]*absolute[^"]*"[^>]*data-(view3d|add-gadget)/.test(html)).toBe(false);
  expect(/data-add-gadget="[^"]*" class="[^"]*absolute/.test(html)).toBe(false);
});
