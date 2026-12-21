// The weather bar on the map (2D, 3D and the map window): the radar's play
// button and time slider, and for the wind its level, the forecast hour and
// the speed scale. Shown while the radar or the wind is on; × hides it (the
// layers stay, the Map drawer's Weather section brings it back).
import { useRef } from "react";
import { useTranslation } from "react-i18next";
import { Pause, Play, X } from "lucide-react";
import { anchorCss, ORDER as PLACE, VERTICAL, useFloating } from "../lib/placement";
import { LEVELS, WIND_STOPS, useWeatherPrefs, type Level } from "../lib/weather";
import { showFrame, toggleRadarPlay, useRadar, useWind } from "../lib/weatherData";
import { fmtWindSpeed } from "../lib/wind";
import { levelName } from "./WeatherSection";
import { locale } from "../lib/locale";

const fmtClock = (t: number) => new Date(t * 1000).toLocaleTimeString(locale(), { hour: "2-digit", minute: "2-digit" });

export function WeatherBar() {
  const { t } = useTranslation();
  const p = useWeatherPrefs();
  const radar = useRadar();
  const wind = useWind();
  const box = useRef<HTMLDivElement>(null);
  const shown = p.bar && (p.radar || p.wind);
  const anchor = { left: 10, bottom: 62 };
  const spot = useFloating("weatherBar", box, { anchor, order: PLACE.weatherBar, bias: VERTICAL, off: !shown });
  if (!shown) return null;
  const frame = radar.frames[radar.at];
  const newest = radar.frames.length - 1;
  const ago = frame && radar.at < newest ? Math.round((Date.now() / 1000 - frame.t) / 60) : 0;
  const grad = `linear-gradient(to right, ${WIND_STOPS.map(([v, c]) => `${c} ${(v / 25) * 100}%`).join(", ")})`;
  return (
    <div
      ref={box}
      data-testid="weather-bar"
      style={spot ? { left: spot.x, top: spot.y } : anchorCss(anchor)}
      className="absolute z-500 panel flex items-center gap-2 px-1.5 h-7 text-[10.5px] select-none"
      onContextMenu={(e) => e.stopPropagation()}
    >
      {p.radar && (
        <div className="flex items-center gap-1" data-testid="weather-bar-radar">
          <span className="text-dim">{t("weather.radar")}</span>
          {radar.frames.length > 1 && p.radarLoop && (
            <button className="w-5 h-5 grid place-items-center rounded-sm hover:bg-raised" title={radar.playing ? t("weather.pause") : t("weather.play")} onClick={toggleRadarPlay}>
              {radar.playing ? <Pause size={11} /> : <Play size={11} />}
            </button>
          )}
          {radar.frames.length > 1 && p.radarLoop && (
            <input
              type="range"
              className="w-24"
              min={0}
              max={newest}
              value={radar.at}
              aria-label={t("weather.frame")}
              onChange={(e) => {
                if (useRadar.getState().playing) toggleRadarPlay();
                showFrame(Number(e.target.value));
              }}
            />
          )}
          <span className="num text-fg whitespace-nowrap min-w-[44px]">
            {radar.error ? <span className="text-warn">{t("weather.radarFailed")}</span> : frame ? (ago > 0 ? t("weather.minutesAgo", { time: fmtClock(frame.t), m: ago }) : fmtClock(frame.t)) : radar.loading ? "…" : "–"}
          </span>
        </div>
      )}
      {p.radar && p.wind && <i className="w-px h-4 bg-line" />}
      {p.wind && (
        <div className="flex items-center gap-1" data-testid="weather-bar-wind">
          <span className="text-dim">{t("weather.wind")}</span>
          <select className="bg-transparent text-fg text-[10.5px] h-5 rounded-sm hover:bg-raised" value={p.windLevel} title={t("weather.levelHelp")} onChange={(e) => p.set({ windLevel: e.target.value as Level | "auto" })}>
            <option value="auto">{p.windLevel === "auto" ? `${t("weather.levelAuto")} · ${levelName(t, wind.level)}` : t("weather.levelAuto")}</option>
            {LEVELS.map((l) => (
              <option key={l} value={l}>
                {levelName(t, l)}
              </option>
            ))}
          </select>
          <select className="bg-transparent text-fg text-[10.5px] h-5 rounded-sm hover:bg-raised num" value={p.windHour} title={t("weather.forecastHelp")} onChange={(e) => p.set({ windHour: Number(e.target.value) })}>
            {Array.from({ length: 13 }, (_, h) => (
              <option key={h} value={h}>
                {h ? t("weather.plusHours", { h }) : t("weather.now")}
              </option>
            ))}
          </select>
          <div className="flex flex-col w-[110px]" title={t("weather.scale")}>
            <i className="block h-[5px] rounded-xs" style={{ background: grad }} />
            <div className="flex justify-between text-[9px] text-dim num leading-none mt-0.5">
              <span>0</span>
              <span>{fmtWindSpeed(12)}</span>
              <span>{fmtWindSpeed(25)}</span>
            </div>
          </div>
          {wind.error && <span className="text-warn">{t("weather.windFailed")}</span>}
        </div>
      )}
      <button className="w-5 h-5 grid place-items-center rounded-sm text-dim hover:text-fg hover:bg-raised" title={t("weather.hideBar")} onClick={() => p.set({ bar: false })}>
        <X size={11} />
      </button>
    </div>
  );
}
