// Plan view undo/redo buttons, the Ctrl+Z / Ctrl+Y keys, and the card that
// offers last session's unsaved plan back (lib/planHistory.ts).
import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { History as HistoryIcon, Redo2, Undo2, X } from "lucide-react";
import { discardSaved, redoPlan, restoreSaved, undoPlan, usePlanHistory, usePlanRecovery } from "../../lib/planHistory";
import { shortcutKey } from "../../lib/windowKeys";
import { locale } from "../../lib/locale";

const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);

/** Which history key this is: Ctrl/Cmd+Z undo, Ctrl+Y or Ctrl/Cmd+Shift+Z redo. */
export function historyKey(e: { key: string; code?: string; ctrlKey: boolean; metaKey: boolean; altKey: boolean; shiftKey: boolean }): "undo" | "redo" | null {
  if (!(e.ctrlKey || e.metaKey) || e.altKey) return null;
  const k = shortcutKey(e);
  if (k === "z") return e.shiftKey ? "redo" : "undo";
  if (k === "y" && !e.shiftKey) return "redo";
  return null;
}

/** Input types that hold no typed text, so the browser has no undo of its own for them. */
const NO_TEXT = new Set(["checkbox", "radio", "range", "button", "submit", "reset", "color", "file", "image"]);

/**
 * True when Ctrl+Z belongs to this element: a field that edits text keeps
 * its own undo. A select, checkbox or slider has none, so after one is
 * changed (it keeps the focus) the keys undo the plan as usual.
 */
export function keepsOwnUndo(el: Element | null): boolean {
  if (!el) return false;
  if (el.closest("textarea, [contenteditable=''], [contenteditable='true']")) return true;
  const input = el.closest("input");
  return !!input && !NO_TEXT.has((input as HTMLInputElement).type);
}

/** The undo and redo buttons; also listens for the keys while the Plan view is open. */
export function UndoRedo() {
  const { t } = useTranslation();
  const canUndo = usePlanHistory((h) => h.canUndo);
  const canRedo = usePlanHistory((h) => h.canRedo);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const k = historyKey(e);
      if (!k) return;
      // A text field keeps its own undo.
      if (keepsOwnUndo(e.target instanceof Element ? e.target : null)) return;
      e.preventDefault();
      if (k === "undo") undoPlan();
      else redoPlan();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  const mod = isMac ? "⌘" : "Ctrl+";
  return (
    <>
      <button className="btn btn-ghost h-6 w-6 p-0 shrink-0" disabled={!canUndo} onClick={() => undoPlan()} title={`${t("planHistory.undo")} (${mod}Z)`} data-testid="plan-undo">
        <Undo2 size={13} />
      </button>
      <button className="btn btn-ghost h-6 w-6 p-0 shrink-0" disabled={!canRedo} onClick={() => redoPlan()} title={`${t("planHistory.redo")} (${isMac ? "⌘⇧Z" : "Ctrl+Y"})`} data-testid="plan-redo">
        <Redo2 size={13} />
      </button>
    </>
  );
}

/** Last session's unsaved plan, offered back at the top of the Plan map. */
export function RecoveryCard() {
  const { t } = useTranslation();
  const saved = usePlanRecovery((r) => r.saved);
  if (!saved) return null;
  const parts: string[] = [];
  if (saved.missionDirty) parts.push(t("planHistory.items", { n: saved.mission.length - 1 }));
  if (saved.fenceDirty) parts.push(t("planHistory.zones", { n: saved.zones.length }));
  if (saved.rallyDirty) parts.push(t("planHistory.rally", { n: saved.rally.length }));
  const when = new Date(saved.at).toLocaleString(locale(), { dateStyle: "medium", timeStyle: "short" });
  return (
    <div className="absolute top-14 start-[calc(var(--plan-tools-w,0px)+0.75rem)] z-650 flex items-center gap-2 rounded-md border border-primary/50 bg-panel/95 shadow-lg px-3 py-1.5 text-xs max-w-[min(560px,calc(100%-24px))]" data-testid="plan-recovery">
      <HistoryIcon size={14} className="text-primary shrink-0" />
      <div className="min-w-0">
        <div className="font-medium">{t("planHistory.found")}</div>
        <div className="text-dim truncate">
          {parts.join(" · ")} · {t("planHistory.savedAt", { when })}
        </div>
      </div>
      <button className="btn btn-primary h-6 px-2 shrink-0" onClick={restoreSaved} data-testid="plan-recovery-restore">
        {t("planHistory.restore")}
      </button>
      <button className="btn btn-ghost h-6 px-2 shrink-0" onClick={discardSaved} data-testid="plan-recovery-discard">
        {t("planHistory.discard")}
      </button>
      <button className="btn btn-ghost h-6 w-6 p-0 shrink-0 text-dim" onClick={() => usePlanRecovery.setState({ saved: null })} title={t("planHistory.later")}>
        <X size={13} />
      </button>
    </div>
  );
}
