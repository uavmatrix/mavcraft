// What the Fly view's floating main panel holds. The panel is one box, but the
// swap button, the video and the pop-out windows change what is in it, so
// everything that names or opens it (its chip under "Hidden", its window) asks here.
import type { AppStore } from "./store";
import { hudWindowShown, mainPanelOut } from "./video";
import { isMobile } from "./platform";

export type MainPanelView = "map" | "hud" | "video";

type FlyState = Pick<AppStore, "settings" | "demo" | "detached" | "hudStale" | "hudDetached" | "mapDetached">;

/** Replaying a log: its recording takes the place of live video, when it has one. */
export type ReplayState = { on: boolean; video: boolean };

/** The Fly view has a picture to show: the stream, the demo's camera, or the replayed recording. */
export function flyVideo(s: FlyState, replay: ReplayState): { on: boolean; demoCam: boolean } {
  const real = s.settings.videoAutoStart && !!s.settings.videoUrl && !s.detached.includes(s.settings.videoUrl);
  // Not while the main stream is out with the HUD: the panel leaves the view then, demo or not.
  const demoCam = s.demo && !replay.on && !real && !mainPanelOut(s);
  return { on: replay.on ? replay.video : real || demoCam, demoCam };
}

/** The HUD is in a window of its own: the HUD window, or the main stream's window with the HUD over it. */
export const flyHudAway = (s: FlyState, replay: ReplayState) => hudWindowShown(s) || (!replay.on && mainPanelOut(s));

/**
 * What the main panel holds, or null while the panel is not part of the view:
 * the map is in its own window (the main view takes what the panel had), or the
 * HUD is and there is no video either.
 */
export function mainPanelHolds(s: FlyState, replay: ReplayState): MainPanelView | null {
  const video = flyVideo(s, replay).on;
  if (s.mapDetached || (flyHudAway(s, replay) && !video)) return null;
  // Swapped: the map is the small one. A phone without video keeps the map big.
  if (s.settings.mainView === "video" && (video || !isMobile)) return "map";
  // Video with the HUD over it is the HUD. It is only the camera while the overlay is off
  // (the HUD has a panel of its own then) or the HUD is in its own window.
  return video && (s.settings.hudOverVideo === "off" || hudWindowShown(s)) ? "video" : "hud";
}

/** The HUD has a panel of its own only beside video without the overlay. */
export const hudPanelInView = (s: FlyState, replay: ReplayState) =>
  flyVideo(s, replay).on && s.settings.hudOverVideo === "off" && !hudWindowShown(s);
