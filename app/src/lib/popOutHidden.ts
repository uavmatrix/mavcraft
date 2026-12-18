// A minimized Fly view (a chip under "Hidden" in the navigation) straight into
// a window of its own, without first putting it back in the Fly view. The view
// leaves the Hidden list as it opens: while its window is open the Fly view
// leaves it out, and when the window closes it comes back to the Fly view.
import { useApp } from "./store";
import { FLEET_PAGE, openPageWindow, TELEMETRY_PAGE } from "./pageWindows";
import { detachHud, detachMainPanel, detachVideo, setMinimized } from "./video";

/** What popping out a minimized view opens. */
export type PopOutTarget = { kind: "mainPanel" } | { kind: "hud" } | { kind: "page"; key: string } | { kind: "video"; url: string };

/**
 * The window a minimized view opens in. The main panel is the main stream with
 * the HUD over it while video is on, or the HUD alone; a camera tile is its stream.
 */
export function popOutTarget(id: string, videoOn: boolean): PopOutTarget {
  if (id === "mainPanel") return videoOn ? { kind: "mainPanel" } : { kind: "hud" };
  if (id === "hudPanel") return { kind: "hud" };
  if (id === "telemetry") return { kind: "page", key: TELEMETRY_PAGE };
  if (id === "fleetPanel") return { kind: "page", key: FLEET_PAGE };
  return { kind: "video", url: id };
}

/** Open a minimized view in its own window and take it off the Hidden list. */
export async function popOutHidden(id: string) {
  const s = useApp.getState().settings;
  const target = popOutTarget(id, s.videoAutoStart && !!s.videoUrl);
  try {
    if (target.kind === "mainPanel") await detachMainPanel();
    else if (target.kind === "hud") await detachHud();
    else if (target.kind === "page") await openPageWindow(target.key);
    else await detachVideo(target.url);
  } catch (e) {
    useApp.getState().toast("error", String(e));
    return;
  }
  setMinimized(id, false);
}
