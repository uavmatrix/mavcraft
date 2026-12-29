// Setup > Tuning > Notch filter: open a flight log, see the gyro noise before
// and after the filters, and set the harmonic notch from what the log shows.
// Edits re-estimate the result from the log's own samples; writing goes
// through the tuning review like any other tuning change.
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { AlertTriangle, Check, FolderOpen, Info, RotateCcw, ScrollText } from "lucide-react";
import { SectionTitle } from "../../../components/ParamControls";
import { ConfirmButton } from "../../../components/VehicleActions";
import { run } from "../../../lib/actions";
import { core, isCoreError } from "../../../lib/core";
import {
  axisOf,
  fieldValue,
  forgetRunningHarmonics,
  harmonicsNeedReboot,
  harmonicsOf,
  loggingNeedsReboot,
  markLoggingReboot,
  loggingPlan,
  MODE,
  notchApi,
  notchMarks,
  noteRunningHarmonics,
  PREFIX,
  toDb,
  useNotch,
  vehicleNotch,
  withDraft,
  withField,
  writePlan,
  type Analysis,
  type Axis,
  type Finding,
  type NotchField,
  type NotchParams,
} from "../../../lib/notch";
import { useReview } from "../../../lib/review";
import { useApp } from "../../../lib/store";
import { onRebootSent } from "../../../lib/rebootWatch";
import { edit, openReview, useTune } from "../../../lib/tuneStore";
import { Lead } from "../common";
import { PendingBar, ReviewDialog } from "./TuneControls";

const MODES = [MODE.fixed, MODE.throttle, MODE.rpm, MODE.esc, MODE.fft, MODE.rpm2];

async function openLog(path: string, imu?: number) {
  const st = useNotch.getState();
  st.set({ loading: true, error: null });
  try {
    const a = await notchApi.open(path, imu);
    const draft = a.suggestion?.notch ?? a.logged.notches[0] ?? null;
    st.set({
      path,
      analysis: a,
      draft,
      est: a.suggested_est ? { spectrum: a.suggested_est, rms: a.rms_suggested ?? 0 } : null,
      loading: false,
    });
  } catch (e) {
    st.set({ loading: false, error: isCoreError(e) ? e.code : String(e) });
  }
}

export function NotchPage() {
  const { t } = useTranslation();
  const a = useNotch((s) => s.analysis);
  const loading = useNotch((s) => s.loading);
  const error = useNotch((s) => s.error);
  const path = useNotch((s) => s.path);
  const reviewInfo = useReview((s) => s.info);
  const reviewLog = reviewInfo?.format === "dataflash" && reviewInfo.path !== path ? reviewInfo : null;

  const pick = async () => {
    const p = await notchApi.pick();
    if (p) await openLog(p);
  };

  return (
    <div>
      <div className="flex items-start gap-2 pe-3">
        <div className="flex-1 min-w-0">
          <SectionTitle>{t("setup.pages.tuningNotch")}</SectionTitle>
          <Lead>{t("notch.lead")}</Lead>
        </div>
        <div className="pt-3 flex gap-1.5 shrink-0">
          {reviewLog && (
            <button className="btn h-7" onClick={() => openLog(reviewLog.path)} title={reviewLog.path}>
              <ScrollText size={13} aria-hidden /> {t("notch.useReview", { name: reviewLog.name })}
            </button>
          )}
          <button className={`btn h-7 ${a ? "" : "btn-primary"}`} onClick={pick} disabled={loading}>
            <FolderOpen size={13} aria-hidden /> {loading ? t("notch.reading") : t("notch.open")}
          </button>
        </div>
      </div>
      {error && (
        <div className="mx-3 mb-2 rounded-md border border-bad/40 bg-bad/10 px-3 py-2 text-[12px] flex gap-2 items-start">
          <AlertTriangle size={14} className="text-bad mt-0.5 shrink-0" aria-hidden />
          <span>{t(`notch.err.${error}`, { defaultValue: t("notch.err.other", { code: error }) })}</span>
        </div>
      )}
      {a ? <Loaded a={a} /> : <GetALog />}
      <PendingBar />
      <ReviewDialog />
    </div>
  );
}

/** Reboot the autopilot from this page. With `reread`, read its parameters
 *  again afterwards: turning the notch on adds its other parameters at boot. */
function useNotchReboot(reread: boolean) {
  const [rebooting, setRebooting] = useState(false);
  const reboot = async () => {
    setRebooting(true);
    const sent = await run(core.reboot().then(() => true), "actions.rebooting");
    for (let i = 0; sent && reread && i < 8; i++) {
      await new Promise((r) => setTimeout(r, 4000));
      try {
        await core.refreshParams();
        if (paramValueNow(PREFIX + "FREQ") !== undefined) break;
      } catch {
        /* still rebooting */
      }
    }
    setRebooting(false);
  };
  return { rebooting, reboot };
}

// A reboot sent to a drone from anywhere in this window (this page, Tools,
// the Vehicle drawer) starts its batch logging and its new harmonics: stop
// asking for one.
onRebootSent((sent) => {
  const sysid = useApp.getState().t?.sysid;
  sent.then(
    () => {
      const st = useNotch.getState();
      const next = markLoggingReboot(st.loggingRebootFor, sysid, false);
      if (next !== st.loggingRebootFor) st.set({ loggingRebootFor: next });
      const running = forgetRunningHarmonics(st.runningHarmonics, sysid);
      if (running !== st.runningHarmonics) st.set({ runningHarmonics: running });
    },
    () => {},
  );
});

/** Before a log is open: what a log needs and how to get one. */
function GetALog() {
  const { t } = useTranslation();
  const params = useApp((s) => s.params);
  const fw = useApp((s) => s.t?.firmware);
  const sysid = useApp((s) => s.t?.sysid);
  const armed = !!useApp((s) => s.t?.armed);
  const connected = !!sysid;
  const todo = loggingPlan(params, fw);
  const known = params["INS_LOG_BAT_MASK"] !== undefined;
  const rebootFor = useNotch((s) => s.loggingRebootFor);
  const { rebooting, reboot } = useNotchReboot(false);
  const stage = () => {
    for (const [n, v] of todo) edit(n, v);
    // Batch logging starts at boot: once these are written, offer the reboot.
    useNotch.getState().set({ loggingRebootFor: markLoggingReboot(useNotch.getState().loggingRebootFor, sysid, true) });
    openReview();
  };
  const needsReboot = connected && loggingNeedsReboot(rebootFor, sysid, todo, known);
  const steps: { done?: boolean; title: string; body: string; action?: React.ReactNode }[] = [
    {
      done: known && todo.length === 0 && !needsReboot,
      title: t("notch.step1"),
      body: t("notch.step1Body"),
      action:
        connected && known && todo.length > 0 ? (
          <button className="btn btn-primary h-6 text-[12px]" onClick={stage}>
            {t("notch.setupLogging")}
          </button>
        ) : needsReboot ? (
          <ConfirmButton className="btn btn-primary h-6 text-[12px]" disabled={armed || rebooting} confirmText={t("notch.rebootConfirm")} onConfirm={reboot}>
            {rebooting ? t("notch.rebooting") : t("actions.reboot")}
          </ConfirmButton>
        ) : undefined,
    },
    { title: t("notch.step2"), body: t("notch.step2Body") },
    { title: t("notch.step3"), body: t("notch.step3Body") },
  ];
  return (
    <div className="px-3 pt-1 grid gap-2 max-w-[720px]">
      {steps.map((s, i) => (
        <div key={i} className="flex gap-3 rounded-lg border border-line bg-panel px-3 py-2.5">
          <span
            className={`mt-0.5 size-5 shrink-0 rounded-full grid place-items-center text-[11px] font-semibold ${
              s.done ? "bg-ok/15 text-ok" : "bg-primary-soft text-primary"
            }`}
          >
            {s.done ? <Check size={12} aria-hidden /> : i + 1}
          </span>
          <div className="flex-1 min-w-0">
            <div className="text-[12.5px] font-medium">{s.title}</div>
            <div className="text-[12px] text-muted mt-0.5">{s.body}</div>
          </div>
          {s.action && <div className="self-center">{s.action}</div>}
        </div>
      ))}
    </div>
  );
}

function Loaded({ a }: { a: Analysis }) {
  const { t } = useTranslation();
  const draft = useNotch((s) => s.draft);
  const set = useNotch((s) => s.set);
  const path = useNotch((s) => s.path);

  // Re-estimate when the settings change, a moment after the last edit.
  const first = useRef(true);
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    if (!draft) return;
    const h = setTimeout(() => {
      notchApi
        .estimate(withDraft(a.logged, draft))
        .then((est) => set({ est }))
        .catch(() => {});
    }, 120);
    return () => clearTimeout(h);
  }, [draft, a, set]);

  const s = a.source;
  return (
    <div className="px-3">
      <div className="flex flex-wrap items-center gap-1.5 pb-2 text-[11px]">
        <Chip strong>{path?.split(/[\\/]/).pop()}</Chip>
        {s.imus.length > 1 ? (
          <select
            className="h-[22px] rounded-md border border-line bg-raised px-1.5 text-[11px]"
            value={s.imu}
            onChange={(e) => path && openLog(path, Number(e.target.value))}
            aria-label={t("notch.imu")}
          >
            {s.imus.map((i) => (
              <option key={i} value={i}>
                {t("notch.imuN", { n: i + 1 })}
              </option>
            ))}
          </select>
        ) : (
          <Chip>{t("notch.imuN", { n: s.imu + 1 })}</Chip>
        )}
        <Chip>{t(`notch.source.${s.kind}`)}</Chip>
        <Chip>
          {t("notch.rate", { rate: Math.round(s.rate_hz), n: s.window })}
        </Chip>
        <Chip>{t("notch.windows", { count: s.flight_windows, total: s.windows })}</Chip>
        {s.post && <Chip>{t("notch.postLogged")}</Chip>}
      </div>
      <div className="flex gap-3 items-start flex-wrap lg:flex-nowrap">
        <div className="flex-1 min-w-[420px] grid gap-3">
          <SpectrumCard a={a} />
          {a.points.some((p) => p.throttle !== undefined || p.esc_hz !== undefined) && <TrackCard a={a} />}
        </div>
        <div className="w-full lg:w-[310px] shrink-0 grid gap-3">
          <Summary a={a} />
          {draft && <Settings a={a} draft={draft} />}
        </div>
      </div>
    </div>
  );
}

function Chip({ children, strong }: { children: React.ReactNode; strong?: boolean }) {
  return (
    <span
      className={`h-[22px] inline-flex items-center rounded-md border border-line px-1.5 ${
        strong ? "bg-raised text-fg font-medium" : "text-muted"
      }`}
    >
      {children}
    </span>
  );
}

// ---------------------------------------------------------------- spectrum

interface Line {
  id: "pre" | "post" | "logged" | "draft";
  data: number[];
}

const M = { top: 14, right: 10, bottom: 22, left: 40 };

function cssVar(el: Element, name: string, fallback: string) {
  return getComputedStyle(el).getPropertyValue(name).trim() || fallback;
}

function SpectrumCard({ a }: { a: Analysis }) {
  const { t } = useTranslation();
  const axis = useNotch((s) => s.axis);
  const logX = useNotch((s) => s.logX);
  const draft = useNotch((s) => s.draft);
  const est = useNotch((s) => s.est);
  const set = useNotch((s) => s.set);
  const [hidden, setHidden] = useState<Record<string, boolean>>({});
  const lines = useMemo(() => {
    const out: Line[] = [{ id: "pre", data: axisOf(a.pre, axis) }];
    if (a.post) out.push({ id: "post", data: axisOf(a.post, axis) });
    out.push({ id: "logged", data: axisOf(a.logged_est, axis) });
    if (est) out.push({ id: "draft", data: axisOf(est.spectrum, axis) });
    return out;
  }, [a, axis, est]);
  const marks = useMemo(() => (draft ? notchMarks(draft, a) : []), [draft, a]);
  const shown = lines.filter((l) => !hidden[l.id]);
  const label: Record<Line["id"], string> = {
    pre: t("notch.line.pre"),
    post: t("notch.line.post"),
    logged: t("notch.line.logged"),
    draft: t("notch.line.draft"),
  };
  return (
    <div className="rounded-lg border border-line bg-panel">
      <div className="flex items-center gap-2 px-2.5 pt-2 pb-1">
        <span className="text-[11px] font-semibold uppercase tracking-wider text-dim">{t("notch.spectrum")}</span>
        <div className="flex-1" />
        <div className="flex rounded-md border border-line overflow-hidden" role="group" aria-label={t("notch.axis")}>
          {(["rp", "x", "y", "z"] as Axis[]).map((x) => (
            <button
              key={x}
              className={`h-[22px] px-2 text-[11px] ${axis === x ? "bg-primary-soft text-primary font-medium" : "text-muted hover:text-fg"}`}
              aria-pressed={axis === x}
              onClick={() => set({ axis: x })}
            >
              {t(`notch.ax.${x}`)}
            </button>
          ))}
        </div>
        <button
          className={`h-[22px] px-2 rounded-md border border-line text-[11px] ${logX ? "bg-primary-soft text-primary" : "text-muted"}`}
          aria-pressed={logX}
          onClick={() => set({ logX: !logX })}
        >
          {t("notch.logX")}
        </button>
      </div>
      <SpectrumPlot a={a} lines={shown} marks={marks} logX={logX} label={label} />
      <div className="flex flex-wrap gap-x-3 gap-y-1 px-2.5 pb-2 text-[11px]">
        {lines.map((l) => (
          <button
            key={l.id}
            className={`inline-flex items-center gap-1.5 ${hidden[l.id] ? "opacity-40" : ""}`}
            onClick={() => setHidden((h) => ({ ...h, [l.id]: !h[l.id] }))}
            aria-pressed={!hidden[l.id]}
          >
            <LineKey id={l.id} />
            {label[l.id]}
          </button>
        ))}
        {marks.length > 0 && (
          <span className="inline-flex items-center gap-1.5 text-muted">
            <span className="inline-block w-3 h-2.5 rounded-sm bg-primary-soft border border-primary/40" />
            {t("notch.line.bands")}
          </span>
        )}
      </div>
    </div>
  );
}

function LineKey({ id }: { id: Line["id"] }) {
  const style: Record<Line["id"], string> = {
    pre: "bg-dim/50 h-2.5",
    post: "border-t-2 border-dashed border-fg h-0",
    logged: "bg-muted h-[2px]",
    draft: "bg-primary h-[2px]",
  };
  return <span className={`inline-block w-3.5 ${style[id]}`} />;
}

function SpectrumPlot({
  a,
  lines,
  marks,
  logX,
  label,
}: {
  a: Analysis;
  lines: Line[];
  marks: { h: number; hz: number; bw: number }[];
  logX: boolean;
  label: Record<Line["id"], string>;
}) {
  const wrap = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [w, setW] = useState(0);
  const [hover, setHover] = useState<number | null>(null);
  const H = 300;
  const fMax = Math.min(a.source.rate_hz / 2, 500);
  const fMin = logX ? 10 : 0;
  // dB range from the data, in 10 dB steps.
  const [dbLo, dbHi] = useMemo(() => {
    let hi = -Infinity;
    let lo = Infinity;
    for (const l of lines)
      for (let k = 1; k < l.data.length; k++) {
        const f = k * a.bin_hz;
        if (f < 5 || f > fMax) continue;
        const d = toDb(l.data[k]);
        hi = Math.max(hi, d);
        lo = Math.min(lo, d);
      }
    if (!isFinite(hi)) return [-60, 20];
    return [Math.max(Math.floor(lo / 10) * 10, Math.ceil(hi / 10) * 10 - 90), Math.ceil(hi / 10) * 10 + 5];
  }, [lines, a.bin_hz, fMax]);

  useEffect(() => {
    const el = wrap.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setW(el.clientWidth));
    ro.observe(el);
    setW(el.clientWidth);
    return () => ro.disconnect();
  }, []);

  const pw = Math.max(10, w - M.left - M.right);
  const ph = H - M.top - M.bottom;
  const xOf = (f: number) =>
    M.left +
    (logX
      ? ((Math.log10(Math.max(f, fMin)) - Math.log10(fMin)) / (Math.log10(fMax) - Math.log10(fMin))) * pw
      : ((f - fMin) / (fMax - fMin)) * pw);
  const fOf = (x: number) => {
    const r = (x - M.left) / pw;
    return logX ? 10 ** (Math.log10(fMin) + r * (Math.log10(fMax) - Math.log10(fMin))) : fMin + r * (fMax - fMin);
  };
  const yOf = (d: number) => M.top + (1 - (d - dbLo) / (dbHi - dbLo)) * ph;

  useEffect(() => {
    const c = canvas.current;
    if (!c || !w) return;
    const dpr = window.devicePixelRatio || 1;
    c.width = w * dpr;
    c.height = H * dpr;
    const g = c.getContext("2d")!;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, w, H);
    const line = cssVar(c, "--line", "#333");
    const dim = cssVar(c, "--dim", "#888");
    const muted = cssVar(c, "--muted", "#aaa");
    const fg = cssVar(c, "--fg", "#eee");
    const primary = cssVar(c, "--primary", "#f60");
    const soft = cssVar(c, "--primary-soft", "rgba(255,100,0,.15)");
    g.font = "10px Inter, system-ui, sans-serif";
    // Grid.
    g.strokeStyle = line;
    g.fillStyle = dim;
    g.lineWidth = 1;
    for (let d = Math.ceil(dbLo / 10) * 10; d <= dbHi; d += 10) {
      const y = Math.round(yOf(d)) + 0.5;
      g.beginPath();
      g.moveTo(M.left, y);
      g.lineTo(M.left + pw, y);
      g.stroke();
      g.textAlign = "right";
      g.fillText(`${d}`, M.left - 5, y + 3);
    }
    const ticks = logX ? [10, 20, 50, 100, 200, 500].filter((f) => f <= fMax) : niceHz(fMax);
    g.textAlign = "center";
    for (const f of ticks) {
      const x = Math.round(xOf(f)) + 0.5;
      g.beginPath();
      g.moveTo(x, M.top);
      g.lineTo(x, M.top + ph);
      g.stroke();
      g.fillText(`${f}`, x, H - 7);
    }
    g.textAlign = "left";
    g.fillText("dB", 4, M.top + 3);
    g.textAlign = "right";
    g.fillText("Hz", M.left - 5, H - 7);
    // Notch bands, behind the lines.
    g.save();
    g.beginPath();
    g.rect(M.left, M.top, pw, ph);
    g.clip();
    for (const m of marks) {
      const x0 = xOf(Math.max(m.hz - m.bw / 2, fMin || 0.001));
      const x1 = xOf(m.hz + m.bw / 2);
      g.fillStyle = soft;
      g.globalAlpha = 0.7;
      g.fillRect(x0, M.top, x1 - x0, ph);
      g.globalAlpha = 1;
      g.strokeStyle = primary;
      g.globalAlpha = 0.55;
      g.setLineDash([3, 3]);
      g.beginPath();
      g.moveTo(Math.round(xOf(m.hz)) + 0.5, M.top);
      g.lineTo(Math.round(xOf(m.hz)) + 0.5, M.top + ph);
      g.stroke();
      g.setLineDash([]);
      g.globalAlpha = 1;
      g.fillStyle = primary;
      g.textAlign = "center";
      g.fillText(`${m.h}×`, xOf(m.hz), M.top + 9);
    }
    const kMax = Math.min(lines[0]?.data.length ?? 0, Math.floor(fMax / a.bin_hz) + 1);
    const path = (data: number[]) => {
      g.beginPath();
      let started = false;
      for (let k = 1; k < kMax; k++) {
        const f = k * a.bin_hz;
        if (f < fMin) continue;
        const x = xOf(f);
        const y = yOf(toDb(data[k]));
        if (!started) {
          g.moveTo(x, y);
          started = true;
        } else g.lineTo(x, y);
      }
    };
    for (const l of lines) {
      if (l.id === "pre") {
        path(l.data);
        g.lineTo(xOf(fMax), M.top + ph);
        g.lineTo(xOf(Math.max(a.bin_hz, fMin)), M.top + ph);
        g.closePath();
        g.fillStyle = dim;
        g.globalAlpha = 0.22;
        g.fill();
        g.globalAlpha = 0.75;
        g.strokeStyle = dim;
        g.lineWidth = 1;
        path(l.data);
        g.stroke();
        g.globalAlpha = 1;
      } else {
        g.strokeStyle = l.id === "draft" ? primary : l.id === "post" ? fg : muted;
        g.lineWidth = l.id === "draft" ? 1.75 : 1.25;
        g.setLineDash(l.id === "post" ? [4, 3] : []);
        path(l.data);
        g.stroke();
        g.setLineDash([]);
      }
    }
    if (hover !== null) {
      const x = Math.round(xOf(hover)) + 0.5;
      g.strokeStyle = fg;
      g.globalAlpha = 0.5;
      g.beginPath();
      g.moveTo(x, M.top);
      g.lineTo(x, M.top + ph);
      g.stroke();
      g.globalAlpha = 1;
    }
    g.restore();
  }, [w, lines, marks, logX, hover, a, dbLo, dbHi, fMax, fMin, pw, ph]);

  const k = hover !== null ? Math.round(hover / a.bin_hz) : null;
  return (
    <div
      ref={wrap}
      className="relative"
      style={{ height: H }}
      onMouseMove={(e) => {
        const r = e.currentTarget.getBoundingClientRect();
        const x = e.clientX - r.left;
        setHover(x < M.left || x > M.left + pw ? null : fOf(x));
      }}
      onMouseLeave={() => setHover(null)}
    >
      <canvas ref={canvas} style={{ width: "100%", height: H }} aria-label="spectrum" role="img" />
      {k !== null && hover !== null && (
        <div
          className="absolute top-3 pointer-events-none rounded-md border border-line bg-panel/95 px-2 py-1 text-[11px] shadow-lg num"
          style={xOf(hover) > w - 170 ? { right: w - xOf(hover) + 8 } : { left: xOf(hover) + 8 }}
        >
          <div className="font-medium">{hover.toFixed(0)} Hz</div>
          {lines.map((l) => (
            <div key={l.id} className="flex gap-2 justify-between">
              <span className="text-muted">{label[l.id]}</span>
              <span>{toDb(l.data[k] ?? 0).toFixed(1)} dB</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function niceHz(max: number): number[] {
  const step = max > 300 ? 50 : max > 120 ? 25 : 10;
  const out: number[] = [];
  for (let f = step; f <= max; f += step) out.push(f);
  return out;
}

// ---------------------------------------------------------------- frequency against throttle

function TrackCard({ a }: { a: Analysis }) {
  const { t } = useTranslation();
  const draft = useNotch((s) => s.draft);
  const wrap = useRef<HTMLDivElement>(null);
  const [W, setW] = useState(560);
  useEffect(() => {
    const el = wrap.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setW(el.clientWidth || 560));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const useEsc = draft?.mode === MODE.esc || !a.points.some((p) => p.throttle !== undefined);
  const pts = a.points.filter((p) => (useEsc ? p.esc_hz : p.throttle) !== undefined);
  const H = 150;
  const m = { l: 40, r: 12, t: 8, b: 22 };
  const xs = pts.map((p) => (useEsc ? p.esc_hz! : p.throttle!));
  const fs = pts.map((p) => p.peak_hz);
  // Ranges around the data, so a hover's few points don't sit in a corner.
  const span = (v: number[], pad: number, floor: number): [number, number] => {
    const lo = Math.min(...v);
    const hi = Math.max(...v);
    const d = Math.max(hi - lo, floor);
    return [Math.max(0, lo - d * pad), hi + d * pad];
  };
  const [x0, x1] = span(xs, 0.6, useEsc ? 20 : 0.1);
  const [f0, f1] = span(fs, 0.5, 30);
  const px = (v: number) => m.l + ((v - x0) / (x1 - x0)) * (W - m.l - m.r);
  const py = (f: number) => m.t + (1 - (f - f0) / (f1 - f0)) * (H - m.t - m.b);
  // Where the draft notch puts its lowest harmonic at each throttle or motor speed.
  const curve: string[] = [];
  if (draft?.enable) {
    const h0 = harmonicsOf(draft.hmncs)[0] ?? 1;
    for (let i = 0; i <= 60; i++) {
      const v = x0 + (i / 60) * (x1 - x0);
      let f = draft.freq;
      if (draft.mode === MODE.throttle && draft.ref > 0 && !useEsc) f = draft.freq * Math.sqrt(v / draft.ref);
      if (draft.mode === MODE.esc && useEsc) f = v * draft.ref;
      f = Math.max(f, draft.freq * (draft.fm_rat || 1)) * h0;
      curve.push(`${i ? "L" : "M"}${px(v).toFixed(1)},${py(Math.min(Math.max(f, f0), f1)).toFixed(1)}`);
    }
  }
  const ticks = (lo: number, hi: number, n: number) => {
    const raw = (hi - lo) / n;
    const mag = 10 ** Math.floor(Math.log10(raw));
    const step = [1, 2, 2.5, 5, 10].map((k) => k * mag).find((s) => s >= raw) ?? raw;
    const out: number[] = [];
    for (let v = Math.ceil(lo / step) * step; v <= hi; v += step) out.push(Number(v.toPrecision(6)));
    return out;
  };
  return (
    <div className="rounded-lg border border-line bg-panel">
      <div className="flex items-center gap-2 px-2.5 pt-2">
        <span className="text-[11px] font-semibold uppercase tracking-wider text-dim">
          {useEsc ? t("notch.trackEsc") : t("notch.trackThrottle")}
        </span>
        <div className="flex-1" />
        <span className="text-[11px] text-muted inline-flex items-center gap-1.5">
          <span className="inline-block size-2 rounded-full bg-fg/70" /> {t("notch.trackPeak")}
          {curve.length > 0 && (
            <>
              <span className="inline-block w-3.5 h-[2px] bg-primary ms-2" /> {t("notch.trackNotch")}
            </>
          )}
        </span>
      </div>
      <div ref={wrap}>
        <svg width={W} height={H} role="img" className="block">
          {ticks(f0, f1, 4).map((f) => (
            <g key={f}>
              <line x1={m.l} x2={W - m.r} y1={py(f)} y2={py(f)} className="stroke-line" />
              <text x={m.l - 5} y={py(f) + 3} textAnchor="end" className="fill-dim text-[10px]">
                {f}
              </text>
            </g>
          ))}
          <text x={m.l - 5} y={H - 7} textAnchor="end" className="fill-dim text-[10px]">
            Hz
          </text>
          {ticks(x0, x1, 6).map((v) => (
            <text key={v} x={px(v)} y={H - 7} textAnchor="middle" className="fill-dim text-[10px]">
              {useEsc ? v : `${Math.round(v * 100)}%`}
            </text>
          ))}
          {curve.length > 0 && <path d={curve.join("")} className="stroke-primary fill-none" strokeWidth={1.75} />}
          {pts.map((p, i) => (
            <circle
              key={i}
              cx={px(useEsc ? p.esc_hz! : p.throttle!)}
              cy={py(p.peak_hz)}
              r={2.6}
              className={p.clear ? "fill-fg/75" : "fill-dim/40"}
            />
          ))}
        </svg>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- summary and settings

function Summary({ a }: { a: Analysis }) {
  const { t } = useTranslation();
  const est = useNotch((s) => s.est);
  const peak = a.findings.find((f): f is Extract<Finding, { kind: "peak" }> => f.kind === "peak");
  const nums = [
    { id: "pre", v: a.rms_pre },
    { id: "logged", v: a.rms_logged },
    ...(est ? [{ id: "draft", v: est.rms }] : []),
  ];
  return (
    <div className="rounded-lg border border-line bg-panel px-3 py-2.5">
      <div className="text-[11px] font-semibold uppercase tracking-wider text-dim">{t("notch.found")}</div>
      {peak && (
        <div className="mt-1.5 flex items-baseline gap-2">
          <span className="num text-[22px] font-semibold leading-none">{peak.hz.toFixed(0)}</span>
          <span className="text-muted text-[12px]">{t("notch.peakAt", { db: peak.db.toFixed(0) })}</span>
        </div>
      )}
      <div className="mt-2 grid grid-cols-3 gap-1.5">
        {nums.map((n) => (
          <div key={n.id} className={`rounded-md px-2 py-1.5 ${n.id === "draft" ? "bg-primary-soft" : "bg-raised"}`}>
            <div className={`num text-[14px] font-semibold ${n.id === "draft" ? "text-primary" : ""}`}>{n.v.toFixed(2)}</div>
            <div className="text-[10.5px] text-muted leading-tight">{t(`notch.rms.${n.id}`)}</div>
          </div>
        ))}
      </div>
      <ul className="mt-2.5 grid gap-1.5 text-[12px]">
        {a.findings
          .filter((f) => f.kind !== "peak")
          .map((f, i) => (
            <li key={i} className="flex gap-1.5">
              {f.kind === "other_peak" || f.kind === "short_flight" || f.kind === "not_flying" || f.kind === "post_only" ? (
                <AlertTriangle size={13} className="text-warn shrink-0 mt-[1px]" aria-hidden />
              ) : (
                <Info size={13} className="text-dim shrink-0 mt-[1px]" aria-hidden />
              )}
              <span className="text-muted">{findingText(t, f)}</span>
            </li>
          ))}
      </ul>
    </div>
  );
}

function findingText(t: TFunction, f: Finding): string {
  switch (f.kind) {
    case "peak":
      return t("notch.f.peak", { hz: f.hz.toFixed(0), db: f.db.toFixed(0) });
    case "no_peak":
      return t("notch.f.noPeak", { rms: f.rms.toFixed(2) });
    case "harmonic":
      return t("notch.f.harmonic", { n: f.n, hz: f.hz.toFixed(0) });
    case "other_peak":
      return t("notch.f.otherPeak", { hz: f.hz.toFixed(0), db: f.db.toFixed(0) });
    case "fixed_frequency":
      return t("notch.f.fixed", { hz: f.hz.toFixed(0) });
    case "esc_match":
      return t("notch.f.esc", { ratio: f.ratio.toFixed(2) });
    case "no_throttle":
      return t("notch.f.noThrottle");
    case "short_flight":
      return t("notch.f.short", { count: f.windows });
    case "not_flying":
      return t("notch.f.notFlying");
    case "post_only":
      return t("notch.f.postOnly");
    case "at_peak":
      return t("notch.f.atPeak", { logged: f.logged_db.toFixed(0), suggested: f.suggested_db.toFixed(0) });
  }
}

const EDIT_FIELDS: NotchField[] = ["MODE", "FREQ", "BW", "ATT", "REF", "HMNCS"];

function Settings({ a, draft }: { a: Analysis; draft: NotchParams }) {
  const { t } = useTranslation();
  const set = useNotch((s) => s.set);
  const params = useApp((s) => s.params);
  const fw = useApp((s) => s.t?.firmware);
  const armed = !!useApp((s) => s.t?.armed);
  const sysid = useApp((s) => s.t?.sysid);
  const connected = !!sysid;
  const writing = useTune((s) => s.writing);
  const veh = vehicleNotch(params, fw);
  const plan = writePlan(draft, params, fw);
  const { rebooting, reboot } = useNotchReboot(true);
  const sugg = a.suggestion?.notch;
  const setField = (f: NotchField, v: number) => set({ draft: withField(draft, f, v) });
  // The harmonics are set up at boot: after they change (written here, undone,
  // or changed on another page meanwhile), the vehicle runs the old ones until it reboots.
  const running = useNotch((s) => s.runningHarmonics);
  const stored = veh?.enable ? veh.hmncs : undefined;
  const needsReboot = harmonicsNeedReboot(running, sysid, stored);
  const seen = useRef<{ sysid: number | undefined; stored: number | undefined }>({ sysid, stored });
  useEffect(() => {
    const was = seen.current;
    seen.current = { sysid, stored };
    if (was.sysid === sysid && was.stored !== undefined && stored !== undefined && was.stored !== stored) {
      set({ runningHarmonics: noteRunningHarmonics(useNotch.getState().runningHarmonics, sysid, was.stored) });
    }
  }, [sysid, stored, set]);

  const stage = () => {
    for (const [n, v] of plan.values) edit(n, v);
    openReview();
  };
  return (
    <div className="rounded-lg border border-line bg-panel px-3 py-2.5">
      <div className="flex items-center">
        <span className="text-[11px] font-semibold uppercase tracking-wider text-dim">
          {a.suggestion ? t("notch.suggested") : t("notch.settings")}
        </span>
        <div className="flex-1" />
        {sugg && JSON.stringify(sugg) !== JSON.stringify(draft) && (
          <button className="text-[11px] text-muted hover:text-fg inline-flex items-center gap-1" onClick={() => set({ draft: sugg })}>
            <RotateCcw size={11} aria-hidden /> {t("notch.reset")}
          </button>
        )}
      </div>
      {a.suggestion && <div className="text-[12px] text-muted mt-1">{t(`notch.why.${a.suggestion.tracking}`)}</div>}
      <table className="w-full mt-2 text-[12px]">
        <thead>
          <tr className="text-[10.5px] text-dim">
            <th className="text-start font-medium" />
            <th className="text-end font-medium pe-2">{t("notch.vehicle")}</th>
            <th className="text-end font-medium w-[104px]">{t("notch.new")}</th>
          </tr>
        </thead>
        <tbody>
          {EDIT_FIELDS.map((f) => {
            const cur = veh ? fieldValue(veh, f) : undefined;
            const v = fieldValue(draft, f);
            const changed = cur === undefined || !veh?.enable || Math.abs(cur - v) > 1e-6;
            return (
              <tr key={f} className="h-[26px]">
                <td className="text-muted">
                  {t(`tuning.p.notch${f === "HMNCS" ? "Harmonics" : f === "FREQ" ? "Freq" : f === "BW" ? "Bw" : f === "ATT" ? "Att" : f === "REF" ? "Ref" : "Mode"}`)}
                </td>
                <td className="text-end pe-2 num text-dim">
                  {cur === undefined || !veh?.enable ? "–" : shownVal(t, f, cur)}
                </td>
                <td className={`text-end ${changed ? "text-primary" : ""}`}>
                  <FieldInput f={f} v={v} onChange={(x) => setField(f, x)} />
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <div className="mt-2.5 grid gap-1.5">
        {!connected ? (
          <div className="text-[12px] text-muted">{t("notch.connectToWrite")}</div>
        ) : plan.step === "none" ? (
          <div className="text-[12px] text-muted">{t("notch.noNotch")}</div>
        ) : plan.step === "enable" ? (
          <>
            <div className="text-[12px] text-muted">{t("notch.enableFirst")}</div>
            {params[PREFIX + "ENABLE"]?.value === 1 ? (
              <ConfirmButton className="btn w-full" disabled={armed || rebooting} confirmText={t("notch.rebootConfirm")} onConfirm={reboot}>
                {rebooting ? t("notch.rebooting") : t("notch.reboot")}
              </ConfirmButton>
            ) : (
              <button className="btn btn-primary w-full" disabled={writing} onClick={stage}>
                {t("notch.turnOn")}
              </button>
            )}
          </>
        ) : plan.step === "values" ? (
          <button className="btn btn-primary w-full" disabled={writing} onClick={stage}>
            {t("notch.write", { count: plan.values.length })}
          </button>
        ) : needsReboot ? null : (
          <div className="text-[12px] text-ok inline-flex items-center gap-1.5">
            <Check size={13} aria-hidden /> {t("notch.onVehicle")}
          </div>
        )}
        {connected && needsReboot && (plan.step === "values" || plan.step === "done") && (
          <>
            <div className="text-[12px] text-muted">{t("notch.harmonicsReboot")}</div>
            <ConfirmButton
              className={`btn w-full ${plan.step === "done" ? "btn-primary" : ""}`}
              disabled={armed || rebooting}
              confirmText={t("notch.rebootConfirm")}
              onConfirm={reboot}
            >
              {rebooting ? t("notch.rebooting") : t("actions.reboot")}
            </ConfirmButton>
          </>
        )}
        <div className="text-[11px] text-dim">{t("notch.after")}</div>
      </div>
    </div>
  );
}

function paramValueNow(name: string): number | undefined {
  return useApp.getState().params[name]?.value;
}

function shownVal(t: TFunction, f: NotchField, v: number): string {
  if (f === "MODE") return t(`tuning.opt.notchMode.${v}`, { defaultValue: String(v) });
  if (f === "HMNCS") return harmonicsOf(v).join(", ") || "–";
  if (f === "REF") return v.toFixed(2);
  return `${Math.round(v * 10) / 10}`;
}

function FieldInput({ f, v, onChange }: { f: NotchField; v: number; onChange: (v: number) => void }) {
  const { t } = useTranslation();
  const [text, setText] = useState(String(v));
  useEffect(() => setText(f === "REF" ? v.toFixed(2) : String(Math.round(v * 10) / 10)), [v, f]);
  if (f === "MODE")
    return (
      <select
        className="h-[22px] w-full rounded border border-line bg-raised px-1 text-[12px] text-end"
        value={v}
        onChange={(e) => onChange(Number(e.target.value))}
        aria-label={t("tuning.p.notchMode")}
      >
        {MODES.map((m) => (
          <option key={m} value={m}>
            {t(`tuning.opt.notchMode.${m}`)}
          </option>
        ))}
      </select>
    );
  if (f === "HMNCS")
    return (
      <span className="inline-flex gap-0.5" role="group" aria-label={t("tuning.p.notchHarmonics")}>
        {[1, 2, 3, 4].map((h) => {
          const on = (v & (1 << (h - 1))) !== 0;
          return (
            <button
              key={h}
              className={`h-[20px] w-[22px] rounded text-[11px] border ${on ? "bg-primary-soft border-primary/50 text-primary" : "border-line text-dim"}`}
              aria-pressed={on}
              onClick={() => onChange(v ^ (1 << (h - 1)))}
            >
              {h}×
            </button>
          );
        })}
      </span>
    );
  const range: Record<string, [number, number]> = { FREQ: [10, 495], BW: [5, 250], ATT: [5, 50], REF: [0, 1] };
  const commit = () => {
    const x = Number(text.replace(",", "."));
    const [lo, hi] = range[f] ?? [-Infinity, Infinity];
    if (!isFinite(x) || x < lo || x > hi) return setText(String(v));
    onChange(x);
  };
  return (
    <span className="inline-flex items-center gap-1 justify-end">
      <input
        className="h-[22px] w-[60px] rounded border border-line bg-raised px-1.5 text-end num text-[12px]"
        value={text}
        onChange={(e) => setText(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => e.key === "Enter" && commit()}
        inputMode="decimal"
      />
      <span className="w-[18px] text-start text-[10.5px] text-dim">{f === "ATT" ? "dB" : f === "REF" ? "" : "Hz"}</span>
    </span>
  );
}

export { openLog as openNotchLog };
