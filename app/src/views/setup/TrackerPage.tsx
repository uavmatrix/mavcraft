// Setup › Optional hardware › Antenna tracker. Always listed, because the
// tracker is ground equipment: with none connected the page says what a
// tracker is and how to connect one; with one it shows where it points, lets
// you pick the drone it follows, and sets up its pan and tilt servos (outputs,
// PWM limits, reverse, range, speed, gains) with a confirmed test move.
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Crosshair, Cpu, MapPin, Plug, RefreshCw, Square } from "lucide-react";
import { core, type TrackerView } from "../../lib/core";
import { errorText } from "../../lib/actions";
import { pointingError, trackerState, useFollow } from "../../lib/follow";
import { useFleet, vehicleName } from "../../lib/fleet";
import { useApp } from "../../lib/store";
import { openTools, useTools } from "../../lib/tools";
import { linkLabel } from "../../lib/linkLabel";
import { AXES, type Axis, AXIS_PARAMS, changedLimits, limitsProblem, moveOutput, outputOf, outputParams, outputsOf, pwmLimits, testPwm, testRange, TRACKER_PARAMS, type TrackerParams, waitingLabel, writeInTurn } from "../../lib/trackerSetup";
import { SectionTitle } from "../../components/ParamControls";
import { ConfirmButton } from "../../components/VehicleActions";
import { Dial } from "../../components/TrackerDial";
import { pct } from "./common";
import { arrow, isolate } from "../../lib/bidi";

export function TrackerPage() {
  const { t } = useTranslation();
  const trackers = useFollow((s) => s.o.trackers);
  const picked = useFollow((s) => s.setupTracker);
  const setPicked = (sysid: number) => useFollow.getState().set({ setupTracker: sysid });
  const tr = trackers.find((x) => x.sysid === picked) ?? trackers[0];
  return (
    <div data-testid="tracker-page">
      <SectionTitle>{t("tracker.title")}</SectionTitle>
      <div className="px-3 pb-2 flex items-center gap-4">
        <TrackerArt />
        <p className="flex-1 text-[11.5px] text-muted leading-relaxed">{t("tracker.lead")}</p>
      </div>
      {!tr ? (
        <NoTracker />
      ) : (
        <>
          {trackers.length > 1 && (
            <div className="px-3 pb-2 flex items-center gap-2">
              <span className="text-[12px] text-muted">{t("tracker.pickTracker")}</span>
              <div className="seg">
                {trackers.map((x) => (
                  <button key={x.sysid} data-on={x.sysid === tr.sysid} onClick={() => setPicked(x.sysid)}>
                    {t("follow.sys", { id: x.sysid })}
                  </button>
                ))}
              </div>
            </div>
          )}
          <Status tr={tr} />
          <Setup key={tr.sysid} tr={tr} />
        </>
      )}
    </div>
  );
}

/** A tracker on a tripod pointing its antenna at a drone, with the pan and tilt axes marked. */
function TrackerArt() {
  const { t } = useTranslation();
  return (
    <svg viewBox="0 0 240 150" width="240" height="150" className="shrink-0 text-dim" role="img" aria-label={t("tracker.title")}>
      <defs>
        <linearGradient id="trk-beam" x1="0" y1="1" x2="1" y2="0">
          <stop offset="0" stopColor="var(--primary)" stopOpacity="0.35" />
          <stop offset="1" stopColor="var(--primary)" stopOpacity="0" />
        </linearGradient>
      </defs>
      {/* ground */}
      <line x1="8" y1="138" x2="232" y2="138" stroke="currentColor" strokeOpacity="0.4" />
      {/* beam to the drone */}
      <path d="M80 70 L206 22 L214 40 Z" fill="url(#trk-beam)" />
      <line x1="80" y1="70" x2="208" y2="30" stroke="var(--primary)" strokeWidth="1.2" strokeDasharray="4 4" />
      {/* tripod */}
      <g stroke="currentColor" strokeWidth="2" strokeLinecap="round" fill="none">
        <line x1="60" y1="104" x2="36" y2="138" />
        <line x1="60" y1="104" x2="84" y2="138" />
        <line x1="60" y1="104" x2="60" y2="138" />
      </g>
      {/* pan base with its axis */}
      <rect x="50" y="94" width="20" height="10" rx="2" className="fill-raised" stroke="currentColor" />
      <ellipse cx="60" cy="98" rx="24" ry="6" fill="none" stroke="var(--primary)" strokeWidth="1.3" />
      <path d="M82 99 l4 -3 l-1 5 z" fill="var(--primary)" />
      {/* tilt yoke */}
      <path d="M52 94 V78 M68 94 V78" stroke="currentColor" strokeWidth="2" />
      <path d="M44 60 A 20 20 0 0 1 48 46" fill="none" stroke="var(--primary)" strokeWidth="1.3" />
      <path d="M48 46 l-4 1 l4 -5 z" fill="var(--primary)" />
      {/* the antenna, tilted up toward the drone */}
      <g transform="rotate(-18 60 76)">
        <rect x="52" y="60" width="34" height="22" rx="3" className="fill-surface" stroke="currentColor" strokeWidth="1.5" />
        <rect x="57" y="65" width="24" height="12" rx="1.5" fill="none" stroke="var(--primary)" strokeWidth="1.2" />
        <circle cx="60" cy="76" r="2.5" fill="currentColor" />
      </g>
      {/* the drone */}
      <g transform="translate(210 30)" stroke="currentColor" strokeWidth="1.5" fill="none">
        <line x1="-12" y1="-6" x2="12" y2="6" />
        <line x1="-12" y1="6" x2="12" y2="-6" />
        {[
          [-12, -6],
          [12, 6],
          [-12, 6],
          [12, -6],
        ].map(([x, y]) => (
          <ellipse key={`${x}${y}`} cx={x} cy={y} rx="6" ry="2" />
        ))}
        <rect x="-4" y="-3" width="8" height="6" rx="1.5" fill="var(--primary)" stroke="none" />
      </g>
      <text x="96" y="104" fontSize="9" fill="currentColor">
        {t("tracker.pan")}
      </text>
      <text x="4" y="34" fontSize="9" fill="currentColor">
        {t("tracker.tilt")}
      </text>
    </svg>
  );
}

function NoTracker() {
  const { t } = useTranslation();
  const steps = ["step1", "step2", "step3", "step4"];
  return (
    <div className="mx-3 rounded-md border border-line bg-surface p-3" data-testid="tracker-none">
      <div className="flex items-center gap-2 mb-1">
        <i className="inline-block w-2 h-2 rounded-full bg-dim animate-pulse" />
        <span className="text-[13px] font-semibold">{t("tracker.none.title")}</span>
      </div>
      <p className="text-[11px] text-dim mb-2">{t("tracker.none.searching")}</p>
      <ol className="mb-3">
        {steps.map((s, i) => (
          <li key={s} className="flex gap-2 items-start py-1">
            <span className="mt-px shrink-0 w-4 h-4 rounded-full text-[10px] font-semibold grid place-items-center num bg-raised text-muted">{i + 1}</span>
            <span className="text-[12px] leading-snug">{t(`tracker.none.${s}`)}</span>
          </li>
        ))}
      </ol>
      <div className="flex gap-1.5">
        <button className="btn h-7 gap-1.5 bg-primary border-primary text-primary-fg font-semibold" onClick={() => useApp.getState().showDrawer("link")}>
          <Plug size={12} /> {t("tracker.none.openConnections")}
        </button>
        <button className="btn h-7 gap-1.5" onClick={() => (useTools.getState().set({ fwWant: "AntennaTracker" }), void openTools("firmware"))}>
          <Cpu size={12} /> {t("tracker.none.openFirmware")}
        </button>
      </div>
      <p className="text-[10.5px] text-dim mt-2">{t("tracker.none.only")}</p>
    </div>
  );
}

function useRunner() {
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const run = useCallback(async (what: string, f: () => Promise<unknown>, ok?: string) => {
    setBusy(what);
    setMsg(null);
    try {
      await f();
      if (ok) setMsg({ ok: true, text: ok });
      return true;
    } catch (e) {
      setMsg({ ok: false, text: errorText(e) });
      return false;
    } finally {
      setBusy(null);
    }
  }, []);
  const clear = useCallback(() => setMsg(null), []);
  return { busy, msg, run, clear };
}

function Status({ tr }: { tr: TrackerView }) {
  const { t } = useTranslation();
  const vehicles = useFleet((f) => f.vehicles);
  const fix = useFollow((s) => s.o.ground.fix);
  const { busy, msg, run } = useRunner();
  const st = trackerState(tr);
  const err = pointingError(tr);
  const deg = (v: number | null) => (v === null ? "—" : isolate(`${Math.round(v)}°`));
  return (
    <>
      <SectionTitle>{t("tracker.status.title")}</SectionTitle>
      <div className="mx-3 rounded-md border border-line bg-surface p-3" data-testid="tracker-status">
        <div className="flex items-center gap-4">
          <Dial yaw={tr.yaw} want={tr.wantBearing} />
          <div className="flex-1 grid grid-cols-[auto_1fr_auto_1fr] gap-x-3 gap-y-1 text-[12px]">
            <span className="text-dim">{t("tracker.status.mode")}</span>
            <span className="font-semibold">
              {tr.mode} <span className="text-[10.5px] font-normal text-dim">{t(`follow.tstate.${st}`)}</span>
            </span>
            <span className="text-dim">{t("tracker.status.link")}</span>
            <span className="truncate">
              {linkLabel(tr.link)} · {t("follow.sys", { id: tr.sysid })}
            </span>
            <span className="text-dim">{t("follow.azimuth")}</span>
            <span className="num">
              {isolate(deg(tr.yaw))} <span className="text-dim">{arrow()} {isolate(deg(tr.wantBearing))}</span>
            </span>
            <span className="text-dim">{t("follow.elevation")}</span>
            <span className="num">
              {isolate(deg(tr.pitch))} <span className="text-dim">{arrow()} {isolate(deg(tr.wantPitch))}</span>
            </span>
            <span className="text-dim">{t("follow.range")}</span>
            <span className="num">{tr.distance ? (tr.distance >= 1000 ? isolate(`${(tr.distance / 1000).toFixed(2)} km`) : isolate(`${Math.round(tr.distance)} m`)) : "—"}</span>
            <span className="text-dim">{t("follow.error")}</span>
            <span className={`num ${err !== null && err < 5 ? "text-ok" : "text-warn"}`}>{err === null ? "—" : isolate(`${err.toFixed(1)}°`)}</span>
          </div>
        </div>
        {tr.lost && <div className="text-[11px] text-bad mt-2">{t("tracker.status.lost", { s: Math.round(tr.ageMs / 1000) })}</div>}
        <div className="flex items-center gap-1.5 mt-3">
          <span className="text-[12px] text-muted">{t("follow.target")}</span>
          <select
            className="input h-7 text-[12px] flex-1 max-w-[220px]"
            value={tr.targetChosen ? String(tr.target) : ""}
            onChange={(e) => void run("target", () => core.trackerSetTarget(tr.sysid, e.target.value ? Number(e.target.value) : null))}
          >
            <option value="">{t("follow.targetActive")}</option>
            {vehicles.map((v) => (
              <option key={v.sysid} value={v.sysid}>
                {vehicleName(v.sysid)}
              </option>
            ))}
          </select>
          <span className="flex-1" />
          {tr.mode === "AUTO" ? (
            <button className="btn h-7 gap-1.5" disabled={!!busy} onClick={() => void run("mode", () => core.trackerMode(tr.sysid, "STOP"))}>
              <Square size={10} fill="currentColor" /> {t("follow.trackerStop")}
            </button>
          ) : (
            <button className="btn h-7 gap-1.5 bg-primary border-primary text-primary-fg font-semibold" disabled={!!busy} onClick={() => void run("mode", () => core.trackerMode(tr.sysid, "AUTO"))}>
              <Crosshair size={12} /> {t("follow.trackerTrack")}
            </button>
          )}
          <button
            className="btn h-7 gap-1.5"
            disabled={!!busy || !fix}
            title={fix ? t("follow.placeHereHelp") : t("follow.placeHereNoFix")}
            onClick={() => fix && void run("pos", () => core.trackerSetPosition(tr.sysid, fix.lat, fix.lon, fix.altMsl ?? 0), t("follow.placedHere"))}
          >
            <MapPin size={12} /> {t("follow.placeHere")}
          </button>
        </div>
        {tr.target === tr.sysid && <div className="text-[11px] text-warn mt-2">{t("follow.sameId", { id: tr.sysid })}</div>}
        {msg && <div className={`text-[11px] mt-2 ${msg.ok ? "text-ok" : "text-bad"}`}>{msg.text}</div>}
        <div className="text-[10.5px] text-dim mt-2">{tr.forwarded > 0 ? t("follow.forwarding", { n: tr.forwarded }) : t("follow.direct")}</div>
      </div>
    </>
  );
}

function Setup({ tr }: { tr: TrackerView }) {
  const { t } = useTranslation();
  const [p, setP] = useState<TrackerParams | null>(null);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const { msg, run } = useRunner();
  const sysid = tr.sysid;

  const readOutputs = useCallback(
    async (base: TrackerParams) => {
      const outs = AXES.map((a) => outputOf(base, a)).filter((n): n is number => n !== null);
      if (outs.length === 0) return base;
      return { ...base, ...(await core.trackerReadParams(sysid, outs.flatMap(outputParams))) };
    },
    [sysid],
  );

  const load = useCallback(async () => {
    setLoading(true);
    setFailed(false);
    try {
      const base = await core.trackerReadParams(sysid, TRACKER_PARAMS);
      if (Object.keys(base).length === 0) {
        setFailed(true);
        return;
      }
      setP(await readOutputs(base));
    } catch {
      setFailed(true);
    } finally {
      setLoading(false);
    }
  }, [sysid, readOutputs]);

  const lost = tr.lost;
  useEffect(() => {
    if (!lost && p === null && !loading && !failed) void load();
  }, [lost, p, loading, failed, load]);

  /** Write one value and keep what the tracker reports back. */
  const write = useCallback(
    async (name: string, value: number) => {
      const v = await core.trackerSetParam(sysid, name, value);
      setP((old) => ({ ...(old ?? {}), [name]: v }));
      return v;
    },
    [sysid],
  );
  const save = (name: string, value: number) => run(name, () => write(name, value), t("tracker.setup.saved", { name }));

  return (
    <>
      <SectionTitle>{t("tracker.setup.title")}</SectionTitle>
      <RestartNote tr={tr} />
      {!p ? (
        <div className="mx-3 rounded-md border border-line p-3 flex items-center gap-3">
          <p className="flex-1 text-[12px] text-muted">{loading ? t("tracker.setup.loading") : failed ? t("tracker.setup.missing") : t("tracker.setup.notLoaded")}</p>
          <button className="btn h-7 gap-1.5" disabled={loading || lost} onClick={() => void load()}>
            <RefreshCw size={12} className={loading ? "animate-spin" : ""} /> {t("tracker.setup.load")}
          </button>
        </div>
      ) : (
        <div data-testid="tracker-setup">
          <div className="grid grid-cols-1 xl:grid-cols-2 gap-3 px-3">
            {AXES.map((a) => (
              <AxisCard
                key={a}
                axis={a}
                p={p}
                tr={tr}
                save={save}
                write={write}
                move={async (to) => {
                  const ok = await run(`out-${a}`, async () => {
                    for (const w of moveOutput(p, a, to)) await write(w.name, w.value);
                  });
                  // Only the new output's limits, merged into whatever the page holds by then.
                  if (ok) {
                    const lim = await core.trackerReadParams(sysid, outputParams(to)).catch(() => ({}));
                    setP((old) => ({ ...(old ?? {}), ...lim }));
                  }
                }}
              />
            ))}
          </div>
          <div className="mx-3 mt-3 rounded-md border border-line bg-surface">
            <div className="px-3 pt-2 text-[11px] font-semibold text-muted">{t("tracker.setup.general")}</div>
            <NumRow p={p} name="MIN_REVERSE_TIME" label={t("tracker.setup.minReverse")} unit="s" step={0.1} save={save} />
            <NumRow p={p} name="DISTANCE_MIN" label={t("tracker.setup.distanceMin")} unit="m" step={1} save={save} />
            <SelRow p={p} name="ALT_SOURCE" label={t("tracker.setup.altSource")} options={[0, 1, 2].map((v) => ({ v, label: t(`tracker.setup.altSources.${v}`) }))} save={save} />
            <NumRow p={p} name="STARTUP_DELAY" label={t("tracker.setup.startupDelay")} unit="s" step={0.5} save={save} />
          </div>
          <div className="px-3 pt-2 flex items-center gap-2">
            <button className="btn h-7 gap-1.5" disabled={loading} onClick={() => void load()}>
              <RefreshCw size={12} className={loading ? "animate-spin" : ""} /> {t("tracker.setup.reload")}
            </button>
            {msg && <span className={`text-[11px] ${msg.ok ? "text-ok" : "text-bad"}`}>{msg.text}</span>}
          </div>
        </div>
      )}
    </>
  );
}

/** Some settings are used only after the tracker starts again: says which wait, with a button that restarts it. */
function RestartNote({ tr }: { tr: TrackerView }) {
  const { t } = useTranslation();
  const { busy, msg, run, clear } = useRunner();
  // "Rebooting…" for a while; a failure stays.
  useEffect(() => {
    if (!msg?.ok) return;
    const timer = setTimeout(clear, 10_000);
    return () => clearTimeout(timer);
  }, [msg, clear]);
  // While it starts the antenna points nowhere, and with it may go the drone's link.
  const flying = useFleet((f) => f.vehicles.some((v) => v.sysid === tr.target && v.armed));
  const waits = tr.waiting.length > 0;
  if (!waits && !msg) return null;
  const names = [...new Set(tr.waiting.map((n) => t(waitingLabel(n))))].join(", ");
  return (
    <div className="mx-3 mb-2 px-3 py-2 rounded-md border border-line flex items-center gap-3 text-[11.5px]" data-testid="tracker-restart">
      <div className="flex-1">
        {waits && <p className="text-warn">{t("tracker.setup.restart", { names })}</p>}
        {waits && flying && <p className="text-dim">{t("setup.disarmFirst")}</p>}
        {msg && !(waits && msg.ok) && <p className={msg.ok ? "text-ok" : "text-bad"}>{msg.text}</p>}
      </div>
      {waits && (
        <ConfirmButton
          className="btn h-7 shrink-0"
          disabled={!!busy || tr.lost || flying}
          confirmText={t("frameReboot.confirm")}
          onConfirm={() => void run("restart", () => core.trackerRestart(tr.sysid), t("frameReboot.rebooting"))}
        >
          {t("frameReboot.reboot")}
        </ConfirmButton>
      )}
    </div>
  );
}

type Save = (name: string, value: number) => Promise<boolean>;

function AxisCard({ axis, p, tr, save, write, move }: { axis: Axis; p: TrackerParams; tr: TrackerView; save: Save; write: (name: string, value: number) => Promise<number>; move: (to: number) => Promise<void> }) {
  const { t } = useTranslation();
  const n = AXIS_PARAMS[axis];
  const out = outputOf(p, axis);
  const lim = pwmLimits(p, out);
  const [min, setMin] = useState(lim.min);
  const [max, setMax] = useState(lim.max);
  const [trim, setTrim] = useState(lim.trim);
  const [testAt, setTestAt] = useState(lim.trim);
  // Each on its own: saving one must not drop what is typed in the others.
  useEffect(() => setMin(lim.min), [out, lim.min]);
  useEffect(() => setMax(lim.max), [out, lim.max]);
  useEffect(() => setTrim(lim.trim), [out, lim.trim]);
  useEffect(() => setTestAt(lim.trim), [out, lim.min, lim.max, lim.trim]);
  const problem = limitsProblem(min, max, trim);
  const dirty = min !== lim.min || max !== lim.max || trim !== lim.trim;
  const now = out !== null ? tr.servoOut[out - 1] : undefined;
  const { busy, msg, run } = useRunner();
  const limits = useRunner();
  const clearLimits = limits.clear;
  useEffect(clearLimits, [out, clearLimits]);
  // One after the other, up to the first the tracker doesn't take; that is said next to the button.
  const saveLimits = () => {
    if (out === null) return;
    const changed = changedLimits(out, lim, { min, max, trim });
    return limits.run(
      "limits",
      async () => {
        const failed = await writeInTurn(changed, write);
        // A text, as errorText() shows it: an Error would add its "Error:".
        if (failed) throw `${failed.name}: ${errorText(failed.error)}`;
      },
      t("tracker.setup.saved", { name: changed.map((x) => x.name).join(", ") }),
    );
  };
  const onoff = p[n.type] === 1;
  const range = testRange(lim);
  const pwm = testPwm(testAt, lim);
  // Only with limits the tracker reported, and only inside them.
  const cantTest = !lim.known ? "noLimits" : pwm === null || !range ? "outOfRange" : null;

  return (
    <div className="rounded-md border border-line bg-surface" data-testid={`tracker-axis-${axis}`}>
      <div className="px-3 pt-2 pb-1 flex items-center gap-2">
        <span className="text-[12.5px] font-semibold flex-1">{t(axis === "yaw" ? "tracker.pan" : "tracker.tilt")}</span>
        {now !== undefined && now > 0 && <span className="text-[10.5px] text-dim num">{t("tracker.setup.live", { pwm: now })}</span>}
      </div>
      <Line label={t("tracker.setup.output")} help={t("tracker.setup.outputHelp")}>
        <select className="input h-7 text-[12px]" value={out ?? ""} onChange={(e) => e.target.value && void move(Number(e.target.value))}>
          {out === null && <option value="">{t("tracker.setup.noOutput")}</option>}
          {outputsOf(p).map((o) => (
            <option key={o} value={o}>
              SERVO{o}
            </option>
          ))}
        </select>
      </Line>
      <SelRow p={p} name={n.type} label={t("tracker.setup.type")} options={[0, 1, 2].map((v) => ({ v, label: t(`tracker.setup.types.${v}`) }))} save={save} />
      {out !== null && (
        <>
          {/* live position against the limits */}
          <div className="relative h-2 mx-3 my-2 rounded-full bg-raised">
            <i className="absolute top-0 bottom-0 bg-primary/20 rounded-full" style={{ left: pct(Math.min(min, max)), right: `calc(100% - ${pct(Math.max(min, max))})` }} />
            <i className="absolute -top-0.5 -bottom-0.5 w-px bg-dim" style={{ left: pct(trim) }} />
            {now !== undefined && now > 0 && <i className="absolute -top-1 -bottom-1 w-1 -ms-0.5 rounded bg-primary" style={{ left: pct(now) }} />}
          </div>
          <div className="grid grid-cols-3 gap-1.5 px-3 pb-1">
            {(
              [
                ["min", min, setMin],
                ["trimPwm", trim, setTrim],
                ["max", max, setMax],
              ] as const
            ).map(([k, v, set]) => (
              <label key={k} className="flex flex-col gap-0.5">
                <span className="text-[10.5px] text-dim">{t(`tracker.setup.${k}`)}</span>
                <input type="number" className="input h-7 text-[12px] num" step={10} value={v} onChange={(e) => (clearLimits(), set(Number(e.target.value)))} />
              </label>
            ))}
          </div>
          <div className="px-3 pb-2 flex items-center gap-2">
            <label className="flex items-center gap-1.5 text-[12px]">
              <input type="checkbox" checked={lim.reversed} onChange={(e) => void save(`SERVO${out}_REVERSED`, e.target.checked ? 1 : 0)} />
              {t("tracker.setup.reverse")}
            </label>
            <span className="flex-1 text-[10.5px] text-warn text-end">{dirty && problem ? t(`tracker.setup.limits.${problem}`) : ""}</span>
            <button
              className="btn h-6 px-2 text-[11px]"
              disabled={!dirty || !!problem || !!limits.busy}
              onClick={() => void saveLimits()}
            >
              {t("tracker.setup.saveLimits")}
            </button>
          </div>
          {limits.msg && <div className={`px-3 pb-2 text-[11px] text-end ${limits.msg.ok ? "text-ok" : "text-bad"}`}>{limits.msg.text}</div>}
        </>
      )}
      {axis === "yaw" ? (
        <NumRow p={p} name="YAW_RANGE" label={t("tracker.setup.yawRange")} help={t("tracker.setup.yawRangeHelp")} unit="°" step={1} save={save} />
      ) : (
        <>
          <NumRow p={p} name="PITCH_MIN" label={t("tracker.setup.pitchMin")} unit="°" step={1} save={save} />
          <NumRow p={p} name="PITCH_MAX" label={t("tracker.setup.pitchMax")} unit="°" step={1} save={save} />
        </>
      )}
      <NumRow p={p} name={n.trim} label={t("tracker.setup.trimDeg")} unit="°" step={0.5} save={save} />
      <NumRow p={p} name={n.slew} label={t("tracker.setup.slew")} help={t("tracker.setup.slewHelp")} unit="s" step={0.5} save={save} />
      <NumRow p={p} name={n.scan} label={t("tracker.setup.scan")} unit="°/s" step={1} save={save} />
      {onoff && (
        <>
          <NumRow p={p} name={n.onoffRate} label={t("tracker.setup.onoffRate")} unit="°/s" step={1} save={save} />
          <NumRow p={p} name={n.onoffMinT} label={t("tracker.setup.onoffMinT")} unit="s" step={0.1} save={save} />
        </>
      )}
      <div className="px-3 pt-2 text-[11px] font-semibold text-muted">{t("tracker.setup.gains")}</div>
      <div className="grid grid-cols-4 gap-1.5 px-3 pb-2">
        {(["p", "i", "d", "imax"] as const).map((k) => (
          <Num key={k} p={p} name={n[k]} label={t(`tracker.setup.${k}`)} step={k === "imax" ? 100 : 0.01} save={save} />
        ))}
      </div>
      <div className="border-t border-line/60 px-3 py-2" data-testid={`tracker-test-${axis}`}>
        <div className="text-[11px] font-semibold text-muted">{t("tracker.test.title")}</div>
        {out === null ? (
          <p className="text-[11px] text-dim">{t("tracker.test.noOutput")}</p>
        ) : cantTest || pwm === null || !range ? (
          <p className="text-[11px] text-warn">{t(`tracker.test.${cantTest ?? "outOfRange"}`)}</p>
        ) : (
          <>
            <div className="flex items-center gap-2 mt-1">
              <input type="range" className="flex-1 accent-[var(--primary)]" min={range.lo} max={range.hi} step={10} value={pwm} onChange={(e) => setTestAt(Number(e.target.value))} />
              <span className="num text-[12px] w-[64px] text-end">{pwm} µs</span>
            </div>
            <div className="flex items-center gap-1.5 mt-1.5">
              <button className="btn h-6 px-2 text-[11px]" onClick={() => setTestAt(lim.min)}>
                {t("tracker.test.toMin")}
              </button>
              <button className="btn h-6 px-2 text-[11px]" onClick={() => setTestAt(lim.trim)}>
                {t("tracker.test.center")}
              </button>
              <button className="btn h-6 px-2 text-[11px]" onClick={() => setTestAt(lim.max)}>
                {t("tracker.test.toMax")}
              </button>
              <span className="flex-1" />
              <button className="btn h-6 px-2 text-[11px]" disabled={busy === "stop"} onClick={() => void run("stop", () => core.trackerMode(tr.sysid, "STOP"))}>
                <Square size={9} fill="currentColor" /> {t("tracker.test.stop")}
              </button>
              <ConfirmButton
                className="btn h-6 px-2.5 text-[11px] bg-primary border-primary text-primary-fg font-semibold"
                disabled={!!busy || tr.lost}
                confirmText={t("tracker.test.confirm")}
                onConfirm={() => void run("move", () => core.trackerTestServo(tr.sysid, axis, pwm), t("tracker.test.moved", { axis: t(axis === "yaw" ? "tracker.pan" : "tracker.tilt"), pwm }))}
              >
                {t("tracker.test.move")}
              </ConfirmButton>
            </div>
            <p className="text-[10.5px] text-dim mt-1.5 leading-snug">{t("tracker.test.lead")}</p>
          </>
        )}
        {msg && <div className={`text-[11px] mt-1 ${msg.ok ? "text-ok" : "text-bad"}`}>{msg.text}</div>}
      </div>
    </div>
  );
}

function Line({ label, help, children }: { label: string; help?: string; children: React.ReactNode }) {
  return (
    <div className="grid grid-cols-[1fr_auto] gap-x-2 items-center px-3 py-1 border-b border-line/40">
      <span className="text-[12px]">{label}</span>
      <div className="flex items-center gap-1">{children}</div>
      {help && <em className="col-span-2 not-italic text-[10.5px] text-dim">{help}</em>}
    </div>
  );
}

/** A number input that writes on Enter or when it loses focus. */
function Num({ p, name, label, step, save, unit }: { p: TrackerParams; name: string; label?: string; step: number; save: Save; unit?: string }) {
  const value = p[name];
  const [text, setText] = useState(value === undefined ? "" : String(value));
  useEffect(() => setText(value === undefined ? "" : String(+value.toFixed(4))), [value]);
  if (value === undefined) return null;
  const commit = () => {
    const v = Number(text);
    if (text.trim() === "" || !Number.isFinite(v)) return setText(String(+value.toFixed(4)));
    if (Math.abs(v - value) > 1e-6) void save(name, v);
  };
  const input = (
    <span className="flex items-center gap-1">
      <input
        type="number"
        title={name}
        className="input h-7 w-[84px] text-[12px] num"
        step={step}
        value={text}
        onChange={(e) => setText(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
      />
      {unit && <span className="text-[10.5px] text-dim w-6">{unit}</span>}
    </span>
  );
  return label && !unit ? (
    <label className="flex flex-col gap-0.5">
      <span className="text-[10.5px] text-dim">{label}</span>
      {input}
    </label>
  ) : (
    input
  );
}

function NumRow({ p, name, label, help, unit, step, save }: { p: TrackerParams; name: string; label: string; help?: string; unit: string; step: number; save: Save }) {
  if (p[name] === undefined) return null;
  return (
    <Line label={label} help={help}>
      <Num p={p} name={name} step={step} save={save} unit={unit} />
    </Line>
  );
}

function SelRow({ p, name, label, options, save }: { p: TrackerParams; name: string; label: string; options: { v: number; label: string }[]; save: Save }) {
  const value = p[name];
  if (value === undefined) return null;
  return (
    <Line label={label}>
      <select className="input h-7 text-[12px]" title={name} value={value} onChange={(e) => void save(name, Number(e.target.value))}>
        {!options.some((o) => o.v === value) && <option value={value}>{value}</option>}
        {options.map((o) => (
          <option key={o.v} value={o.v}>
            {o.label}
          </option>
        ))}
      </select>
    </Line>
  );
}
