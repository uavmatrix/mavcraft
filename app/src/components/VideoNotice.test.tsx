import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("./HudOverlay", () => ({ HudOverlay: () => <i data-testid="hud" />, useVideoLabelSpot: () => undefined }));

import "../i18n";
import { LOST_PICTURE } from "./VideoNotice";
import { VideoView } from "./VideoView";

describe("a camera without a live picture", () => {
  it("dims what is on screen and says why above the HUD", () => {
    for (const url of ["udp://0.0.0.0:5600", "http://cam/video", "capture:0:Cam"]) {
      const html = renderToStaticMarkup(<VideoView url={url} hud="full" />);
      expect(html, url).toMatch(new RegExp(`<(canvas|video) class="[^"]*${LOST_PICTURE}`));
      // Drawn later, so on top.
      expect(html.indexOf("video-notice"), url).toBeGreaterThan(html.indexOf('data-testid="hud"'));
      expect(html, url).toMatch(/video-notice.*bg-black/);
    }
  });
});
