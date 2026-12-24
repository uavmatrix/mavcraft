// What the Video drawer says about a camera that does not play.
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import "../i18n";
import { useApp } from "../lib/store";
import { Drawer } from "./Drawers";

/** Server rendering reads zustand's initial state, not the current one, so set both. */
function drawer(videoState: string, videoDetail: string | null) {
  const s = useApp.getState();
  const patch = { drawer: "video" as const, videoState, videoDetail, settings: { ...s.settings, videoUrl: "rtsp://192.168.1.20/main", videoAutoStart: true } };
  useApp.setState(patch);
  Object.assign(useApp.getInitialState(), patch);
  return renderToStaticMarkup(<Drawer side="right" />);
}

describe("a camera that does not play", () => {
  it("shows why while it keeps trying", () => {
    const html = drawer("video.retrying", "401 Unauthorized\n\nconn: 10.0.0.2:5000");
    expect(html).toContain("401 Unauthorized");
    expect(html).not.toContain("conn:");
    expect(drawer("video.playing", "H264")).not.toContain("401 Unauthorized");
  });

  it("asks for a whole address instead of trying again", () => {
    const html = drawer("video.badUrl", null);
    expect(html).toContain("Start it with rtsp://, udp:// or http://");
    expect(html).not.toContain("Lost video");
  });
});
