import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import "../i18n";
import { starterButtons } from "../lib/actionButtons";
import { GAUGE_PRESETS } from "../lib/instruments";
import type { GadgetKind } from "../lib/store";
import { PRESETS } from "./Gadgets";
import { presetPatch } from "./InstrumentSettings";
import { GadgetPicture, type PictureCfg } from "./GadgetPicture";
import source from "./GadgetPicture.tsx?raw";

const kinds: GadgetKind[] = ["flight", "payload", "delivery", "proximity", "battery", "weather", "dive", "attitude", "compass", "turn", "clock"];
const pictures: PictureCfg[] = [
  ...kinds.map((kind) => ({ kind })),
  { kind: "buttons", buttons: starterButtons(), title: "Panel" },
  ...PRESETS,
  ...GAUGE_PRESETS.map((p) => ({ kind: "gauge" as const, ...presetPatch(p.id) })),
];

describe("gadget pictures", () => {
  it.each(pictures.map((p) => [`${p.kind} ${p.field ?? ""}`, p] as const))("draws %s with no vehicle, inert", (_n, cfg) => {
    const html = renderToStaticMarkup(<GadgetPicture cfg={cfg} example />);
    expect(html).toMatch(/^<div[^>]* inert=""/);
    expect(html.length).toBeGreaterThan(300);
  });

  // The real control panel and flight controls listen for their keyboard shortcuts:
  // drawn as a picture as well, one key press would send the command twice. The
  // delivery controls stop the winch when they close.
  it("never mounts what sends commands or runs a plugin", () => {
    expect(source).not.toMatch(/<(ButtonPanel|FlightGadget|DeliveryGadget|DeliveryControls|PluginGadget)\b|useButtonPresser/);
  });
});
