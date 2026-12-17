import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

// The HUD itself draws on a canvas: only where it goes matters here.
vi.mock("./Hud", () => ({ Hud: () => <canvas data-hud /> }));

import { HudBox, HudOverlay } from "./HudOverlay";

describe("the HUD over a video", () => {
  it("fills the stream by default (cards, pop-outs, the small panel)", () => {
    const html = renderToStaticMarkup(<HudOverlay mode="full" />);
    expect(html).toContain("inset:0");
    expect(html).toContain("data-hud");
  });

  it("over the main video, takes the part the Fly view leaves clear (off the telemetry strip and the panels)", () => {
    const html = renderToStaticMarkup(
      <HudBox.Provider value={{ x: 440, y: 48, w: 900, h: 640 }}>
        <HudOverlay mode="full" />
      </HudBox.Provider>,
    );
    expect(html).toContain("left:440px;top:48px;width:900px;height:640px");
    expect(html).not.toContain("inset:0");
  });
});
