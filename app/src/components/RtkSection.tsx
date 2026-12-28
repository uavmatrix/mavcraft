// RTK corrections (Setup > Optional hardware > RTK corrections): an NTRIP
// caster or a base station on a serial port, sent to every vehicle. Set up
// once, then a status card with each vehicle's fix and what the corrections
// carry. While they run, a chip in the top bar shows the fix and the rate.
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { KeyRound, List, Play, Square } from "lucide-react";
import { core, type Mountpoint, type RtkStatus, type SerialPortInfo } from "../lib/core";
import { errorText, run } from "../lib/actions";
import { useApp } from "../lib/store";
import { useFleet, vehicleName } from "../lib/fleet";
import { distanceM } from "../lib/geo";
import { fixedCount, isStale, rateText, refreshRtk, rtcmKind, rtkStateText, sortMountpoints, sourceFrom, useRtk, useRtkPrefs, vehicleFix, watchRtk, type FixKind } from "../lib/rtk";
import { Row, SectionTitle } from "./ParamControls";
import { isolate } from "../lib/bidi";
import { leftNumber } from "../lib/typedNumber";
import { isMobile } from "../lib/platform";

const FIX_CLASS: Record<FixKind | "lost", string> = {
  fixed: "bg-ok/15 text-ok border-ok/40",
  float: "bg-warn/15 text-warn border-warn/40",
  dgps: "bg-raised text-muted border-line",
  fix: "bg-raised text-muted border-line",
  none: "bg-bad/10 text-bad border-bad/40",
  lost: "bg-bad/10 text-bad border-bad/40",
};

/** Keeps the status fresh while something shows it. */
export function useRtkStatus(): RtkStatus | null {
  useEffect(() => watchRtk(), []);
  return useRtk((s) => s.status);
}

/** One line for the folded section: off, or state · rate · vehicles in RTK fixed. */
export function useRtkSummary(): string {
  const { t } = useTranslation();
  const s = useRtkStatus();
  const vehicles = useFleet((f) => f.vehicles);
  if (!s || s.state === "off") return t("rtk.summaryOff");
  if (s.state !== "streaming") return rtkStateText(t, s);
  return t("rtk.summaryOn", { rate: rateText(s.rateBps), ...fixedCount(vehicles) });
}



function stateDot(s: RtkStatus): string {
  if (s.state === "streaming") return isStale(s) ? "bg-warn" : "bg-ok";
  if (s.state === "error") return "bg-bad";
  return "bg-warn animate-pulse";
}

export function RtkSection() {
  const s = useRtkStatus();
  const running = !!s && s.state !== "off";
  return running ? <RtkRunning s={s} /> : <RtkSetup />;
}

// ---------------------------------------------------------------- setup

function RtkSetup() {
  const { t } = useTranslation();
  const p = useRtkPrefs();
  // Phones and tablets have no serial port for a base station: a caster only.
  const kind = isMobile ? "ntrip" : p.kind;
  const source = sourceFrom({ ...p, kind });
  const [busy, setBusy] = useState(false);
  return (
    <>
      {!isMobile && (
        <Row label={t("rtk.source")}>
          <div className="seg">
            <button data-on={kind === "ntrip"} onClick={() => p.set({ kind: "ntrip" })}>
              {t("rtk.ntrip")}
            </button>
            <button data-on={kind === "serial"} onClick={() => p.set({ kind: "serial" })}>
              {t("rtk.serialBase")}
            </button>
          </div>
        </Row>
      )}
      {kind === "ntrip" ? <NtripForm /> : <SerialForm />}
      <div className="px-3 py-2">
        <button
          className="btn btn-primary w-full h-8 gap-1.5"
          disabled={!source || busy}
          onClick={async () => {
            setBusy(true);
            await run(core.rtkStart(source));
            await refreshRtk();
            setBusy(false);
          }}
        >
          <Play size={13} />
          {t("rtk.start")}
        </button>
        {!source && kind === "serial" && p.serialPort && p.baseMode === "fixed" && (
          <p className="pt-1.5 text-[10.5px] text-warn">{t("rtk.fixedNeedsPos")}</p>
        )}
        <p className="pt-1.5 text-[10.5px] text-dim">{t("rtk.help")}</p>
      </div>
    </>
  );
}

function NtripForm() {
  const { t } = useTranslation();
  const p = useRtkPrefs();
  const toast = useApp((s) => s.toast);
  const [password, setPassword] = useState("");
  // Where the saved password is kept, null when there is none.
  const [stored, setStored] = useState<"keychain" | "session" | null>(null);
  const hasPassword = stored !== null;
  const [table, setTable] = useState<Mountpoint[] | null>(null);
  const [tableBusy, setTableBusy] = useState(false);
  const [tableError, setTableError] = useState<string | null>(null);
  const vehicles = useFleet((f) => f.vehicles);
  const here = useMemo<[number, number] | null>(() => {
    const v = vehicles.find((x) => x.has_position);
    return v ? [v.lat, v.lon] : null;
  }, [vehicles]);
  const user = p.username.trim();
  useEffect(() => {
    if (!p.host.trim() || !user) return setStored(null);
    let live = true;
    core
      .rtkHasPassword(p.host, p.port, user)
      .then((h) => live && setStored(h))
      .catch(() => live && setStored(null));
    return () => {
      live = false;
    };
  }, [p.host, p.port, user]);
  const savePassword = async () => {
    if (!password || !p.host.trim() || !user) return;
    try {
      const where = await core.rtkSetPassword(p.host, p.port, user, password);
      setPassword("");
      setStored(where);
      if (where === "session") toast("info", t("rtk.passwordSession"));
    } catch (e) {
      toast("error", errorText(e));
    }
  };
  const list = async () => {
    setTableBusy(true);
    setTableError(null);
    await savePassword();
    try {
      setTable(await core.rtkSourcetable(p.host, p.port, user, p.version));
    } catch (e) {
      const code = (e as { code?: string })?.code ?? "";
      setTable(null);
      setTableError(code.startsWith("rtk_") ? t(`rtk.table.${code.slice(4)}`) : errorText(e));
    }
    setTableBusy(false);
  };
  const sorted = table ? sortMountpoints(table, here) : [];
  return (
    <>
      <Row label={t("rtk.caster")}>
        <input className="input w-36 num" placeholder="rtk2go.com" value={p.host} onChange={(e) => p.set({ host: e.target.value })} />
        <input
          className="input w-16 num text-end"
          value={p.port}
          onChange={(e) => p.set({ port: Number(e.target.value.replace(/\D/g, "")) || 0 })}
          title={t("link.port")}
        />
      </Row>
      <Row label={t("rtk.username")}>
        <input className="input w-[13.5rem]" autoComplete="off" value={p.username} onChange={(e) => p.set({ username: e.target.value })} />
      </Row>
      <Row label={t("rtk.password")} help={stored === "keychain" ? t("rtk.passwordStored") : stored === "session" ? t("rtk.passwordSession") : undefined}>
        <input
          className="input w-[11.5rem]"
          type="password"
          autoComplete="off"
          disabled={!user}
          placeholder={hasPassword ? "••••••••" : ""}
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          onBlur={() => void savePassword()}
          onKeyDown={(e) => e.key === "Enter" && void savePassword()}
        />
        <button
          className="btn btn-ghost h-7 w-7 p-0"
          title={t("rtk.forgetPassword")}
          disabled={!hasPassword}
          onClick={async () => {
            await run(core.rtkSetPassword(p.host, p.port, user, ""));
            setStored(null);
          }}
        >
          <KeyRound size={12} />
        </button>
      </Row>
      <Row label={t("rtk.mountpoint")}>
        <input className="input w-[11.5rem] num" value={p.mountpoint} onChange={(e) => p.set({ mountpoint: e.target.value })} />
        <button className="btn h-7 w-7 p-0" title={t("rtk.listMountpoints")} disabled={!p.host.trim() || tableBusy} onClick={() => void list()}>
          <List size={12} className={tableBusy ? "animate-pulse" : ""} />
        </button>
      </Row>
      {tableError && <p className="px-3 py-1 text-[10.5px] text-bad">{tableError}</p>}
      {table && (
        <div className="mx-3 my-1 max-h-56 overflow-auto rounded-md border border-line">
          {sorted.length === 0 && <p className="px-2 py-1.5 text-xs text-dim">{t("rtk.noMountpoints")}</p>}
          {sorted.map((m) => (
            <button
              key={m.name}
              className={`w-full text-start px-2 py-1 border-b border-line/60 last:border-b-0 hover:bg-raised ${m.name === p.mountpoint ? "bg-primary/10" : ""}`}
              onClick={() => {
                p.set({ mountpoint: m.name, sendPosition: m.nmea || m.networkSolution || p.sendPosition });
                setTable(null);
              }}
            >
              <span className="flex items-center gap-1.5">
                <b className="text-xs num truncate">{m.name}</b>
                {m.networkSolution && <span className="text-[9.5px] px-1 rounded-sm border border-line text-muted">{t("rtk.vrs")}</span>}
                {m.fee && <span className="text-[9.5px] px-1 rounded-sm border border-warn/40 text-warn">{t("rtk.fee")}</span>}
                <span className="ms-auto text-[10.5px] text-dim num">{m.distM !== null ? isolate(`${(m.distM / 1000).toFixed(m.distM < 10_000 ? 1 : 0)} km`) : ""}</span>
              </span>
              <span className="block text-[10.5px] text-dim truncate">{[m.identifier, m.format, m.navSystem, m.country].filter(Boolean).join(" · ")}</span>
            </button>
          ))}
        </div>
      )}
      <Row label={t("rtk.version")} help={t("rtk.versionHelp")}>
        <div className="seg">
          <button data-on={p.version === "2"} onClick={() => p.set({ version: "2" })}>
            2.0
          </button>
          <button data-on={p.version === "1"} onClick={() => p.set({ version: "1" })}>
            1.0
          </button>
        </div>
      </Row>
      <Row label={t("rtk.sendPosition")} help={t("rtk.sendPositionHelp")}>
        <div className="seg">
          <button data-on={p.sendPosition} onClick={() => p.set({ sendPosition: true })}>
            {t("common.on")}
          </button>
          <button data-on={!p.sendPosition} onClick={() => p.set({ sendPosition: false })}>
            {t("common.off")}
          </button>
        </div>
      </Row>
    </>
  );
}

export function NumberInput({ value, onChange, step, className }: { value: number; onChange: (v: number) => void; step?: number; className?: string }) {
  const [draft, setDraft] = useState(String(value));
  useEffect(() => setDraft(String(value)), [value]);
  const commit = () => {
    const n = leftNumber(draft, {});
    if (n !== null) onChange(n);
    else setDraft(String(value));
  };
  return (
    <input
      className={`input num text-end ${className ?? "w-24"}`}
      inputMode="decimal"
      step={step}
      value={draft}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => e.key === "Enter" && commit()}
    />
  );
}

function SerialForm() {
  const { t } = useTranslation();
  const p = useRtkPrefs();
  const [ports, setPorts] = useState<SerialPortInfo[]>([]);
  useEffect(() => {
    void core
      .serialPorts()
      .then((list) => {
        setPorts(list);
        if (!useRtkPrefs.getState().serialPort && list[0]) useRtkPrefs.getState().set({ serialPort: list[0].name });
      })
      .catch(() => {});
  }, []);
  return (
    <>
      <Row label={t("link.serialPort")}>
        <select className="input w-44" value={p.serialPort} onChange={(e) => p.set({ serialPort: e.target.value })}>
          {ports.length === 0 && <option value="">{t("link.noPorts")}</option>}
          {p.serialPort && !ports.some((x) => x.name === p.serialPort) && <option value={p.serialPort}>{p.serialPort}</option>}
          {ports.map((x) => (
            <option key={x.name} value={x.name}>
              {x.name} {x.description && `· ${x.description}`}
            </option>
          ))}
        </select>
      </Row>
      <Row label={t("link.baud")}>
        <select className="input w-28 num" value={p.baud} onChange={(e) => p.set({ baud: Number(e.target.value) })}>
          {[9600, 19200, 38400, 57600, 115200, 230400, 460800, 921600].map((b) => (
            <option key={b} value={b}>
              {b}
            </option>
          ))}
        </select>
      </Row>
      <Row label={t("rtk.baseSetup")} help={t(`rtk.baseHelp.${p.baseMode}`)}>
        <div className="seg">
          {(["surveyIn", "fixed", "keep"] as const).map((m) => (
            <button key={m} data-on={p.baseMode === m} onClick={() => p.set({ baseMode: m })}>
              {t(`rtk.base.${m}`)}
            </button>
          ))}
        </div>
      </Row>
      {p.baseMode === "surveyIn" && (
        <>
          <Row label={t("rtk.surveyMin")}>
            <NumberInput value={p.surveyMinS} onChange={(v) => p.set({ surveyMinS: Math.max(1, Math.round(v)) })} className="w-20" />
            <span className="text-xs text-dim w-4">s</span>
          </Row>
          <Row label={t("rtk.surveyAcc")}>
            <NumberInput value={p.surveyAccM} onChange={(v) => p.set({ surveyAccM: Math.max(0.01, v) })} className="w-20" />
            <span className="text-xs text-dim w-4">m</span>
          </Row>
        </>
      )}
      {p.baseMode === "fixed" && (
        <>
          <Row label={t("rtk.lat")}>
            <NumberInput value={p.fixedLat} onChange={(v) => p.set({ fixedLat: v })} className="w-32" />
          </Row>
          <Row label={t("rtk.lon")}>
            <NumberInput value={p.fixedLon} onChange={(v) => p.set({ fixedLon: v })} className="w-32" />
          </Row>
          <Row label={t("rtk.height")} help={t("rtk.heightHelp")}>
            <NumberInput value={p.fixedHeightM} onChange={(v) => p.set({ fixedHeightM: v })} className="w-24" />
            <span className="text-xs text-dim w-4">m</span>
          </Row>
          <Row label={t("rtk.fixedAcc")}>
            <NumberInput value={p.fixedAccM} onChange={(v) => p.set({ fixedAccM: Math.max(0.001, v) })} className="w-20" />
            <span className="text-xs text-dim w-4">m</span>
          </Row>
        </>
      )}
    </>
  );
}

// ---------------------------------------------------------------- running

function RtkRunning({ s }: { s: RtkStatus }) {
  const { t } = useTranslation();
  const vehicles = useFleet((f) => f.vehicles);
  const kind = useRtkPrefs((p) => p.kind);
  const [details, setDetails] = useState(false);
  const [busy, setBusy] = useState(false);
  return (
    <div className="mx-3 my-1.5 rounded-md border border-line bg-raised/40 overflow-hidden">
      <div className="flex items-center gap-2.5 px-3 py-2 border-s-2 border-l-primary">
        <i className={`w-2 h-2 rounded-full shrink-0 ${stateDot(s)}`} />
        <div className="flex-1 min-w-0">
          <b className="block text-sm break-words">{rtkStateText(t, s)}</b>
          <span className="block text-[10.5px] text-dim truncate" title={s.detail ?? undefined}>
            {kind === "ntrip" ? t("rtk.ntrip") : t("rtk.serialBase")} · <span className="num">{s.source}</span>
          </span>
        </div>
        <button
          className="btn btn-danger h-7 gap-1"
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            await run(core.rtkStart(null));
            await refreshRtk();
            setBusy(false);
          }}
        >
          <Square size={11} />
          {t("rtk.stop")}
        </button>
      </div>
      <div className="grid grid-cols-3 border-t border-line/60 text-center">
        <Stat label={t("rtk.rate")} value={rateText(s.rateBps)} />
        <Stat label={t("rtk.age")} value={s.ageMs === null ? "–" : isolate(`${(s.ageMs / 1000).toFixed(1)} s`)} warn={isStale(s)} />
        <Stat label={t("rtk.sent")} value={s.bytes >= 1e6 ? isolate(`${(s.bytes / 1e6).toFixed(1)} MB`) : isolate(`${(s.bytes / 1e3).toFixed(0)} kB`)} />
      </div>
      {s.surveyIn && <SurveyIn s={s} />}
      {s.baseConfigured === false && <p className="px-3 py-1.5 text-[10.5px] text-bad border-t border-line/60">{t("rtk.baseRefused")}</p>}
      <div className="border-t border-line/60">
        {vehicles.length === 0 && <p className="px-3 py-1.5 text-[10.5px] text-dim">{t("rtk.noVehicles")}</p>}
        {vehicles.map((v) => {
          const k = vehicleFix(v);
          return (
            <div key={v.sysid} className="flex items-center gap-2 px-3 py-1">
              <span className="text-xs truncate flex-1">{vehicleName(v.sysid)}</span>
              {k !== "lost" && <span className="text-[10.5px] text-dim num">{t("rtk.sats", { count: v.gps_sats })}</span>}
              <span className={`text-[10px] font-semibold px-1.5 rounded-sm border ${FIX_CLASS[k]}`}>{t(`rtk.fix.${k}`)}</span>
            </div>
          );
        })}
      </div>
      <button className="w-full px-3 h-6 text-start text-[10.5px] text-muted border-t border-line/60 hover:bg-raised/60" aria-expanded={details} onClick={() => setDetails((d) => !d)}>
        {details ? t("rtk.hideDetails") : t("rtk.showDetails", { count: s.messages.length })}
      </button>
      {details && <Details s={s} />}
    </div>
  );
}

function Stat({ label, value, warn }: { label: string; value: string; warn?: boolean }) {
  return (
    <div className="py-1.5 border-s border-line/60 first:border-s-0">
      <b className={`block text-sm num ${warn ? "text-warn" : ""}`}>{value}</b>
      <span className="block text-[10px] text-dim uppercase tracking-wider">{label}</span>
    </div>
  );
}

function SurveyIn({ s }: { s: RtkStatus }) {
  const { t } = useTranslation();
  const p = useRtkPrefs();
  const sv = s.surveyIn!;
  // Half for time, half for accuracy: survey-in ends when both are met.
  const time = Math.min(1, sv.durationS / Math.max(1, p.surveyMinS));
  const acc = sv.accuracyM > 0 ? Math.min(1, p.surveyAccM / sv.accuracyM) : 0;
  const pct = sv.valid ? 100 : Math.min(99, 50 * time + 50 * acc);
  return (
    <div className="px-3 py-1.5 border-t border-line/60">
      <div className="flex items-center text-[10.5px]">
        <span className={sv.valid ? "text-ok font-semibold" : "text-muted"}>{sv.valid ? t("rtk.surveyDone") : sv.active ? t("rtk.surveying") : t("rtk.surveyIdle")}</span>
        <span className="ms-auto text-dim num">
          {Math.floor(sv.durationS / 60)}:{String(sv.durationS % 60).padStart(2, "0")} · {sv.accuracyM.toFixed(2)} m
        </span>
      </div>
      <div className="mt-1 h-1 rounded-full bg-line overflow-hidden">
        <div className={`h-full ${sv.valid ? "bg-ok" : "bg-primary"}`} style={{ width: `${pct}%` }} />
      </div>
      {sv.valid && s.station && (
        <button
          className="btn btn-ghost h-6 mt-1 text-[10.5px] px-1.5"
          title={t("rtk.useStationHelp")}
          onClick={() => p.set({ fixedLat: s.station!.lat, fixedLon: s.station!.lon, fixedHeightM: Math.round(s.station!.height * 1000) / 1000 })}
        >
          {t("rtk.useStation")}
        </button>
      )}
    </div>
  );
}

function Details({ s }: { s: RtkStatus }) {
  const { t } = useTranslation();
  const vehicles = useFleet((f) => f.vehicles);
  const v = vehicles.find((x) => x.has_position);
  const baseDist = s.station && v ? distanceM(s.station.lat, s.station.lon, v.lat, v.lon) : null;
  return (
    <div className="border-t border-line/60 pb-1">
      {s.station && (
        <>
          <SectionTitle>{t("rtk.station", { id: s.station.stationId })}</SectionTitle>
          <p className="px-3 text-[10.5px] text-muted">
            <span className="num">
              {s.station.lat.toFixed(7)}, {s.station.lon.toFixed(7)} · {s.station.height.toFixed(2)} m
            </span>
            {baseDist !== null && <span className="text-dim"> · {t("rtk.baseDistance", { km: (baseDist / 1000).toFixed(1) })}</span>}
          </p>
        </>
      )}
      {s.satellites.length > 0 && (
        <>
          <SectionTitle>{t("rtk.satellites")}</SectionTitle>
          <div className="px-3 flex flex-wrap gap-1">
            {s.satellites.map((c) => (
              <span key={c.constellation} className="text-[10.5px] px-1.5 rounded-sm border border-line">
                {t(`rtk.gnss.${c.constellation}`)} <b className="num">{c.count}</b>
              </span>
            ))}
          </div>
        </>
      )}
      <SectionTitle>{t("rtk.messages")}</SectionTitle>
      <table className="w-full text-[10.5px]">
        <tbody>
          {s.messages.map((m) => {
            const k = rtcmKind(m.msgType);
            return (
              <tr key={m.msgType} className="text-muted">
                <td className="ps-3 pe-2 w-12 text-fg num">{m.msgType}</td>
                <td className="truncate max-w-0 w-full">{k.key === "msm" ? t("rtk.msg.msm", { gnss: t(`rtk.gnss.${k.gnss}`), n: k.msm }) : t(`rtk.msg.${k.key}`)}</td>
                <td className="text-end px-2 whitespace-nowrap num">{m.rateHz >= 0.95 ? isolate(`${m.rateHz.toFixed(0)} Hz`) : m.rateHz > 0 ? isolate(`${(1 / m.rateHz).toFixed(0)} s`) : "–"}</td>
                <td className="text-end pe-3 text-dim num">{m.count}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <p className="px-3 pt-1.5 text-[10px] text-dim">
        {t("rtk.counters", { links: s.links, gga: s.ggaSent, crc: s.crcErrors, long: s.tooLong })}
      </p>
    </div>
  );
}
