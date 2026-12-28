import { useTranslation } from "react-i18next";
import { useShallow } from "zustand/react/shallow";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ArrowLeftRight, CircleDot, EllipsisVertical, SquareArrowOutUpRight, Eye, EyeOff, GripVertical, Map as MapIcon, Minus, Square, GripHorizontal } from "lucide-react";
import { SoundButton } from "../components/SoundButton";
import { HudBox } from "../components/HudOverlay";
import { FlyMap } from "../components/FlyMap";
import { TrafficBanner } from "../components/TrafficBanner";
import { LeakBanner } from "../components/LeakBanner";
import { ChuteBanner } from "../components/ChuteBanner";
import { TrafficPanel } from "../components/TrafficPanel";
import { FlightCard } from "../components/FlightCard";
import { ResumeCard } from "../components/ResumeCard";
import { Hud } from "../components/Hud";
import { telemetryPoppedOut, usePageWindows } from "../lib/pageWindows";
import { messagesPoppedOut } from "../lib/messageLogSync";
import { fleetPoppedOut } from "../lib/fleetWindow";
import { Messages, useLogHeight } from "../components/Messages";
import { VideoView } from "../components/VideoView";
import { VideoTiles } from "../components/VideoTiles";
import { HudTitle, VideoTitle } from "../components/VideoTitle";
import { canRecord, DEMO_CAMERA, detachHud, detachMainPanel, hudOut as hudOutOf, hudWindowShown, setMinimized, toggleRecording } from "../lib/video";
import { AddCameraButton } from "../components/AddCamera";
import { openVideoMenu } from "../components/VideoMenu";
import { AddGadgetButton } from "../components/AddGadget";
import { GadgetLayer, addGadget } from "../components/Gadgets";
import { fmtValue } from "../lib/fields";
import { fmtDistance } from "../lib/geo";
import { fmtNum, fmtUnit, unitOf, useUnits } from "../lib/units";
import { valuesOld } from "../lib/staleness";
import { useApp } from "../lib/store";
import { controlsFit, subOf } from "../lib/sub";
import { useLogs } from "../lib/logs";
import { ReplayVideo, useReplayRecording } from "../components/ReplayVideo";
import { VirtualSticks } from "../components/VirtualSticks";
import { CamChip, stepCamera, usePhoneCameras } from "../components/CamChip";
import { isMobile, isPhone } from "../lib/platform";
import { swipeDir } from "../lib/camSwitch";
import { FleetPanel } from "../components/FleetPanel";
import { FlightStrip } from "../components/FlightStrip";
import { useFleetShown } from "../lib/fleet";
import { attachMap, detachMap } from "../lib/mapWindow";
import { waypointFlown } from "../lib/missionProgress";
import { TELE_SIZES } from "../lib/teleStrip";
import { swapsOnDoubleClick } from "../lib/swapView";
import { flyHudAway, flyVideo } from "../lib/flyPanel";
import { ORDER, PlacementScope, VERTICAL, blockersOf, clearArea, settle, useBlocker, useFloating, usePlacement, usePlacementRoot, type Rect } from "../lib/placement";

export function FlyView() {
  const { t } = useTranslation();
  // Only what this view reads: subscribing to the whole store re-rendered the
  // view and everything under it (map, video, Messages) on every telemetry tick.
  const s = useApp(
    useShallow((a) => ({
      demo: a.demo,
      detached: a.detached,
      settings: a.settings,
      hudStale: a.hudStale,
      hudDetached: a.hudDetached,
      mapDetached: a.mapDetached,
      recording: a.recording,
      setSettings: a.setSettings,
    })),
  );
  // Replaying a log shows its recordings instead of live video.
  const replaying = useLogs((l) => !!l.replay);
  const rec = useReplayRecording();
  const replay = { on: replaying, video: !!rec };
  // A stream open in its own window is hidden here until that window closes.
  // The demo shows its synthetic camera while no real video is on.
  const { on: videoOn, demoCam } = flyVideo(s, replay);
  const mainUrl = demoCam ? DEMO_CAMERA : s.settings.videoUrl;
  // The HUD is in a window of its own: the HUD window, or the main stream's window with the HUD over it.
  const hudAway = flyHudAway(s, replay);
  // The map open in its own window: video (or the HUD) takes the whole view,
  // and the map comes back where it was when that window closes.
  const mapOut = s.mapDetached;
  const videoMain = videoOn && (mapOut || s.settings.mainView === "video");
  // No video: the HUD can still swap with the map (desktop; a phone keeps the map).
  const hudMain = !videoOn && !mapOut && !isMobile && !hudAway && s.settings.mainView === "video";
  const bigPanel = videoMain || hudMain;
  const swap = () => s.setSettings({ mainView: bigPanel ? "map" : "video" });
  const hudMode = s.settings.hudOverVideo;
  const logH = useLogHeight();
  const messagesOut = usePageWindows((p) => messagesPoppedOut(p.open));
  const fleetOut = usePageWindows((p) => fleetPoppedOut(p.open));
  const teleOut = usePageWindows((p) => telemetryPoppedOut(p.open));
  const fleetShown = useFleetShown() && !replaying;
  const armed = useApp((a) => a.t?.armed ?? false);
  // Everything floating over the view is placed by lib/placement.ts.
  const root = useRef<HTMLDivElement>(null);
  usePlacementRoot(root, logH);
  // Phone: swipe the full-screen video sideways for the next camera.
  const cams = usePhoneCameras();
  const swipe = useRef<{ x: number; y: number; t: number } | null>(null);
  const swipeHandlers =
    isPhone && videoMain && !replaying
      ? {
          onPointerDown: (e: React.PointerEvent) => (swipe.current = { x: e.clientX, y: e.clientY, t: e.timeStamp }),
          onPointerUp: (e: React.PointerEvent) => {
            const st = swipe.current;
            swipe.current = null;
            const d = st ? swipeDir(e.clientX - st.x, e.clientY - st.y, e.timeStamp - st.t) : 0;
            if (d) stepCamera(cams, d);
          },
        }
      : {};
  const video = (compact: boolean) =>
    replaying && rec ? <ReplayVideo key={rec.path} rec={rec} hud={hudMode} compact={compact} /> : <VideoView url={mainUrl} hud={compact && isMobile ? "off" : hudMode} compact={compact} label={!compact && !demoCam} />;
  // The map and the video are each drawn once and moved between the main view
  // and the panel, so a swap keeps the stream playing and the map's tiles and view.
  const [mapHost] = useState(newHost);
  const [videoHost] = useState(newHost);
  const panelShown = !s.settings.minimized.includes("mainPanel") && !(mapOut || (hudAway && !videoOn));
  const mapAt: Where = mapOut ? null : !bigPanel ? "main" : panelShown ? "panel" : null;
  const videoAt: Where = !videoOn ? null : videoMain ? "main" : panelShown ? "panel" : null;
  return (
    <div ref={root} className="absolute inset-0" data-fly-view>
      {/* main surface, above the log strip. On phones and tablets the messages lie over it, beside the flight buttons. */}
      <div className="absolute start-0 end-0 top-0" data-fly-surface style={{ bottom: isMobile ? 0 : logH }}>
        {/* The map, HUD and video stay left to right in every language: their instruments and coordinates do not mirror. */}
        <div className="absolute inset-0" dir="ltr">
          {videoMain ? (
            <SwapSlot host={videoHost} onSwap={isMobile ? undefined : swap} />
          ) : mapOut ? (
            <HudInPlace />
          ) : hudMain ? (
            <SwapSlot onSwap={swap} onContextMenu={openVideoMenu}>
              <HudInPlace />
            </SwapSlot>
          ) : (
            <SwapSlot host={mapHost} />
          )}
        </div>
        {isPhone && videoMain && !replaying && <CamChip />}
        <FlyTraffic hud={isMobile && videoMain && hudMode !== "off"} />
        <LeakBanner />
        <ChuteBanner />
        <TrafficPanel />
        <FlightCard />
        <ResumeCard />
      </div>

      {/* main video / HUD panel: drag to move, corner to resize */}
      {/* The small view: a panel with a button strip on the desktop, one plain picture on phones and tablets.
          With the map in its own window it would only repeat the main view, so it steps aside. */}
      {isMobile ? (
        <TouchPanel off={hudAway && !videoOn} bottom={logH} onTap={videoOn ? swap : undefined}>
          {bigPanel ? <SwapSlot host={mapHost} /> : videoOn ? <SwapSlot host={videoHost} /> : <Hud />}
          {/* The HUD is too small to read here: its two main numbers instead, while the map is the big view. */}
          {!bigPanel && videoOn && !replaying && hudMode !== "off" && <PanelNumbers />}
        </TouchPanel>
      ) : (
      <MainPanel bottom={logH} hudGone={mapOut || (hudAway && !videoOn)}>
        <div className="panel overflow-hidden relative" style={{ aspectRatio: "380 / 250" }} onContextMenu={openVideoMenu}>
          {/* Video and HUD sit below the button strip, so the buttons never cover the heading tape. */}
          {/* Double-click (not on a control) swaps it with the main view. */}
          <div className="absolute inset-x-0 bottom-0 top-7" dir="ltr">
            {bigPanel ? <SwapSlot host={mapHost} onSwap={swap} /> : videoOn ? <SwapSlot host={videoHost} onSwap={swap} /> : <SwapSlot onSwap={swap}><Hud /></SwapSlot>}
          </div>
          <div className="absolute inset-x-0 top-0 h-7 flex items-center justify-end gap-1 px-1.5 bg-black/85 z-700">
            {/* Which vehicle (and camera) this panel shows. */}
            {bigPanel || replaying ? (
              <div className="flex-1" />
            ) : videoOn && !demoCam ? (
              <VideoTitle url={mainUrl} hudOver={hudMode !== "off"} className="ps-0.5" />
            ) : (
              <HudTitle className="ps-0.5" />
            )}
            <MinButton id="mainPanel" />
            <AddCameraButton videoOn={videoOn} />
            {videoOn && !replaying && canRecord(mainUrl) && !s.detached.includes(mainUrl) && (
              <button
                className={`btn h-6 w-6 p-0 bg-black/50 border-white/15 ${s.recording[s.settings.videoUrl] ? "text-[#ef4444]" : "text-white"}`}
                title={t(s.recording[s.settings.videoUrl] ? "video.stopRecord" : "video.record")}
                onClick={() => void toggleRecording(s.settings.videoUrl)}
              >
                {s.recording[s.settings.videoUrl] ? <Square size={11} /> : <CircleDot size={12} />}
              </button>
            )}
            {videoOn && !replaying && !demoCam && !s.detached.includes(mainUrl) && (
              <SoundButton url={mainUrl} className="btn h-6 w-6 p-0 bg-black/50 border-white/15 text-white" />
            )}
            <button className="btn h-6 w-6 p-0 bg-black/50 border-white/15 text-white" title={t("video.swapHint")} onClick={swap}>
              <ArrowLeftRight size={12} />
            </button>
            {videoOn && (
              <button
                className="btn h-6 w-6 p-0 bg-black/50 border-white/15 text-white"
                title={t("video.toggleHud")}
                onClick={() => s.setSettings({ hudOverVideo: hudMode === "off" ? "full" : "off" })}
              >
                {hudMode === "off" ? <EyeOff size={12} /> : <Eye size={12} />}
              </button>
            )}
            {videoOn && !replaying && !demoCam ? (
              // Pops the panel out: the video with the HUD over it, in one window.
              <button
                className="btn h-6 w-6 p-0 bg-black/50 border-white/15 text-white"
                title={t("video.detachWithHud")}
                onClick={() => void detachMainPanel()}
              >
                <SquareArrowOutUpRight size={12} />
              </button>
            ) : (
              (!videoOn || demoCam) && <HudPopOut />
            )}
          </div>
        </div>
      </MainPanel>
      )}
      {/* One HUD only: over the video, or in its own panel when the overlay is off. */}
      {/* The fleet is a card of its own: moved, resized, minimized into the navigation or popped out on its own. */}
      {fleetShown && !isPhone && !fleetOut && (
        <MainPanel bottom={logH} which="fleetPanel">
          <FleetPanel />
        </MainPanel>
      )}
      {videoOn && hudMode === "off" && (
        <MainPanel bottom={logH} which="hudPanel" freeHeight hudGone={hudWindowShown(s)}>
          <div className="panel overflow-hidden relative h-full" onContextMenu={openVideoMenu}>
            <div className="absolute inset-x-0 bottom-0 top-7">
              <Hud mode="full" />
            </div>
            <div className="absolute inset-x-0 top-0 h-7 flex items-center justify-end gap-1 px-1.5 bg-black/85 z-700">
              <HudTitle className="ps-0.5" />
              <MinButton id="hudPanel" />
              <HudPopOut />
            </div>
          </div>
        </MainPanel>
      )}

      {/* A phone shows one camera at a time (Cam chip, swipe); a tablet keeps the tiles. */}
      {!replaying && !isPhone && <VideoTiles bottom={logH} />}
      {s.settings.virtualSticks && !replaying && <VirtualSticks bottom={logH} />}
      {/* Phone: no gadgets over the view; the HUD and the top bar carry the numbers. */}
      {!isPhone && <GadgetLayer />}
      {!isMobile && <MapWindowButton />}
      {/* The in-flight buttons: a gadget on the desktop; on phones and tablets under the thumb while armed,
          unless a tablet has the gadget too. */}
      {!replaying && isMobile && armed && (isPhone || !s.settings.gadgets.some((g) => g.kind === "flight" && !g.board)) && <FlightStrip />}
      {!isPhone && <AddGadgetButton beside />}
      {/* The HUD filling the view already shows all of it. */}
      {/* Popped out into its own window: gone here until that window closes. */}
      {!(mapOut && !videoOn) && !teleOut && <TelemetryStrip bottom={logH + 10} />}
      {/* Popped out into its own window: gone here, the map takes the space until that window closes. */}
      {!messagesOut && <Messages />}
      {/* Last, so the slots above have taken their hosts before the map and video mount. */}
      {mapAt &&
        createPortal(
          <PlacementScope.Provider value={mapAt === "main"}>
            {/* Right-click on the small map opens the panel's menu, as it did before the map moved here. */}
            <div className="absolute inset-0" onContextMenu={mapAt === "panel" ? openVideoMenu : undefined}>
              <FlyMap />
            </div>
          </PlacementScope.Provider>,
          mapHost,
        )}
      {videoAt &&
        createPortal(
          <PlacementScope.Provider value={videoAt === "main"}>
            {/* Right-click on the small video opens the panel's menu (a live stream's own menu comes first). */}
            <div className="absolute inset-0" {...(videoAt === "main" ? swipeHandlers : { onContextMenu: openVideoMenu })}>
              <MainHudBox on={videoAt === "main"}>{video(videoAt === "panel")}</MainHudBox>
            </div>
          </PlacementScope.Provider>,
          videoHost,
        )}
    </div>
  );
}

type Where = "main" | "panel" | null;

function newHost() {
  const el = document.createElement("div");
  el.className = "absolute inset-0";
  return el;
}

/**
 * Holds the map or video that moves between the main view and the panel
 * (`host`, moved here without remounting), or plain children. With `onSwap`,
 * a double-click inside swaps the two views; it runs before the content sees
 * it, so the small map does not zoom as well.
 */
function SwapSlot({
  host,
  onSwap,
  onContextMenu,
  children,
}: {
  host?: HTMLElement;
  onSwap?: () => void;
  onContextMenu?: (e: React.MouseEvent) => void;
  children?: React.ReactNode;
}) {
  const box = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = box.current;
    if (!host || !el) return;
    el.appendChild(host);
    return () => {
      if (host.parentNode === el) el.removeChild(host);
    };
  }, [host]);
  const swap = useRef(onSwap);
  swap.current = onSwap;
  const on = !!onSwap;
  useEffect(() => {
    const el = box.current;
    if (!el || !on) return;
    const dbl = (e: MouseEvent) => {
      if (e.button !== 0 || !swapsOnDoubleClick(e.target)) return;
      e.stopPropagation();
      e.preventDefault();
      swap.current?.();
    };
    el.addEventListener("dblclick", dbl, true);
    return () => el.removeEventListener("dblclick", dbl, true);
  }, [on]);
  return (
    <div ref={box} className="absolute inset-0" onContextMenu={onContextMenu}>
      {children}
    </div>
  );
}

/** The HUD filling the view while the map is in its own window and there is no video. */
function HudInPlace() {
  const { t } = useTranslation();
  const hudOut = useApp(hudOutOf);
  const area = useHudArea();
  if (hudOut)
    return (
      <div className="absolute inset-0 grid place-items-center bg-bg text-muted text-sm">
        <div className="flex flex-col items-center gap-3">
          <span>{t("map.window.allOut")}</span>
          <button className="btn" onClick={() => void attachMap()}>
            {t("map.window.bringBack")}
          </button>
        </div>
      </div>
    );
  return (
    <div className="absolute inset-0 bg-black">
      {/* Clear of the cards, the telemetry strip, the drawers and the corner buttons, so nothing covers a tape or readout. */}
      <div className="absolute" style={area ? { left: area.x, top: area.y, width: area.w, height: area.h } : { left: 0, top: 48, right: 0, bottom: 0 }}>
        <Hud mode="full" />
      </div>
    </div>
  );
}

/** Over the main video, the HUD goes where nothing floating covers it, as when it is the main view. */
function MainHudBox({ on, children }: { on: boolean; children: React.ReactNode }) {
  const area = useHudArea();
  return <HudBox.Provider value={on ? area : null}>{children}</HudBox.Provider>;
}

/** The HUD's design size (lib/hudLayout.ts hudScale): it scales to fit the smaller of the two. */
const HUD_W = 560;
const HUD_H = 360;

/** Blockers that belong to the HUD itself (a sub's controls drawn over it): the HUD doesn't step around them. */
const ownBlocker = (key: string) => key.startsWith("sub");

/** On a phone, a HUD narrower than this can't be read: it then runs behind the small view. */
const PHONE_HUD_MIN_W = 340;

/** Where the HUD goes as the main view: the largest part clear of everything floating over it (lib/placement.ts). */
function useHudArea(): Rect | null {
  const placed = usePlacement((p) => p.placed);
  const blockers = usePlacement((p) => p.blockers);
  const origin = usePlacement((p) => p.origin);
  const bounds = usePlacement((p) => p.bounds);
  const sub = useApp((s) => !!subOf(s.t));
  return useMemo(() => {
    if (!origin || !bounds.w) return null;
    const solid = blockersOf({ origin, bounds, blockers, placed, items: {} })
      .filter((b) => !b.transient && !ownBlocker(b.key))
      .map((b) => b.rect);
    let area = clearArea([...Object.values(placed), ...solid], bounds, HUD_W, HUD_H);
    if (isPhone && area.w < PHONE_HUD_MIN_W) {
      const drawers = blockersOf({ origin, bounds, blockers, placed, items: {} }).filter((b) => b.key.startsWith("drawer:") || b.key === "flightStrip");
      area = clearArea(drawers.map((b) => b.rect), bounds, HUD_W, HUD_H);
    }
    // A sub's lights, gain, mode and status controls live on the HUD and hide when it is
    // too small for them: they win over keeping clear of a card.
    if (sub && !controlsFit(area.w, area.h) && controlsFit(bounds.w, bounds.h - 48)) return { x: 0, y: 48, w: bounds.w, h: bounds.h - 48 };
    return area;
  }, [placed, blockers, origin, bounds, sub]);
}

/** The traffic warning, clear of the HUD over the main video (`hud`: it is there, on a phone or tablet). */
function FlyTraffic({ hud }: { hud: boolean }) {
  const area = useHudArea();
  return <TrafficBanner hud={hud ? area : null} />;
}

const FLEET_W = 380;
const FLEET_MIN_W = 320;

/**
 * Top right of the Fly view (the map's corner): open the map in its own
 * window, for a monitor of its own. While it is out, the same corner brings it back.
 */
function MapWindowButton() {
  const { t } = useTranslation();
  const out = useApp((s) => s.mapDetached);
  const box = useRef<HTMLButtonElement>(null);
  useBlocker("mapWindow", box);
  const title = t(out ? "map.window.bringBack" : "map.window.open");
  return (
    <button
      ref={box}
      className={`btn absolute end-2.5 top-2.5 z-640 w-7 h-7 p-0 shadow-[0_4px_14px_rgba(0,0,0,.35)] ${out ? "text-primary" : ""}`}
      title={title}
      aria-label={title}
      onClick={() => void (out ? attachMap() : detachMap())}
    >
      {out ? <MapIcon size={14} /> : <SquareArrowOutUpRight size={14} />}
    </button>
  );
}

/** Folds a view into a chip in the left navigation (components/Rail.tsx). */
function MinButton({ id }: { id: string }) {
  const { t } = useTranslation();
  return (
    <button className="btn h-6 w-6 p-0 bg-black/50 border-white/15 text-white" title={t("video.minimize")} onClick={() => setMinimized(id, true)}>
      <Minus size={12} />
    </button>
  );
}

/** Opens the HUD in its own window. */
function HudPopOut() {
  const { t } = useTranslation();
  // One window on a phone or tablet.
  if (isMobile) return null;
  return (
    <button className="btn h-6 w-6 p-0 bg-black/50 border-white/15 text-white" title={t("video.detachHud")} onClick={() => void detachHud()}>
      <SquareArrowOutUpRight size={12} />
    </button>
  );
}

// A phone's screen is about 360 px tall: its small view starts smaller.
const PANEL_W = isPhone ? 240 : 380;
const PANEL_MIN_W = isPhone ? 180 : 260;
/** The HUD panel's height is free: it starts at the main panel's shape. */
const HUD_PANEL_H = Math.round((PANEL_W * 250) / 380);
const PANEL_MIN_H = 120;
/** Shape of a HUD panel saved before its height was free (height/width). */
const OLD_HUD_ASPECT = 160 / 380;

/** Default spot of each floating panel: top left. The HUD panel wants it too, so it lands under the main one. */
const PANEL_HOME = { mainPanel: { x: 10, y: 10, w: PANEL_W }, hudPanel: { x: 10, y: 10, w: PANEL_W }, fleetPanel: { x: 10, y: 10, w: FLEET_W } };

/**
 * A floating Fly-view panel: drag handle on top, resize grip at the bottom right.
 * `which` names the setting that keeps its place; `aspect` is height/width for resizing.
 * With `freeHeight` the grip sets width and height on their own, and the panel keeps both.
 */
function MainPanel({
  bottom,
  children,
  which = "mainPanel",
  aspect = 250 / PANEL_W,
  hudGone = false,
  freeHeight = false,
}: {
  bottom: number;
  children: React.ReactNode;
  which?: "mainPanel" | "hudPanel" | "fleetPanel";
  aspect?: number;
  freeHeight?: boolean;
  /** The HUD is in its own window and nothing else is in this panel: the panel steps out of the layout. */
  hudGone?: boolean;
}) {
  const { t } = useTranslation();
  // The fleet's seven command buttons need more room than a video.
  const minW = which === "fleetPanel" ? FLEET_MIN_W : PANEL_MIN_W;
  const saved = useApp((s) => s.settings[which]);
  const setSettings = useApp((s) => s.setSettings);
  const hidden = useApp((s) => s.settings.minimized.includes(which));
  const box = useRef<HTMLDivElement>(null);
  type Geo = { x: number; y: number; w: number; h?: number };
  const [live, setLive] = useState<Geo | null>(null);
  const g: Geo = saved ?? PANEL_HOME[which];
  const w = Math.max(minW, g.w);
  // Only a free-height panel has a height of its own; the others follow their content.
  const h0 = freeHeight ? Math.max(PANEL_MIN_H, g.h ?? (saved ? Math.round(w * OLD_HUD_ASPECT) : HUD_PANEL_H)) : undefined;
  // The layout manager keeps it inside the view and clear of everything else.
  const spot = useFloating(which, box, { at: g, size: { w }, order: ORDER[which], bias: VERTICAL, off: hidden || hudGone });

  // While dragging, only keep it inside the view.
  const clamp = (x: number, y: number, w: number, fh?: number): Geo => {
    const parent = box.current?.offsetParent as HTMLElement | null;
    if (!parent) return { x, y, w, h: fh };
    w = Math.max(minW, Math.min(w, parent.clientWidth - 8));
    if (fh !== undefined) fh = Math.max(PANEL_MIN_H, Math.min(fh, parent.clientHeight - bottom - y - 8));
    const h = box.current?.offsetHeight ?? 0;
    return {
      x: Math.max(0, Math.min(x, parent.clientWidth - w)),
      y: Math.max(0, Math.min(y, Math.max(0, parent.clientHeight - bottom - Math.min(h, 120)))),
      w,
      h: fh,
    };
  };
  const p: Geo = live ?? (spot ? { x: spot.x, y: spot.y, w, h: h0 } : { x: g.x, y: g.y, w, h: h0 });

  const track = (e: React.PointerEvent, next: (dx: number, dy: number) => Geo) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const start = { x: e.clientX, y: e.clientY };
    let last = p;
    const move = (ev: PointerEvent) => {
      last = next(ev.clientX - start.x, ev.clientY - start.y);
      setLive(last);
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      setLive(null);
      // Dropped on something else: slide to the nearest free spot, and keep that.
      const h = last.h ?? ((box.current?.offsetHeight ?? 0) * last.w) / Math.max(1, p.w);
      const r = settle(which, { ...last, h }, VERTICAL);
      setSettings({ [which]: { x: Math.round(r.x), y: Math.round(r.y), w: last.w, ...(last.h !== undefined && { h: Math.round(last.h) }) } });
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  if (hidden || hudGone) return null;
  return (
    <div
      ref={box}
      data-fly-view={which}
      className={`group absolute flex flex-col gap-2 z-600 ${live ? "" : "transition-[left,top] duration-150"}`}
      style={{ left: p.x, top: p.y, width: p.w, height: p.h, maxHeight: `calc(100% - ${bottom + 20}px)` }}
    >
      <div
        data-drag-handle
        className="absolute left-1/2 -translate-x-1/2 -top-2 z-720 h-4 px-3 rounded-full bg-raised border border-line text-dim flex items-center opacity-0 group-hover:opacity-100 transition-opacity cursor-grab active:cursor-grabbing touch-none"
        title={t("video.panelDrag")}
        onPointerDown={(e) => track(e, (dx, dy) => clamp(p.x + dx, p.y + dy, p.w, p.h))}
        onDoubleClick={() => setSettings({ [which]: null })}
      >
        <GripHorizontal size={12} />
      </div>
      {/* The small map or HUD inside the panel is not part of the view's layout. */}
      <PlacementScope.Provider value={false}>{children}</PlacementScope.Provider>
      <div
        className="absolute right-0 bottom-0 w-4 h-4 cursor-nwse-resize z-720 opacity-80 hover:opacity-100 touch-none"
        title={t("video.resize")}
        style={{ background: "linear-gradient(135deg, transparent 50%, rgba(255,255,255,.4) 50%)" }}
        onPointerDown={(e) =>
          track(e, (dx, dy) => (p.h !== undefined ? clamp(p.x, p.y, p.w + dx, p.h + dy) : clamp(p.x, p.y, p.w + Math.max(dx, dy / aspect))))
        }
      />
    </div>
  );
}

/** Height and speed, along the bottom of the small video. */
function PanelNumbers() {
  const { t } = useTranslation();
  const tel = useApp((s) => s.t);
  const old = useApp(valuesOld);
  useUnits((u) => `${u.alt}${u.speed}`);
  if (!tel) return null;
  return (
    <div className={`absolute inset-x-0 bottom-0 z-10 flex justify-between px-2 pt-3 pb-1 bg-gradient-to-t from-black/70 to-transparent num text-[12px] font-semibold ${old ? "text-white/45" : "text-white"}`} data-panel-numbers>
      <span title={t("tele.alt")}>{fmtUnit("alt", tel.alt_rel)}</span>
      <span title={t("tele.gs")}>{fmtUnit("speed", tel.groundspeed)}</span>
    </div>
  );
}

/** Width of the small view on a phone and on a tablet, and its distance from the corner. */
const TOUCH_W = isPhone ? 208 : 320;
const TOUCH_GAP = 8;
/** A finger that moves less than this is a tap. */
const TAP_PX = 10;

/**
 * The small view on phones and tablets (the video, the map or the HUD): in the
 * upper left corner, with no bar of buttons. A tap swaps it with the big view,
 * a drag moves it, and its one button opens the video's menu.
 */
function TouchPanel({ off, bottom, onTap, children }: { off: boolean; bottom: number; onTap?: () => void; children: React.ReactNode }) {
  const { t } = useTranslation();
  const saved = useApp((s) => s.settings.mainPanel);
  const setSettings = useApp((s) => s.setSettings);
  const hidden = useApp((s) => s.settings.minimized.includes("mainPanel"));
  const box = useRef<HTMLDivElement>(null);
  const dragged = useRef(false);
  const [live, setLive] = useState<{ x: number; y: number } | null>(null);
  const w = saved ? Math.max(PANEL_MIN_W, Math.min(saved.w, 480)) : TOUCH_W;
  const spot = useFloating("mainPanel", box, { at: saved ?? { x: TOUCH_GAP, y: TOUCH_GAP }, size: { w }, order: ORDER.mainPanel, bias: VERTICAL, off: hidden || off });
  if (hidden || off) return null;
  const at = live ?? spot ?? saved ?? { x: TOUCH_GAP, y: TOUCH_GAP };
  const down = (e: React.PointerEvent) => {
    dragged.current = false;
    if (e.button !== 0) return;
    const from = { x: e.clientX, y: e.clientY };
    const parent = box.current?.offsetParent as HTMLElement | null;
    const h = box.current?.offsetHeight ?? 0;
    if (!parent) return;
    let last = at;
    const move = (ev: PointerEvent) => {
      const dx = ev.clientX - from.x;
      const dy = ev.clientY - from.y;
      if (!dragged.current && Math.hypot(dx, dy) < TAP_PX) return;
      dragged.current = true;
      last = { x: Math.max(0, Math.min(at.x + dx, parent.clientWidth - w)), y: Math.max(0, Math.min(at.y + dy, parent.clientHeight - bottom - h)) };
      setLive(last);
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      if (!dragged.current) return;
      setLive(null);
      const r = settle("mainPanel", { ...last, w, h }, VERTICAL);
      setSettings({ mainPanel: { x: Math.round(r.x), y: Math.round(r.y), w } });
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
  };
  return (
    <div
      ref={box}
      data-fly-view="mainPanel"
      className={`absolute z-600 overflow-hidden rounded-xl border border-white/20 bg-black shadow-[0_4px_16px_rgba(0,0,0,.4)] ${live ? "" : "transition-[left,top] duration-150"}`}
      style={{ left: at.x, top: at.y, width: w, aspectRatio: "16 / 10" }}
    >
      <PlacementScope.Provider value={false}>
        <div className="absolute inset-0" dir="ltr">
          {children}
        </div>
      </PlacementScope.Provider>
      {/* Over all of it: the small view is one button. */}
      <button
        className="absolute inset-0 z-700 bg-transparent touch-none"
        aria-label={t(onTap ? "video.phone.tapToSwap" : "video.panelDrag")}
        data-pip-swap
        onPointerDown={down}
        onContextMenu={openVideoMenu}
        onClick={() => !dragged.current && onTap?.()}
      />
      <button className="absolute end-0 top-0 z-710 w-10 h-10 grid place-items-start justify-items-end p-1.5 text-white" aria-label={t("video.phone.menu")} title={t("video.phone.menu")} data-pip-menu onClick={openVideoMenu}>
        <span className="grid place-items-center w-6 h-6 rounded-full bg-black/55">
          <EllipsisVertical size={14} />
        </span>
      </button>
    </div>
  );
}

/**
 * The telemetry strip: a card over the Fly view, or (`windowed`) the whole of
 * its own window, where the values wrap to the window's width.
 */
export function TelemetryStrip({ bottom = 0, windowed = false }: { bottom?: number; windowed?: boolean }) {
  const { t } = useTranslation();
  const tel = useApp((s) => s.t);
  const missionMode = useApp((s) => s.profile?.commands.mission);
  const old = useApp(valuesOld);
  useUnits((u) => `${u.dist}${u.alt}${u.speed}${u.vspeed}`); // re-render on a unit change
  const pos = useApp((s) => s.settings.teleCard);
  const shown = useApp((s) => s.settings.teleStrip);
  const fields = useApp((s) => s.settings.teleFields);
  const size = useApp((s) => s.settings.teleSize);
  const sz = TELE_SIZES[size];
  // Minimized, the strip is a chip in the navigation (Rail), like the HUD.
  const minimized = useApp((s) => s.settings.minimized.includes("telemetry")) && !windowed;
  const setSettings = useApp((s) => s.setSettings);
  const card = useRef<HTMLDivElement>(null);
  const [drag, setDrag] = useState<{ x: number; y: number } | null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number; field: string } | null>(null);
  // Default spot: bottom left. The layout manager keeps it clear of the panels and the update card.
  const spot = useFloating("teleStrip", card, { at: pos, anchor: { left: 10, bottom: 10 }, order: ORDER.teleStrip, bias: VERTICAL, off: windowed || !tel || !shown || minimized });
  if (windowed && !tel) return <div className="h-full grid place-items-center text-[12px] text-dim">{t("link.noTelemetry")}</div>;
  if (!tel || (!shown && !windowed) || minimized) return null;

  // While dragging, only keep the card inside the view.
  const clamp = (x: number, y: number) => {
    const el = card.current;
    const parent = el?.offsetParent as HTMLElement | null;
    if (!el || !parent) return { x, y };
    return {
      x: Math.max(0, Math.min(x, parent.clientWidth - el.offsetWidth)),
      y: Math.max(0, Math.min(y, parent.clientHeight - bottom + 10 - el.offsetHeight)),
    };
  };
  const onDown = (e: React.PointerEvent) => {
    const el = card.current!;
    const parent = el.offsetParent as HTMLElement;
    const r = el.getBoundingClientRect();
    const pr = parent.getBoundingClientRect();
    const off = { x: e.clientX - r.left, y: e.clientY - r.top };
    (e.target as HTMLElement).setPointerCapture(e.pointerId);
    let last = { x: r.left - pr.left, y: r.top - pr.top };
    setDrag(last);
    const move = (ev: PointerEvent) => {
      last = clamp(ev.clientX - pr.left - off.x, ev.clientY - pr.top - off.y);
      setDrag(last);
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      setDrag(null);
      const p = settle("teleStrip", { ...last, w: el.offsetWidth, h: el.offsetHeight }, VERTICAL);
      setSettings({ teleCard: { x: Math.round(p.x), y: Math.round(p.y) } });
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };
  const at = drag ?? spot ?? pos;
  const style: React.CSSProperties = at ? { left: at.x, top: at.y } : { left: 10, bottom };
  const moving = drag || !spot?.h ? "" : " transition-[left,top] duration-150";

  const wp = waypointFlown(tel, missionMode);
  const all: [string, string, string | undefined, string][] = [
    [t("tele.alt"), fmtNum("alt", tel.alt_rel), unitOf("alt"), "alt_rel"],
    [t("tele.gs"), fmtNum("speed", tel.groundspeed), unitOf("speed"), "groundspeed"],
    [t("tele.vs"), fmtNum("vspeed", tel.climb), unitOf("vspeed"), "climb"],
    [t("tele.hdg"), fmtValue(tel.heading, 0, true), "°", "heading"],
    [t("tele.home"), tel.has_home ? fmtDistance(tel.dist_to_home) : "—", undefined, "dist_to_home"],
    [t("tele.wp"), wp !== null ? `${wp} · ${fmtDistance(tel.wp_dist)}` : "—", undefined, "wp_dist"],
    [t("tele.thr"), String(tel.throttle), "%", "throttle"],
    [t("tele.current"), tel.battery_current.toFixed(1), "A", "battery_current"],
  ];
  const cells = fields.map((k) => all.find((c) => c[3] === k)).filter((c): c is (typeof all)[number] => !!c);
  if (!cells.length) return windowed ? <div className="h-full grid place-items-center text-[12px] text-dim">—</div> : null;
  const values = cells.map(([label, value, unit, key]) => (
    <div
      key={label}
      title={t("gadget.cellHint")}
      onContextMenu={(e) => {
        e.preventDefault();
        setMenu({ x: e.clientX, y: e.clientY, field: key });
      }}
    >
      <span className={`block ${sz.label} text-dim leading-tight`}>{label}</span>
      <b className={`num font-medium ${sz.value} whitespace-nowrap`}>
        {value}
        {unit && <small className="text-[10px] text-muted ms-0.5">{unit}</small>}
      </b>
    </div>
  ));
  const removeItem = menu && (
    <button
      className="w-full text-start px-3 h-7 hover:bg-raised"
      onClick={() => {
        setSettings({ teleFields: fields.filter((k) => k !== menu.field) });
        setMenu(null);
      }}
    >
      {t("tele.remove")}
    </button>
  );
  if (windowed)
    // Its own window: the values wrap to the width. Gadgets live on the Fly view, so only Remove here.
    return (
      <div className="h-full overflow-auto select-none" data-tele-window>
        <div className={`flex flex-wrap gap-x-5 gap-y-2 px-3 py-2 ${old ? "opacity-50" : ""}`}>{values}</div>
        {menu && (
          <div className="fixed inset-0 z-2100" onMouseDown={() => setMenu(null)} onContextMenu={(e) => (e.preventDefault(), setMenu(null))}>
            <div
              className="absolute panel py-1 w-[160px] text-[12.5px]"
              style={{ left: Math.min(menu.x, window.innerWidth - 164), top: Math.max(0, Math.min(menu.y + 4, window.innerHeight - 38)) }}
              onMouseDown={(e) => e.stopPropagation()}
            >
              {removeItem}
            </div>
          </div>
        )}
      </div>
    );
  return (
    <div ref={card} data-fly-view="telemetry" className={`absolute z-600 panel flex items-stretch select-none${moving}`} style={style}>
      <div
        className="w-3.5 flex items-center justify-center cursor-grab active:cursor-grabbing text-dim hover:text-fg border-e border-line/60 touch-none"
        title={t("tele.drag")}
        onPointerDown={onDown}
        onDoubleClick={() => setSettings({ teleCard: null })}
      >
        <GripVertical size={12} />
      </div>
      <div className={`flex gap-4 px-3 py-1.5 ${old ? "opacity-50" : ""}`}>{values}</div>
      <button
        className="w-5 flex items-center justify-center text-dim hover:text-fg border-s border-line/60"
        title={t("tele.minimize")}
        onClick={() => setMinimized("telemetry", true)}
      >
        <Minus size={12} />
      </button>
      {menu && (
        <div className="fixed inset-0 z-2100" onMouseDown={() => setMenu(null)} onContextMenu={(e) => (e.preventDefault(), setMenu(null))}>
          <div className="absolute panel py-1 w-[190px] text-[12.5px]" style={{ left: menu.x, top: menu.y - 4, transform: "translateY(-100%)" }} onMouseDown={(e) => e.stopPropagation()}>
            {removeItem}
            <div className="px-3 pt-1 pb-1 text-[10px] font-semibold uppercase tracking-wider text-dim">{t("gadget.addAs")}</div>
            {(["dial", "readout", "bar", "spark"] as const).map((k) => (
              <button
                key={k}
                className="w-full text-start px-3 h-7 hover:bg-raised"
                onClick={() => {
                  addGadget(k, menu.field);
                  setMenu(null);
                }}
              >
                {t(`gadget.kind.${k}`)}
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
