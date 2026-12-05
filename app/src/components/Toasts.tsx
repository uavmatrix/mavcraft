import { useRef } from "react";
import { X } from "lucide-react";
import { useBlocker } from "../lib/placement";
import { useApp } from "../lib/store";

const TONE = { info: "border-line", ok: "border-ok/60", warn: "border-warn/70", error: "border-bad/70" };
const DOT = { info: "bg-dim", ok: "bg-ok", warn: "bg-warn", error: "bg-bad" };

export function Toasts() {
  const toasts = useApp((s) => s.toasts);
  const dismiss = useApp((s) => s.dismissToast);
  // The on-screen joystick bar steps above a toast instead of hiding under it.
  // Cards don't move for a toast: it goes away by itself.
  const box = useRef<HTMLDivElement>(null);
  useBlocker("toasts", box, { transient: true });
  return (
    <div ref={box} className="fixed bottom-3 left-1/2 -translate-x-1/2 z-[1500] flex flex-col gap-1.5 items-center pointer-events-none">
      {toasts.map((t) => (
        <div key={t.id} className={`pointer-events-auto flex items-center gap-2 max-w-[520px] bg-panel border ${TONE[t.kind]} rounded-lg px-3 py-1.5 shadow-xl text-sm`}>
          <i className={`w-1.5 h-1.5 rounded-full shrink-0 ${DOT[t.kind]}`} />
          <span className="flex-1">{t.text}</span>
          <button className="text-dim hover:text-fg" onClick={() => dismiss(t.id)}>
            <X size={12} />
          </button>
        </div>
      ))}
    </div>
  );
}
