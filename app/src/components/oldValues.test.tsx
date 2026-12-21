import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import "../i18n";
import { useApp } from "../lib/store";
import { GadgetLayer } from "./Gadgets";

// Server rendering reads zustand's initial state, so the test sets that one.
function render(app: object) {
  const init = useApp.getInitialState();
  const at = { x: 0, y: 0, w: 200, h: 100 };
  const gadgets = [
    { id: "a", kind: "readout" as const, field: "alt_rel", ...at },
    { id: "b", kind: "quick" as const, field: "", fields: ["groundspeed"], ...at },
  ];
  Object.assign(init, { vehicleLost: false, telemetryStale: false, ...app, settings: { ...init.settings, gadgets } });
  return renderToStaticMarkup(<GadgetLayer />);
}

describe("gadgets after the link goes quiet", () => {
  it("dim their last values, which are not the present ones", () => {
    expect(render({})).not.toContain("data-old");
    expect(render({ telemetryStale: true }).match(/data-old/g)).toHaveLength(2);
    expect(render({ vehicleLost: true }).match(/data-old/g)).toHaveLength(2);
  });
});
