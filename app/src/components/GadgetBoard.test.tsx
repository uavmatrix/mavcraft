import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import "../i18n";
import { GadgetBoard } from "./GadgetBoard";

it("keeps the cockpit name, Save and + Gadget in one row, so none covers another", () => {
  const html = renderToStaticMarkup(<GadgetBoard />);
  const row = html.slice(html.indexOf("@container"));
  expect(row.indexOf("<form")).toBeGreaterThan(0);
  expect(row.indexOf("data-add-gadget")).toBeGreaterThan(row.indexOf("<form"));
  // Neither is placed on its own any more: the row does it.
  expect(/<form class="[^"]*absolute/.test(row)).toBe(false);
  expect(/data-add-gadget="[^"]*" class="[^"]*absolute/.test(row)).toBe(false);
});
