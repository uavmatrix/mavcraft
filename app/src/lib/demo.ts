// Demo mode: one click in the top bar starts a simulated swarm that boots,
// flies a mission with warnings on the way and meets ADS-B traffic, so every
// part of the app has something to show. It is labelled everywhere, one click
// stops it, and a real link (or a vehicle heard on the usual port) ends it.
import i18n from "../i18n";
import { core, onDemoEnded } from "./core";
import { autoDetect, errorText, rememberLink } from "./actions";
import { live, useApp } from "./store";
import { linkLabel } from "./linkLabel";
import { forgetLoadedFleet, isReplayLink } from "./savedFleets";
import { useFleet } from "./fleet";
import { readFrom } from "./planOnVehicle";
import { forgetResume } from "./missionResume";
import { dropDemoItems, setDemoLogging } from "./messageLog";

/** Set while a simulator starts, so its link opening doesn't clear the demo flag. */
let starting = false;
export const demoStarting = () => starting;
/** The core ended the demo (a real vehicle was heard) before it had finished starting. */
let endedWhileStarting = false;

/**
 * The user pressed Disconnect: a demo started after that doesn't keep an ear
 * on the old link, or a vehicle still sending there (a flight controller on
 * the bench streaming to 14550) would end the demo at once and reconnect,
 * which is the very link the user just left. Cleared when a real link opens.
 */
// Kept in localStorage, so a Disconnect in a pop-out window counts when Demo
// starts in the main window (and the other way round).
const LEFT_KEY = "mvx.demo.userLeftLink";
const userLeftLink = () => {
  try {
    return localStorage.getItem(LEFT_KEY) === "1";
  } catch {
    return false;
  }
};
const setUserLeftLink = (on: boolean) => {
  try {
    if (on) localStorage.setItem(LEFT_KEY, "1");
    else localStorage.removeItem(LEFT_KEY);
  } catch {
    /* no storage: the demo watches as before */
  }
};
export function userDisconnected() {
  setUserLeftLink(true);
}

/**
 * After the demo stops, the core keeps the last simulated state until a link
 * opens: ignore it, so no simulated vehicle comes back on the map.
 */
let muted = false;
export const demoMuted = () => muted;
export const unmuteDemo = () => void (muted = false);

/** The link to keep an ear on for a real vehicle while the demo runs (none after a Disconnect). */
function watchedLink(): string | undefined {
  if (userLeftLink()) return undefined;
  const s = useApp.getState();
  const current = s.connected && !s.demo ? s.linkUrl : null;
  const candidates = [current, s.settings.lastLink, "udpin:0.0.0.0:14550"];
  return candidates.find((u) => !!u && /^udp(in)?:/.test(u)) ?? "udpin:0.0.0.0:14550";
}

/** Start a simulator (`start`) and mark the app as in demo. */
export async function startSim(start: () => Promise<void>, okKey = "demo.started"): Promise<boolean> {
  // A second press while it starts: two at once would leave a demo that isn't labelled as one.
  if (starting) return false;
  const s = useApp.getState();
  starting = true;
  endedWhileStarting = false;
  try {
    forgetLoadedFleet();
    if (s.connected) await core.disconnect().catch(() => {});
    await start();
    // A real vehicle already took over: don't mark the app as in demo on top of its link.
    if (endedWhileStarting) return false;
    useApp.getState().set({ demo: true, connected: true });
    s.toast("ok", i18n.t(okKey));
    return true;
  } catch (e) {
    s.toast("error", errorText(e));
    return false;
  } finally {
    starting = false;
    // It didn't start (or a vehicle took over): nothing is simulated now.
    if (!useApp.getState().demo) {
      dropDemoItems();
      setDemoLogging(false);
    }
  }
}

/** The one-click demo: four drones that fly on their own until you take over. */
export function startDemoMode() {
  const listen = watchedLink();
  return startSim(() => core.startDemoMode(listen));
}

/** Stop the demo and go back to waiting for a real vehicle. */
export async function stopDemoMode() {
  const s = useApp.getState();
  muted = true;
  // The demo drones' missions were simulated: a real vehicle that comes next
  // on the same system id must not be offered to resume or remove them.
  const ids = useFleet.getState().vehicles.map((v) => v.sysid);
  if (s.t) ids.push(s.t.sysid);
  await core.disconnect().catch(() => {});
  forgetResume(ids);
  // Nothing simulated stays behind: no vehicle, trail or demo mission on the map.
  live.t = null;
  live.trail = [];
  live.trailRev++;
  s.set({ demo: false, connected: false, vehicleSeen: false, vehicleLost: false, t: null, messages: [], mission: s.missionDirty ? s.mission : [] });
  s.toast("info", i18n.t("demo.stopped"));
  // As on start: every drone that was connected before the demo comes back, not only the first found.
  if (s.settings.autoConnect) void autoDetect({ restore: true });
}

/** The demo vehicle is up: show its mission on the map (unless a plan is being edited). */
export function onDemoVehicle() {
  setTimeout(async () => {
    const s = useApp.getState();
    if (!s.demo || s.missionDirty || s.mission.length > 1) return;
    const m = await core.missionDownload().catch(() => null);
    const now = useApp.getState();
    if (m && now.demo && !now.missionDirty && now.mission.length <= 1) {
      now.set({ mission: m, selectedWp: null });
      // What is on screen is what it flies: the maps show how far it is.
      if (now.t) readFrom(now.t.sysid, m, now.t.mission_id ?? 0);
    }
  }, 2500);
}

let wired = false;
/** Listen for the core ending the demo because a real vehicle showed up. */
export function wireDemo() {
  if (wired) return;
  wired = true;
  useApp.subscribe((s, prev) => {
    // The app's messages while a demo runs are about simulated vehicles: they go
    // when it ends, however it ends (Stop, a real vehicle, Connect, Disconnect).
    // A simulator replacing another (starting) is still the same demo.
    if (s.demo && !prev.demo) setDemoLogging(true);
    else if (!s.demo && prev.demo && !starting) {
      dropDemoItems();
      setDemoLogging(false);
    }
    // A real link opened (not a log replay): the next demo may watch for a vehicle again.
    if (s.connected && !s.demo && !starting && !(prev.connected && !prev.demo) && !isReplayLink(s.linkUrl ?? "")) setUserLeftLink(false);
  });
  void onDemoEnded((e) => {
    if (starting) endedWhileStarting = true;
    const s = useApp.getState();
    // Take the simulated vehicle off the map; the real one recentres it.
    live.t = null;
    live.trail = [];
    live.trailRev++;
    s.set({ demo: false, mission: s.missionDirty ? s.mission : [] });
    if (e.error) s.toast("error", e.error);
    else {
      rememberLink(e.url);
      s.toast("ok", i18n.t("demo.endedByVehicle", { url: linkLabel(e.url) }));
    }
  });
}
