// Vehicle messages (STATUSTEXT), docked as a collapsible strip at the bottom of
// the Fly view. Repeats of the same text are folded into one line with a count.
import { useEffect, useMemo, useRef } from "react";
import { useTranslation } from "react-i18next";
import { ChevronDown, ChevronUp } from "lucide-react";
import { useApp } from "../lib/store";
import type { StatusText } from "../lib/core";

const SEV = ["text-bad", "text-bad", "text-bad", "text-bad", "text-warn", "text-fg", "text-muted", "text-dim"];

export const LOG_CLOSED_H = 26;
const LOG_MIN_H = 70;

/** Height of the log strip: the saved height when open, the title bar when closed. */
export function useLogHeight() {
  return useApp((s) => (s.settings.logOpen ? s.settings.logH : LOG_CLOSED_H));
}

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
  const height = useLogHeight();
  const setSettings = useApp((s) => s.setSettings);
  const rows = useMemo(() => foldRepeats(messages), [messages]);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [rows, open]);
  const last = rows[rows.length - 1];
  return (
    // Runs under the drawer tab rail to the window edge, like the map above it, so that corner is never left empty.
    <div className="absolute left-0 -right-(--rail-w) pr-(--rail-w) bottom-0 z-650 bg-panel/95 border-t border-line flex flex-col" style={{ height }}>
      {open && <ResizeHandle />}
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
              {m.count > 1 && <span className="ml-1.5 px-1 rounded-sm bg-raised text-dim text-[10px] num">×{m.count}</span>}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/** Drag the top edge to resize the open log; double-click resets it. */
function ResizeHandle() {
  const { t } = useTranslation();
  const setSettings = useApp((s) => s.setSettings);
  const onDown = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const el = (e.currentTarget as HTMLElement).parentElement!;
    const parentH = (el.offsetParent as HTMLElement | null)?.clientHeight ?? window.innerHeight;
    const startY = e.clientY;
    const startH = el.offsetHeight;
    const move = (ev: PointerEvent) => {
      const h = Math.round(Math.max(LOG_MIN_H, Math.min(parentH * 0.7, startH + startY - ev.clientY)));
      setSettings({ logH: h });
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      document.body.style.cursor = "";
    };
    document.body.style.cursor = "ns-resize";
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };
  return (
    <div
      className="absolute left-0 right-0 top-[-3px] h-[7px] cursor-ns-resize z-10 group touch-none"
      title={t("messages.resize")}
      onPointerDown={onDown}
      onDoubleClick={() => setSettings({ logH: 132 })}
    >
      <div className="mx-auto mt-[2px] h-[3px] w-10 rounded-full bg-line opacity-0 group-hover:opacity-100" />
    </div>
  );
}
