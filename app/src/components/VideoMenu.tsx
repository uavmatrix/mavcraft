// Right-click menu on the HUD and video: the fast path to every video option.
import { canSwapView } from "../lib/swapView";
import { isMobile } from "../lib/platform";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  Activity,
  Antenna,
  ArrowLeftRight,
  BatteryMedium,
  Check,
  ChevronRight,
  Circle,
  CircleDot,
  Crosshair,
  SquareDashedMousePointer,
  SquareArrowOutUpRight,
  LogIn,
  PictureInPicture2,
  Eye,
  EyeOff,
  Gauge,
  LayoutList,
  LayoutTemplate,
  Link2,
  ListPlus,
  Loader2,
  Maximize,
  Minus,
  Mountain,
  Palette,
  Pin,
  PinOff,
  Play,
  Plus,
  Radar,
  RectangleHorizontal,
  RotateCcw,
  Square,
  Tag,
  Usb,
  Video,
  Volume2,
  VolumeX,
} from "lucide-react";
import { CAPTURE_FORMATS, isCapture, parseCapture, withFormat } from "../lib/capture";
import { FIELDS, fieldLabel } from "../lib/fields";
import { DEFAULT_HUD, HUD_ITEMS, hudPrefs, useApp, type HudPrefs } from "../lib/store";
import { currentHudVehicle, layoutFor, toggleHudHidden } from "../lib/hudLayout";
import { openHudEditor } from "./HudEditor";
import {
  addVideoTile,
  ASPECTS,
  canRecord,
  closeStream,
  detachHud,
  detachVideo,
  detectVideo,
  findCaptureDevices,
  replaceStream,
  setAspect,
  setVideoStats,
  setVideoAudio,
  openSenderWindow,
  setVideoSource,
  shownStreams,
  showVideoUnderHud,
  toggleRecordingAnywhere,
  dockVideo,
  maxStreams,
  recentSources,
  setMinimized,
  sourceName,
} from "../lib/video";
import { DEFAULT_HFOV, FOV_CHOICES, setTapAim, setTapAimBinding } from "../lib/tapAim";
import { stopTracking, trackParts, trackState } from "../lib/camTrack";
import { usePayload, sameRef, refOf } from "../lib/payload";
import { setHudPinned, useFleet, vehicleName } from "../lib/fleet";
import { cameraName, NO_VEHICLE, setVideoName, setVideoVehicle, streamKey, videoOwner } from "../lib/videoOwner";
import { VehicleTag } from "./VideoTitle";
import { SourceName } from "./SourceName";
import { POPOUT, WINDOW } from "../lib/popout";
import { isSynthView, SYNTH_VIEW, useSynth } from "../lib/synthView";
import { revealSetting } from "../lib/settingsIndex";
import { linkCameraBrand } from "../lib/uavlink";
import { canHaveSound, resumeAudio } from "../lib/videoAudio";
import { isolate } from "../lib/bidi";

/** The format a capture device is asked for: its best up to 1080p30, or a fixed one. */
function CaptureFormatSub({ url, done }: { url: string; done: () => void }) {
  const { t } = useTranslation();
  const c = parseCapture(url);
  if (!c) return null;
  const set = (f: { w: number; h: number; fps: number } | null) => {
    void replaceStream(url, withFormat(url, f));
    done();
  };
  return (
    <Sub icon={Usb} label={t("video.capture.format")}>
      <Item icon={!c.w ? Check : Circle} onClick={() => set(null)}>
        {t("video.capture.formatAuto")}
      </Item>
      {CAPTURE_FORMATS.map((f) => (
        <Item key={`${f.w}x${f.h}@${f.fps}`} icon={c.w === f.w && c.h === f.h && c.fps === f.fps ? Check : Circle} onClick={() => set(f)} mono>
          {isolate(`${f.w}×${f.h} · ${f.fps} fps`)}
        </Item>
      ))}
    </Sub>
  );
}

/** Name a stream and say which vehicle it comes from (when that can't be worked out, or is wrong). */
function StreamOwnerSub({ url, done }: { url: string; done: () => void }) {
  const { t } = useTranslation();
  const vehicles = useFleet((f) => f.vehicles);
  const picked = useApp((s) => s.settings.videoVehicle[streamKey(url)]);
  const ownName = useApp((s) => s.settings.videoNames[streamKey(url)] ?? "");
  const [name, setName] = useState(ownName);
  useEffect(() => setName(ownName), [ownName]);
  // What it would be without a pick of the user's.
  const auto = videoOwner(url, { ignorePick: true });
  const pick = (v: number | null) => {
    setVideoVehicle(url, v);
    done();
  };
  return (
    <Sub icon={Tag} label={t("videoName.menu")}>
      <Head>{t("videoName.name")}</Head>
      <div className="px-3 pb-1.5">
        <input
          className="input h-7 w-full text-[12px]"
          value={name}
          maxLength={60}
          placeholder={cameraName(url) ?? t("videoName.namePlaceholder")}
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => {
            e.stopPropagation();
            if (e.key === "Enter") {
              setVideoName(url, name);
              done();
            } else if (e.key === "Escape") done();
          }}
          onBlur={() => name !== ownName && setVideoName(url, name)}
        />
      </div>
      <Head>{t("videoName.vehicle")}</Head>
      <Item icon={picked === undefined ? Check : Circle} onClick={() => pick(null)}>
        <span className="truncate">{auto ? t("videoName.autoIs", { name: auto.name }) : t("videoName.auto")}</span>
      </Item>
      {vehicles.map((v) => (
        <Item key={v.sysid} icon={picked === v.sysid ? Check : Circle} onClick={() => pick(v.sysid)}>
          <VehicleTag sysid={v.sysid} />
        </Item>
      ))}
      <Item icon={picked === NO_VEHICLE ? Check : Circle} onClick={() => pick(NO_VEHICLE)}>
        {t("videoName.none")}
      </Item>
    </Sub>
  );
}

/** Open the menu from an onContextMenu handler, for stream `url` (default: the main one). */
export function openVideoMenu(e: React.MouseEvent, url?: string) {
  e.preventDefault();
  e.stopPropagation();
  useApp.getState().set({ videoMenu: { x: e.clientX, y: e.clientY, url } });
}

export function VideoMenu() {
  const { t } = useTranslation();
  const s = useApp();
  const at = s.videoMenu;
  const box = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ x: number; y: number } | null>(null);
  const close = () => s.set({ videoMenu: null });

  // Keep the menu on screen.
  useLayoutEffect(() => {
    if (!at || !box.current) return setPos(null);
    const el = box.current;
    const put = () => {
      const r = el.getBoundingClientRect();
      const next = menuSpot(at, { w: r.width, h: r.height }, { w: window.innerWidth, h: window.innerHeight });
      setPos((p) => (p?.x === next.x && p.y === next.y ? p : next));
    };
    put();
    if (!isMobile) return;
    // A submenu that unfolds inside the menu makes it taller: it moves up to keep its last rows on the screen.
    const grown = new ResizeObserver(put);
    grown.observe(el);
    return () => grown.disconnect();
  }, [at, s.videoSources.length, s.videoDetecting]);

  useEffect(() => {
    if (!at) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && close();
    const onDown = (e: MouseEvent) => !box.current?.contains(e.target as Node) && close();
    // The colour picker is a system dialog: keep the menu open behind it.
    const onBlur = () => !(document.activeElement instanceof HTMLInputElement && document.activeElement.type === "color") && close();
    window.addEventListener("keydown", onKey);
    window.addEventListener("mousedown", onDown);
    window.addEventListener("blur", onBlur);
    // Refresh the source list each time the menu opens.
    if (!s.videoDetecting) void detectVideo(false);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("blur", onBlur);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [at]);
  // Before the early return: hooks run in the same order whether or not the menu is open.
  const synth = useSynth();
  // Aiming ties the stream to the active vehicle (activeSysid in lib/tapAim.ts): without one there is nothing to turn on.
  const noActive = useFleet((f) => !f.vehicles.some((v) => v.active));
  const noPayload = usePayload((p) => !p.view);
  const noVehicle = noActive && noPayload;

  if (!at) return null;
  const on = s.settings.videoAutoStart && !!s.settings.videoUrl;
  // Without video the HUD itself can swap with the map (desktop).
  const canSwap = canSwapView(s);
  const current = on ? s.settings.videoUrl : null;
  // The stream this menu acts on: the one right-clicked, else the main one.
  const target = at.url ?? current;
  const shown = shownStreams();
  const isTile = !!target && s.settings.videoTiles.some((v) => v.url === target);
  const recording = !!target && !!(s.recording[target] || s.recordingElsewhere[target]);
  // In a stream's own window the stream is already out: offer to close the window instead.
  const ownWindow = WINDOW.kind === "video" && !!target && target === WINDOW.url;
  const full = shownStreams().length >= maxStreams(s.settings);
  // The Fly panel's stream (main window only): pops out with the HUD, or as video alone.
  const mainWithHud = !POPOUT && !!target && target === current;
  // The stream showing now, then recent ones, then what detection found.
  const recent = [...(current ? [current] : []), ...recentSources().filter((u) => u !== current)].filter(
    (u) => !s.videoSources.some((v) => v.url === u),
  );
  const pick = (url: string) => {
    void showVideoUnderHud(url);
    close();
  };
  const hud = hudPrefs(s.settings);
  // Shown and hidden HUD items follow the layout of the vehicle on the HUD.
  const hiddenNow = layoutFor(s.settings, currentHudVehicle()).hidden;
  const setHud = (p: Partial<HudPrefs>) => s.setSettings({ hud: { ...hud, ...p } });
  const toggleIn = <T,>(list: T[], v: T) => (list.includes(v) ? list.filter((x) => x !== v) : [...list, v]);
  const aspect = target ? s.settings.videoAspect[target] : undefined;
  const senders = target ? s.videoSenders[target] : undefined;
  const statsShown = !!target && s.settings.videoStats.includes(target);
  const soundOn = !!target && s.settings.videoAudio.includes(target);
  const aim = target ? s.settings.videoTapAim[target] : undefined;
  const synthShown = shown.includes(SYNTH_VIEW);
  // Out in its own window, the stream's state is only known there: say where it is, not "Video off".
  const stateText = !!target && s.detached.includes(target) ? t("video.detached") : t(s.videoState, { codec: s.videoDetail });

  return (
    <div
      ref={box}
      data-video-menu
      className={`fixed z-2100 w-[280px] panel py-1 text-[12.5px] shadow-[0_12px_32px_rgba(0,0,0,.5)] ${isMobile ? "max-h-[calc(100dvh-12px)] overflow-y-auto overscroll-contain" : ""}`}
      style={{
        left: pos?.x ?? at.x,
        top: pos?.y ?? at.y,
        visibility: pos ? "visible" : "hidden",
      }}
      onContextMenu={(e) => e.preventDefault()}
    >
      {target && (
        <div className="px-3 pt-1 pb-1.5 mb-1 border-b border-line">
          <SourceName url={target} className="text-[12px] text-text font-medium max-w-full" />
          {sourceName(target).named && (
            <div className="num text-[10px] text-dim truncate" title={target}>
              {target}
            </div>
          )}
        </div>
      )}
      <Item
        icon={target ? Square : Play}
        onClick={() => {
          if (target) closeStream(target);
          else if (s.settings.videoUrl) void showVideoUnderHud(s.settings.videoUrl);
          else s.set({ drawer: "video" });
          // A stream's own window has nothing left to show.
          if (ownWindow) void closeThisWindow();
          close();
        }}
      >
        {target ? t(isTile ? "video.closeTile" : "video.stop") : t("video.show")}
        {!isTile && !ownWindow && (
          <span className="ms-auto text-[10.5px] text-dim truncate max-w-[150px]" title={stateText}>
            {stateText}
          </span>
        )}
      </Item>
      {/* Phones and tablets: the small view has no button strip of its own. */}
      {isMobile && !isTile && (
        <Item icon={Minus} onClick={() => (setMinimized("mainPanel", true), close())}>
          {t("video.minimize")}
        </Item>
      )}
      <Item
        icon={recording ? Square : CircleDot}
        disabled={!target || !canRecord(target) || (!POPOUT && s.detached.includes(target))}
        onClick={() => (target && void toggleRecordingAnywhere(target), close())}
      >
        {recording ? t("video.stopRecord") : t("video.record")}
        {recording && <span className="ms-auto h-2 w-2 rounded-full bg-[#ef4444] animate-pulse" />}
      </Item>
      {/* A phone or tablet has one window: nothing opens, docks or closes in another there. */}
      {isMobile ? null : ownWindow ? (
        <>
          {/* Back into the main window as a floating card (or to its own place there). */}
          <Item icon={PictureInPicture2} onClick={() => (void dockVideo(target), close())}>
            {t("video.dock")}
          </Item>
          <Item icon={LogIn} onClick={() => (void closeThisWindow(), close())}>
            {t("video.closeWindow")}
          </Item>
        </>
      ) : (
        <>
          {/* The main stream pops out with the HUD over it, or as video alone. */}
          {mainWithHud && target && (
            <Item icon={SquareArrowOutUpRight} onClick={() => (void detachVideo(target, true), close())}>
              {t("video.detachWithHud")}
            </Item>
          )}
          <Item icon={SquareArrowOutUpRight} disabled={!target} onClick={() => (target && void detachVideo(target, mainWithHud ? false : undefined), close())}>
            {t(mainWithHud ? "video.detachVideoOnly" : "video.detach")}
          </Item>
        </>
      )}
      {isMobile ? null : WINDOW.kind === "hud" ? (
        <Item icon={LogIn} onClick={() => (void closeThisWindow(), close())}>
          {t("video.closeWindow")}
        </Item>
      ) : (
        <Item icon={Gauge} onClick={() => (void detachHud(), close())}>
          {t("video.detachHud")}
        </Item>
      )}

      <Sub icon={Video} label={t("video.menuVideo")}>
        <Item
          icon={on ? Square : Play}
          onClick={() => (on ? closeStream(s.settings.videoUrl) : s.settings.videoUrl ? void showVideoUnderHud(s.settings.videoUrl) : s.set({ drawer: "video" }), close())}
        >
          {on ? t("video.stop") : t("video.show")}
        </Item>
        <Head>{t("video.sources")}</Head>
        {s.videoSources.map((v) => (
          <Item key={v.url} icon={shown.includes(v.url) ? Check : Circle} onClick={() => pick(v.url)}>
            <SourceName url={v.url} className="text-[11.5px]" />
            <span className="ms-auto ps-2 text-[10px] text-dim shrink-0">{v.kind === "uavcast" ? linkCameraBrand(v.url) : t(`video.kind.${v.kind}`)}</span>
            <AddBtn hidden={shown.includes(v.url) || full || !on} onClick={() => (addVideoTile(v.url), close())} />
          </Item>
        ))}
        {recent.map((u) => (
          <Item key={u} icon={shown.includes(u) ? Check : Circle} onClick={() => pick(u)}>
            <SourceName url={u} className="text-[11.5px]" />
            <span className="ms-auto ps-2 text-[10px] text-dim shrink-0">
              {t(u === current ? "video.kind.current" : shown.includes(u) ? "video.kind.tile" : "video.kind.recent")}
            </span>
            <AddBtn hidden={shown.includes(u) || full || !on} onClick={() => (addVideoTile(u), close())} />
          </Item>
        ))}
        {!recent.includes(SYNTH_VIEW) && (
          <Item icon={synthShown ? Check : Mountain} onClick={() => pick(SYNTH_VIEW)}>
            {t("synth.name")}
            <span className="ms-auto ps-2 text-[10px] text-dim shrink-0">{t("synth.kind")}</span>
            <AddBtn hidden={synthShown || full || !on} onClick={() => (addVideoTile(SYNTH_VIEW), close())} />
          </Item>
        )}
        <Item icon={s.videoDetecting ? Loader2 : Radar} spin={s.videoDetecting} onClick={() => void detectVideo(false)}>
          {s.videoDetecting ? t("video.detecting") : t("video.detect")}
        </Item>
        <Item icon={Usb} onClick={() => void findCaptureDevices()}>
          {t("video.capture.find")}
        </Item>
        <Item
          icon={Plus}
          disabled={full}
          onClick={() => {
            const { x, y } = at;
            s.set({ videoMenu: null, addCamera: { x, y } });
          }}
        >
          {t("video.addCamera")}
        </Item>
        <Item icon={Link2} onClick={() => (s.set({ drawer: "video" }), close())}>
          {t("video.enterUrl")}
        </Item>
      </Sub>
      {target && senders && (
        <Sub icon={Antenna} label={t("video.senders.menu", { port: senders.port })}>
          {senders.sources.map((src) => (
            <Item key={src} icon={src === senders.shown ? Check : Circle} onClick={() => (setVideoSource(target, src), close())} mono>
              {src}
            </Item>
          ))}
          {!isMobile &&
            senders.sources.map((src) => (
              <Item key={`own-${src}`} icon={SquareArrowOutUpRight} onClick={() => (openSenderWindow(target, src), close())}>
                {t("video.senders.ownWindow", { sender: src })}
              </Item>
            ))}
        </Sub>
      )}
      {target && !isSynthView(target) && !/^demo:/i.test(target) && <StreamOwnerSub url={target} done={close} />}
      <Item
        icon={soundOn ? Volume2 : VolumeX}
        disabled={!target || !canHaveSound(target)}
        onClick={() => {
          if (!target) return;
          if (!soundOn) resumeAudio();
          setVideoAudio(target, !soundOn);
          close();
        }}
      >
        {t("video.sound.menu")}
        {soundOn && <Check size={13} className="ms-auto text-muted" />}
      </Item>
      <Item icon={Activity} disabled={!target || /^(https?:|demo:|synthetic:)/i.test(target)} onClick={() => (target && setVideoStats(target, !statsShown), close())}>
        {t("video.stats.menu")}
        {statsShown && <Check size={13} className="ms-auto text-muted" />}
      </Item>
      <Item icon={Crosshair} disabled={!target || isSynthView(target) || (!aim && noVehicle)} onClick={() => (target && setTapAim(target, !aim), close())}>
        {t("video.tapAim.menu")}
        {aim && <span className="ms-auto text-[10.5px] text-dim truncate max-w-[90px]">{vehicleName(aim.sysid)}</span>}
        {!aim && noVehicle && <span className="ms-auto text-[10.5px] text-dim truncate max-w-[90px]">{t("hud.noVehicle")}</span>}
        {aim && <Check size={13} className="shrink-0 text-muted" />}
      </Item>
      {target && aim && <TapAimSub url={target} />}
      {target && aim && <StopTrackItem url={target} done={close} />}
      {target && isCapture(target) && <CaptureFormatSub url={target} done={close} />}
      <Sub icon={RectangleHorizontal} label={t("video.aspect")} disabled={!target}>
        <Item icon={!aspect ? Check : Circle} onClick={() => target && setAspect(target, null)}>
          {t("video.aspectAuto")}
        </Item>
        {ASPECTS.map((a) => (
          <Item key={a.id} icon={aspect && Math.abs(aspect - a.r) < 0.001 ? Check : Circle} onClick={() => target && setAspect(target, a.r)}>
            {a.id}
          </Item>
        ))}
        <Item icon={Link2} onClick={() => (s.set({ drawer: "video" }), close())}>
          {t("video.aspectCustomMenu")}
        </Item>
      </Sub>
      <Sep />
      <HudPinItem />
      <Item
        icon={LayoutTemplate}
        onClick={() => {
          const { x, y } = at;
          close();
          openHudEditor(x, y);
        }}
      >
        {t("hudEdit.menu")}
      </Item>
      <Sub icon={ListPlus} label={t("hudMenu.userItems")}>
        {FIELDS.map((f) => (
          <Item key={f.key} icon={hud.user.includes(f.key) ? Check : Circle} onClick={() => setHud({ user: toggleIn(hud.user, f.key) })}>
            {fieldLabel(t, f.key)}
            {f.unit && <span className="ms-auto text-[10.5px] text-dim">{f.unit}</span>}
          </Item>
        ))}
      </Sub>
      <Sub icon={Palette} label={t("hudMenu.colors")}>
        <ColorItem label={t("hudMenu.sky")} value={hud.sky} fallback="#3f79b0" set={(v) => setHud({ sky: v })} />
        <ColorItem label={t("hudMenu.ground")} value={hud.ground} fallback="#7a5532" set={(v) => setHud({ ground: v })} />
        <Item icon={RotateCcw} disabled={!hud.sky && !hud.ground} onClick={() => setHud({ sky: DEFAULT_HUD.sky, ground: DEFAULT_HUD.ground })}>
          {t("hudMenu.resetColors")}
        </Item>
      </Sub>
      <Sub icon={BatteryMedium} label={t("hudMenu.cells")}>
        {[0, -1, 2, 3, 4, 6, 8, 10, 12, 14].map((n) => (
          <Item key={n} icon={hud.cells === n ? Check : Circle} onClick={() => setHud({ cells: n })}>
            {n === 0 ? t("common.off") : n === -1 ? t("hudMenu.cellsAuto") : `${n}S`}
          </Item>
        ))}
      </Sub>
      <Sub icon={Mountain} label={t("synth.title")}>
        <Item icon={synth.behindHud ? Check : Circle} onClick={() => synth.set({ behindHud: !synth.behindHud })}>
          {t("synth.behindHud")}
        </Item>
        <Item icon={synthShown ? Check : Plus} disabled={synthShown || full} onClick={() => (addVideoTile(SYNTH_VIEW), close())}>
          {t("synth.show")}
        </Item>
        <Item
          icon={Link2}
          onClick={() => {
            s.set({ drawer: "map" });
            revealSetting(t("synth.title"));
            close();
          }}
        >
          {t("synth.settings")}
        </Item>
      </Sub>
      <Item icon={hud.icons ? Eye : EyeOff} onClick={() => setHud({ icons: !hud.icons })}>
        {t("hudMenu.showIcons")}
        {hud.icons && <Check size={13} className="ms-auto text-muted" />}
      </Item>
      <Sub icon={Gauge} label={t("hudMenu.tapes")}>
        {(["ground", "air"] as const).map((v) => (
          <Item key={v} icon={hud.speedSource === v ? Check : Circle} onClick={() => setHud({ speedSource: v })}>
            {t(`hudMenu.speedSource.${v}`)}
          </Item>
        ))}
        <Sep />
        {(["home", "msl"] as const).map((v) => (
          <Item key={v} icon={hud.altRef === v ? Check : Circle} onClick={() => setHud({ altRef: v })}>
            {t(`hudMenu.altRef.${v}`)}
          </Item>
        ))}
      </Sub>
      <Sub icon={LayoutList} label={t("hudMenu.items")}>
        {HUD_ITEMS.map((i) => (
          <Item key={i} icon={hiddenNow.includes(i) ? Circle : Check} onClick={() => toggleHudHidden(i)}>
            {t(`hudMenu.item.${i}`)}
          </Item>
        ))}
      </Sub>

      <Head>{t("video.hudOverlay")}</Head>
      <div className="px-2 pb-1">
        <div className="seg w-full">
          {(["full", "minimal", "off"] as const).map((m) => (
            <button key={m} className="flex-1" data-on={s.settings.hudOverVideo === m} onClick={() => s.setSettings({ hudOverVideo: m })}>
              {t(`video.hud.${m}`)}
            </button>
          ))}
        </div>
      </div>
      <Head>{t("video.mainView")}</Head>
      <div className="px-2 pb-1">
        <div className="seg w-full">
          {(["map", "video"] as const).map((m) => (
            <button key={m} className="flex-1" data-on={s.settings.mainView === m} disabled={m === "video" && !canSwap} onClick={() => s.setSettings({ mainView: m })}>
              {t(`video.main.${m}`)}
            </button>
          ))}
        </div>
      </div>
      <Sep />
      <Item icon={ArrowLeftRight} disabled={!canSwap} onClick={() => (s.setSettings({ mainView: s.settings.mainView === "video" ? "map" : "video" }), close())}>
        {t("video.swap")}
        {!isMobile && <span className="kbd ms-auto">V</span>}
      </Item>
      {!isMobile && (
        <Item
          icon={Maximize}
          disabled={!on && !POPOUT}
          onClick={async () => {
            // A pop-out goes full screen itself; the main window shows the video full screen.
            if (!POPOUT) s.setSettings({ mainView: "video" });
            const w = getCurrentWindow();
            await w.setFullscreen(!(await w.isFullscreen())).catch(() => {});
            close();
          }}
        >
          {t("video.fullscreen")}
        </Item>
      )}
    </div>
  );
}

/** Tap to aim on one stream: its field of view, and its gimbal and camera when the vehicle has several. */
function TapAimSub({ url }: { url: string }) {
  const { t } = useTranslation();
  const aim = useApp((s) => s.settings.videoTapAim[url]);
  const view = usePayload((s) => s.view);
  if (!aim) return null;
  const here = view?.sysid === aim.sysid ? view : null;
  const set = (p: Parameters<typeof setTapAimBinding>[1]) => setTapAimBinding(url, p);
  return (
    <Sub icon={Crosshair} label={t("video.tapAim.fov")}>
      <Item icon={aim.fov === null ? Check : Circle} onClick={() => set({ fov: null })}>
        {t("video.tapAim.fovAuto", { deg: DEFAULT_HFOV })}
      </Item>
      {FOV_CHOICES.map((d) => (
        <Item key={d} icon={aim.fov === d ? Check : Circle} onClick={() => set({ fov: d })}>
          {t("video.tapAim.fovDeg", { deg: d })}
        </Item>
      ))}
      {here && here.gimbals.length > 1 && (
        <>
          <Head>{t("video.tapAim.gimbal")}</Head>
          {here.gimbals.map((g, i) => (
            <Item key={`g${g.comp}.${g.device}`} icon={sameRef(g, aim.gimbal ?? here.gimbals[0]) ? Check : Circle} onClick={() => set({ gimbal: refOf(g) })}>
              {t("video.tapAim.gimbalN", { n: i + 1 })}
              <span className="ms-auto text-[10px] text-dim num">{`${g.comp}.${g.device}`}</span>
            </Item>
          ))}
        </>
      )}
      {here && here.cameras.length > 1 && (
        <>
          <Head>{t("video.tapAim.camera")}</Head>
          {here.cameras.map((c, i) => (
            <Item key={`c${c.comp}.${c.device}`} icon={sameRef(c, aim.camera ?? here.cameras[0]) ? Check : Circle} onClick={() => set({ camera: refOf(c) })}>
              {c.name || t("video.tapAim.cameraN", { n: i + 1 })}
              <span className="ms-auto text-[10px] text-dim num">{`${c.comp}.${c.device}`}</span>
            </Item>
          ))}
        </>
      )}
    </Sub>
  );
}

/** Stop tracking, while the stream's camera tracks. */
function StopTrackItem({ url, done }: { url: string; done: () => void }) {
  const { t } = useTranslation();
  const aim = useApp((s) => s.settings.videoTapAim[url]);
  const view = usePayload((s) => s.view);
  const parts = trackParts(aim, view);
  if (!parts.ok || !trackState(parts.camera, null).show) return null;
  return (
    <Item icon={SquareDashedMousePointer} onClick={() => (void stopTracking(url), done())}>
      {t("video.track.stopMenu")}
    </Item>
  );
}

/** Close this pop-out: what it showed goes back into the main window. */
async function closeThisWindow() {
  await getCurrentWindow()
    .close()
    .catch(() => {});
}

/** "+" at the end of a source row: show it as another stream. */
function AddBtn({ hidden, onClick }: { hidden: boolean; onClick: () => void }) {
  const { t } = useTranslation();
  if (hidden) return <span className="w-5 shrink-0" />;
  return (
    <span
      role="button"
      title={t("video.addStream")}
      className="w-5 h-5 shrink-0 grid place-items-center rounded-sm text-muted hover:text-fg hover:bg-line"
      onClick={(e) => {
        e.stopPropagation();
        onClick();
      }}
    >
      <Plus size={12} />
    </span>
  );
}

/** Where a menu of `size` opened at `at` goes: inside the view, and never above its top edge (a menu taller than the view scrolls). */
export function menuSpot(at: { x: number; y: number }, size: { w: number; h: number }, view: { w: number; h: number }) {
  return { x: Math.min(at.x, view.w - size.w - 6), y: Math.max(6, Math.min(at.y, view.h - size.h - 6)) };
}

/**
 * What opens and closes a submenu's row: hover or click with a mouse, only the tap on a touch screen.
 * A tap also counts as the pointer coming in: with both, it would open the row and close it again.
 */
export function subRow(touch: boolean, disabled: boolean, setOpen: (next: boolean | ((open: boolean) => boolean)) => void) {
  return {
    onMouseEnter: touch ? undefined : () => void (disabled || setOpen(true)),
    onMouseLeave: touch ? undefined : () => setOpen(false),
    onClick: () => setOpen((open) => !open),
  };
}

/** A row that opens a flyout to the side on hover or click; on a touch screen it unfolds under the row. */
function Sub({ icon: Icon, label, children, disabled }: { icon: typeof Play; label: string; children: React.ReactNode; disabled?: boolean }) {
  const [open, setOpen] = useState(false);
  const row = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const [place, setPlace] = useState<{ left: boolean; top: number }>({
    left: false,
    top: 0,
  });
  useLayoutEffect(() => {
    if (!open || !row.current || !panel.current) return;
    const r = row.current.getBoundingClientRect();
    const p = panel.current.getBoundingClientRect();
    setPlace({
      left: r.right + p.width > window.innerWidth - 6,
      top: Math.min(0, window.innerHeight - 6 - (r.top + p.height)),
    });
  }, [open]);
  const on = subRow(isMobile, !!disabled, setOpen);
  return (
    <div ref={row} className="relative" onMouseEnter={on.onMouseEnter} onMouseLeave={on.onMouseLeave}>
      <button
        disabled={disabled}
        onClick={on.onClick}
        className={`w-full flex items-center gap-2 px-3 h-7 text-start hover:bg-raised disabled:opacity-40 disabled:hover:bg-transparent ${open ? "bg-raised" : ""}`}
      >
        <Icon size={13} className="shrink-0 text-muted" />
        {label}
        <ChevronRight size={13} className={`ms-auto text-dim ${isMobile && open ? "rotate-90" : ""}`} />
      </button>
      {open && isMobile && <div className="ps-4 bg-raised/40">{children}</div>}
      {open && !isMobile && (
        <div
          ref={panel}
          className="absolute w-[260px] max-h-[70vh] overflow-y-auto panel py-1 shadow-[0_12px_32px_rgba(0,0,0,.5)]"
          style={{
            top: place.top - 4,
            ...(place.left ? { right: "100%" } : { left: "100%" }),
          }}
        >
          {children}
        </div>
      )}
    </div>
  );
}

/** A colour row: the swatch opens the system colour picker; × goes back to the default. */
function ColorItem({ label, value, fallback, set }: { label: string; value: string | null; fallback: string; set: (v: string | null) => void }) {
  const { t } = useTranslation();
  return (
    <label className="w-full flex items-center gap-2 px-3 h-7 hover:bg-raised cursor-pointer">
      <input
        type="color"
        className="h-4 w-5 shrink-0 cursor-pointer rounded-sm border border-line bg-transparent p-0"
        value={value ?? fallback}
        onChange={(e) => set(e.target.value)}
      />
      {label}
      {value && (
        <span
          role="button"
          title={t("hudMenu.resetColor")}
          className="ms-auto w-5 h-5 grid place-items-center rounded-sm text-muted hover:text-fg hover:bg-line"
          onClick={(e) => {
            e.preventDefault();
            set(null);
          }}
        >
          <RotateCcw size={11} />
        </span>
      )}
    </label>
  );
}

function Head({ children }: { children: React.ReactNode }) {
  return <div className="px-3 pt-2 pb-1 text-[10px] font-semibold uppercase tracking-wider text-dim">{children}</div>;
}

function Sep() {
  return <div className="my-1 h-px bg-line" />;
}

/**
 * With several vehicles: keep the HUD on the active vehicle when another is
 * picked on the map or in Fleet, or let it follow the pick again.
 */
function HudPinItem() {
  const { t } = useTranslation();
  const pinned = useApp((s) => s.settings.hudPinned);
  const many = useFleet((f) => f.vehicles.length > 1);
  const active = useFleet((f) => f.vehicles.find((v) => v.active)?.sysid ?? null);
  useApp((s) => s.settings.vehicleMeta);
  if (!many || active === null) return null;
  return (
    <Item icon={pinned ? PinOff : Pin} onClick={() => setHudPinned(!pinned)}>
      <span className="truncate">{pinned ? t("hudPin.unpin") : t("hudPin.pin", { name: vehicleName(active) })}</span>
    </Item>
  );
}

function Item({
  icon: Icon,
  children,
  onClick,
  disabled,
  mono,
  spin,
}: {
  icon: typeof Play;
  children: React.ReactNode;
  onClick?: () => void;
  disabled?: boolean;
  mono?: boolean;
  spin?: boolean;
}) {
  return (
    <button
      disabled={disabled}
      onClick={onClick}
      className={`w-full flex items-center gap-2 px-3 h-7 text-start hover:bg-raised disabled:opacity-40 disabled:hover:bg-transparent ${mono ? "num text-[11.5px]" : ""}`}
    >
      <Icon size={13} className={`shrink-0 text-muted ${spin ? "animate-spin" : ""}`} />
      {children}
    </button>
  );
}
