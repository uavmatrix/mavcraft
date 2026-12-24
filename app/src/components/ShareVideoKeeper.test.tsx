// What keeps running off screen while another page than Fly is open. Tests run
// without WebCodecs, like a webview that can't decode video itself.
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import "../i18n";
import { useHudOut } from "../lib/hudOutput";
import { useApp } from "../lib/store";
import { hasWebCodecs } from "../lib/videoSink";
import { ShareVideoKeeper } from "./ShareVideoKeeper";

/** Server rendering reads zustand's initial state, not the current one, so set both. */
function kept(out: { running: boolean; content?: "video" | "hud" }, videoUrl = "udp://0.0.0.0:5600") {
  useHudOut.setState(out);
  Object.assign(useHudOut.getInitialState(), out);
  const app = { view: "plan" as const, settings: { ...useApp.getState().settings, videoUrl, videoAutoStart: true } };
  useApp.setState(app);
  Object.assign(useApp.getInitialState(), app);
  return renderToStaticMarkup(<ShareVideoKeeper />);
}

describe("the main video with another page open", () => {
  it("goes on for a video only output where the webview can't decode it", () => {
    expect(hasWebCodecs).toBe(false);
    expect(kept({ running: true, content: "video" })).toContain("kept-view");
  });

  it("stops when no output needs it", () => {
    expect(kept({ running: true, content: "hud" })).toBe("");
    expect(kept({ running: false, content: "video" })).toBe("");
  });
});
