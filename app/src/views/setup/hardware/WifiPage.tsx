// WiFi telemetry module: ESP8266/ESP32 boards running MavESP8266, which put the
// flight controller's serial port on their own WiFi network (MAVLink over UDP).
// Its own network or an existing one, the serial baud, Save (restarts the
// module) and Reset to defaults. DroneBridge for ESP32 is shown with what it
// reports; its WiFi name and password are set in its own web page.
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { core } from "../../../lib/core";
import { run } from "../../../lib/actions";
import { useApp, useVehicle } from "../../../lib/store";
import { Row, SectionTitle } from "../../../components/ParamControls";
import {
  afterRestart,
  BAUDS,
  changedFields,
  CHANNELS,
  DRONEBRIDGE_URL,
  fieldErrors,
  maskPassword,
  MAX_TEXT,
  withCurrent,
  type BridgeKind,
  type Field,
  type WifiBridgeView,
  type WifiSettings,
} from "../../../lib/wifiBridge";
import { openExternal } from "../../../lib/help";
import { Lead } from "../common";
import { Notice, Stat, StatStrip } from "./common";
import { arrow, isolate } from "../../../lib/bidi";
import { locale } from "../../../lib/locale";

/**
 * `live`: what the core last heard (polled, for the card). `read`: the
 * settings from the last full read of this vehicle's module, the editor's
 * baseline; it changes only when a read finishes, never from polling, so a
 * save in progress keeps its editor.
 */
function useBridge() {
  const [live, setLive] = useState<WifiBridgeView | null>(null);
  const [read, setRead] = useState<{ view: WifiBridgeView; gen: number } | null>(null);
  const [loading, setLoading] = useState(false);
  const sysid = useApp((s) => s.t?.sysid ?? 0);
  const active = useRef(sysid);
  active.current = sysid;
  const gen = useRef(0);
  const doRead = async () => {
    const asked = active.current;
    setLoading(true);
    const v = await run(core.wifiBridgeRead());
    setLoading(false);
    // A read that finishes after the active vehicle changed is dropped.
    if (v && v.sysid === asked && active.current === asked) setRead({ view: v, gen: ++gen.current });
  };
  useEffect(() => {
    let alive = true;
    let wasRestarting = false;
    setLive(null);
    setRead(null);
    const tick = async () => {
      const v = await core.wifiBridge().catch(() => null);
      if (!alive || !v || v.sysid !== active.current) return;
      setLive(v);
      // Back from a restart: read what it came back with.
      if (wasRestarting && !v.restarting && v.kind) void doRead();
      wasRestarting = v.restarting;
    };
    void tick();
    void doRead();
    const id = setInterval(tick, 1000);
    return () => {
      alive = false;
      clearInterval(id);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sysid]);
  // The card shows the read settings while the live view has none yet (same vehicle and module only).
  const view =
    live && !live.settings && read && read.view.sysid === live.sysid && read.view.kind === live.kind && !live.restarting
      ? { ...live, settings: read.view.settings }
      : (live ?? read?.view ?? null);
  return { view, read, loading, doRead };
}

export function WifiPage() {
  const { t } = useTranslation();
  const { view, read, loading, doRead } = useBridge();
  const base = read && view && read.view.sysid === view.sysid && read.view.kind === view.kind && !view.restarting ? read : null;
  const kind = view?.kind ?? null;
  return (
    <div>
      <SectionTitle>{t("setup.pages.wifi")}</SectionTitle>
      <ModuleCard view={view} />
      {kind === "drone_bridge" ? (
        <DroneBridgePanel view={view!} />
      ) : !base?.view.settings ? (
        <p className="px-3 py-2 text-[11.5px] text-dim">{loading ? t("wifi.reading") : view?.restarting ? t("wifi.restartingWait") : t("wifi.notRead")}</p>
      ) : (
        <Editor key={`${base.view.sysid}:${base.gen}`} view={base.view} onDone={doRead} />
      )}
    </div>
  );
}

// ------------------------------------------------------------------ module card

function ModuleCard({ view }: { view: WifiBridgeView | null }) {
  const { t } = useTranslation();
  const heard = !!view?.kind && (view.heard_ms ?? 1e9) < 5000;
  const s = view?.settings;
  return (
    <div className="mx-3 mb-2 rounded-lg border border-line bg-panel flex items-stretch overflow-hidden">
      <div className="w-[168px] shrink-0 grid place-items-center bg-bg/60 border-e border-line py-3">
        <ModuleArt kind={view?.kind ?? "mav_esp"} live={heard && !view?.restarting} />
      </div>
      <div className="flex-1 min-w-0 px-3 py-2.5 flex flex-col gap-2">
        <div className="flex items-center gap-2">
          <span className="text-[13px] font-semibold text-fg">{t(view?.kind === "drone_bridge" ? "wifi.kind.drone_bridge" : "wifi.kind.mav_esp")}</span>
          {view?.version && <span className="num text-[10.5px] text-dim">v{view.version}</span>}
          <span className="ms-auto">
            <StateChip view={view} heard={heard} />
          </span>
        </div>
        <p className="text-[11.5px] text-muted leading-relaxed">{t(view?.kind === "drone_bridge" ? "wifi.leadDroneBridge" : "wifi.lead")}</p>
        {view?.kind === "mav_esp" && (
          <div className="flex flex-wrap gap-x-5 gap-y-1.5">
            <Stat label={t("wifi.network")}>
              <span className="text-[13px]">{s ? (s.mode === "client" ? s.sta_ssid : s.ap_ssid) : "–"}</span>
            </Stat>
            <Stat label={t("wifi.address")}>
              <span className="text-[13px]">{view.ip ?? "–"}</span>
            </Stat>
            <Stat label={t("wifi.ports")}>
              <span className="text-[13px]">{view.gcs_port && view.local_port ? `${view.gcs_port} / ${view.local_port}` : "–"}</span>
            </Stat>
            <Stat label={t("wifi.lost")} tone={lossTone(view)}>
              <span className="text-[13px]">{view.lost_vehicle_pct === null ? "–" : isolate(`${view.lost_vehicle_pct}% · ${view.lost_gcs_pct}%`)}</span>
            </Stat>
          </div>
        )}
      </div>
    </div>
  );
}

const lossTone = (v: WifiBridgeView) => {
  if (v.lost_vehicle_pct === null || v.lost_gcs_pct === null) return undefined;
  const worst = Math.max(v.lost_vehicle_pct, v.lost_gcs_pct);
  return worst >= 10 ? "bad" : worst >= 2 ? "warn" : "ok";
};

function StateChip({ view, heard }: { view: WifiBridgeView | null; heard: boolean }) {
  const { t } = useTranslation();
  const [cls, key] = view?.restarting
    ? ["border-warn/50 bg-warn/10 text-warn", "wifi.state.restarting"]
    : heard
      ? ["border-ok/40 bg-ok/10 text-ok", view?.settings?.mode === "client" || view?.dronebridge?.mode === 2 ? "wifi.state.client" : "wifi.state.ap"]
      : ["border-line bg-raised text-dim", "wifi.state.quiet"];
  return (
    <span className={`inline-flex items-center gap-1.5 h-[20px] px-2 rounded-full border text-[10.5px] font-medium ${cls}`}>
      <i className={`w-1.5 h-1.5 rounded-full bg-current ${view?.restarting ? "animate-pulse" : ""}`} />
      {t(key)}
    </span>
  );
}

/**
 * The module as a picture: a small ESP board with its PCB antenna, the chip,
 * the flash and the pin header; the waves light up while it is heard.
 */
export function ModuleArt({ kind, live }: { kind: BridgeKind; live: boolean }) {
  const wave = live ? "var(--color-primary)" : "var(--color-line)";
  const chip = kind === "drone_bridge" ? "ESP32" : "ESP8266";
  return (
    <svg width="132" height="118" viewBox="0 0 132 118" aria-hidden>
      {/* WiFi waves over the antenna */}
      <g fill="none" stroke={wave} strokeWidth="2.2" strokeLinecap="round">
        <path d="M54 20 a14 14 0 0 1 24 0" opacity={live ? 1 : 0.8} />
        <path d="M47 13 a24 24 0 0 1 38 0" opacity={live ? 0.7 : 0.6} />
        <path d="M40 6 a34 34 0 0 1 52 0" opacity={live ? 0.4 : 0.4} />
      </g>
      {/* board */}
      <rect x="22" y="28" width="88" height="70" rx="5" fill="#1d232b" stroke="#3a4552" />
      {/* meander antenna trace */}
      <path
        d="M30 36 h10 v8 h6 v-8 h6 v8 h6 v-8 h6 v8 h6 v-8 h6 v8 h6 v-8 h12"
        fill="none"
        stroke="var(--color-primary)"
        strokeWidth="1.6"
        strokeLinejoin="round"
        opacity="0.9"
      />
      <line x1="26" y1="50" x2="106" y2="50" stroke="#3a4552" strokeDasharray="2 2" />
      {/* chip */}
      <rect x="34" y="56" width="30" height="26" rx="2" fill="#0e1216" stroke="#4b5866" />
      {[0, 1, 2, 3, 4].map((i) => (
        <g key={i} fill="#8b97a5">
          <rect x={37 + i * 5.2} y="53.5" width="2" height="2.5" />
          <rect x={37 + i * 5.2} y="82" width="2" height="2.5" />
        </g>
      ))}
      <text x="49" y="71" textAnchor="middle" fontSize="6.2" fontFamily="ui-monospace, monospace" fill="#c6ced8">
        {chip}
      </text>
      {/* flash */}
      <rect x="72" y="58" width="18" height="12" rx="1.5" fill="#0e1216" stroke="#4b5866" />
      {/* LED */}
      <circle cx="98" cy="62" r="2.6" fill={live ? "#4ea3ff" : "#33404d"} />
      {live && <circle cx="98" cy="62" r="5" fill="#4ea3ff" opacity="0.25" />}
      {/* crystal */}
      <rect x="72" y="74" width="12" height="6" rx="3" fill="#a9b3bf" opacity="0.7" />
      {/* pin header 2x4 */}
      {[0, 1, 2, 3].map((i) => (
        <g key={i}>
          <rect x={44 + i * 12} y="86" width="8" height="8" rx="1" fill="#0b0e11" stroke="#4b5866" />
          <rect x={46.5 + i * 12} y="88.5" width="3" height="3" fill="#d6b24a" />
          <rect x={46.5 + i * 12} y="98" width="3" height="16" fill="#d6b24a" opacity="0.85" />
        </g>
      ))}
    </svg>
  );
}

// ------------------------------------------------------------------ editor

function Editor({ view, onDone }: { view: WifiBridgeView; onDone: () => void }) {
  const { t } = useTranslation();
  const old = view.settings!;
  const [s, setS] = useState<WifiSettings>(old);
  const [review, setReview] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [busy, setBusy] = useState(false);
  const armed = useVehicle((v) => v.armed, false);
  const errors = useMemo(() => fieldErrors(s), [s]);
  const changes = useMemo(() => changedFields(old, s), [old, s]);
  const bad = Object.keys(errors).length > 0;
  const set = <K extends Field>(k: K, v: WifiSettings[K]) => {
    setS((o) => ({ ...o, [k]: v }));
    setReview(false);
  };
  const [fixed, setFixed] = useState(old.sta_ip !== "");

  const save = async () => {
    setBusy(true);
    const r = await run(core.wifiBridgeWrite(s), "wifi.saved");
    setBusy(false);
    if (r) {
      setReview(false);
      onDone();
    }
  };
  const reset = async () => {
    setBusy(true);
    const r = await run(core.wifiBridgeReset().then(() => true), "wifi.resetDone");
    setBusy(false);
    if (r) {
      setResetting(false);
      onDone();
    }
  };

  return (
    <div>
      {armed && <Notice tone="warn">{t("wifi.armed")}</Notice>}

      <SectionTitle>{t("wifi.modeTitle")}</SectionTitle>
      <div className="mx-3 mb-1 grid grid-cols-2 gap-2">
        {(["ap", "client"] as const).map((m) => (
          <button
            key={m}
            data-testid={`wifi-mode-${m}`}
            onClick={() => set("mode", m)}
            className={`text-start flex flex-col justify-start rounded-lg border px-3 py-2 transition-colors ${
              s.mode === m ? "border-primary bg-primary/10" : "border-line bg-panel hover:border-muted"
            }`}
          >
            <div className="flex items-center gap-2 text-[12.5px] font-semibold text-fg">
              <ModeIcon mode={m} on={s.mode === m} />
              {t(`wifi.mode.${m}`)}
            </div>
            <div className="text-[10.5px] text-dim mt-0.5 leading-snug">{t(`wifi.modeHelp.${m}`)}</div>
          </button>
        ))}
      </div>

      <SectionTitle>{t("wifi.apTitle")}</SectionTitle>
      {s.mode === "client" && <Lead>{t("wifi.apFallback")}</Lead>}
      <TextRow label={t("wifi.ssid")} value={s.ap_ssid} onChange={(v) => set("ap_ssid", v)} error={errors.ap_ssid} />
      <TextRow label={t("wifi.password")} value={s.ap_password} onChange={(v) => set("ap_password", v)} error={errors.ap_password} secret help={s.ap_password === "" ? t("wifi.openNetwork") : undefined} />
      <Row label={t("wifi.channel")} help={t("wifi.channelHelp")}>
        <select className="input pe-6 w-[150px]" value={s.channel} onChange={(e) => set("channel", Number(e.target.value))}>
          {withCurrent(CHANNELS, old.channel).map((c) => (
            <option key={c} value={c}>
              {t("wifi.channelN", { n: c, mhz: 2407 + c * 5 })}
            </option>
          ))}
        </select>
      </Row>

      {s.mode === "client" && (
        <>
          <SectionTitle>{t("wifi.staTitle")}</SectionTitle>
          <Lead>{t("wifi.staLead")}</Lead>
          <TextRow label={t("wifi.ssid")} value={s.sta_ssid} onChange={(v) => set("sta_ssid", v)} error={errors.sta_ssid} />
          <TextRow label={t("wifi.password")} value={s.sta_password} onChange={(v) => set("sta_password", v)} error={errors.sta_password} secret />
          <Row label={t("wifi.address")} help={fixed ? t("wifi.fixedHelp") : t("wifi.dhcpHelp")}>
            <div className="seg">
              <button data-on={!fixed} onClick={() => {
                setFixed(false);
                setS((o) => ({ ...o, sta_ip: "", sta_gateway: "", sta_subnet: "" }));
              }}>
                {t("wifi.dhcp")}
              </button>
              <button data-on={fixed} onClick={() => setFixed(true)}>
                {t("wifi.fixed")}
              </button>
            </div>
          </Row>
          {fixed && (
            <>
              <TextRow label={t("wifi.ip")} value={s.sta_ip} onChange={(v) => set("sta_ip", v)} error={errors.sta_ip} placeholder="192.168.1.50" mono />
              <TextRow label={t("wifi.gateway")} value={s.sta_gateway} onChange={(v) => set("sta_gateway", v)} error={errors.sta_gateway} placeholder="192.168.1.1" mono />
              <TextRow label={t("wifi.subnet")} value={s.sta_subnet} onChange={(v) => set("sta_subnet", v)} error={errors.sta_subnet} placeholder="255.255.255.0" mono />
            </>
          )}
        </>
      )}

      <SectionTitle>{t("wifi.serialTitle")}</SectionTitle>
      <Row label={t("wifi.baud")} help={t("wifi.baudHelp")}>
        <select className="input pe-6 w-[150px] num" value={s.baud} onChange={(e) => set("baud", Number(e.target.value))}>
          {withCurrent(BAUDS, old.baud).map((b) => (
            <option key={b} value={b}>
              {b.toLocaleString(locale())}
            </option>
          ))}
        </select>
      </Row>

      {/* Change bar / review */}
      <div className="sticky bottom-0 mt-3 mx-3 rounded-lg border border-line bg-panel/95 backdrop-blur px-3 py-2">
        {review ? (
          <Review old={old} next={s} />
        ) : resetting ? (
          <Notice tone="warn">{t("wifi.resetConfirm")}</Notice>
        ) : null}
        <div className="flex items-center gap-2">
          {!review && !resetting && (
            <button className="btn btn-ghost h-7 text-[11.5px]" disabled={busy || armed} onClick={() => setResetting(true)}>
              {t("wifi.reset")}
            </button>
          )}
          <span className="ms-auto text-[11px] text-dim">
            {bad ? t("wifi.fixFields") : changes.length === 0 ? t("wifi.noChanges") : t("wifi.changes", { count: changes.length })}
          </span>
          {review || resetting ? (
            <>
              <button className="btn h-7" disabled={busy} onClick={() => (setReview(false), setResetting(false))}>
                {t("wifi.back")}
              </button>
              <button data-testid="wifi-confirm" className="btn btn-primary h-7" disabled={busy || armed} onClick={() => void (review ? save() : reset())}>
                {busy ? t("wifi.working") : review ? t("wifi.saveRestart") : t("wifi.resetRestart")}
              </button>
            </>
          ) : (
            <>
              {changes.length > 0 && (
                <button className="btn h-7" disabled={busy} onClick={() => setS(old)}>
                  {t("wifi.undo")}
                </button>
              )}
              <button data-testid="wifi-review" className="btn btn-primary h-7" disabled={busy || armed || bad || changes.length === 0} onClick={() => setReview(true)}>
                {t("wifi.review")}
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

function Review({ old, next }: { old: WifiSettings; next: WifiSettings }) {
  const { t } = useTranslation();
  const show = (f: Field, s: WifiSettings): string => {
    const v = s[f];
    if (f === "mode") return t(`wifi.mode.${v}`);
    if (f === "ap_password" || f === "sta_password") return v === "" ? t("wifi.none") : maskPassword(v as string);
    if (f === "channel") return String(v);
    if (f === "baud") return (v as number).toLocaleString(locale());
    return v === "" ? t("wifi.auto") : String(v);
  };
  const after = afterRestart(old, next);
  return (
    <div className="mb-2">
      <div className="text-[10.5px] font-semibold uppercase tracking-wider text-dim mb-1">{t("wifi.reviewTitle")}</div>
      <table className="w-full text-[11.5px] mb-2">
        <tbody>
          {changedFields(old, next).map((f) => (
            <tr key={f} className="border-b border-line/50">
              <td className="py-1 pe-2 text-muted">{t(`wifi.field.${f}`)}</td>
              <td className="py-1 pe-2 text-dim line-through num">{show(f, old)}</td>
              <td className="py-1 text-fg num">{arrow()} {show(f, next)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <ul className="text-[11.5px] leading-relaxed text-fg list-disc ps-4 space-y-0.5 rounded border border-warn/40 bg-warn/10 px-3 py-2">
        <li>{t("wifi.warnRestart")}</li>
        {after.includes("network") && <li>{t(next.mode === "client" ? "wifi.warnJoin" : "wifi.warnNetwork", { ssid: next.mode === "client" ? next.sta_ssid : next.ap_ssid })}</li>}
        {next.mode === "client" && old.mode !== "client" && <li>{t("wifi.warnFallback")}</li>}
        {after.includes("baud") && <li>{t("wifi.warnBaud", { baud: next.baud.toLocaleString(locale()) })}</li>}
      </ul>
    </div>
  );
}

function ModeIcon({ mode, on }: { mode: "ap" | "client"; on: boolean }) {
  const c = on ? "var(--color-primary)" : "currentColor";
  return mode === "ap" ? (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke={c} strokeWidth="1.5" strokeLinecap="round" aria-hidden>
      <circle cx="8" cy="10" r="1.4" fill={c} stroke="none" />
      <path d="M5 7.5a4 4 0 0 1 6 0M3 5.2a7 7 0 0 1 10 0" />
      <path d="M8 11.5V15" />
    </svg>
  ) : (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke={c} strokeWidth="1.5" strokeLinecap="round" aria-hidden>
      <path d="M2.5 6.5a8 8 0 0 1 11 0M4.5 9a5 5 0 0 1 7 0M6.5 11.3a2 2 0 0 1 3 0" />
      <circle cx="8" cy="13.5" r="1" fill={c} stroke="none" />
    </svg>
  );
}

function TextRow({
  label,
  value,
  onChange,
  error,
  secret,
  help,
  placeholder,
  mono,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  error?: string;
  secret?: boolean;
  help?: string;
  placeholder?: string;
  mono?: boolean;
}) {
  const { t } = useTranslation();
  const [shown, setShown] = useState(false);
  return (
    <Row label={label} help={error ? undefined : help}>
      <div className="flex flex-col items-end">
        <div className="flex items-center gap-1">
          <input
            className={`input h-6 w-[190px] ${mono ? "num" : ""} ${error ? "border-bad" : ""}`}
            type={secret && !shown ? "password" : "text"}
            value={value}
            maxLength={MAX_TEXT}
            placeholder={placeholder}
            spellCheck={false}
            autoComplete="off"
            onChange={(e) => onChange(e.target.value)}
          />
          {secret && (
            <button className="btn btn-ghost h-6 w-6 p-0" title={t(shown ? "wifi.hide" : "wifi.show")} onClick={() => setShown(!shown)}>
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden>
                <path d="M1.5 8s2.4-4.5 6.5-4.5S14.5 8 14.5 8 12.1 12.5 8 12.5 1.5 8 1.5 8z" />
                <circle cx="8" cy="8" r="2" />
                {shown && <path d="M2.5 13.5l11-11" />}
              </svg>
            </button>
          )}
        </div>
        {error && <span className="text-[10.5px] text-bad mt-0.5">{t(`wifi.error.${error}`, { max: MAX_TEXT, min: 8 })}</span>}
      </div>
    </Row>
  );
}

// ------------------------------------------------------------------ DroneBridge

function DroneBridgePanel({ view }: { view: WifiBridgeView }) {
  const { t } = useTranslation();
  const d = view.dronebridge;
  return (
    <div>
      <StatStrip>
        <Stat label={t("wifi.dbMode")}>{d?.mode ? t(`wifi.dbModes.${d.mode}`, { defaultValue: String(d.mode) }) : "–"}</Stat>
        <Stat label={t("wifi.channel")}>{d?.channel ?? "–"}</Stat>
        <Stat label={t("wifi.baud")}>{d?.baud ? d.baud.toLocaleString(locale()) : "–"}</Stat>
      </StatStrip>
      <Notice>{t("wifi.dbWeb", { url: DRONEBRIDGE_URL })}</Notice>
      <div className="px-3">
        <button className="btn h-7" onClick={() => void openExternal(DRONEBRIDGE_URL)}>
          {t("wifi.dbOpen")}
        </button>
      </div>
    </div>
  );
}
