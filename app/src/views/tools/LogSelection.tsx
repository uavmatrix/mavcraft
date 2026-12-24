// Several logs at once on the Logs page: the tick boxes, the strip shown while
// logs are ticked (or were just deleted), the Select menu with its quick
// picks, and the delete question. Logic in lib/logSelection.ts.
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { AlertTriangle, Check, ChevronDown, ListChecks, Loader2, LockKeyhole, LockKeyholeOpen, Minus, Trash2, X } from "lucide-react";
import { fmtLen, useLibrary, wantSummary, type LibraryFile } from "../../lib/logLibrary";
import {
  clearTicks,
  deleteLogs,
  flightsIn,
  keepLogs,
  matchesPick,
  needsSummary,
  QUICK_PICKS,
  tick,
  totalBytes,
  undoDelete,
  useLogSelection,
} from "../../lib/logSelection";
import { formatBytes } from "../../lib/tabState";
import { useApp } from "../../lib/store";

/** A tick box. `on` null: some of the logs it stands for are ticked. */
export function Tick({ on, label, onTick, className = "" }: { on: boolean | null; label: string; onTick: (shift: boolean) => void; className?: string }) {
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={on === null ? "mixed" : on}
      aria-label={label}
      className={`group/tick w-6 h-6 grid place-items-center shrink-0 rounded outline-none focus-visible:ring-1 focus-visible:ring-primary ${className}`}
      onClick={(e) => {
        e.stopPropagation();
        onTick(e.shiftKey);
      }}
      onDoubleClick={(e) => e.stopPropagation()}
    >
      <span
        className={`w-3.5 h-3.5 rounded-[3px] border grid place-items-center ${on === false ? "border-dim/60 bg-bg group-hover/tick:border-fg" : "bg-primary border-primary text-primary-fg"}`}
      >
        {on === null ? <Minus size={10} strokeWidth={3} /> : on && <Check size={10} strokeWidth={3} />}
      </span>
    </button>
  );
}

/** Ticks or unticks a group of logs (a day, or the whole list). */
export function GroupTick({ files, label, className }: { files: LibraryFile[]; label: string; className?: string }) {
  const n = useLogSelection((s) => files.reduce((a, f) => a + (s.ticked.has(f.path) ? 1 : 0), 0));
  if (!files.length) return <span className={`inline-block w-6 ${className ?? ""}`} />;
  const on = n === 0 ? false : n === files.length ? true : null;
  return (
    <Tick
      on={on}
      label={label}
      className={className}
      onTick={() =>
        tick(
          files.map((f) => f.path),
          on !== true,
        )
      }
    />
  );
}

/** The Select menu: quick picks that tick logs. */
export function PickMenu({ label, icon, primary }: { label: string; icon?: ReactNode; primary?: boolean }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  return (
    <span
      className="relative inline-flex"
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOpen(false);
      }}
      onKeyDown={(e) => {
        if (e.key !== "Escape" || !open) return;
        e.stopPropagation();
        setOpen(false);
      }}
    >
      <button className={`btn h-6 px-2 text-[11px] whitespace-nowrap ${primary ? "" : "btn-ghost"}`} aria-haspopup="menu" aria-expanded={open} title={t("logLibrary.selectTip")} onClick={() => setOpen((o) => !o)}>
        {icon}
        {label}
        <ChevronDown size={11} />
      </button>
      {open && (
        <div role="menu" className="absolute end-0 top-7 z-30 min-w-[190px] rounded-md border border-line bg-panel shadow-lg py-1 text-[12px]">
          {QUICK_PICKS.map((p) => (
            <button
              key={p}
              role="menuitem"
              className="w-full px-3 py-1.5 text-start whitespace-nowrap hover:bg-raised"
              onClick={() => {
                setOpen(false);
                useLogSelection.setState({ picking: p });
              }}
            >
              {t(`logLibrary.pick.${p}`)}
            </button>
          ))}
        </div>
      )}
    </span>
  );
}

/**
 * Carries out a quick pick on the listed logs. Picks that need a log's summary
 * wait until every one is read. Returns how far that is, or null.
 */
export function useQuickPick(files: LibraryFile[], ready: boolean): { done: number; total: number } | null {
  const { t } = useTranslation();
  const picking = useLogSelection((s) => s.picking);
  const summaries = useLibrary((s) => s.summaries);
  const waiting = useMemo(() => (picking ? files.filter((f) => needsSummary(f, summaries[f.path], picking)) : []), [picking, files, summaries]);
  useEffect(() => {
    if (!picking || !ready) return;
    if (waiting.length) return waiting.forEach((f) => wantSummary(f.path));
    const hit = files.filter((f) => matchesPick(f, summaries[f.path], picking)).map((f) => f.path);
    useLogSelection.setState({ picking: null, ticked: new Set(hit), anchor: null });
    if (!hit.length) useApp.getState().toast("info", t("logLibrary.noPick"));
  }, [picking, ready, waiting, files, summaries, t]);
  return picking && waiting.length ? { done: files.length - waiting.length, total: files.length } : null;
}

/** Takes the place of the recording strip, so ticking a log doesn't move the list. */
export function SelectionStrip({ picked, progress }: { picked: LibraryFile[]; progress: { done: number; total: number } | null }) {
  const { t } = useTranslation();
  const allKept = picked.length > 0 && picked.every((f) => f.kept);
  const paths = picked.map((f) => f.path);
  return (
    <div className="flex items-center gap-2 h-8 px-3 rail-pad-3 border-b border-line bg-primary-soft text-[11.5px] shrink-0 whitespace-nowrap" data-testid="log-selection">
      {progress ? (
        <>
          <Loader2 size={12} className="animate-spin text-dim" />
          <span className="num">{t("logLibrary.checking", progress)}</span>
          <button className="btn btn-ghost h-6 px-2 text-[11px]" onClick={() => useLogSelection.setState({ picking: null })}>
            {t("common.cancel")}
          </button>
        </>
      ) : picked.length ? (
        <>
          <button className="btn btn-ghost h-6 w-6 p-0" title={t("logLibrary.clearSelection")} aria-label={t("logLibrary.clearSelection")} onClick={clearTicks}>
            <X size={12} />
          </button>
          <b className="font-semibold num truncate" role="status">
            {t("logLibrary.selected", { count: picked.length, size: formatBytes(totalBytes(picked)) })}
          </b>
          <span className="flex-1" />
          <UndoDelete />
          <PickMenu label={t("logLibrary.select")} />
          <button className="btn h-6 px-2 text-[11px]" title={t("logLibrary.keepTip")} onClick={() => void keepLogs(paths, !allKept)}>
            {allKept ? <LockKeyholeOpen size={11} /> : <LockKeyhole size={11} />}
            {t(allKept ? "logLibrary.unkeep" : "logLibrary.keep")}
          </button>
          <button className="btn btn-danger h-6 px-2 text-[11px]" disabled={allKept} title={allKept ? t("logLibrary.keptTip") : undefined} onClick={() => useLogSelection.setState({ asking: paths })}>
            <Trash2 size={11} />
            {t("logLibrary.deleteMany", { count: picked.filter((f) => !f.kept).length })}
          </button>
        </>
      ) : (
        <UndoDelete icon />
      )}
    </div>
  );
}

/** What was just deleted, with Undo while that is possible. */
function UndoDelete({ icon }: { icon?: boolean }) {
  const { t } = useTranslation();
  const undo = useLogSelection((s) => s.undo);
  if (!undo) return null;
  return (
    <>
      {icon && <Trash2 size={12} className="text-dim shrink-0" />}
      <span role="status" className="truncate">
        {t("logLibrary.deletedMany", { count: undo.deleted, size: formatBytes(undo.bytes) })}
      </span>
      <button className="btn h-6 px-2 text-[11px]" onClick={() => void undoDelete()}>
        {t("common.undo")}
      </button>
    </>
  );
}

export function SelectButton() {
  const { t } = useTranslation();
  return <PickMenu label={t("logLibrary.select")} icon={<ListChecks size={12} />} />;
}

/** Asks before deleting: how much space it frees, and whether flights are among the logs. */
export function DeleteDialog({ recording }: { recording: string | null }) {
  const { t } = useTranslation();
  const asking = useLogSelection((s) => s.asking);
  const all = useLibrary((s) => s.files);
  const summaries = useLibrary((s) => s.summaries);
  const no = useRef<HTMLButtonElement>(null);
  const files = useMemo(() => {
    const want = new Set(asking ?? []);
    return (all ?? []).filter((f) => want.has(f.path) && f.path !== recording);
  }, [asking, all, recording]);
  const going = files.filter((f) => !f.kept);
  const kept = files.length - going.length;
  const close = () => useLogSelection.setState({ asking: null });

  useEffect(() => {
    asking?.forEach(wantSummary);
  }, [asking]);
  // The logs went some other way meanwhile: nothing left to ask.
  const none = !!asking && going.length === 0;
  useEffect(() => {
    if (none) close();
  }, [none]);
  useEffect(() => {
    if (!asking) return;
    // A delete never sits on the default button: Enter cancels it.
    no.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      close();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [asking]);

  if (!asking || none) return null;
  const { flights, armed_s, unread } = flightsIn(going, summaries);
  const run = (list: LibraryFile[]) => {
    close();
    void deleteLogs(list.map((f) => f.path));
  };
  const rest = going.filter((f) => !flights.includes(f));
  return (
    <div className="fixed inset-0 z-3000 bg-black/45 grid place-items-center p-4" onMouseDown={close}>
      <div role="alertdialog" aria-modal="true" aria-labelledby="dellogs-title" aria-describedby="dellogs-body" className="panel bg-panel shadow-2xl w-full max-w-[440px]" onMouseDown={(e) => e.stopPropagation()}>
        <div className="flex items-start gap-2.5 px-4 pt-3.5 pb-3">
          <Trash2 size={16} className="mt-0.5 shrink-0 text-bad" aria-hidden />
          <div className="min-w-0 flex flex-col gap-1.5 text-[12px]">
            <div id="dellogs-title" className="text-[14px] font-semibold">
              {t("logLibrary.deleteAsk.title", { count: going.length })}
            </div>
            {going.length === 1 && <p className="num text-muted text-[11px] break-all">{going[0].name}</p>}
            <p id="dellogs-body" className="text-muted">
              {t("logLibrary.deleteAsk.frees", { size: formatBytes(totalBytes(going)) })}
            </p>
            {flights.length > 0 && (
              <p className="flex items-start gap-1.5 rounded-md border border-warn/40 bg-warn/10 px-2 py-1.5 text-warn" data-testid="flights-warning">
                <AlertTriangle size={13} className="mt-0.5 shrink-0" />
                {t("logLibrary.deleteAsk.flights", { count: flights.length, time: fmtLen(armed_s) })}
              </p>
            )}
            {unread > 0 && (
              <p className="flex items-center gap-1.5 text-dim">
                <Loader2 size={12} className="animate-spin shrink-0" />
                {t("logLibrary.deleteAsk.checking", { count: unread })}
              </p>
            )}
            {kept > 0 && <p className="text-muted">{t("logLibrary.deleteAsk.kept", { count: kept })}</p>}
          </div>
        </div>
        <div className="flex flex-wrap justify-end gap-2 px-4 pb-3.5">
          <button ref={no} className="btn" onClick={close}>
            {t("common.cancel")}
          </button>
          {flights.length > 0 && rest.length > 0 && unread === 0 && (
            <button className="btn" onClick={() => run(rest)}>
              {t("logLibrary.deleteAsk.withoutFlights")}
            </button>
          )}
          <button className="btn btn-danger" onClick={() => run(going)}>
            {t("logLibrary.deleteMany", { count: going.length })}
          </button>
        </div>
      </div>
    </div>
  );
}
