// A found camera's row actions in the Video drawer: where it plays now, and a
// split Show button: Show (in the Fly panel, under the HUD), or from the arrow
// as a card in the main window, in its own window, or stop it.
import { useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { Check, ChevronDown, SquareArrowOutUpRight, Gauge, PictureInPicture2, Square, type LucideIcon } from "lucide-react";
import { useApp } from "../lib/store";
import { maxStreams, roomForStream, showAsCard, showInPanel, showInWindow, stopEverywhere, videoPlaces, type VideoPlace } from "../lib/video";
import { goView } from "../lib/calCancel";
import { isMobile, isPhone } from "../lib/platform";
import { useAnchoredMenu } from "./useAnchoredMenu";

const PLACE_ICON: Record<VideoPlace, LucideIcon> = { panel: Gauge, card: PictureInPicture2, window: SquareArrowOutUpRight };

/** Small chips saying where the stream plays now. */
export function VideoPlaceChips({ url }: { url: string }) {
  const { t } = useTranslation();
  const places = useApp((s) => videoPlaces(url, s).join(","));
  if (!places) return null;
  return (
    <>
      {(places.split(",") as VideoPlace[]).map((p) => {
        const Icon = PLACE_ICON[p];
        return (
          <span
            key={p}
            data-testid={`video-place-${p}`}
            className="inline-flex items-center gap-1 h-4.5 px-1.5 rounded bg-primary/15 text-primary text-[10px] font-semibold shrink-0"
            title={t(`video.place.${p}Help`)}
          >
            <Icon size={10} />
            {t(`video.place.${p}`)}
          </span>
        );
      })}
    </>
  );
}

/** The menu rows that say where a camera should play: the HUD panel, a card, its own window; and Stop while it plays. */
export function VideoPlaceItems({ url, onPick, onShow }: { url: string; onPick: () => void; onShow?: () => void }) {
  const { t } = useTranslation();
  // A string, so the selector's result stays equal between renders.
  const places = useApp((s) => videoPlaces(url, s).join(",")).split(",");
  const minimized = useApp((s) => s.settings.minimized);
  useApp((s) => s.settings.videoTiles);
  useApp((s) => s.settings.videoMaxStreams);
  const inPanel = places.includes("panel");
  const inCard = places.includes("card");
  const inWindow = places.includes("window");
  // A card needs room among the main window's streams, unless this one already has its place there.
  const cardRoom = inCard || roomForStream(url);
  const item = (icon: LucideIcon, label: string, on: boolean, act: () => void, opts: { disabled?: boolean; title?: string; danger?: boolean } = {}) => {
    const Icon = icon;
    return (
      <button
        role="menuitemcheckbox"
        aria-checked={on}
        disabled={opts.disabled}
        title={opts.title}
        className={`w-full flex items-center gap-2 px-2.5 h-7 text-xs text-start hover:bg-raised disabled:opacity-50 disabled:hover:bg-transparent ${opts.danger ? "text-bad" : ""}`}
        onClick={() => {
          onPick();
          act();
        }}
      >
        <Icon size={12} className={opts.danger ? "" : "text-dim"} />
        <span className="flex-1">{label}</span>
        {on && <Check size={12} className="text-primary" />}
      </button>
    );
  };
  return (
    <>
      {/* No check while the panel or card is a chip in the rail: picking it brings it back. */}
      {item(Gauge, t("video.place.panelAction"), inPanel && !minimized.includes("mainPanel"), () => {
        onShow?.();
        void onFly(() => showInPanel(url));
      })}
      {!isPhone &&
        item(PictureInPicture2, t("video.place.cardAction"), inCard && !minimized.includes(url), () => void onFly(() => showAsCard(url)), {
          // The Fly panel's stream already has its place in the main window.
          disabled: inPanel || !cardRoom,
          title: inPanel ? t("video.place.panelHelp") : !cardRoom ? t("video.maxStreams", { n: maxStreams() }) : undefined,
        })}
      {!isMobile && item(SquareArrowOutUpRight, t("video.place.windowAction"), inWindow, () => void showInWindow(url))}
      {(inPanel || inCard || inWindow) && (
        <>
          <div className="my-1 border-t border-line/60" />
          {item(Square, t("video.stop"), false, () => void stopEverywhere(url), { danger: true })}
        </>
      )}
    </>
  );
}

/** The HUD panel and the cards are on the Fly view: go there first, so picking one always shows it. */
async function onFly(show: () => Promise<void>) {
  if (useApp.getState().view !== "fly" && !(await goView("fly"))) return;
  await show();
}

/** Show (Fly panel) plus an arrow menu: card in the main window, own window, stop. */
export function VideoSourceActions({ url, onShow }: { url: string; onShow?: () => void }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const btnRef = useRef<HTMLButtonElement>(null);
  const { menuRef, style } = useAnchoredMenu(open, () => setOpen(false), btnRef);
  return (
    <span className="inline-flex shrink-0">
      <button
        className="btn h-6 rounded-e-none"
        data-testid="video-source-show"
        title={t("video.place.panelAction")}
        onClick={() => {
          onShow?.();
          void onFly(() => showInPanel(url));
        }}
      >
        {t("video.show")}
      </button>
      <button
        ref={btnRef}
        className="btn h-6 w-6 p-0 rounded-s-none border-s-0 text-muted"
        data-testid="video-source-more"
        title={t("video.place.more")}
        aria-label={t("video.place.more")}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
      >
        <ChevronDown size={12} />
      </button>
      {open &&
        createPortal(
          <div ref={menuRef} role="menu" style={style} onPointerDown={(e) => e.stopPropagation()} className="fixed z-[3000] min-w-52 rounded-md border border-line bg-panel shadow-lg py-1">
            <VideoPlaceItems url={url} onPick={() => setOpen(false)} onShow={onShow} />
          </div>,
          document.body,
        )}
    </span>
  );
}
