import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ChevronDown, ChevronUp } from "lucide-react";
import { useApp } from "../lib/store";

const SEV = ["text-bad", "text-bad", "text-bad", "text-bad", "text-warn", "text-fg", "text-muted", "text-dim"];

function fmtT(ms: number) {
  const s = Math.floor(ms / 1000);
  return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
}

export function Messages() {
  const { t } = useTranslation();
  const messages = useApp((s) => s.messages);
  const [open, setOpen] = useState(true);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [messages, open]);
  return (
    <div className="panel flex flex-col min-h-0">
      <button className="flex justify-between items-center text-[10.5px] text-dim px-2 pt-1.5 pb-1 border-b border-line/60" onClick={() => setOpen(!open)}>
        <span>{t("messages.title", { count: messages.length })}</span>
        {open ? <ChevronDown size={12} /> : <ChevronUp size={12} />}
      </button>
      {open && (
        <div ref={box} className="overflow-y-auto max-h-[140px] px-2 py-1 text-[11px] leading-[1.45] select-text">
          {messages.length === 0 && <div className="text-dim">{t("messages.none")}</div>}
          {messages.map((m, i) => (
            <div key={i} className={SEV[m.severity] ?? ""}>
              <em className="not-italic text-dim mr-2 num">{fmtT(m.t_ms)}</em>
              {m.text}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
