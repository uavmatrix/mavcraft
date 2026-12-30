// A driver plugin's port and state, on its page (Plugins view): the port the
// pilot gives it (a serial port and speed, or a UDP/TCP address), Start and
// Stop, how it runs (values per second, retries, the last error) and its
// values as they come. The driver runs in the core (src-tauri/plugin_drivers.rs);
// it gets this one port and nothing else.
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { Cable, Play, RefreshCw, Square } from "lucide-react";
import { core, inTauri, type SerialPortInfo } from "../lib/core";
import { isMobile } from "../lib/platform";
import { errorText } from "../lib/actions";
import { useApp } from "../lib/store";
import { driverValueName, type Manifest } from "../lib/plugins";
import { addressHint, assignPort, baudOf, BAUDS, emptyStatus, startDriver, stopDriver, useDrivers, type DriverStatus } from "../lib/pluginDrivers";
import { fmtValue } from "../lib/fields";

/** The state line: running with its rate, retrying, failed, held and why. */
function stateText(t: TFunction, st: DriverStatus): string {
  switch (st.state) {
    case "running":
      return t("plugins.driver.state.running", { rate: st.rate.toFixed(1) });
    case "retrying":
      return t("plugins.driver.state.retrying", { s: Math.ceil((st.retryMs ?? 0) / 1000), n: st.attempts });
    case "held":
      return t(`plugins.driver.held.${st.held ?? "off"}`);
    default:
      return t(`plugins.driver.state.${st.state}`);
  }
}

/** One state per driver: a port typed for one never shows on the page of the next. */
export function PluginDriver(p: { m: Manifest; installed: boolean }) {
  return <Driver key={p.m.id} {...p} />;
}

function Driver({ m, installed }: { m: Manifest; installed: boolean }) {
  const { t } = useTranslation();
  const def = m.driver;
  const st = useDrivers((s) => s.status[m.id]) ?? emptyStatus(m.id);
  const [ports, setPorts] = useState<SerialPortInfo[] | null>(null);
  const [address, setAddress] = useState(st.assignment.address);
  const [busy, setBusy] = useState(false);
  const toast = useApp.getState().toast;
  // Follow a change made elsewhere (another window, a start of the app).
  useEffect(() => setAddress(st.assignment.address), [st.assignment.address]);
  const serial = def?.port === "serial";
  const loadPorts = () => void core.serialPorts().then(setPorts, () => setPorts([]));
  useEffect(() => {
    if (serial && inTauri && !isMobile) loadPorts();
  }, [serial]);
  if (!def) return null;
  if (isMobile) return <p className="text-[11.5px] text-muted">{t("plugins.driver.desktopOnly")}</p>;

  const act = async (f: () => Promise<void>) => {
    setBusy(true);
    try {
      await f();
    } catch (e) {
      toast("error", t("plugins.failed", { error: errorText(e) }));
    } finally {
      setBusy(false);
    }
  };
  const baud = baudOf(m, st);
  const assign = (a: string, b: number | null) => act(() => assignPort(m.id, a, b));
  const running = st.state === "running" || st.state === "starting";
  const wants = st.assignment.on && st.state !== "failed";
  const tone = st.state === "running" ? "text-ok" : st.state === "failed" || st.state === "retrying" ? "text-bad" : st.state === "held" ? "text-warn" : "text-muted";
  const known = ports?.some((p) => p.name === address);

  return (
    <div className="flex flex-col gap-1.5" data-testid="plugin-driver">
      <div className="text-[10px] font-semibold uppercase tracking-wider text-dim">{t("plugins.driver.title")}</div>
      <div className="text-[11px] text-muted leading-snug">{t(`plugins.driver.portKind.${def.port}`)}</div>
      <div className="flex items-center gap-1.5 flex-wrap">
        <Cable size={13} className="text-primary shrink-0" />
        {serial ? (
          <>
            <select
              className="input h-6 text-xs min-w-0 flex-1"
              value={address}
              disabled={!installed || busy}
              onChange={(e) => {
                setAddress(e.target.value);
                void assign(e.target.value, st.assignment.baud ?? null);
              }}
              data-testid="driver-port"
            >
              <option value="">{t("plugins.driver.pickPort")}</option>
              {address && !known && <option value={address}>{address}</option>}
              {(ports ?? []).map((p) => (
                <option key={p.name} value={p.name}>
                  {p.description ? `${p.name} · ${p.description}` : p.name}
                </option>
              ))}
            </select>
            <button className="btn btn-ghost h-6 px-1.5" onClick={loadPorts} title={t("plugins.driver.refreshPorts")} aria-label={t("plugins.driver.refreshPorts")}>
              <RefreshCw size={12} />
            </button>
            <select className="input h-6 text-xs w-[92px]" value={baud} disabled={!installed || busy || !address} onChange={(e) => void assign(address, Number(e.target.value))} title={t("plugins.driver.baud")} data-testid="driver-baud">
              {[...new Set([...BAUDS, baud])]
                .sort((a, b) => a - b)
                .map((b) => (
                  <option key={b} value={b}>
                    {b}
                  </option>
                ))}
            </select>
          </>
        ) : (
          <input
            className="input h-6 text-xs min-w-0 flex-1 num"
            value={address}
            placeholder={addressHint(def.port)}
            disabled={!installed || busy}
            onChange={(e) => setAddress(e.target.value)}
            onBlur={() => address.trim() !== st.assignment.address && void assign(address, null)}
            onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
            data-testid="driver-address"
          />
        )}
      </div>
      <div className="flex items-center gap-2">
        {wants || running ? (
          <button className="btn h-7 px-3 text-xs inline-flex items-center gap-1 disabled:opacity-40" disabled={busy} onClick={() => void act(() => stopDriver(m.id))} data-testid="driver-stop">
            <Square size={11} /> {t("plugins.driver.stop")}
          </button>
        ) : (
          <button className="btn btn-primary h-7 px-3 text-xs inline-flex items-center gap-1 disabled:opacity-40" disabled={busy || !installed || !st.assignment.address} title={st.assignment.address ? undefined : t("plugins.driver.held.noPort")} onClick={() => void act(() => startDriver(m.id))} data-testid="driver-start">
            <Play size={11} /> {t("plugins.driver.start")}
          </button>
        )}
        <span className={`text-[11px] leading-snug ${tone}`} data-testid="driver-state">
          {stateText(t, st)}
        </span>
      </div>
      {st.error && (st.state === "failed" || st.state === "retrying" || st.state === "held") && (
        <div className="text-[11px] text-bad leading-snug break-words" data-testid="driver-error">
          {t("plugins.driver.lastError", { error: st.error })}
        </div>
      )}
      {st.state === "failed" && <div className="text-[10.5px] text-muted leading-snug">{t("plugins.driver.failedHelp")}</div>}
      <div className="grid grid-cols-[1fr_auto] gap-x-3 gap-y-0.5 text-[11.5px]">
        {def.values.map((v) => {
          const x = st.values[v.id];
          const shown = x === undefined || x === null ? "—" : typeof x === "number" ? fmtValue(x, -1) : x;
          return (
            <div key={v.id} className="contents" data-driver-value={v.id}>
              <span className="text-muted truncate">{driverValueName(m, v)}</span>
              <span className="num text-end">
                {shown}
                {v.unit && typeof x === "number" ? ` ${v.unit}` : ""}
              </span>
            </div>
          );
        })}
      </div>
      {st.logs.length > 0 && (
        <details className="text-[10.5px] text-dim">
          <summary className="cursor-pointer">{t("plugins.driver.log")}</summary>
          <pre className="font-mono whitespace-pre-wrap break-words mt-1 max-h-32 overflow-auto">{st.logs.slice(-10).join("\n")}</pre>
        </details>
      )}
      <div className="text-[10.5px] text-dim leading-snug">{t("plugins.driver.sandbox")}</div>
    </div>
  );
}
