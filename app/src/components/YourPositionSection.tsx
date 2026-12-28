// Your position, in the Connections drawer: where the ground station's
// position comes from (a GPS on USB, NMEA over the network, or the location
// of this computer, phone or tablet), and what follow-me does when it is lost. Changes
// apply at once.
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { core, type SerialPortInfo } from "../lib/core";
import { applySource, useDeviceError, useFollow, useFollowPrefs } from "../lib/follow";
import { Row } from "./ParamControls";
import { NumberInput } from "./RtkSection";
import { isolate } from "../lib/bidi";
import { isMobile } from "../lib/platform";

const SOURCES = ["off", "serial", "tcp", "udp", "device"] as const;
/** Phones and tablets have no serial port the app can open. */
const OFFERED = SOURCES.filter((s) => !isMobile || s !== "serial");

// A phone has a GPS of its own, so it gets other words than a computer.
const own = (key: string) => (isMobile ? `${key}Mobile` : key);
const sourceKey = (s: string) => (s === "device" ? own(s) : s);

/** One line for the folded section. */
export function useYourPositionSummary(): string {
  const { t } = useTranslation();
  const g = useFollow((s) => s.o.ground);
  if (g.state === "off") return t("follow.summaryOff");
  if (g.state === "error") return t(`follow.err.${g.code ?? "internal"}`);
  if (!g.fix) return g.state === "connecting" ? t("follow.connecting") : t("follow.noFix");
  return `${t(`follow.fix.${g.fix.quality}`)}${g.fix.sats !== null ? ` · ${t("follow.sats", { n: g.fix.sats })}` : ""}`;
}

export function YourPositionSection() {
  const { t } = useTranslation();
  const p = useFollowPrefs();
  const source = OFFERED.includes(p.source) ? p.source : "off";
  const g = useFollow((s) => s.o.ground);
  const deviceErr = useDeviceError((s) => s.error);
  const [ports, setPorts] = useState<SerialPortInfo[]>([]);
  useEffect(() => {
    if (source !== "serial") return;
    void core
      .serialPorts()
      .then((list) => {
        setPorts(list);
        if (!useFollowPrefs.getState().serialPort && list[0]) {
          useFollowPrefs.getState().set({ serialPort: list[0].name });
          void applySource();
        }
      })
      .catch(() => {});
  }, [source]);
  const set = (v: Partial<typeof p>) => {
    p.set(v);
    void applySource().catch(() => {});
  };
  return (
    <div data-your-position>
      <Row label={t("follow.sourceLabel")} help={t(`follow.sourceHelp.${sourceKey(source)}`)}>
        <select className="input w-44" value={source} onChange={(e) => set({ source: e.target.value as (typeof SOURCES)[number] })}>
          {OFFERED.map((s) => (
            <option key={s} value={s}>
              {t(`follow.source.${sourceKey(s)}`)}
            </option>
          ))}
        </select>
      </Row>
      {source === "serial" && (
        <>
          <Row label={t("link.serialPort")}>
            <select className="input w-44" value={p.serialPort} onChange={(e) => set({ serialPort: e.target.value })}>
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
            <select className="input w-28 num" value={p.baud} onChange={(e) => set({ baud: Number(e.target.value) })}>
              {[4800, 9600, 19200, 38400, 57600, 115200].map((b) => (
                <option key={b} value={b}>
                  {b}
                </option>
              ))}
            </select>
          </Row>
        </>
      )}
      {source === "tcp" && (
        <>
          <Row label={t("follow.host")}>
            <input className="input w-44" value={p.tcpHost} placeholder="192.168.1.20" onChange={(e) => p.set({ tcpHost: e.target.value })} onBlur={() => void applySource()} />
          </Row>
          <Row label={t("follow.port")}>
            <NumberInput value={p.tcpPort} onChange={(v) => set({ tcpPort: Math.round(v) })} className="w-24" />
          </Row>
        </>
      )}
      {source === "udp" && (
        <Row label={t("follow.listenPort")}>
          <NumberInput value={p.udpPort} onChange={(v) => set({ udpPort: Math.round(v) })} className="w-24" />
        </Row>
      )}
      {source === "device" && deviceErr && <div className="px-3 py-1.5 text-[11px] text-warn border-b border-line/60">{t(`follow.device.${deviceErr === "unavailable" ? own(deviceErr) : deviceErr}`)}</div>}
      {source !== "off" && (
        <div className="px-3 py-2 border-b border-line/60 text-[11.5px] flex items-center gap-2" data-ground-status>
          <i className={`w-[7px] h-[7px] rounded-full ${g.fix ? (g.fix.ageMs < 3000 ? "bg-ok" : "bg-warn") : g.state === "error" ? "bg-bad" : "bg-warn animate-pulse"}`} />
          <span className="flex-1 num text-muted truncate">
            {g.fix
              ? `${g.fix.lat.toFixed(6)}, ${g.fix.lon.toFixed(6)} · ${t(`follow.fix.${g.fix.quality}`)}${g.fix.speed >= 0.7 ? ` · ${isolate(`${g.fix.speed.toFixed(1)} m/s`)}` : ""}`
              : g.state === "error"
                ? `${t(`follow.err.${g.code ?? "internal"}`)}${g.retryS ? ` · ${t("follow.retryIn", { s: g.retryS })}` : ""}`
                : g.state === "connecting"
                  ? t("follow.connecting")
                  : t("follow.noFix")}
          </span>
          {g.sentences > 0 && <span className="text-dim num">{t("follow.sentences", { n: g.sentences })}</span>}
        </div>
      )}
      <Row label={t("follow.lostAfter")} help={t("follow.lostAfterHelp")}>
        <NumberInput value={p.lostAfter} onChange={(v) => p.set({ lostAfter: Math.min(30, Math.max(1, v)) })} className="w-16" />
        <span className="text-xs text-dim w-4">s</span>
      </Row>
    </div>
  );
}
