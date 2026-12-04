// Vehicle messages (STATUSTEXT), docked as a collapsible strip at the bottom of
// the Fly view. Repeats of the same text are folded into one line with a count.
import { useEffect, useMemo, useRef } from "react";
import { useTranslation } from "react-i18next";
import { ChevronDown, ChevronUp } from "lucide-react";
import { useApp } from "../lib/store";
import type { StatusText } from "../lib/core";

const SEV = ["text-bad", "text-bad", "text-bad", "text-bad", "text-warn", "text-fg", "text-muted", "text-dim"];

export const LOG_OPEN_H = 132;
export const LOG_CLOSED_H = 26;

function fmtT(ms: number) {
  const s = Math.floor(ms / 1000);
  return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
}

/** Fold consecutive repeats ("PreArm: ..." every 30 s) into one row. */
export function foldRepeats(messages: StatusText[]): (StatusText & { count: number })[] {
  const out: (StatusText & { count: number })[] = [];
  for (const m of messages) {
    const last = out[out.length - 1];
    if (last && last.text === m.text && last.severity === m.severity) {
      last.count++;
      last.t_ms = m.t_ms;
    } else out.push({ ...m, count: 1 });
  }
  return out;
}

export function Messages() {
  const { t } = useTranslation();
  const messages = useApp((s) => s.messages);
  const open = useApp((s) => s.settings.logOpen);
  const setSettings = useApp((s) => s.setSettings);
  const rows = useMemo(() => foldRepeats(messages), [messages]);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [rows, open]);
  const last = rows[rows.length - 1];
  return (
    <div className="absolute left-0 right-0 bottom-0 z-[650] bg-panel/95 border-t border-line flex flex-col" style={{ height: open ? LOG_OPEN_H : LOG_CLOSED_H }}>
      <button className="flex items-center gap-2 text-[10.5px] text-dim px-3 h-[25px] shrink-0 border-b border-line/60" onClick={() => setSettings({ logOpen: !open })}>
        <span className="font-semibold uppercase tracking-wider">{t("messages.title", { count: messages.length })}</span>
        {!open && last && (
          <span className={`truncate normal-case tracking-normal text-[11px] ${SEV[last.severity] ?? ""}`}>
            {last.text}
            {last.count > 1 && ` ×${last.count}`}
          </span>
        )}
        <span className="ml-auto">{open ? <ChevronDown size={12} /> : <ChevronUp size={12} />}</span>
      </button>
      {open && (
        <div ref={box} className="flex-1 overflow-y-auto px-3 py-1 text-[11px] leading-[1.45] select-text">
          {rows.length === 0 && <div className="text-dim">{t("messages.none")}</div>}
          {rows.map((m, i) => (
            <div key={i} className={SEV[m.severity] ?? ""}>
              <em className="not-italic text-dim mr-2 num">{fmtT(m.t_ms)}</em>
              {m.text}
              {m.count > 1 && <span className="ml-1.5 px-1 rounded bg-raised text-dim text-[10px] num">×{m.count}</span>}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
