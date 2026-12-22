import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { dismissHiddenHint, endHiddenHint, SLIDE_MS, useHiddenHint } from "../lib/hiddenHint";
import { setMinimized } from "../lib/video";

/** The view's chip, or the one "Hidden" button when many are folded into it. */
function chipOf(id: string): HTMLElement | null {
  const chip = [...document.querySelectorAll<HTMLElement>("[data-hidden-chip]")].find((e) => e.dataset.hiddenChip === id);
  return (chip ?? document.querySelector("[data-hidden-list]"))?.querySelector("button") ?? null;
}

/**
 * A view was just minimized: an outline slides from where it was into its chip,
 * the chip lights up, and the first few times a note beside it says so.
 * Lives in the navigation, so it stays under dialogs and safety alarms.
 */
export function HiddenHint({ names }: { names: Record<string, string> }) {
  const { t } = useTranslation();
  const { id, from, note, n, at } = useHiddenHint();
  const ghost = useRef<HTMLDivElement>(null);
  const [top, setTop] = useState<number | null>(null);
  const name = id === null ? undefined : names[id];
  const live = name !== undefined;

  // Every render, so the note follows its chip when another view is put back or
  // hidden, or the chips fold into one button. An unchanged place doesn't re-render.
  useLayoutEffect(() => {
    const chip = live && id !== null ? chipOf(id) : null;
    if (chip) setTop(chip.getBoundingClientRect().top);
  });

  useLayoutEffect(() => {
    if (!live || id === null || !from) return;
    const chip = chipOf(id);
    if (!chip) return;
    const to = chip.getBoundingClientRect();
    // Back on the Fly view while the note is up: it already slid.
    if (performance.now() - at > SLIDE_MS) return;
    // Also skips where the webview has no Web Animations.
    if (!chip.animate || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const frame = (x: number, y: number, w: number, h: number, opacity: number) => ({ left: `${x}px`, top: `${y}px`, width: `${w}px`, height: `${h}px`, opacity });
    const slide = ghost.current?.animate([frame(from.x, from.y, from.w, from.h, 0.9), frame(to.left, to.top, to.width, to.height, 0.6)], {
      duration: SLIDE_MS,
      easing: "cubic-bezier(0.4, 0, 0.2, 1)",
    });
    const glow = chip.animate(
      [
        { boxShadow: "0 0 0 0 var(--primary)", backgroundColor: "var(--primary)", color: "var(--primary-fg)" },
        { boxShadow: "0 0 0 7px transparent", backgroundColor: "var(--primary-soft)", color: "var(--primary)" },
      ],
      { duration: 900, delay: SLIDE_MS - 40, easing: "ease-out" },
    );
    return () => {
      slide?.cancel();
      glow.cancel();
    };
    // A new `n` is a new minimize; the other values change with it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [n, live]);

  // A new window size ends it: nothing here renders on a resize.
  useEffect(() => {
    if (id === null) return;
    const end = () => endHiddenHint();
    window.addEventListener("resize", end);
    return () => window.removeEventListener("resize", end);
  }, [id]);

  if (!live || id === null) return null;
  return (
    <>
      <div ref={ghost} aria-hidden className="fixed z-10 rounded-[10px] border-2 border-primary bg-primary-soft opacity-0 pointer-events-none" />
      {note && top !== null && (
        <div
          role="status"
          data-hidden-hint={id}
          className="hidden-hint fixed start-[60px] z-20 w-[236px] rounded-[10px] border border-primary/60 bg-panel px-3 py-2.5 shadow-[0_10px_30px_rgba(0,0,0,0.6)]"
          style={{ top: Math.max(6, Math.min(top - 2, window.innerHeight - 120)) }}
        >
          <i className="absolute -start-[6px] top-[17px] w-2.5 h-2.5 rotate-45 bg-panel border-primary/60 border-b border-l rtl:border-b-0 rtl:border-l-0 rtl:border-t rtl:border-r" aria-hidden />
          <div className="text-[13px] font-semibold text-fg">{t("video.hiddenHintTitle", { name })}</div>
          <div className="mt-0.5 text-[11.5px] leading-snug text-muted">{t("video.hiddenHintBody")}</div>
          <div className="mt-2 flex gap-1.5">
            <button className="btn btn-primary" onClick={() => setMinimized(id, false)}>
              {t("video.show")}
            </button>
            <button className="btn" onClick={dismissHiddenHint}>
              {t("video.gotIt")}
            </button>
          </div>
        </div>
      )}
    </>
  );
}
