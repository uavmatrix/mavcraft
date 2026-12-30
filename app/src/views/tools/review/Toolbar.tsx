// Log review's page buttons: which panels show, saving (pictures, values,
// flight path, a part of the log) and full screen.
import { useEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Check, ChevronDown, Columns2, Download, LineChart, Map as MapIcon, Maximize, Minimize } from "lucide-react";
import i18n from "../../../i18n";
import { useApp } from "../../../lib/store";
import { api, reviewError, useReview } from "../../../lib/review";
import { setReviewFull, showBoth, shownPanels, togglePanel, useReviewFull, useReviewLayout, type ReviewView } from "../../../lib/reviewLayout";
import { copyPicture, pictureName, pictureParts, savePicture, type PictureOf } from "./picture";
import { canCut, useCutDialog } from "./CutDialog";

/** A button with a menu under it. Closes on a click outside, Escape or a pick. */
function Menu({ button, label, title, className, children }: { button: ReactNode; label?: string; title: string; className: string; children: (close: () => void) => ReactNode }) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    list.current?.querySelector<HTMLElement>("button:not(:disabled)")?.focus({ preventScroll: true });
    const down = (e: PointerEvent) => !box.current?.contains(e.target as Node) && setOpen(false);
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setOpen(false);
        box.current?.querySelector("button")?.focus();
      } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        const items = [...(list.current?.querySelectorAll<HTMLElement>("button:not(:disabled)") ?? [])];
        const i = items.indexOf(document.activeElement as HTMLElement);
        e.preventDefault();
        e.stopPropagation();
        items[(i + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length]?.focus();
      }
    };
    window.addEventListener("pointerdown", down, true);
    window.addEventListener("keydown", key, true);
    return () => {
      window.removeEventListener("pointerdown", down, true);
      window.removeEventListener("keydown", key, true);
    };
  }, [open]);
  return (
    <div ref={box} className="relative shrink-0">
      <button className={className} title={title} aria-label={label ?? title} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}>
        {button}
      </button>
      {open && (
        <div ref={list} role="menu" className="absolute end-0 top-full mt-1 z-50 panel bg-panel py-1 min-w-[210px] w-max max-w-[80vw] shadow-2xl text-[12px]">
          {children(() => setOpen(false))}
        </div>
      )}
    </div>
  );
}

const Line = () => <div className="my-1 border-t border-line" role="separator" />;

function Item({ on, disabled, title, onClick, children }: { on?: boolean; disabled?: boolean; title?: string; onClick: () => void; children: ReactNode }) {
  return (
    <button
      role={on === undefined ? "menuitem" : "menuitemcheckbox"}
      aria-checked={on}
      disabled={disabled}
      title={title}
      className="w-full min-h-7 px-3 flex items-center gap-2 text-start hover:bg-raised focus-visible:bg-raised outline-none disabled:opacity-40"
      onClick={onClick}
    >
      {on !== undefined && <span className="w-3 shrink-0 text-primary">{on && <Check size={12} />}</span>}
      {children}
    </button>
  );
}

/** Graph and map, graph only or map only, and a menu for the single panels. `forced`: a phone, where the map sits where there is room for it. */
export function LayoutControls({ forced }: { forced: "below" | "beside" | null }) {
  const { t } = useTranslation();
  const l = useReviewLayout();
  const now = shownPanels(l);
  const pick = (v: ReviewView) => l.set(v === "both" ? showBoth(l) : { view: v });
  const views: [ReviewView, typeof MapIcon][] = [
    ["both", Columns2],
    ["graph", LineChart],
    ["map", MapIcon],
  ];
  return (
    <div className="flex items-center shrink-0">
      <div className="seg">
        {views.map(([v, Icon]) => (
          <button key={v} data-on={l.view === v} data-review-view={v} title={t(`review.layout.${v}`)} aria-label={t(`review.layout.${v}`)} aria-pressed={l.view === v} onClick={() => pick(v)}>
            <Icon size={13} />
          </button>
        ))}
      </div>
      <Menu title={t("review.layout.menu")} className="btn btn-ghost h-6 px-1" button={<ChevronDown size={13} />}>
        {(close) => (
          <>
            {(["fields", "map", "messages"] as const).map((p) => (
              <Item key={p} on={now[p]} onClick={() => l.set(togglePanel(l, p))}>
                {t(`review.layout.panel.${p}`)}
              </Item>
            ))}
            <Line />
            <Item on={forced ? forced === "below" : l.below} disabled={!!forced} onClick={() => l.set({ below: !l.below })}>
              {t("review.layout.below")}
            </Item>
            <Item on={l.marks} onClick={() => l.set({ marks: !l.marks })}>
              {t("review.layout.marks")}
            </Item>
            <Item on={l.paramMarks} onClick={() => l.set({ paramMarks: !l.paramMarks })}>
              {t("review.layout.paramMarks")}
            </Item>
            <Line />
            <Item
              onClick={() => {
                l.reset();
                close();
              }}
            >
              {t("review.layout.reset")}
            </Item>
          </>
        )}
      </Menu>
    </div>
  );
}

export async function doSavePicture(of: PictureOf) {
  const toast = useApp.getState().toast;
  try {
    const path = await savePicture(of);
    if (path) toast("ok", i18n.t("appLog.exported", { path }));
  } catch (e) {
    toast("error", i18n.t("appLog.exportFailed", { error: reviewError(e) }));
  }
}

async function doCopyPicture(of: PictureOf) {
  const toast = useApp.getState().toast;
  try {
    await copyPicture(of);
    toast("ok", i18n.t("review.save.copied"));
  } catch {
    toast("error", i18n.t("review.save.copyFailed"));
  }
}

async function saveCsv() {
  const { info, plotted, view, measure } = useReview.getState();
  if (!info) return;
  const toast = useApp.getState().toast;
  // The measured stretch when there is one, else what the graph shows.
  const [a, b] = measure && measure[0] !== null && measure[1] !== null ? [Math.min(measure[0], measure[1]), Math.max(measure[0], measure[1])] : view;
  try {
    const path = await api.saveCsv(
      pictureName(info.name, [a, b], "csv"),
      plotted.map((p) => ({ key: p.key, field: p.field })),
      a,
      b,
    );
    if (path) toast("ok", i18n.t("appLog.exported", { path }));
  } catch (e) {
    toast("error", i18n.t("appLog.exportFailed", { error: reviewError(e) }));
  }
}

async function savePath(format: "kml" | "gpx") {
  const toast = useApp.getState().toast;
  try {
    if (await api.exportPath(format)) toast("ok", i18n.t("review.exported", { format: format.toUpperCase() }));
  } catch (e) {
    toast("error", reviewError(e));
  }
}

/** Everything that can be saved from the open log. */
export function SaveMenu() {
  const { t } = useTranslation();
  const tab = useReview((s) => s.tab);
  const info = useReview((s) => s.info);
  const plotted = useReview((s) => s.plotted.length);
  const measuring = useReview((s) => !!s.measure && s.measure[1] !== null);
  const layout = useReviewLayout();
  void layout;
  const parts = pictureParts("view");
  const pictures = tab === "graph" && (parts.graph || parts.map);
  return (
    <Menu
      title={t("review.save.tip")}
      label={t("review.save.menu")}
      className="btn btn-ghost h-7 px-2 text-[11.5px]"
      button={
        <>
          <Download size={13} />
          {t("review.save.menu")}
        </>
      }
    >
      {(close) => {
        const run = (f: () => void) => () => {
          close();
          f();
        };
        return (
          <>
            <Item disabled={!pictures} onClick={run(() => void doSavePicture("view"))}>
              {t("review.save.view")}
            </Item>
            {parts.graph && parts.map && (
              <Item disabled={!pictures} onClick={run(() => void doSavePicture("graph"))}>
                {t("review.save.graph")}
              </Item>
            )}
            <Item disabled={!pictures} onClick={run(() => void doCopyPicture("view"))}>
              {t("review.save.copy")}
            </Item>
            <Line />
            <Item disabled={!plotted} onClick={run(() => void saveCsv())}>
              {t(measuring ? "review.save.csvMeasured" : "review.save.csv")}
            </Item>
            <Item onClick={run(() => void savePath("kml"))}>{t("review.save.kml")}</Item>
            <Item onClick={run(() => void savePath("gpx"))}>{t("review.save.gpx")}</Item>
            <Line />
            {/* A title on a disabled button isn't shown everywhere, so the reason is in the item too. */}
            <Item disabled={!canCut(info)} onClick={run(() => useCutDialog.setState({ open: true }))}>
              <span data-cut-item>
                {t("review.save.cut")}
                {!canCut(info) && <span className="block text-[10.5px] text-dim">{t("review.save.cutNoUlog")}</span>}
              </span>
            </Item>
          </>
        );
      }}
    </Menu>
  );
}

export function FullButton() {
  const { t } = useTranslation();
  const on = useReviewFull((s) => s.on);
  const Icon = on ? Minimize : Maximize;
  const label = t(on ? "review.full.off" : "review.full.on");
  return (
    <button className="btn btn-ghost h-7 w-7 px-0 shrink-0" title={label} aria-label={label} aria-pressed={on} onClick={() => void setReviewFull(!on)} data-review-full-button>
      <Icon size={14} />
    </button>
  );
}
