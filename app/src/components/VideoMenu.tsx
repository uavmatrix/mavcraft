// Right-click menu on the HUD and video: the fast path to every video option.
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { ArrowLeftRight, Check, Circle, CircleDot, ExternalLink, Link2, Loader2, Maximize, Play, Plus, Radar, Square, Gauge } from "lucide-react";
import { useApp } from "../lib/store";
import { addVideoTile, canRecord, closeStream, detachHud, detachVideo, detectVideo, makeMain, shownStreams, showVideo, toggleRecording, MAX_STREAMS } from "../lib/video";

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
    const r = box.current.getBoundingClientRect();
    setPos({ x: Math.min(at.x, window.innerWidth - r.width - 6), y: Math.min(at.y, window.innerHeight - r.height - 6) });
  }, [at, s.videoSources.length, s.videoDetecting]);

  useEffect(() => {
    if (!at) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && close();
    const onDown = (e: MouseEvent) => !box.current?.contains(e.target as Node) && close();
    window.addEventListener("keydown", onKey);
    window.addEventListener("mousedown", onDown);
    window.addEventListener("blur", close);
    // Refresh the source list each time the menu opens.
    if (!s.videoDetecting) void detectVideo(false);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("blur", close);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [at]);

  if (!at) return null;
  const on = s.settings.videoAutoStart && !!s.settings.videoUrl;
  const current = on ? s.settings.videoUrl : null;
  // The stream this menu acts on: the one right-clicked, else the main one.
  const target = at.url ?? current;
  const shown = shownStreams();
  const isTile = !!target && s.settings.videoTiles.some((v) => v.url === target);
  const recording = !!target && !!s.recording[target];
  const full = shown.length >= MAX_STREAMS;
  // The stream showing now, then recent ones, then what detection found.
  const recent = [...(current ? [current] : []), ...s.settings.recentVideo.filter((u) => u !== current)].filter((u) => !s.videoSources.some((v) => v.url === u));
  const pick = (url: string) => {
    makeMain(url);
    close();
  };

  return (
    <div
      ref={box}
      className="fixed z-[2100] w-[280px] panel py-1 text-[12.5px] shadow-[0_12px_32px_rgba(0,0,0,.5)]"
      style={{ left: pos?.x ?? at.x, top: pos?.y ?? at.y, visibility: pos ? "visible" : "hidden" }}
      onContextMenu={(e) => e.preventDefault()}
    >
      <Item
        icon={target ? Square : Play}
        onClick={() => (target ? closeStream(target) : s.settings.videoUrl ? showVideo(s.settings.videoUrl) : s.set({ drawer: "video" }), close())}
      >
        {target ? t(isTile ? "video.closeTile" : "video.stop") : t("video.show")}
        {!isTile && (
          <span className="ml-auto text-[10.5px] text-dim truncate max-w-[150px]" title={t(s.videoState, { codec: s.videoDetail })}>
            {t(s.videoState, { codec: s.videoDetail })}
          </span>
        )}
      </Item>
      <Item icon={recording ? Square : CircleDot} disabled={!target || !canRecord(target) || s.detached.includes(target)} onClick={() => (target && void toggleRecording(target), close())}>
        {recording ? t("video.stopRecord") : t("video.record")}
        {recording && <span className="ml-auto h-2 w-2 rounded-full bg-[#ef4444] animate-pulse" />}
      </Item>
      <Item icon={ExternalLink} disabled={!target} onClick={() => (target && void detachVideo(target), close())}>
        {t("video.detach")}
      </Item>
      <Item icon={Gauge} onClick={() => (void detachHud(), close())}>
        {t("video.detachHud")}
      </Item>

      <Head>{t("video.sources")}</Head>
      {s.videoSources.map((v) => (
        <Item key={v.url} icon={shown.includes(v.url) ? Check : Circle} onClick={() => pick(v.url)} mono>
          <span className="truncate">{v.url}</span>
          <span className="ml-auto pl-2 text-[10px] text-dim shrink-0">{t(`video.kind.${v.kind}`)}</span>
          <AddBtn hidden={shown.includes(v.url) || full || !on} onClick={() => (addVideoTile(v.url), close())} />
        </Item>
      ))}
      {recent.map((u) => (
        <Item key={u} icon={shown.includes(u) ? Check : Circle} onClick={() => pick(u)} mono>
          <span className="truncate">{u}</span>
          <span className="ml-auto pl-2 text-[10px] text-dim shrink-0">
            {t(u === current ? "video.kind.current" : shown.includes(u) ? "video.kind.tile" : "video.kind.recent")}
          </span>
          <AddBtn hidden={shown.includes(u) || full || !on} onClick={() => (addVideoTile(u), close())} />
        </Item>
      ))}
      <Item icon={s.videoDetecting ? Loader2 : Radar} spin={s.videoDetecting} onClick={() => void detectVideo(false)}>
        {s.videoDetecting ? t("video.detecting") : t("video.detect")}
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
            <button key={m} className="flex-1" data-on={s.mainView === m} disabled={m === "video" && !on} onClick={() => s.set({ mainView: m })}>
              {t(`video.main.${m}`)}
            </button>
          ))}
        </div>
      </div>
      <Sep />
      <Item icon={ArrowLeftRight} disabled={!on} onClick={() => (s.set({ mainView: s.mainView === "video" ? "map" : "video" }), close())}>
        {t("video.swap")}
        <span className="kbd ml-auto">V</span>
      </Item>
      <Item
        icon={Maximize}
        disabled={!on}
        onClick={async () => {
          s.set({ mainView: "video" });
          const w = getCurrentWindow();
          await w.setFullscreen(!(await w.isFullscreen())).catch(() => {});
          close();
        }}
      >
        {t("video.fullscreen")}
      </Item>
    </div>
  );
}

/** "+" at the end of a source row: show it as another stream. */
function AddBtn({ hidden, onClick }: { hidden: boolean; onClick: () => void }) {
  const { t } = useTranslation();
  if (hidden) return <span className="w-5 shrink-0" />;
  return (
    <span
      role="button"
      title={t("video.addStream")}
      className="w-5 h-5 shrink-0 grid place-items-center rounded text-muted hover:text-fg hover:bg-line"
      onClick={(e) => {
        e.stopPropagation();
        onClick();
      }}
    >
      <Plus size={12} />
    </span>
  );
}

function Head({ children }: { children: React.ReactNode }) {
  return <div className="px-3 pt-2 pb-1 text-[10px] font-semibold uppercase tracking-wider text-dim">{children}</div>;
}

function Sep() {
  return <div className="my-1 h-px bg-line" />;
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
      className={`w-full flex items-center gap-2 px-3 h-7 text-left hover:bg-raised disabled:opacity-40 disabled:hover:bg-transparent ${mono ? "num text-[11.5px]" : ""}`}
    >
      <Icon size={13} className={`shrink-0 text-muted ${spin ? "animate-spin" : ""}`} />
      {children}
    </button>
  );
}
