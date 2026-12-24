import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import "../i18n";
import { useApp } from "../lib/store";

vi.mock("../lib/platform", async (load) => ({ ...(await load<typeof import("../lib/platform")>()), isMobile: true, isPhone: true }));
const { VideoMenu } = await import("./VideoMenu");

describe("the video menu on a phone", () => {
  beforeEach(() => void Object.assign(useApp.getInitialState(), { videoMenu: { x: 100, y: 100 } }));

  it("scrolls inside the screen instead of running off its top", () => {
    const cls = renderToStaticMarkup(<VideoMenu />).match(/data-video-menu[^>]*class="([^"]*)"/)![1];
    expect(cls).toContain("overflow-y-auto");
    expect(cls).toMatch(/max-h-/);
  });

  it("offers nothing that needs a second window", () => {
    const html = renderToStaticMarkup(<VideoMenu />);
    expect(html).toContain("Record");
    for (const text of ["in a window", "Full screen"]) expect(html).not.toContain(text);
  });
});
