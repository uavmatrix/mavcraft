import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import i18n from "../i18n";
import { useKnownDrones, type KnownDrone } from "../lib/knownDrones";
import { StartView } from "./StartView";

const drone = (n: number): KnownDrone => ({ link: `tcpout:10.0.0.${n}:5760`, sysid: 1, name: `Falcon ${n}`, icon: "quad", class: "copter", model: null, color: "#f97316", seen: 1000 - n, battery: 80, aircraft: "", setup: [] });
const html = (drones: number) => {
  // A static render reads a store as it was created.
  Object.assign(useKnownDrones.getInitialState(), { list: Array.from({ length: drones }, (_, i) => drone(i + 1)) });
  return renderToStaticMarkup(<StartView />);
};
const all = (n: number) => i18n.t("start.showAll", { n });

it("offers every drone it knows: the first six, and the rest behind Show all", () => {
  const six = html(6);
  for (let n = 1; n <= 6; n++) expect(six).toContain(`Falcon ${n}`);
  expect(six).not.toContain("start-show-all");
  const nine = html(9);
  expect(nine).not.toContain("Falcon 9");
  expect(nine).toContain("start-show-all");
  expect(nine).toContain(all(9));
});
