// Cut out part of the open log: pick from when to when, and save that part
// as a smaller log of the same kind beside it. The core brings along what
// the part needs to open like a whole log (parameters, mission, home, the
// flight mode it starts in) and can hide where it was flown, as Copy without
// location does on the Logs page.
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Loader2, Scissors } from "lucide-react";
import { create } from "zustand";
import i18n from "../../../i18n";
import { useApp } from "../../../lib/store";
import { fmtBytes } from "../../../lib/tools";
import { api, cutName, fmtLogTime, parseLogTime, reviewError, useReview, type LogInfo } from "../../../lib/review";
import { modeColor } from "./modes";

export const useCutDialog = create<{ open: boolean }>(() => ({ open: false }));

/** Logs a part can be cut from: ArduPilot's .bin and telemetry logs. */
export function canCut(info: Pick<LogInfo, "format"> | null): boolean {
  return info?.format === "dataflash" || info?.format === "tlog";
}

/** The shortest part worth saving, seconds. */
const MIN_PART_S = 0.5;
/** Kept before and after an armed stretch, so arming and landing are in it. */
const ARMED_MARGIN_S = 5;

export interface CutPick {
  id: "measured" | "view" | "armed" | "whole";
  /** Which armed stretch, counted from 1. */
  n?: number;
  range: [number, number];
}

/**
 * The ready-made parts on offer, the most likely first: what is measured (A
 * to B), what the graph shows when it is zoomed in, each armed stretch with
 * a little before and after, and the whole log.
 */
export function cutPicks(st: { duration: number; view: [number, number]; measure: [number | null, number | null] | null; armed: [number, number][] }): CutPick[] {
  const dur = Math.max(st.duration, 0);
  const fit = ([a, b]: [number, number]): [number, number] => [Math.max(0, Math.min(a, b)), Math.min(dur, Math.max(a, b))];
  const out: CutPick[] = [];
  const m = st.measure;
  if (m && m[0] !== null && m[1] !== null) out.push({ id: "measured", range: fit([m[0], m[1]]) });
  if (st.view[0] > 0.05 || st.view[1] < dur - 0.05) out.push({ id: "view", range: fit(st.view) });
  st.armed.slice(0, 4).forEach(([a, b], i) => out.push({ id: "armed", n: i + 1, range: fit([a - ARMED_MARGIN_S, b + ARMED_MARGIN_S]) }));
  out.push({ id: "whole", range: [0, dur] });
  return out.filter((p) => p.range[1] - p.range[0] >= MIN_PART_S || p.id === "whole");
}

export function CutDialog() {
  const open = useCutDialog((s) => s.open);
  const info = useReview((s) => s.info);
  if (!open || !info) return null;
  return <Dialog info={info} />;
}

function Dialog({ info }: { info: LogInfo }) {
  const { t } = useTranslation();
  const close = () => useCutDialog.setState({ open: false });
  const dur = info.duration_s;
  const picks = useMemo(() => {
    const st = useReview.getState();
    return cutPicks({ duration: dur, view: st.view, measure: st.measure, armed: info.armed });
  }, [info, dur]);
  const [range, setRange] = useState<[number, number]>(picks[0].range);
  // What is typed in each box; a time that can't be read stays there, marked.
  const [typed, setTyped] = useState<[string, string]>([fmtLogTime(picks[0].range[0], true), fmtLogTime(picks[0].range[1], true)]);
  const [hide, setHide] = useState(false);
  const [busy, setBusy] = useState(false);
  const first = useRef<HTMLInputElement>(null);
  const parsed = typed.map(parseLogTime) as [number | null, number | null];
  const bad = [parsed[0] === null || parsed[0] > dur, parsed[1] === null];
  const [a, b] = range;
  const valid = !bad[0] && !bad[1] && b - a >= MIN_PART_S;

  const pick = (r: [number, number]) => {
    setRange(r);
    setTyped([fmtLogTime(r[0], true), fmtLogTime(r[1], true)]);
  };
  const type = (i: 0 | 1, text: string) => {
    const next: [string, string] = [...typed];
    next[i] = text;
    setTyped(next);
    const v = parseLogTime(text);
    if (v === null) return;
    const r: [number, number] = [...range];
    r[i] = Math.min(dur, Math.max(0, v));
    setRange(r);
  };

  useEffect(() => {
    first.current?.select();
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      close();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);

  const save = async () => {
    if (!valid || busy) return;
    const toast = useApp.getState().toast;
    setBusy(true);
    try {
      const r = await api.cut(cutName(info.name, range, hide), a, b, hide);
      if (r) {
        const name = r.path.split(/[\\/]/).pop() ?? r.path;
        toast("ok", i18n.t(r.anon ? "review.cut.doneHidden" : "review.cut.done", { name, size: fmtBytes(r.bytes), moved: r.anon?.moved ?? 0 }));
        close();
      }
    } catch (e) {
      toast("error", i18n.t("appLog.exportFailed", { error: reviewError(e) }));
    } finally {
      setBusy(false);
    }
  };

  const x = (tt: number) => `${(Math.min(1, Math.max(0, tt / Math.max(dur, 0.001))) * 100).toFixed(3)}%`;
  const w = (t0: number, t1: number) => `${(Math.min(1, Math.max(0, (t1 - t0) / Math.max(dur, 0.001))) * 100).toFixed(3)}%`;
  const same = (r: [number, number]) => Math.abs(r[0] - a) < 0.05 && Math.abs(r[1] - b) < 0.05;
  const field = "input h-7 w-[104px] num text-[12px]";

  return (
    <div className="fixed inset-0 z-3000 bg-black/45 grid place-items-center p-4" onMouseDown={close}>
      <div role="dialog" aria-modal="true" aria-labelledby="cut-title" className="panel bg-panel shadow-2xl w-full max-w-[520px] text-[12px]" onMouseDown={(e) => e.stopPropagation()} data-cut-dialog>
        <div className="px-4 pt-3.5 pb-1">
          <div id="cut-title" className="flex items-center gap-2 text-[14px] font-semibold">
            <Scissors size={15} className="text-primary" aria-hidden />
            {t("review.cut.title")}
          </div>
          <p className="text-muted mt-1.5">{t("review.cut.body")}</p>
        </div>
        <div className="px-4 py-2 flex flex-col gap-2.5">
          {/* The whole flight, with the part that is kept bright. */}
          <div className="relative h-7 rounded overflow-hidden border border-line bg-bg" aria-hidden data-cut-strip>
            {info.modes.map((m, i) => (
              <div key={i} className="absolute top-0 h-[9px] opacity-85" style={{ insetInlineStart: x(m.t0), width: w(m.t0, m.t1), background: modeColor(m.name) }} />
            ))}
            {info.armed.map((s, i) => (
              <div key={i} className="absolute top-[14px] h-[3px] rounded-full bg-primary" style={{ insetInlineStart: x(s[0]), width: w(s[0], s[1]) }} />
            ))}
            <div className="absolute inset-y-0 bg-bg/75" style={{ insetInlineStart: 0, width: x(a) }} />
            <div className="absolute inset-y-0 bg-bg/75" style={{ insetInlineStart: x(b), insetInlineEnd: 0 }} />
            {valid && <div className="absolute inset-y-0 border-x-2 border-primary bg-primary/10" style={{ insetInlineStart: x(a), width: w(a, b) }} />}
          </div>
          <div className="flex flex-wrap items-end gap-x-3 gap-y-2">
            <label className="flex flex-col gap-1">
              <span className="label">{t("review.cut.from")}</span>
              <input ref={first} className={`${field} ${bad[0] ? "border-bad/70" : ""}`} value={typed[0]} aria-invalid={bad[0]} onChange={(e) => type(0, e.target.value)} onKeyDown={(e) => e.key === "Enter" && void save()} data-cut-from />
            </label>
            <label className="flex flex-col gap-1">
              <span className="label">{t("review.cut.to")}</span>
              <input className={`${field} ${bad[1] ? "border-bad/70" : ""}`} value={typed[1]} aria-invalid={bad[1]} onChange={(e) => type(1, e.target.value)} onKeyDown={(e) => e.key === "Enter" && void save()} data-cut-to />
            </label>
            <div className={`pb-1.5 ${valid ? "text-muted" : "text-bad"}`} role={valid ? undefined : "alert"}>
              {valid ? t("review.cut.length", { part: fmtLogTime(b - a, true), whole: fmtLogTime(dur) }) : t(bad[0] || bad[1] ? "review.cut.badTime" : "review.cut.tooShort")}
            </div>
          </div>
          <div className="flex flex-wrap gap-1">
            {picks.map((p) => (
              <button
                key={`${p.id}${p.n ?? ""}`}
                className={`px-2 h-6 rounded border text-[11px] ${same(p.range) ? "border-primary/70 text-fg bg-primary/10" : "border-line text-muted hover:text-fg hover:border-primary/60"}`}
                title={`${fmtLogTime(p.range[0], true)} – ${fmtLogTime(p.range[1], true)}`}
                onClick={() => pick(p.range)}
              >
                {t(`review.cut.pick.${p.id}`, { n: p.n })}
              </button>
            ))}
          </div>
          <label className="flex items-start gap-2 mt-1 cursor-pointer">
            <input type="checkbox" className="mt-0.5 accent-[var(--primary)]" checked={hide} onChange={(e) => setHide(e.target.checked)} data-cut-hide />
            <span>
              <span className="text-fg">{t("review.cut.hide")}</span>
              <span className="block text-muted text-[11.5px]">{t("review.cut.hideTip")}</span>
            </span>
          </label>
        </div>
        <div className="flex justify-end gap-2 px-4 pb-3.5 pt-2">
          <button className="btn h-7" onClick={close}>
            {t("common.cancel")}
          </button>
          <button className="btn btn-primary h-7" disabled={!valid || busy} onClick={() => void save()} data-cut-save>
            {busy ? <Loader2 size={13} className="animate-spin" /> : <Scissors size={13} />}
            {t("review.cut.save")}
          </button>
        </div>
      </div>
    </div>
  );
}
