// The flight card's tools for balloons and rockets: a pre-launch flight from
// forecast winds (SondeHub's Tawhiri), the cutdown / parachute release
// button, and the release settings. Shown inside FlightCard.
import { CloudSun, Scissors, Trash2 } from "lucide-react";
import { useState } from "react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import type { FlightView, Release } from "../lib/core";
import { core } from "../lib/core";
import { errorText } from "../lib/actions";
import {
  canCutDown,
  compass,
  fmtAltitude,
  fmtDuration,
  forecastRequest,
  gpsModelWarning,
  launchTimeInput,
  parseLaunchTime,
  useFlightPrefs,
  validRelease,
  type LaunchSite,
} from "../lib/flight";
import { useFollow } from "../lib/follow";
import { bearingDeg, distanceM } from "../lib/geo";
import { useApp } from "../lib/store";
import { parseMeasureText } from "../lib/numberText";
import { useParam } from "./ParamControls";
import { SlideToConfirm } from "./SlideToConfirm";
import { fmtDist, fmtUnit, fromDisplay, toDisplay, unitOf } from "../lib/units";

/** Warn when the GPS would stop reporting high or fast (ArduPilot GPS_NAVFILTER). */
export function GpsModelWarning({ v }: { v: FlightView }) {
  const { t } = useTranslation();
  const firmware = useApp((s) => s.t?.firmware);
  const navfilter = useParam("GPS_NAVFILTER");
  const w = gpsModelWarning(v.kind, firmware, navfilter);
  if (!w) return null;
  return (
    <div className="text-warn" data-flight-gps-warning={w}>
      {t(`flight.gps.${w}`, { value: Math.round(navfilter ?? 0) })}
    </div>
  );
}

/** Pre-launch: ask for a flight from forecast winds, and show what came back. */
export function ForecastSection({ v }: { v: FlightView }) {
  const { t } = useTranslation();
  const prefs = useFlightPrefs();
  const you = useFollow((s) => s.o.ground.fix);
  const [open, setOpen] = useState(false);
  const [site, setSite] = useState<LaunchSite>("vehicle");
  const [when, setWhen] = useState(() => launchTimeInput(Math.ceil(Date.now() / 300_000) * 300));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const f = v.forecast;
  const launch = parseLaunchTime(when);
  const req = launch === null ? null : forecastRequest(site, v, you, launch, prefs);

  const ask = async () => {
    if (!req) return;
    setBusy(true);
    setError(null);
    try {
      await core.flightForecast(req);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="border-t border-line/50 pt-1.5 flex flex-col gap-1" data-flight-forecast>
      <div className="flex items-center gap-1.5">
        <CloudSun size={12} className="text-muted" />
        <span className="text-muted flex-1">{t("flight.forecast.title")}</span>
        {f && (
          <button className="btn btn-ghost w-5 h-5 p-0" title={t("flight.forecast.clear")} onClick={() => void core.flightClearForecast()}>
            <Trash2 size={11} />
          </button>
        )}
        <button className="btn btn-ghost h-5 px-1.5 text-[10.5px]" data-flight-forecast-toggle onClick={() => setOpen(!open)}>
          {t(open ? "flight.forecast.hide" : f ? "flight.forecast.again" : "flight.forecast.plan")}
        </button>
      </div>
      {f && (
        <div className="flex flex-col gap-0.5" data-flight-forecast-result>
          <div className="num text-fg">
            {t("flight.forecast.result", {
              dist: fmtDist(distanceM(f.request.lat, f.request.lon, f.landing[0], f.landing[1])),
              dir: compass(bearingDeg(f.request.lat, f.request.lon, f.landing[0], f.landing[1])),
              time: fmtDuration(f.flight_time),
            })}
          </div>
          <div className="text-dim">{t("flight.forecast.burstAt", { alt: fmtAltitude(f.burst[2]), dataset: f.dataset || "—" })}</div>
        </div>
      )}
      {open && (
        <div className="flex flex-col gap-1">
          <div className="flex items-center gap-2">
            <span className="text-muted flex-1">{t("flight.forecast.site")}</span>
            <div className="seg">
              {(["vehicle", "you"] as const).map((s) => (
                <button key={s} data-on={site === s} onClick={() => setSite(s)}>
                  {t(`flight.forecast.site_${s}`)}
                </button>
              ))}
            </div>
          </div>
          <label className="flex items-center gap-2">
            <span className="text-muted flex-1">{t("flight.forecast.time")}</span>
            <input type="datetime-local" className="input h-6 w-[172px] num" value={when} onChange={(e) => setWhen(e.target.value)} />
          </label>
          <NumberRow
            label={t("flight.set.ascentRate")}
            unit={unitOf("vspeed")}
            value={toDisplay("vspeed", prefs.ascent_rate)}
            onChange={(x) => x !== null && x > 0 && prefs.set({ ascent_rate: fromDisplay("vspeed", x) })}
          />
          <div className="text-dim">
            {t("flight.forecast.uses", { burst: fmtAltitude(prefs.burst_alt), descent: fmtUnit("vspeed", prefs.descent_rate) })}
          </div>
          {!req && <div className="text-warn">{t(launch === null ? "flight.forecast.badTime" : site === "you" ? "flight.forecast.noYou" : "flight.forecast.noVehicle")}</div>}
          {error && <div className="text-bad break-words" data-flight-forecast-error>{error}</div>}
          <button className="btn h-6 justify-center" disabled={!req || busy} data-flight-forecast-ask onClick={() => void ask()}>
            {t(busy ? "flight.forecast.asking" : "flight.forecast.ask")}
          </button>
          <div className="text-dim text-[10px]">{t("flight.forecast.source")}</div>
        </div>
      )}
    </div>
  );
}

/** The cutdown / parachute release, behind a slider. */
export function CutdownSection({ v }: { v: FlightView }) {
  const { t } = useTranslation();
  const release = useFlightPrefs((s) => s.release);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);
  if (!canCutDown(v)) return null;

  const fire = async () => {
    setBusy(true);
    setResult(null);
    try {
      await core.flightRelease(release);
      setResult({ ok: true, text: t("flight.cut.sent") });
    } catch (e) {
      setResult({ ok: false, text: errorText(e) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="border-t border-line/50 pt-1.5 flex flex-col gap-1" data-flight-cutdown>
      <div className="flex items-center gap-1.5">
        <Scissors size={12} className="text-muted" />
        <span className="text-muted flex-1">{t(v.kind === "rocket" ? "flight.cut.titleRocket" : "flight.cut.title")}</span>
        <span className="text-dim">{releaseText(t, release)}</span>
        <button className="btn btn-ghost h-5 px-1.5 text-[10.5px]" data-flight-cutdown-toggle onClick={() => setOpen(!open)}>
          {t(open ? "flight.cut.hide" : "flight.cut.show")}
        </button>
      </div>
      {open && (
        <>
          <SlideToConfirm label={t("flight.cut.slide")} releaseLabel={t("flight.cut.release")} tone="danger" busy={busy} disabled={!validRelease(release)} onConfirm={() => void fire()} />
          {v.phase === "ground" && <div className="text-dim">{t("flight.cut.onGround")}</div>}
        </>
      )}
      {result && <div className={result.ok ? "text-ok" : "text-bad"} data-flight-cutdown-result={result.ok ? "ok" : "error"}>{result.text}</div>}
    </div>
  );
}

function releaseText(t: TFunction, r: Release): string {
  if (r.kind === "servo") return t("flight.cut.servoShort", { channel: r.channel, pwm: r.pwm });
  if (r.kind === "relay") return t("flight.cut.relayShort", { n: r.instance + 1 });
  return t("flight.cut.parachuteShort");
}

/** In the card's settings: how the cutdown releases. */
export function ReleaseSettings() {
  const { t } = useTranslation();
  const prefs = useFlightPrefs();
  const r = prefs.release;
  const pick = (kind: Release["kind"]) =>
    prefs.set({ release: kind === "servo" ? { kind, channel: 9, pwm: 1900 } : kind === "relay" ? { kind, instance: 0 } : { kind } });
  return (
    <div className="flex flex-col gap-1" data-flight-release-settings>
      <div className="flex items-center gap-2">
        <span className="text-muted flex-1">{t("flight.set.release")}</span>
        <div className="seg">
          {(["parachute", "servo", "relay"] as const).map((k) => (
            <button key={k} data-on={r.kind === k} onClick={() => r.kind !== k && pick(k)}>
              {t(`flight.set.release_${k}`)}
            </button>
          ))}
        </div>
      </div>
      {r.kind === "servo" && (
        <>
          <NumberRow label={t("flight.set.servoChannel")} unit="" value={r.channel} onChange={(x) => x !== null && prefs.set({ release: { ...r, channel: Math.round(x) } })} />
          <NumberRow label={t("flight.set.servoPwm")} unit="µs" value={r.pwm} onChange={(x) => x !== null && prefs.set({ release: { ...r, pwm: Math.round(x) } })} />
        </>
      )}
      {r.kind === "relay" && <NumberRow label={t("flight.set.relay")} unit="" value={r.instance + 1} onChange={(x) => x !== null && prefs.set({ release: { ...r, instance: Math.round(x) - 1 } })} />}
      {!validRelease(r) && <div className="text-warn">{t("flight.set.releaseInvalid")}</div>}
      <div className="text-dim">{t(`flight.set.releaseHelp_${r.kind}`)}</div>
    </div>
  );
}

export function NumberRow({
  label,
  unit,
  value,
  onChange,
  placeholder,
  help,
}: {
  label: string;
  unit: string;
  value: number | null;
  onChange: (v: number | null) => void;
  placeholder?: string;
  help?: string;
}) {
  const [text, setText] = useState<string | null>(null);
  const shownText = text ?? (value === null ? "" : String(Math.round(value * 10) / 10));
  const commit = () => {
    if (text === null) return;
    const n = parseMeasureText(text);
    if (n !== null || text.trim() === "") onChange(n);
    setText(null);
  };
  return (
    <label className="flex items-center gap-2" title={help}>
      <span className="text-muted flex-1">{label}</span>
      <input
        className="input h-6 w-20 text-end num"
        value={shownText}
        placeholder={placeholder}
        onChange={(e) => setText(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => e.key === "Enter" && commit()}
      />
      <span className="text-dim w-9">{unit}</span>
    </label>
  );
}
