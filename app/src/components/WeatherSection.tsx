// Map drawer section for weather: rain radar, wind on the map, the
// launch-site briefing and its limits, and the Open-Meteo key.
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { ResetSection } from "./ResetSection";
import type { TFunction } from "i18next";
import { CloudSun, Trash2 } from "lucide-react";
import { core, inTauri } from "../lib/core";
import { openExternal } from "../lib/help";
import { parseMeasureText } from "../lib/numberText";
import { useApp } from "../lib/store";
import { fromDisplay, toDisplay, unitOf } from "../lib/units";
import { LEVELS, LEVEL_HEIGHT, useWeatherPrefs, validTileUrl, type BriefSite, type Density, type Level, type RadarSource, type WindStyle } from "../lib/weather";
import { briefSiteOf, openBrief, useRadar, useWind } from "../lib/weatherData";
import { fmtUnit } from "../lib/units";
import { addWeatherGadget } from "./Gadgets";
import { Row, SectionTitle } from "./ParamControls";
import { Fold } from "./Fold";
import { numFieldValue } from "./settings/NumField";
import { OnOff } from "./HeadingLegend";
import { locale } from "../lib/locale";

/** "120 m", or "≈ 1500 m (850 hPa)" for a pressure level, in the user's units. */
export function levelName(t: TFunction, l: Level | "auto"): string {
  if (l === "auto") return t("weather.levelAuto");
  const h = fmtUnit("alt", LEVEL_HEIGHT[l], 0);
  return l.endsWith("hPa") ? t("weather.levelPressure", { h, p: l.replace("hPa", "") }) : t("weather.levelAgl", { h });
}

/** What a limit's box saves when it is left, in the units it is kept in; null for nothing (not typed in, empty or not a number). */
export function limitValue(typed: string | null, value: number, min: number, max: number, dim?: "speed" | "temp"): number | null {
  const conv = (n: number) => (dim ? toDisplay(dim, n) : n);
  const read = typed === null ? null : parseMeasureText(typed);
  const n = numFieldValue(read === null ? null : String(read), conv(value), conv(min), conv(max));
  return n === null ? null : Math.min(max, Math.max(min, dim ? fromDisplay(dim, n) : n));
}

function NumField({ value, set, dim, min, max, step = 1 }: { value: number; set: (v: number) => void; dim?: "speed" | "temp"; min: number; max: number; step?: number }) {
  const shown = String(Math.round((dim ? toDisplay(dim, value) : value) * 10) / 10);
  // What is being typed; null shows the saved limit.
  const [typed, setTyped] = useState<string | null>(null);
  const commit = () => {
    const n = limitValue(typed, value, min, max, dim);
    if (n !== null) set(n);
    setTyped(null);
  };
  return (
    <>
      <input className="input w-16 num text-end" inputMode="decimal" step={step} value={typed ?? shown} onChange={(e) => setTyped(e.target.value)} onBlur={commit} onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()} />
      {dim && <span className="text-xs text-dim w-9">{unitOf(dim)}</span>}
    </>
  );
}

export function WeatherSection() {
  const { t } = useTranslation();
  const p = useWeatherPrefs();
  const toast = useApp((s) => s.toast);
  const radar = useRadar();
  const wind = useWind();
  const [hasKey, setHasKey] = useState(false);
  const [key, setKey] = useState("");

  useEffect(() => {
    if (inTauri) void core.weatherHasKey().then(setHasKey, () => {});
  }, []);

  const saveKey = async (v: string) => {
    if (!inTauri) return;
    let where: "keychain" | "session" | null = null;
    try {
      where = await core.weatherSetKey(v);
    } catch (e) {
      // Not removed (or not saved): the saved-key state stays as it was.
      toast("error", t("weather.failed", { error: String((e as { detail?: string })?.detail ?? e) }));
      return;
    }
    setKey("");
    setHasKey(!!v.trim());
    if (where) toast("ok", t(v.trim() ? (where === "session" ? "weather.keySession" : "weather.keySaved") : "weather.keyRemoved"));
  };

  const on = [p.radar && t("weather.radar"), p.wind && t("weather.wind")].filter(Boolean).join(" · ");
  const latest = radar.frames.length ? new Date(radar.frames[radar.frames.length - 1].t * 1000).toLocaleTimeString(locale(), { hour: "2-digit", minute: "2-digit" }) : null;
  const badUrl = p.radarSource === "custom" && !validTileUrl(p.radarUrl);

  return (
    <Fold id="weather" testId="weather-settings" title={t("weather.title")} summary={on || t("common.off")}>
      <SectionTitle>{t("weather.radar")}</SectionTitle>
      <Row label={t("weather.showRadar")}>
        <OnOff on={p.radar} set={(v) => p.set({ radar: v })} />
      </Row>
      <Row label={t("weather.source")} help={t(`weather.sourceHelp.${p.radarSource}`)}>
        <select className="input h-7 w-44 text-xs" value={p.radarSource} onChange={(e) => p.set({ radarSource: e.target.value as RadarSource })}>
          {(["rainviewer", "nexrad", "custom"] as const).map((s) => (
            <option key={s} value={s}>
              {t(`weather.sources.${s}`)}
            </option>
          ))}
        </select>
      </Row>
      {p.radarSource === "custom" && (
        <Row label={t("weather.tileUrl")} help={badUrl ? t("weather.tileUrlBad") : undefined}>
          <input className="input w-48 text-xs" spellCheck={false} placeholder="https://…/{z}/{x}/{y}.png" defaultValue={p.radarUrl} onBlur={(e) => p.set({ radarUrl: e.target.value.trim() })} onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()} />
        </Row>
      )}
      <Row label={t("weather.opacity")}>
        <input type="range" className="w-32" min={0.2} max={1} step={0.05} value={p.radarOpacity} onChange={(e) => p.set({ radarOpacity: Number(e.target.value) })} />
        <span className="num text-xs text-dim w-9 text-end">{Math.round(p.radarOpacity * 100)}%</span>
      </Row>
      <Row label={t("weather.loop")} help={t("weather.loopHelp")}>
        <OnOff on={p.radarLoop} set={(v) => p.set({ radarLoop: v })} />
      </Row>
      {p.radar && (
        <p className="px-3 py-1.5 border-b border-line/60 text-[11px] text-muted" data-testid="weather-radar-status">
          {radar.error ? <span className="text-warn">{radar.error === "url" ? t("weather.tileUrlBad") : t("weather.failed", { error: radar.error })}</span> : radar.loading && !radar.frames.length ? t("weather.loading") : latest ? t("weather.radarStatus", { count: radar.frames.length, time: latest }) : t("weather.loading")}
        </p>
      )}
      <ResetSection prefs={useWeatherPrefs} keys={["radar", "radarSource", "radarOpacity", "radarLoop"]} />

      <SectionTitle>{t("weather.wind")}</SectionTitle>
      <Row label={t("weather.showWind")}>
        <OnOff on={p.wind} set={(v) => p.set({ wind: v })} />
      </Row>
      <Row label={t("weather.level")} help={t("weather.levelHelp")}>
        <select className="input h-7 w-44 text-xs" value={p.windLevel} onChange={(e) => p.set({ windLevel: e.target.value as Level | "auto" })}>
          {(["auto", ...LEVELS] as const).map((l) => (
            <option key={l} value={l}>
              {levelName(t, l)}
            </option>
          ))}
        </select>
      </Row>
      <Row label={t("weather.style")}>
        <div className="seg">
          {(["particles", "arrows"] as WindStyle[]).map((s) => (
            <button key={s} data-on={p.windStyle === s} onClick={() => p.set({ windStyle: s })}>
              {t(`weather.styles.${s}`)}
            </button>
          ))}
        </div>
      </Row>
      <Row label={t("weather.density")}>
        <div className="seg">
          {(["low", "medium", "high"] as Density[]).map((d) => (
            <button key={d} data-on={p.windDensity === d} onClick={() => p.set({ windDensity: d })}>
              {t(`weather.densities.${d}`)}
            </button>
          ))}
        </div>
      </Row>
      <Row label={t("weather.showBar")} help={t("weather.showBarHelp")}>
        <OnOff on={p.bar} set={(v) => p.set({ bar: v })} />
      </Row>
      {p.windStyle === "arrows" && (
        <Row label={t("weather.speedLabels")}>
          <OnOff on={p.windLegend} set={(v) => p.set({ windLegend: v })} />
        </Row>
      )}
      <Row label={t("weather.forecast")} help={t("weather.forecastHelp")}>
        <input type="range" className="w-32" min={0} max={12} step={1} value={p.windHour} onChange={(e) => p.set({ windHour: Number(e.target.value) })} />
        <span className="num text-xs text-dim w-12 text-end">{p.windHour ? t("weather.plusHours", { h: p.windHour }) : t("weather.now")}</span>
      </Row>
      {p.wind && (
        <p className="px-3 py-1.5 border-b border-line/60 text-[11px] text-muted" data-testid="weather-wind-status">
          {wind.error ? <span className="text-warn">{t("weather.failed", { error: wind.error })}</span> : wind.loading ? t("weather.loading") : wind.grid ? t("weather.windStatus", { level: levelName(t, wind.level), count: wind.grid.cols * wind.grid.rows }) : t("weather.windZoom")}
        </p>
      )}
      <ResetSection prefs={useWeatherPrefs} keys={["wind", "windLevel", "windStyle", "windDensity", "bar", "windLegend", "windHour"]} />

      <SectionTitle>{t("weather.briefing")}</SectionTitle>
      <Row label={t("weather.site")} help={t("weather.siteHelp")}>
        <div className="seg">
          {(["home", "vehicle", "map"] as BriefSite[]).map((s) => (
            <button key={s} data-on={p.briefSite === s} onClick={() => p.set({ briefSite: s })}>
              {t(`weather.sites.${s}`)}
            </button>
          ))}
        </div>
      </Row>
      <div className="px-3 py-2 border-b border-line/60 flex gap-1.5">
        <button
          className="btn h-7 px-2 text-xs flex-1"
          onClick={() => {
            const at = briefSiteOf(p.briefSite);
            if (at) openBrief(at.lat, at.lon);
            else toast("info", t("weather.noSite"));
          }}
        >
          <CloudSun size={13} /> {t("weather.openBriefing")}
        </button>
        <button className="btn h-7 px-2 text-xs flex-1" onClick={() => addWeatherGadget()}>
          {t("weather.addGadget")}
        </button>
      </div>
      <ResetSection prefs={useWeatherPrefs} keys={["briefSite"]} />
      <SectionTitle>{t("weather.limits")}</SectionTitle>
      <Row label={t("weather.maxWind")}>
        <NumField value={p.maxWind} set={(v) => p.set({ maxWind: v })} dim="speed" min={1} max={60} />
      </Row>
      <Row label={t("weather.maxGust")}>
        <NumField value={p.maxGust} set={(v) => p.set({ maxGust: v })} dim="speed" min={1} max={80} />
      </Row>
      <Row label={t("weather.maxRain")}>
        <NumField value={p.maxRain} set={(v) => p.set({ maxRain: v })} min={0} max={50} step={0.1} />
        <span className="text-xs text-dim w-9">{t("weather.mmh")}</span>
      </Row>
      <Row label={t("weather.maxThunder")}>
        <NumField value={p.maxThunder} set={(v) => p.set({ maxThunder: v })} min={0} max={100} />
        <span className="text-xs text-dim w-9">%</span>
      </Row>
      <Row label={t("weather.tempRange")}>
        <NumField value={p.minTemp} set={(v) => p.set({ minTemp: Math.min(v, p.maxTemp - 1) })} dim="temp" min={-60} max={60} />
        <NumField value={p.maxTemp} set={(v) => p.set({ maxTemp: Math.max(v, p.minTemp + 1) })} dim="temp" min={-60} max={60} />
      </Row>
      <Row label={t("weather.maxKp")} help={t("weather.maxKpHelp")}>
        <NumField value={p.maxKp} set={(v) => p.set({ maxKp: v })} min={1} max={9} />
      </Row>
      <Row label={t("weather.aloftCheck")} help={t("weather.aloftCheckHelp")}>
        <select className="input h-7 w-28 text-xs" value={p.aloftCheckM} onChange={(e) => p.set({ aloftCheckM: Number(e.target.value) })}>
          {[0, 120, 180, 500, 1500].map((m) => (
            <option key={m} value={m}>
              {m ? fmtUnit("alt", m, 0) : t("common.off")}
            </option>
          ))}
        </select>
      </Row>
      <ResetSection prefs={useWeatherPrefs} keys={["maxWind", "maxGust", "maxRain", "maxThunder", "minTemp", "maxTemp", "maxKp", "aloftCheckM"]} />

      <SectionTitle>{t("weather.openMeteo")}</SectionTitle>
      <Row label={t("weather.key")} help={hasKey ? t("weather.keySet") : t("weather.keyHelp")}>
        <input className="input num text-xs w-36" type="password" autoComplete="off" spellCheck={false} value={key} placeholder={hasKey ? "••••••••" : t("weather.keyPlaceholder")} onChange={(e) => setKey(e.target.value)} onKeyDown={(e) => e.key === "Enter" && void saveKey(key)} />
        <button className="btn h-7 px-2 text-xs" disabled={!key.trim()} onClick={() => void saveKey(key)}>
          {t("common.save")}
        </button>
        {hasKey && (
          <button className="btn btn-ghost h-7 w-7 p-0 text-bad" title={t("weather.removeKey")} onClick={() => void saveKey("")}>
            <Trash2 size={13} />
          </button>
        )}
      </Row>
      <p className="px-3 py-1.5 text-[10.5px] text-dim leading-relaxed">
        {t("weather.attribution")}{" "}
        {(
          [
            ["MET Norway", "https://api.met.no/"],
            ["Open-Meteo", "https://open-meteo.com/"],
            ["NOAA SWPC", "https://www.swpc.noaa.gov/"],
            ["RainViewer", "https://www.rainviewer.com/"],
          ] as const
        ).map(([n, u], i) => (
          <span key={n}>
            {i > 0 && " · "}
            <button className="underline decoration-dotted hover:text-fg" onClick={() => void openExternal(u)}>
              {n}
            </button>
          </span>
        ))}
      </p>
    </Fold>
  );
}
