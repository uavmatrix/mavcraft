// The HUD drawn over a video stream. Over the Fly view's main video it goes in
// the part of the view that floating cards, the telemetry strip and the
// drawers leave clear (as the HUD does when it is the main view), so none of
// them covers a tape or readout such as the battery line.
import { createContext, useContext, useId, useRef } from "react";
import { Hud } from "./Hud";
import type { HudMode } from "../lib/store";
import { useBlocker, type Rect } from "../lib/placement";

/** Where the HUD goes over the main video, in the stream's own box; null: the whole stream. */
export const HudBox = createContext<Rect | null>(null);

export function HudOverlay({ mode }: { mode: HudMode }) {
  const box = useContext(HudBox);
  return (
    <div className="absolute pointer-events-none" style={box ? { left: box.x, top: box.y, width: box.w, height: box.h } : { inset: 0 }}>
      <Hud mode={mode} transparent />
    </div>
  );
}

/**
 * The main video's name and stats chip in its bottom corner: `on` (the Fly
 * view's main video) keeps the telemetry strip, the cards and the HUD clear of
 * it. Returns the ref to put on the chip. The name and the stats chip take
 * turns there, each under its own key, so one going away can't unregister the
 * other; a chip that is off (a card's) never touches either key.
 */
export function useVideoLabelSpot<T extends HTMLElement>(on: boolean, key: "videoLabel" | "videoStats" = "videoLabel") {
  const ref = useRef<T>(null);
  const none = useRef<T>(null);
  // Off (a card's chip): nothing measured, under a key of its own. With the
  // shared key, measuring nothing would delete the main video's blocker.
  const own = `${key}-off-${useId()}`;
  useBlocker(on ? key : own, on ? ref : none);
  return ref;
}
