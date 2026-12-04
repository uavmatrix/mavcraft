// The one confirmation dialog for commands sent from places without their own
// confirm control (⌘K, mode menus while armed, link changes). See lib/safety.ts.
import { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { AlertTriangle } from "lucide-react";
import { answer, useConfirm } from "../lib/safety";

export function ConfirmDialog() {
  const { t } = useTranslation();
  const q = useConfirm((c) => c.pending);
  const yes = useRef<HTMLButtonElement>(null);
  const no = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!q) return;
    // A dangerous action never sits on the default button: Enter cancels it.
    (q.danger ? no : yes).current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        answer(false);
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [q]);

  if (!q) return null;
  const vars = { ...q.vars, mode: q.vars?.mode ? t(`mode.${q.vars.mode}`, { defaultValue: String(q.vars.mode) }) : undefined };
  return (
    <div className="fixed inset-0 z-[3000] bg-black/45 grid place-items-center p-4" onMouseDown={() => answer(false)}>
      <div
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="confirm-title"
        aria-describedby="confirm-body"
        className="panel bg-panel shadow-2xl w-full max-w-[400px]"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="flex items-start gap-2.5 px-4 pt-3.5 pb-3">
          <AlertTriangle size={16} className={`mt-0.5 shrink-0 ${q.danger ? "text-bad" : "text-primary"}`} aria-hidden />
          <div className="min-w-0">
            <div id="confirm-title" className="text-[14px] font-semibold">
              {t(`safety.${q.key}.title`, vars)}
            </div>
            <p id="confirm-body" className="text-[12px] text-muted mt-1">
              {t(`safety.${q.key}.body`, vars)}
            </p>
          </div>
        </div>
        <div className="flex justify-end gap-2 px-4 pb-3.5">
          <button ref={no} className="btn" onClick={() => answer(false)}>
            {t("safety.cancel")}
          </button>
          <button ref={yes} className={`btn ${q.danger ? "btn-danger" : "btn-primary"}`} onClick={() => answer(true)}>
            {t(`safety.${q.key}.ok`, vars)}
          </button>
        </div>
      </div>
    </div>
  );
}
