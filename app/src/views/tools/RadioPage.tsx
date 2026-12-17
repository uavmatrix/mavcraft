// Telemetry radio (SiK: 3DR, Holybro, RFD900): live link quality, and setup
// of both radios at once. Link settings both radios must share are edited
// once; per-radio settings have a ground and an air column. Edits collect in
// a draft; "Review and write" lists them before the core writes the air
// radio, then the ground radio, and checks the link comes back.
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { AlertTriangle, ArrowLeftRight, Check, ChevronRight, CircleDot, Info, Loader2, Lock, Plane, Radio, RadioReceiver, RefreshCw, RotateCcw, Upload, X } from "lucide-react";
import { errorText } from "../../lib/actions";
import { core, inTauri, isCoreError, type SerialPortInfo } from "../../lib/core";
import { guardLinkChange } from "../../lib/safety";
import { useApp } from "../../lib/store";
import {
  canFlash,
  dbm,
  DEMO_PORT,
  differing,
  emptyDraft,
  firmwareOf,
  formatValue,
  groundOnBoth,
  linkFields,
  perRadioFields,
  plan,
  pushSample,
  regValue,
  serialBaud,
  shown,
  sik,
  startSikBridge,
  useSik,
  useSikPrefs,
  validKey,
  warnings,
  boardName,
  type Draft,
  type LinkReport,
  type Radios,
  type ReviewRow,
  type Sample,
  type Spec,
} from "../../lib/sik";
import { Bar, Header } from "./common";

const BAUDS = [57600, 115200, 38400, 19200, 9600, 230400, 460800];

/** A SiK error as a sentence. */
function sikError(t: TFunction, e: unknown): string {
  if (isCoreError(e) && e.code.startsWith("sik.")) {
    const code = e.code.slice(4);
    const detail = typeof e.detail === "string" ? e.detail : "";
    if (code === "linkLost") return t(`sik.err.linkLost_${detail === "restored" ? "restored" : "stranded"}`);
    return t(`sik.err.${code}`, { detail });
  }
  return errorText(e);
}

function label(t: TFunction, name: string): string {
  const k = `sik.field.${name}`;
  const s = t(k);
  return s === k ? name : s;
}

function unitOf(name: string, spec?: Spec): string {
  if (name === "MIN_FREQ" || name === "MAX_FREQ") return "MHz";
  if (name === "SERIAL_SPEED") return "baud";
  return spec?.unit ?? "";
}

export function RadioPage() {
  const { t } = useTranslation();
  const st = useSik();
  const [error, setError] = useState<string | null>(null);
  useEffect(() => void startSikBridge(), []);

  // Live reports: ATI7 while the setup session is open, RADIO_STATUS otherwise.
  const open = !!st.radios;
  useEffect(() => {
    if (!inTauri) return;
    let stop = false;
    const tick = async () => {
      let r: LinkReport | null = null;
      try {
        if (useSik.getState().radios) {
          if (useSik.getState().busy) return;
          r = await sik.report();
        } else {
          const all = await sik.radioStatus();
          const url = useApp.getState().linkUrl;
          r = all.find((x) => x.url === url) ?? all[0] ?? null;
        }
      } catch {
        r = null;
      }
      if (stop) return;
      const s = useSik.getState();
      s.set({ report: r, history: r ? pushSample(s.history, r, Date.now()) : s.history });
    };
    const id = setInterval(() => void tick(), 1000);
    void tick();
    return () => {
      stop = true;
      clearInterval(id);
    };
  }, [open]);

  // Leaving the page gives the port back to the MAVLink link.
  useEffect(
    () => () => {
      if (useSik.getState().radios && inTauri) {
        useSik.getState().set({ radios: null, draft: emptyDraft(), reviewing: false });
        void sik.close();
      }
    },
    [],
  );

  return (
    <div className="absolute inset-0 flex">
      {st.radios ? (
        <OpenView error={error} setError={setError} />
      ) : (
        <div className="flex-1 min-w-0 overflow-y-auto pb-8">
          <ClosedView error={error} setError={setError} />
          <p className="px-4 pt-1 text-[10.5px] text-dim max-w-[760px]">{t("sik.about")}</p>
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- not open

function ClosedView({ error, setError }: { error: string | null; setError: (e: string | null) => void }) {
  const { t } = useTranslation();
  const prefs = useSikPrefs();
  const demo = useApp((s) => s.demo);
  const linkUrl = useApp((s) => (s.connected ? s.linkUrl : null));
  const report = useSik((s) => s.report);
  const history = useSik((s) => s.history);
  const busy = useSik((s) => s.busy);
  const [ports, setPorts] = useState<SerialPortInfo[]>([]);
  useEffect(() => {
    if (inTauri) void core.serialPorts().then(setPorts, () => setPorts([]));
  }, []);
  // Prefer the port the vehicle link uses (that's usually the radio).
  const linkPort = linkUrl?.startsWith("serial:") ? linkUrl.slice(7).replace(/:\d+$/, "") : null;
  const port = prefs.port && (ports.some((p) => p.name === prefs.port) || prefs.port === DEMO_PORT) ? prefs.port : (linkPort ?? ports[0]?.name ?? (demo ? DEMO_PORT : ""));

  const doOpen = async () => {
    setError(null);
    const s = useSik.getState();
    s.set({ busy: "open" });
    try {
      const radios = await sik.open(port, prefs.baud);
      prefs.set({ port });
      s.set({ radios, draft: emptyDraft(), reviewing: false, history: [], report: null });
    } catch (e) {
      setError(sikError(t, e));
    } finally {
      useSik.getState().set({ busy: null });
    }
  };
  const start = () => {
    // Opening pauses the vehicle link on this port: confirm while armed.
    if (linkPort && linkPort === port) void guardLinkChange(doOpen);
    else void doOpen();
  };

  return (
    <>
      <Header title={t("tools.pages.radio")} />
      <div className="px-4 py-3 max-w-[980px]">
        <LinkCards report={report} history={history} remote={!!report} />
        <div className="mt-4 rounded-lg border border-line bg-panel p-3 max-w-[640px]">
          <div className="text-[12.5px] font-semibold">{t("sik.setupTitle")}</div>
          <p className="text-[11px] text-dim mt-0.5">{t("sik.setupHelp")}</p>
          <div className="flex items-center gap-2 mt-2.5">
            <select className="input h-7 text-[12px] flex-1" value={port} onChange={(e) => prefs.set({ port: e.target.value })}>
              {!port && <option value="">{t("sik.noPorts")}</option>}
              {ports.map((p) => (
                <option key={p.name} value={p.name}>
                  {p.name}
                  {p.description ? ` · ${p.description}` : ""}
                  {p.name === linkPort ? ` · ${t("sik.vehicleLink")}` : ""}
                </option>
              ))}
              {demo && <option value={DEMO_PORT}>{t("sik.demoRadios")}</option>}
            </select>
            <select className="input h-7 text-[12px] num w-[110px]" value={prefs.baud} onChange={(e) => prefs.set({ baud: Number(e.target.value) })} title={t("sik.baudHelp")}>
              {BAUDS.map((b) => (
                <option key={b} value={b}>
                  {b}
                </option>
              ))}
            </select>
            <button className="btn btn-primary h-7 text-[12px]" disabled={!port || !!busy} onClick={start}>
              {busy === "open" ? <Loader2 size={13} className="animate-spin" /> : <Radio size={13} />}
              {busy === "open" ? t("sik.opening") : t("sik.open")}
            </button>
          </div>
          {linkPort && port === linkPort && <p className="text-[10.5px] text-warn mt-1.5">{t("sik.pausesLink")}</p>}
          {error && <p className="text-[11px] text-bad mt-1.5">{error}</p>}
        </div>
      </div>
    </>
  );
}

// ---------------------------------------------------------------- live cards

function Spark({ data, pick, w, h, color, fill }: { data: Sample[]; pick: (s: Sample) => number; w: number; h: number; color: string; fill?: boolean }) {
  if (data.length < 2) return null;
  const lo = -130;
  const hi = -20;
  const pts = data.map((s, i) => `${((i / (data.length - 1)) * w).toFixed(1)},${(h - ((Math.max(lo, Math.min(hi, pick(s))) - lo) / (hi - lo)) * h).toFixed(1)}`);
  const d = `M${pts.join("L")}`;
  return (
    <>
      {fill && <path d={`${d}L${w},${h}L0,${h}Z`} fill={color} opacity={0.12} />}
      <path d={d} fill="none" stroke={color} strokeWidth={1.4} />
    </>
  );
}

function Stat({ k, v, tone }: { k: string; v: string; tone?: string }) {
  return (
    <div className="flex flex-col min-w-0">
      <span className="text-[9.5px] uppercase tracking-wider text-dim">{k}</span>
      <span className={`num text-[13px] whitespace-nowrap ${tone ?? ""}`}>{v}</span>
    </div>
  );
}

function tone(rssiDbm: number, noiseDbm: number): string {
  const margin = rssiDbm - noiseDbm;
  return margin > 20 ? "text-ok" : margin > 10 ? "text-warn" : "text-bad";
}

function RadioCard({ side, name, fw, rssi, noise, history, pick, pickNoise, missing }: { side: "ground" | "air"; name: string; fw: string; rssi?: number; noise?: number; history: Sample[]; pick: (s: Sample) => number; pickNoise: (s: Sample) => number; missing?: string }) {
  const { t } = useTranslation();
  const Icon = side === "ground" ? RadioReceiver : Plane;
  const has = rssi !== undefined && noise !== undefined && !missing;
  return (
    <div className="flex-1 rounded-lg border border-line bg-panel px-3 py-2.5 min-w-0">
      <div className="flex items-center gap-2">
        <Icon size={14} className="text-primary shrink-0" />
        <span className="text-[12.5px] font-semibold">{t(`sik.${side}`)}</span>
        <span className="text-[11px] text-dim truncate">{name}</span>
        <span className="ms-auto text-[10.5px] text-dim num shrink-0">{fw}</span>
      </div>
      {missing ? (
        <p className="text-[11px] text-warn mt-2.5 h-[34px]">{missing}</p>
      ) : (
        <div className="flex items-end gap-4 mt-2 min-w-0">
          <Stat k={t("sik.rssi")} v={has ? `${Math.round(dbm(rssi!))} dBm` : "–"} tone={has ? tone(dbm(rssi!), dbm(noise!)) : undefined} />
          <Stat k={t("sik.noise")} v={has ? `${Math.round(dbm(noise!))} dBm` : "–"} />
          <Stat k={t("sik.margin")} v={has ? `${Math.round(dbm(rssi!) - dbm(noise!))} dB` : "–"} />
          <svg viewBox="0 0 150 34" preserveAspectRatio="none" className="ms-auto h-[34px] flex-1 min-w-0 max-w-[150px]">
            <Spark data={history} pick={pick} w={150} h={34} color="var(--ok)" fill />
            <Spark data={history} pick={pickNoise} w={150} h={34} color="var(--dim)" />
          </svg>
        </div>
      )}
    </div>
  );
}

function LinkCards({ report, history, remote, radios }: { report: LinkReport | null; history: Sample[]; remote: boolean; radios?: Radios }) {
  const { t } = useTranslation();
  const airSpeed = regValue(radios?.local, "AIR_SPEED");
  return (
    <div className="flex items-stretch">
      <RadioCard
        side="ground"
        name={radios ? `${boardName(radios.local)} · ${radios.port === DEMO_PORT ? t("sik.demoRadios") : radios.port}` : t("sik.groundHint")}
        fw={radios ? firmwareOf(radios.local) : ""}
        rssi={report?.rssi}
        noise={report?.noise}
        history={history}
        pick={(s) => s.rssi}
        pickNoise={(s) => s.noise}
        missing={!report && !radios ? t("sik.noReport") : undefined}
      />
      <div className="w-24 flex flex-col items-center justify-center text-[10px] text-dim gap-1 shrink-0">
        {airSpeed !== undefined && <span className="num text-fg text-[12px]">{airSpeed} kbps</span>}
        <div className="w-full flex items-center gap-1 px-2">
          <span className={`h-px flex-1 ${remote ? "bg-ok" : "bg-line"}`} />
          <ArrowLeftRight size={13} className={remote ? "text-ok" : "text-dim"} />
          <span className={`h-px flex-1 ${remote ? "bg-ok" : "bg-line"}`} />
        </div>
        {report && (
          <span className="num text-center leading-tight">
            {t("sik.lost", { count: report.rxerrors })}
            <br />
            {t("sik.fixed", { count: report.fixed })}
          </span>
        )}
      </div>
      <RadioCard
        side="air"
        name={radios?.remote ? `${boardName(radios.remote)} · ${t("sik.overAir")}` : t("sik.airHint")}
        fw={radios?.remote ? firmwareOf(radios.remote) : ""}
        rssi={report?.remrssi}
        noise={report?.remnoise}
        history={history}
        pick={(s) => s.remrssi}
        pickNoise={(s) => s.remnoise}
        missing={radios && !radios.remote ? t("sik.noAir") : !report && !radios ? t("sik.noReport") : undefined}
      />
    </div>
  );
}

// ---------------------------------------------------------------- open

function Editor({ name, spec, value, changed, warn, max, freq, onChange }: { name: string; spec?: Spec; value: number | undefined; changed: boolean; warn?: boolean; max?: number; freq?: [number, number] | null; onChange: (v: number) => void }) {
  const { t } = useTranslation();
  const cls = `input h-6 w-full num text-[11.5px] ${changed ? "border-primary" : warn ? "border-warn/70 text-warn" : ""}`;
  if (value === undefined) return <span className="text-dim text-[11px] px-2">–</span>;
  if (spec?.kind === "bool") {
    return (
      <div className={`seg h-6 w-full [&>button]:flex-1 ${changed ? "border-primary" : warn ? "border-warn/70" : ""}`}>
        <button data-on={value === 0} className="data-[on=true]:bg-raised data-[on=true]:text-fg" onClick={() => onChange(0)}>
          {t("sik.off")}
        </button>
        <button data-on={value === 1} onClick={() => onChange(1)}>
          {t("sik.on")}
        </button>
      </div>
    );
  }
  if (spec?.kind === "choice") {
    const values = spec.values.includes(value) ? spec.values : [...spec.values, value].sort((a, b) => a - b);
    return (
      <select className={cls} value={value} onChange={(e) => onChange(Number(e.target.value))}>
        {values.map((v) => (
            <option key={v} value={v}>
              {/* The per-radio serial speed box is too narrow for "baud"; 57600 reads as baud anyway. */}
              {fmt(t, name, v, spec, name !== "SERIAL_SPEED")}
            </option>
          ))}
      </select>
    );
  }
  const isFreq = name === "MIN_FREQ" || name === "MAX_FREQ";
  const lo = isFreq && freq ? freq[0] : spec?.kind === "number" ? spec.min : 0;
  const hi = name === "TXPOWER" && max !== undefined ? max : isFreq && freq ? freq[1] : spec?.kind === "number" ? spec.max : 1e9;
  return (
    <div className="relative">
      <input
        key={value}
        className={`${cls} pe-10`}
        defaultValue={isFreq ? (value / 1000).toFixed(3) : value}
        inputMode="decimal"
        onBlur={(e) => {
          const n = Number(e.target.value.replace(",", "."));
          if (!Number.isFinite(n)) return void (e.target.value = String(isFreq ? (value / 1000).toFixed(3) : value));
          const v = Math.round(isFreq ? n * 1000 : n);
          const c = Math.max(lo, Math.min(hi, v));
          if (c !== value) onChange(c);
          else e.target.value = isFreq ? (value / 1000).toFixed(3) : String(value);
        }}
        onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
      />
      <span className="absolute end-2 top-1/2 -translate-y-1/2 text-[10.5px] text-dim pointer-events-none">{unitOf(name, spec)}</span>
    </div>
  );
}

function OpenView({ error, setError }: { error: string | null; setError: (e: string | null) => void }) {
  const { t } = useTranslation();
  const st = useSik();
  const r = st.radios!;
  const d = st.draft;
  const { rows } = useMemo(() => plan(r, d), [r, d]);
  const diff = differing(r);
  const [firmware, setFirmware] = useState(false);
  const setDraft = (next: Draft) => st.set({ draft: next });

  const reload = async () => {
    setError(null);
    st.set({ busy: "read" });
    try {
      st.set({ radios: await sik.read(), draft: emptyDraft() });
    } catch (e) {
      setError(sikError(t, e));
    } finally {
      useSik.getState().set({ busy: null });
    }
  };
  const close = async () => {
    st.set({ busy: "close" });
    try {
      await sik.close();
    } finally {
      useSik.getState().set({ radios: null, busy: null, draft: emptyDraft(), reviewing: false, history: [], report: null });
    }
  };

  const link = linkFields(r);
  const per = perRadioFields(r);
  const encrypted = (regValue(r.local, "ENCRYPTION_LEVEL") ?? 0) > 0 && r.local.hasKey;

  return (
    <>
      <div className="flex-1 min-w-0 flex flex-col">
      <Header title={t("tools.pages.radio")}>
        <span className={`text-[11px] flex items-center gap-1 ${r.remote ? "text-dim" : "text-warn"}`}>
          {r.remote ? <Check size={12} className="text-ok" /> : <AlertTriangle size={12} />}
          {r.remote ? t("sik.linked") : t("sik.groundOnly")}
        </span>
        <button className="btn btn-ghost h-6 text-[11px]" disabled={!!st.busy} onClick={() => void reload()}>
          <RefreshCw size={12} className={st.busy === "read" ? "animate-spin" : ""} />
          {t("sik.reload")}
        </button>
        <button
          className="btn btn-ghost h-6 text-[11px]"
          disabled={!!st.busy}
          onClick={() => {
            // One side panel at a time: both at once squeeze the settings unreadable.
            st.set({ reviewing: false });
            setFirmware(true);
          }}
        >
          <Upload size={12} />
          {t("sik.firmware")}
        </button>
        <button className="btn btn-ghost h-6 text-[11px]" disabled={st.busy === "write" || st.busy === "flash"} onClick={() => void close()}>
          <X size={12} />
          {t("sik.close")}
        </button>
      </Header>
      <div className="flex-1 min-h-0 overflow-y-auto">
      <div className="px-4 py-3 max-w-[980px]">
        <LinkCards report={st.report} history={st.history} remote={!!r.remote} radios={r} />

        {r.paused && <p className="text-[10.5px] text-dim mt-2">{t("sik.paused")}</p>}
        {error && (
          <div className="mt-3 rounded-md border border-bad/50 bg-bad/10 px-3 py-1.5 text-[11.5px] flex items-center gap-2">
            <AlertTriangle size={13} className="text-bad shrink-0" />
            <span>{error}</span>
          </div>
        )}
        {diff.length > 0 && (
          <div className="mt-3 rounded-md border border-warn/50 bg-warn/10 px-3 py-1.5 text-[11.5px] flex items-center gap-2">
            <AlertTriangle size={13} className="text-warn shrink-0" />
            <span>{t("sik.differ", { list: diff.map((n) => label(t, n)).join(", ") })}</span>
            <button className="btn h-6 text-[11px] ms-auto shrink-0" disabled={!diff.some((n) => n !== "SERIAL_SPEED")} onClick={() => setDraft(groundOnBoth(r, d))} title={t("sik.useGroundHelp")}>
              {t("sik.useGround")}
            </button>
          </div>
        )}

        <div className="grid grid-cols-[1fr_1fr] gap-6 mt-3">
          <section>
            <h3 className="text-[10.5px] font-semibold uppercase tracking-wider text-dim mb-1 flex items-center gap-1.5">
              <Lock size={11} />
              {r.remote ? t("sik.linkBoth") : t("sik.linkGround")}
            </h3>
            {link.map((n) => {
              const v = shown(r, d, "local", n);
              const changed = n in d.link && d.link[n] !== regValue(r.local, n);
              const freq = r.localLimits.freqKhz;
              return (
                <div key={n} className="grid grid-cols-[1fr_150px] items-center py-1 border-b border-line/60 text-[12px] gap-2">
                  <span className="flex items-center gap-1.5 min-w-0">
                    <span className="truncate" title={t(`sik.help.${n}`, { defaultValue: "" })}>
                      {label(t, n)}
                    </span>
                    {changed && <CircleDot size={10} className="text-primary shrink-0" />}
                  </span>
                  <Editor name={n} spec={r.specs[n]} value={v} changed={changed} freq={freq} onChange={(x) => setDraft({ ...d, link: { ...d.link, [n]: x } })} />
                </div>
              );
            })}
            {encrypted && (
              <div className="grid grid-cols-[1fr_150px] items-center py-1 border-b border-line/60 text-[12px] gap-2">
                <span>{t("sik.key")}</span>
                <input
                  className={`input h-6 num text-[11px] ${d.key ? (validKey(d.key) ? "border-primary" : "border-bad") : ""}`}
                  type="password"
                  placeholder={t("sik.keyPlaceholder")}
                  value={d.key ?? ""}
                  onChange={(e) => setDraft({ ...d, key: e.target.value.trim() || undefined })}
                />
              </div>
            )}
          </section>
          <section>
            <h3 className="text-[10.5px] font-semibold uppercase tracking-wider text-dim mb-1 grid grid-cols-[1fr_96px_96px] gap-1">
              <span>{t("sik.perRadio")}</span>
              <span>{t("sik.ground")}</span>
              <span>{t("sik.air")}</span>
            </h3>
            {per.map((n) => {
              const a = shown(r, d, "local", n);
              const b = shown(r, d, "remote", n);
              const ch = (side: "local" | "remote") => n in d[side] && d[side][n] !== regValue(side === "local" ? r.local : r.remote, n);
              return (
                <div key={n} className="grid grid-cols-[1fr_96px_96px] gap-1 items-center py-1 border-b border-line/60 text-[12px]">
                  <span className="truncate" title={t(`sik.help.${n}`, { defaultValue: "" })}>
                    {label(t, n)}
                  </span>
                  <Editor name={n} spec={r.specs[n]} value={a} changed={ch("local")} max={r.localLimits.maxTxPower} onChange={(x) => setDraft({ ...d, local: { ...d.local, [n]: x } })} />
                  {r.remote ? (
                    <Editor name={n} spec={r.specs[n]} value={b} changed={ch("remote")} warn={a !== b} max={r.remoteLimits?.maxTxPower} onChange={(x) => setDraft({ ...d, remote: { ...d.remote, [n]: x } })} />
                  ) : (
                    <span className="text-dim text-[11px] px-2">–</span>
                  )}
                </div>
              );
            })}
            <p className="text-[10.5px] text-dim mt-2 flex gap-1.5">
              <Info size={12} className="shrink-0 mt-px" />
              {t("sik.howWrite")}
            </p>
          </section>
        </div>
      </div>
      </div>

      {rows.length > 0 && !st.reviewing && (
        <div className="shrink-0 border-t border-line bg-panel px-4 h-12 flex items-center gap-3">
          <span className="text-[12px] truncate">
            <b className="text-primary">{t("sik.changes", { count: rows.length })}</b> <span className="text-dim">· {rows.slice(0, 2).map((x) => rowSummary(t, x, r.specs[x.name])).join(" · ")}</span>
          </span>
          <button className="btn btn-ghost h-7 text-[12px] ms-auto" onClick={() => setDraft(emptyDraft())}>
            <RotateCcw size={12} />
            {t("sik.discard")}
          </button>
          <button
            className="btn btn-primary h-7 text-[12px]"
            // Not while flashing: closing the firmware panel would hide the install.
            disabled={!!st.busy}
            onClick={() => {
              setFirmware(false);
              st.set({ reviewing: true });
            }}
          >
            {t("sik.review")}
          </button>
        </div>
      )}
      </div>
      {st.reviewing && <ReviewPanel rows={rows} setError={setError} />}
      {firmware && <FirmwarePanel onClose={() => setFirmware(false)} />}
    </>
  );
}

/** A value as the editors show it: On/Off for switches, numbers with their unit ("64 kbps"). */
function fmt(t: TFunction, name: string, v: number, spec?: Spec, withUnit = true): string {
  if (spec?.kind === "bool") return t(v ? "sik.on" : "sik.off");
  const f = formatValue(name, v);
  if (f.key) return t(f.key);
  const unit = withUnit ? unitOf(name, spec) : "";
  return unit ? `${f.text} ${unit}` : f.text;
}

function rowSummary(t: TFunction, x: ReviewRow, spec?: Spec): string {
  if (x.name === "KEY") return t("sik.key");
  return `${label(t, x.name)} ${fmt(t, x.name, x.from, spec)} → ${fmt(t, x.name, x.to, spec)}`;
}

// ---------------------------------------------------------------- review

const STEPS = ["writeAir", "writeGround", "reboot", "waitLink"] as const;

function ReviewPanel({ rows, setError }: { rows: ReviewRow[]; setError: (e: string | null) => void }) {
  const { t } = useTranslation();
  const st = useSik();
  const r = st.radios!;
  const { changes } = plan(r, st.draft);
  const warns = warnings(r, rows);
  const writing = st.busy === "write";
  const badKey = st.draft.key !== undefined && !validKey(st.draft.key);

  const write = async () => {
    setError(null);
    st.set({ busy: "write", step: null });
    try {
      const radios = await sik.write(changes);
      useSik.getState().set({ radios, draft: emptyDraft(), reviewing: false });
      useApp.getState().toast("ok", t("sik.written"));
    } catch (e) {
      setError(sikError(t, e));
      useSik.getState().set({ reviewing: false });
      // Show what the radios have now, whatever happened.
      try {
        useSik.getState().set({ radios: await sik.read() });
      } catch {
        /* the error above says enough */
      }
    } finally {
      useSik.getState().set({ busy: null, step: null });
    }
  };

  const stepIdx = st.step ? STEPS.indexOf(st.step as (typeof STEPS)[number]) : -1;
  return (
    <aside className="w-[340px] shrink-0 border-s border-line bg-panel flex flex-col">
      <div className="px-3 h-10 flex items-center border-b border-line text-[12.5px] font-semibold">
        {t("sik.reviewTitle")}
        <button className="btn btn-ghost h-6 w-6 p-0 ms-auto" disabled={writing} onClick={() => st.set({ reviewing: false })} aria-label={t("common.close")}>
          <X size={13} />
        </button>
      </div>
      <div className="p-3 text-[12px] flex-1 overflow-y-auto">
        {rows.map((x) => (
          <div key={`${x.side}${x.name}`} className="flex items-center gap-2 py-1.5 border-b border-line/60">
            <span className="flex-1 min-w-0 truncate">{x.name === "KEY" ? t("sik.key") : label(t, x.name)}</span>
            {x.name !== "KEY" && (
              <>
                <span className="num text-dim line-through">{fmt(t, x.name, x.from, r.specs[x.name])}</span>
                {x.fromAir !== undefined && <span className="num text-dim line-through">/{fmt(t, x.name, x.fromAir, r.specs[x.name])}</span>}
                <ChevronRight size={12} className="text-dim" />
                <span className="num text-primary">{fmt(t, x.name, x.to, r.specs[x.name])}</span>
              </>
            )}
            <span className="text-[10px] px-1 rounded bg-raised text-muted w-12 text-center shrink-0">{t(`sik.side.${x.side}`)}</span>
          </div>
        ))}
        <div className="rounded-md bg-raised px-2.5 py-2 text-[11px] text-muted space-y-1.5 mt-3">
          {r.remote && (
            <>
              <div className="flex gap-1.5">
                <Check size={12} className="text-ok mt-px shrink-0" />
                {t("sik.plan.order")}
              </div>
              <div className="flex gap-1.5">
                <Check size={12} className="text-ok mt-px shrink-0" />
                {t("sik.plan.verify")}
              </div>
              <div className="flex gap-1.5">
                <RotateCcw size={12} className="text-warn mt-px shrink-0" />
                {t("sik.plan.rollback")}
              </div>
            </>
          )}
          {warns.map((w) => (
            <div key={w} className="flex gap-1.5">
              <AlertTriangle size={12} className="text-warn mt-px shrink-0" />
              {t(`sik.warn.${w}`)}
            </div>
          ))}
        </div>
        {writing && (
          <div className="mt-3 space-y-1 text-[11.5px]">
            {STEPS.filter((s) => r.remote || (s !== "writeAir" && s !== "waitLink")).map((s) => {
              const i = STEPS.indexOf(s);
              const state = st.step === "restore" ? "wait" : i < stepIdx ? "done" : i === stepIdx ? "run" : "wait";
              return (
                <div key={s} className={`flex items-center gap-2 ${state === "wait" ? "text-dim" : ""}`}>
                  {state === "done" ? <Check size={12} className="text-ok" /> : state === "run" ? <Loader2 size={12} className="animate-spin text-primary" /> : <span className="w-3" />}
                  {t(`sik.step.${s}`)}
                </div>
              );
            })}
            {st.step === "restore" && (
              <div className="flex items-center gap-2 text-warn">
                <Loader2 size={12} className="animate-spin" />
                {t("sik.step.restore")}
              </div>
            )}
          </div>
        )}
      </div>
      <div className="p-3 border-t border-line flex gap-2">
        {writing ? (
          <button className="btn h-7 text-[12px] flex-1" disabled={stepIdx >= 2} onClick={() => void sik.cancel()} title={t("sik.cancelHelp")}>
            {t("common.cancel")}
          </button>
        ) : (
          <button className="btn h-7 text-[12px] flex-1" onClick={() => st.set({ reviewing: false })}>
            {t("sik.back")}
          </button>
        )}
        <button className="btn btn-primary h-7 text-[12px] flex-1" disabled={writing || rows.length === 0 || badKey} onClick={() => void write()}>
          {writing ? <Loader2 size={12} className="animate-spin" /> : null}
          {t("sik.writeN", { count: rows.length })}
        </button>
      </div>
    </aside>
  );
}

// ---------------------------------------------------------------- firmware

function FirmwarePanel({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation();
  const st = useSik();
  const r = st.radios!;
  const [file, setFile] = useState<string | null>(null);
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);
  const flashing = st.busy === "flash";
  const supported = canFlash(r.local);
  const p = st.flash;
  const frac = p && "done" in p ? p.done / Math.max(1, p.total) : 0;

  const go = async () => {
    setResult(null);
    st.set({ busy: "flash", flash: null });
    try {
      const radios = await sik.flash(file ?? undefined);
      useSik.getState().set({ radios, draft: emptyDraft() });
      setResult({ ok: true, text: t("sik.fw.done", { fw: firmwareOf(radios.local) }) });
    } catch (e) {
      setResult({ ok: false, text: sikError(t, e) });
    } finally {
      useSik.getState().set({ busy: null, flash: null });
    }
  };

  return (
    <aside className="w-[340px] shrink-0 border-s border-line bg-panel flex flex-col">
      <div className="px-3 h-10 flex items-center border-b border-line text-[12.5px] font-semibold">
        {t("sik.fw.title")}
        <button className="btn btn-ghost h-6 w-6 p-0 ms-auto" disabled={flashing} onClick={onClose} aria-label={t("common.close")}>
          <X size={13} />
        </button>
      </div>
      <div className="p-3 text-[12px] flex-1 overflow-y-auto space-y-3">
        <div className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-[11.5px]">
          <span className="text-dim">{t("sik.fw.board")}</span>
          <span className="num">{boardName(r.local) || "–"}</span>
          <span className="text-dim">{t("sik.fw.installed")}</span>
          <span className="num">{firmwareOf(r.local) || "–"}</span>
          <span className="text-dim">{t("sik.fw.baud")}</span>
          <span className="num">{serialBaud(regValue(r.local, "SERIAL_SPEED") ?? 57)}</span>
        </div>
        {!supported ? (
          <p className="text-[11px] text-warn">{t("sik.fw.unsupported")}</p>
        ) : (
          <>
            <div className="seg">
              <button data-on={!file} onClick={() => setFile(null)} disabled={flashing}>
                {t("sik.fw.latest")}
              </button>
              <button
                data-on={!!file}
                disabled={flashing}
                onClick={async () => {
                  const f = await sik.pickFile();
                  if (f) setFile(f);
                }}
              >
                {t("sik.fw.file")}
              </button>
            </div>
            {file && <p className="text-[10.5px] text-dim break-all">{file}</p>}
            <p className="text-[10.5px] text-dim">{t("sik.fw.help")}</p>
          </>
        )}
        {flashing && p && <Bar value={p.stage === "reboot" ? 1 : frac} label={t(`sik.fw.stage.${p.stage}`)} />}
        {result && <p className={`text-[11.5px] ${result.ok ? "text-ok" : "text-bad"}`}>{result.text}</p>}
        <p className="text-[10.5px] text-dim">{t("sik.fw.airNote")}</p>
      </div>
      <div className="p-3 border-t border-line">
        <button className="btn btn-primary h-7 text-[12px] w-full" disabled={!supported || flashing || !!st.busy} onClick={() => void go()}>
          {flashing ? <Loader2 size={12} className="animate-spin" /> : <Upload size={12} />}
          {t("sik.fw.install")}
        </button>
      </div>
    </aside>
  );
}
