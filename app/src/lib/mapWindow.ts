// The Fly map in its own window, so an operator can give the map (and the
// fleet on it) a monitor of its own. The window is `map-1`; the window-state
// plugin keeps its monitor, size and full screen, and layout.ts reopens it.
//
// The pop-out runs its own telemetry, fleet and traffic bridges like the other
// pop-outs. What only the main window knows is sent over: the mission on the
// map, the geofence, the rally points and the imported overlays (they live in
// the main window's Plan view), the trails flown before the pop-out opened,
// what plugins' services (which run in the main window only) put on the maps
// and in Preflight. Shared both ways: the footprints of the pictures taken, and
// that the next click on the map points the camera (the payload panel's ROI
// button).
import i18n from "../i18n";
import { windowTitle } from "./windowTitle";
import type { MissionItem } from "./core";
import { fleetLive } from "./fleet";
import { useGeo, type FenceZone, type RallyPoint } from "./geofence";
import { useMapTools, type Footprint } from "./mapTools";
import { mainOnly } from "./popout";
import { usePreviewFrame, type PreviewFrame } from "./missionPreview";
import { useOverlays, type Overlay } from "./planImport";
import { usePlanOnVehicle } from "./planOnVehicle";
import { live, useApp } from "./store";
import type { TrailPoint } from "./trailLine";
import { usePluginLive } from "./pluginLive";

export const MAP_LABEL = "map-1";
/** `index.html#map` loads the map window. */
export const MAP_HASH = "#map";

const HELLO = "mavcraft://map-hello";
const STATE = "mavcraft://map-state";
/** From the map window: what changed there of `Shared`. */
const TOOLS = "mavcraft://map-tools";
/** To the map window: say all of it (the main window's page was loaded again and has none). */
const ASK_TOOLS = "mavcraft://map-tools-ask";

/** Of the map tools, what is one and the same in both windows until the app closes. */
interface Shared {
  /** The next click on the map points the camera there. */
  roiPick?: boolean;
  /** One per picture taken, left on the map that was shown then. */
  footprints?: Footprint[];
}

export interface MapState extends Shared {
  mission?: MissionItem[];
  /** Geofence zones and rally points, drawn on the map too. */
  zones?: FenceZone[];
  rally?: RallyPoint[];
  /** Shapes imported as map overlays, hidden ones too. */
  overlays?: Overlay[];
  /** What the vehicles were last seen to hold, so the map knows whether the mission is the one being flown. */
  synced?: ReturnType<typeof usePlanOnVehicle.getState>["synced"];
  /** Sent once, when the pop-out says hello: what was flown before it opened. */
  trail?: TrailPoint[];
  trails?: Record<number, TrailPoint[]>;
  /** The Plan view's mission preview (null: closed), sent while it plays. */
  preview?: PreviewFrame | null;
  /** Plugins' live map layers and preflight items (lib/pluginLive.ts), whole each time. */
  pluginLive?: { layers: ReturnType<typeof usePluginLive.getState>["layers"]; preflight: ReturnType<typeof usePluginLive.getState>["preflight"] };
}

const pluginLiveNow = () => {
  const { layers, preflight } = usePluginLive.getState();
  return { layers, preflight };
};

/** What of `Shared` is not as it was in `p` (all of it without one), or null. */
function changed(s: Required<Shared>, p?: Required<Shared>): Shared | null {
  const c: Shared = {};
  if (s.roiPick !== p?.roiPick) c.roiPick = s.roiPick;
  if (s.footprints !== p?.footprints) c.footprints = s.footprints;
  return Object.keys(c).length ? c : null;
}

/** Set when taking the other window's change, so that it is not sent back. */
let taking = false;

function takeTools(p: Shared) {
  const c: Shared = {};
  if (typeof p.roiPick === "boolean") c.roiPick = p.roiPick;
  if (Array.isArray(p.footprints)) c.footprints = p.footprints;
  if (!Object.keys(c).length) return;
  taking = true;
  useMapTools.getState().set(c);
  taking = false;
}

/** Show the map in its own window (or focus it if it is already open). From a
 *  pop-out the main window opens it, so its Fly view makes room. */
export const detachMap = mainOnly("detachMap", detachMapHere);

async function detachMapHere() {
  const { WebviewWindow } = await import("@tauri-apps/api/webviewWindow");
  const open = await WebviewWindow.getByLabel(MAP_LABEL);
  // Open and known here: bring it forward. Open but not known (this page was
  // loaded again after its web process died): take it back on below.
  if (open && useApp.getState().mapDetached) return void (await open.setFocus());
  if (open) void open.setFocus();
  const w = open ?? new WebviewWindow(MAP_LABEL, {
    url: `index.html${MAP_HASH}`,
    title: windowTitle(i18n.t("map.window.title")),
    width: 1280,
    height: 800,
    minWidth: 480,
    minHeight: 320,
  });
  // The map leaves the Fly view while its own window is open, and comes back when that closes.
  useApp.getState().set({ mapDetached: true });
  const back = () => useApp.getState().set({ mapDetached: false });
  void w.once("tauri://destroyed", back);
  void w.once("tauri://error", (e) => {
    back();
    useApp.getState().toast("error", String(e.payload));
  });
}

/** Close the map window: the map goes back into the Fly view. */
export async function attachMap() {
  const { WebviewWindow } = await import("@tauri-apps/api/webviewWindow");
  const open = await WebviewWindow.getByLabel(MAP_LABEL);
  if (open) await open.close().catch(() => {});
  useApp.getState().set({ mapDetached: false });
}

/** Main window: answer the map window's hello and send it each new mission. */
export async function serveMapWindow() {
  const { emitTo, listen } = await import("@tauri-apps/api/event");
  const send = (p: MapState) => void emitTo(MAP_LABEL, STATE, p).catch(() => {});
  await listen(HELLO, () =>
    send({
      mission: useApp.getState().mission,
      zones: useGeo.getState().zones,
      rally: useGeo.getState().rally,
      overlays: useOverlays.getState().overlays,
      synced: usePlanOnVehicle.getState().synced,
      trail: live.trail,
      trails: fleetLive.trails,
      preview: usePreviewFrame.getState().frame,
      ...changed(useMapTools.getState()),
      pluginLive: pluginLiveNow(),
    }),
  );
  await listen<Shared>(TOOLS, (e) => takeTools(e.payload));
  void emitTo(MAP_LABEL, ASK_TOOLS).catch(() => {});
  useMapTools.subscribe((s, p) => {
    const c = changed(s, p);
    if (c && !taking && useApp.getState().mapDetached) send(c);
  });
  // Plugins' shapes and preflight items: at most 5 times a second, always the last.
  let liveTimer = 0;
  usePluginLive.subscribe((s, p) => {
    if ((s.layers === p.layers && s.preflight === p.preflight) || !useApp.getState().mapDetached || liveTimer) return;
    liveTimer = window.setTimeout(() => {
      liveTimer = 0;
      send({ pluginLive: pluginLiveNow() });
    }, 200);
  });
  useApp.subscribe((s, p) => {
    if (s.mission !== p.mission && s.mapDetached) send({ mission: s.mission });
  });
  usePlanOnVehicle.subscribe((s, p) => {
    if (s.synced !== p.synced && useApp.getState().mapDetached) send({ synced: s.synced });
  });
  // The mission preview: at most 15 frames a second, and always the last one.
  let pending: PreviewFrame | null | undefined;
  let timer = 0;
  usePreviewFrame.subscribe((s) => {
    if (!useApp.getState().mapDetached) return;
    pending = s.frame;
    if (timer) return;
    timer = window.setTimeout(() => {
      timer = 0;
      send({ preview: pending ?? null });
    }, 66);
  });
  useGeo.subscribe((s, p) => {
    if ((s.zones !== p.zones || s.rally !== p.rally) && useApp.getState().mapDetached) send({ zones: s.zones, rally: s.rally });
  });
  useOverlays.subscribe((s, p) => {
    if (s.overlays !== p.overlays && useApp.getState().mapDetached) send({ overlays: s.overlays });
  });
}

/** Apply what the main window sent. The first message also carries the trails. */
export function applyMapState(p: MapState) {
  if (Array.isArray(p.mission)) useApp.getState().set({ mission: p.mission });
  if (Array.isArray(p.zones)) useGeo.getState().set({ zones: p.zones });
  if (Array.isArray(p.rally)) useGeo.getState().set({ rally: p.rally });
  if (Array.isArray(p.overlays)) useOverlays.setState({ overlays: p.overlays });
  if (p.synced && typeof p.synced === "object") usePlanOnVehicle.setState({ synced: p.synced });
  if (p.pluginLive && typeof p.pluginLive === "object") usePluginLive.setState({ layers: p.pluginLive.layers ?? {}, preflight: p.pluginLive.preflight ?? {} });
  takeTools(p);
  if (p.preview !== undefined) usePreviewFrame.setState({ frame: p.preview && typeof p.preview === "object" ? p.preview : null });
  if (Array.isArray(p.trail) && p.trail.length > live.trail.length) {
    live.trail = [...p.trail];
    live.trailRev++;
  }
  if (p.trails && typeof p.trails === "object") {
    for (const [k, tr] of Object.entries(p.trails)) {
      const sysid = Number(k);
      if (!Array.isArray(tr)) continue;
      // Points this window already has came after the snapshot.
      fleetLive.trails[sysid] = [...tr, ...(fleetLive.trails[sysid] ?? [])];
    }
  }
}

/**
 * Map window: ask the main window for the mission and trails, and keep taking
 * mission updates. Resolves once the first answer is in (or after `waitMs`),
 * so the map draws the trails flown so far on its first frame.
 */
export async function joinMainWindow(waitMs = 800): Promise<void> {
  const { emitTo, listen } = await import("@tauri-apps/api/event");
  let first: () => void = () => {};
  const ready = new Promise<void>((r) => (first = r));
  await listen<MapState>(STATE, (e) => {
    applyMapState(e.payload);
    first();
  });
  useMapTools.subscribe((s, p) => {
    const c = changed(s, p);
    if (c && !taking) void emitTo("main", TOOLS, c).catch(() => {});
  });
  await emitTo("main", HELLO).catch(() => first());
  await Promise.race([ready, new Promise<void>((r) => setTimeout(r, waitMs))]);
  // From here on this window has what the main window had, and more: say so when asked.
  await listen(ASK_TOOLS, () => void emitTo("main", TOOLS, changed(useMapTools.getState())).catch(() => {}));
}
