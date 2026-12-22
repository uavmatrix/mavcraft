// Small pieces shared by the setup pages.
import { useEffect, useRef } from "react";
import { live } from "../../lib/store";
import type { Telemetry } from "../../lib/core";

/** Run `fn` on every animation frame with the latest telemetry, outside React.
 *  Live bars write straight to the DOM so they stay smooth without re-renders. */
export function useLiveFrame(fn: (t: Telemetry) => void) {
  const ref = useRef(fn);
  ref.current = fn;
  useEffect(() => {
    let id = 0;
    let lastSeq = -1;
    const loop = () => {
      const t = live.t;
      if (t && t.seq !== lastSeq) {
        lastSeq = t.seq;
        ref.current(t);
      }
      id = requestAnimationFrame(loop);
    };
    id = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(id);
  }, []);
}

/** A page intro: one or two lines of guidance under the title. */
export function Lead({ children }: { children: React.ReactNode }) {
  return <p data-lead className="px-3 pb-2 text-[11.5px] text-muted leading-relaxed max-w-[560px]">{children}</p>;
}

/** A numbered step in a guided flow. */
export function Step({ n, state, children }: { n: number; state: "todo" | "now" | "done"; children: React.ReactNode }) {
  return (
    <li className={`flex gap-2 items-start py-1 ${state === "todo" ? "text-dim" : "text-fg"}`}>
      <span
        className={`mt-px shrink-0 w-4 h-4 rounded-full text-[10px] font-semibold grid place-items-center num ${
          state === "done" ? "bg-ok/20 text-ok" : state === "now" ? "bg-primary text-primary-fg" : "bg-raised text-dim"
        }`}
      >
        {state === "done" ? "✓" : n}
      </span>
      <span className="text-[12px] leading-snug">{children}</span>
    </li>
  );
}

/** A horizontal PWM bar from 800 to 2200 µs, with optional min/max/trim marks. */
export const PWM_LO = 800;
export const PWM_HI = 2200;
export const pct = (v: number) => `${Math.max(0, Math.min(100, ((v - PWM_LO) / (PWM_HI - PWM_LO)) * 100))}%`;
