// The Fleet and Messages windows' pop-ups: a slim strip under the rows, never
// over them (lib/slimToasts.ts decides what gets here: safety alarms and
// errors). The worst, newest one shows; "+N more" opens the rest in the strip.
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { X } from "lucide-react";
import { useApp, type Toast } from "../lib/store";
import { openSilenceMenu } from "./SilenceMenu";

const TONE = { info: "border-line", ok: "border-ok/60", warn: "border-warn/70", error: "border-bad/70" };
const DOT = { info: "bg-dim", ok: "bg-ok", warn: "bg-warn", error: "bg-bad" };

/** What one row of the strip says: a grouped card's newest line, with whose it is. */
function rowText(x: Toast): { head: string; text: string; raw: string; severity: number } {
  if (!x.lines?.length) return { head: "", text: x.text, raw: x.raw, severity: x.severity };
  const last = x.lines.reduce((a, b) => (b.at >= a.at ? b : a));
  return { head: x.title ?? "", text: last.text, raw: last.raw, severity: last.severity };
}

export function AlarmStrip() {
  const { t } = useTranslation();
  const toasts = useApp((s) => s.toasts);
  const dismiss = useApp((s) => s.dismissToast);
  const [open, setOpen] = useState(false);
  if (!toasts.length) return null;
  // The worst first (a safety alarm before a refused command), then the newest; folded to one row unless opened.
  const list = toasts.map((x, i) => ({ x, i })).sort((a, b) => a.x.severity - b.x.severity || b.i - a.i).map((e) => e.x);
  const shown = open ? list : list.slice(0, 1);
  const more = list.length - 1;
  return (
    <div className="shrink-0 max-h-[40%] overflow-y-auto border-t border-line bg-panel text-[12px]" role="status" aria-live="polite" data-alarm-strip>
      {shown.map((x, i) => {
        const r = rowText(x);
        return (
          <div
            key={x.id}
            className={`h-7 flex items-center gap-2 px-2 border-s-2 ${TONE[x.kind]} ${i ? "border-t border-t-line" : ""}`}
            title={t("silence.rightClick")}
            onContextMenu={(e) => openSilenceMenu(e, { text: r.raw, sysid: x.sysid, severity: r.severity, autopilot: !!x.autopilot })}
            data-alarm={x.kind}
          >
            <i className={`w-[0.5em] h-[0.5em] rounded-full shrink-0 ${DOT[x.kind]}`} />
            {r.head && <span className="text-muted shrink-0">{r.head}</span>}
            <span className="flex-1 min-w-0 truncate">{r.text}</span>
            {x.count > 1 && <span className="px-1 rounded-sm bg-raised text-muted text-[0.85em] num">×{x.count}</span>}
            {i === 0 && more > 0 && (
              <button type="button" className="px-1.5 rounded-full border border-line text-muted hover:text-fg text-[0.85em] num shrink-0" onClick={() => setOpen(!open)} aria-expanded={open}>
                {open ? t("silence.showLess") : t("messages.moreLines", { count: more })}
              </button>
            )}
            <button type="button" className="text-dim hover:text-fg shrink-0" aria-label={t("common.close")} onClick={() => dismiss(x.id)}>
              <X size={12} />
            </button>
          </div>
        );
      })}
    </div>
  );
}
