// Right-click menu on the HUD and video: the fast path to every video option.
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { ArrowLeftRight, Check, Circle, ExternalLink, Link2, Loader2, Maximize, Play, Radar, Square } from "lucide-react";
import { useApp } from "../lib/store";
import { detectVideo, showVideo, stopVideo } from "../lib/video";

/** Open the menu from an onContextMenu handler. */
export function openVideoMenu(e: React.MouseEvent) {
  e.preventDefault();
  e.stopPropagation();
  useApp.getState().set({ videoMenu: { x: e.clientX, y: e.clientY } });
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
  // The stream showing now, then recent ones, then what detection found.
  const recent = [...(current ? [current] : []), ...s.settings.recentVideo.filter((u) => u !== current)].filter((u) => !s.videoSources.some((v) => v.url === u));
  const pick = (url: string) => {
    showVideo(url);
    close();
  };

  return (
    <div
      ref={box}
      className="fixed z-[2100] w-[280px] panel py-1 text-[12.5px] shadow-[0_12px_32px_rgba(0,0,0,.5)]"
      style={{ left: pos?.x ?? at.x, top: pos?.y ?? at.y, visibility: pos ? "visible" : "hidden" }}
      onContextMenu={(e) => e.preventDefault()}
    >
      <Item icon={on ? Square : Play} onClick={() => (on ? stopVideo() : s.settings.videoUrl ? showVideo(s.settings.videoUrl) : s.set({ drawer: "video" }), close())}>
        {on ? t("video.stop") : t("video.show")}
        <span className="ml-auto text-[10.5px] text-dim truncate max-w-[150px]" title={t(s.videoState, { codec: s.videoDetail })}>
          {t(s.videoState, { codec: s.videoDetail })}
        </span>
      </Item>

      <Head>{t("video.sources")}</Head>
      {s.videoSources.map((v) => (
        <Item key={v.url} icon={current === v.url ? Check : Circle} onClick={() => pick(v.url)} mono>
          <span className="truncate">{v.url}</span>
          <span className="ml-auto pl-2 text-[10px] text-dim shrink-0">{t(`video.kind.${v.kind}`)}</span>
        </Item>
      ))}
      {recent.map((u) => (
        <Item key={u} icon={current === u ? Check : Circle} onClick={() => pick(u)} mono>
          <span className="truncate">{u}</span>
          <span className="ml-auto pl-2 text-[10px] text-dim shrink-0">{t(u === current ? "video.kind.current" : "video.kind.recent")}</span>
        </Item>
      ))}
      <Item icon={s.videoDetecting ? Loader2 : Radar} spin={s.videoDetecting} onClick={() => void detectVideo(false)}>
        {s.videoDetecting ? t("video.detecting") : t("video.detect")}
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
      <Item icon={ExternalLink} disabled>
        {t("video.detach")}
        <span className="ml-auto text-[10px] text-dim">{t("common.soon")}</span>
      </Item>
      <Item icon={Circle} disabled>
        {t("video.record")}
        <span className="ml-auto text-[10px] text-dim">{t("common.soon")}</span>
      </Item>
    </div>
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
