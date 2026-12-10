// Sending Change speed from the UI. Every path (Fly view, vehicle drawer, ⌘K,
// action buttons) comes through `changeSpeed`, so the checks are the same.
import { create } from "zustand";
import i18n from "../i18n";
import { mapCommand } from "./mapTools";
import { guard } from "./safety";
import { MAX_SPEED, speedNow, validSpeed } from "./speed";
import { live, useApp } from "./store";
import { fmtUnit } from "./units";

/**
 * Change the cruise speed to `ms` m/s on the vehicles map commands go to (the
 * selection, or the active vehicle). A big jump up asks first while armed.
 * Returns false when nothing was sent.
 */
export function changeSpeed(ms: number): Promise<boolean> {
  const s = useApp.getState();
  if (!validSpeed(ms)) {
    s.toast("warn", i18n.t("speed.bad", { max: fmtUnit("speed", MAX_SPEED, 0) }));
    return Promise.resolve(false);
  }
  const now = speedNow(s.profile?.commands.speed, live.t);
  return guard({ kind: "speed", to: ms, now }, () => mapCommand("changeSpeed", { speed: ms }));
}

/** Asks the Change speed control to open (from ⌘K or a shortcut). */
export const useSpeedUi = create<{ openAt: number }>(() => ({ openAt: 0 }));

/** Open the Change speed control: the vehicle drawer's speed row, focused. */
export function openSpeed() {
  useApp.getState().set({ drawer: "vehicle" });
  useSpeedUi.setState({ openAt: Date.now() });
}
