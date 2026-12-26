// The launch-site weather briefing: a gadget for the Fly view (and the map
// window) with now and the next hours against the user's limits, and the full
// card (from the gadget, the map's right-click "Weather here" or the Map
// drawer) with the hourly forecast, winds aloft and the Kp index.
import { useContext, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { ExampleValues, exampleBrief } from "../lib/gadgetExample";
import type { TFunction } from "i18next";
import {
  ArrowUp,
  Cloud,
  CloudDrizzle,
  CloudFog,
  CloudLightning,
  CloudRain,
  CloudSnow,
  CloudSun,
  Lock,
  LockOpen,
  MapPin,
  Moon,
  Palette,
  RefreshCw,
  Sun,
  Trash2,
  X,
  type LucideIcon,
} from "lucide-react";
import type { GadgetCfg } from "../lib/store";
import { fmtLatLon } from "../lib/mapTools";
import { fmtUnit } from "../lib/units";
import { fmtWindFrom, fmtWindSpeed } from "../lib/wind";
import {
  VERDICT_COLOR,
  aloftIndex,
  weatherErrorKind,
  assess,
  hourAt,
  useWeatherPrefs,
  windColor,
  type Aloft,
  type Briefing,
  type BriefSite,
  type Hour,
  type Kp,
  type Verdict,
} from "../lib/weather";
import {
  briefKey,
  briefSiteOf,
  loadBrief,
  openBrief,
  useBriefCard,
  useBriefs,
} from "../lib/weatherData";
import { levelName } from "./WeatherSection";
import { Item, MenuBox, MoveItems, Sep, type MoveTo } from "./GadgetMenu";
import { isolate } from "../lib/bidi";
import { locale } from "../lib/locale";

/** The verdict as a fill that reads without colour too: solid, striped, cross-hatched. */
const VERDICT_BG: Record<Verdict, string> = {
  go: VERDICT_COLOR.go,
  caution: `repeating-linear-gradient(135deg, ${VERDICT_COLOR.caution} 0 3px, rgba(0,0,0,.45) 3px 5px)`,
  nogo: `repeating-linear-gradient(45deg, rgba(0,0,0,.5) 0 1.5px, transparent 1.5px 4px), repeating-linear-gradient(135deg, rgba(0,0,0,.5) 0 1.5px, ${VERDICT_COLOR.nogo} 1.5px 4px)`,
};


/** An icon for MET Norway's symbol code. */
export function symbolIcon(code: string): LucideIcon {
  if (code.includes("thunder")) return CloudLightning;
  if (code.includes("snow")) return CloudSnow;
  if (code.includes("sleet")) return CloudDrizzle;
  if (code.includes("rain")) return CloudRain;
  if (code.includes("fog")) return CloudFog;
  if (code.startsWith("cloudy")) return Cloud;
  if (code.startsWith("fair") || code.startsWith("partlycloudy"))
    return CloudSun;
  if (code.startsWith("clearsky")) return code.endsWith("night") ? Moon : Sun;
  return Cloud;
}

const fmtHour = (t: number) =>
  new Date(t * 1000).toLocaleTimeString(locale(), {
    hour: "2-digit",
    minute: "2-digit",
  });

/** A wind arrow pointing where the wind blows, coloured by speed. */
/** "Not available: …" for a failed part, in the user's language where the kind of failure is known; the core's own text is the tooltip. */
function failedText(t: TFunction, raw: string | null | undefined): string {
  const kind = weatherErrorKind(raw);
  return t("weather.failed", {
    error: kind ? t(`weather.error.${kind}`) : (raw ?? ""),
  });
}

function WindArrow({
  from,
  speed,
  size = 13,
}: {
  from: number | null;
  speed: number | null;
  size?: number;
}) {
  if (from === null || speed === null) return null;
  return (
    <ArrowUp
      size={size}
      style={{ transform: `rotate(${from + 180}deg)`, color: windColor(speed) }}
      className="shrink-0"
      aria-hidden
    />
  );
}

function VerdictChip({ v, small }: { v: Verdict; small?: boolean }) {
  const { t } = useTranslation();
  return (
    <span
      className={`inline-flex items-center rounded-full font-semibold uppercase tracking-wide ${small ? "px-1.5 text-[9px] h-4" : "px-2 text-[10px] h-5"}`}
      style={{
        background: `${VERDICT_COLOR[v]}26`,
        color: VERDICT_COLOR[v],
        border: `1px solid ${VERDICT_COLOR[v]}66`,
      }}
      data-verdict={v}
    >
      {t(`weather.verdict.${v}`)}
    </span>
  );
}

/** Why an hour is caution or no-go, in words. */
function reasons(t: TFunction, h: Hour, aloft: Aloft | null, kp: Kp | null) {
  const p = useWeatherPrefs.getState();
  return assess(h, p, aloft, kp).checks.map((c) => {
    const v = c.value ?? 0;
    const lim = c.limit ?? 0;
    switch (c.why) {
      case "wind":
      case "gust":
      case "aloft":
        return t(`weather.why.${c.why}`, {
          v: fmtWindSpeed(v),
          limit: fmtWindSpeed(lim),
        });
      case "cold":
      case "hot":
        return t(`weather.why.${c.why}`, {
          v: fmtUnit("temp", v, 0),
          limit: fmtUnit("temp", lim, 0),
        });
      case "rain":
        return t("weather.why.rain", {
          v: v.toFixed(1),
          limit: lim.toFixed(1),
        });
      case "kp":
        return t("weather.why.kp", { v: v.toFixed(1) });
      default:
        return t(`weather.why.${c.why}`, {
          v: Math.round(v),
          limit: Math.round(lim),
        });
    }
  });
}

function useBrief(lat: number | null, lon: number | null) {
  const k = lat !== null && lon !== null ? briefKey(lat, lon) : "";
  const e = useBriefs((s) => (k ? s.byKey[k] : undefined));
  useEffect(() => {
    if (lat === null || lon === null) return;
    void loadBrief(lat, lon);
    const id = window.setInterval(() => void loadBrief(lat, lon), 60_000);
    return () => clearInterval(id);
  }, [lat, lon]);
  return e;
}

// ---------------------------------------------------------------- gadget

export type WeatherMenuAt = { x: number; y: number };
export interface WeatherFrame {
  appearance: () => void;
  moves?: MoveTo[];
  toggleLock: () => void;
  remove: () => void;
  update: (p: Partial<GadgetCfg>) => void;
}

/** The site this gadget reports for: its own pick, or the Map drawer's. */
function useSite(g: GadgetCfg) {
  const pref = useWeatherPrefs((p) => p.briefSite);
  const want = (g.field || pref) as BriefSite;
  const [at, setAt] = useState(() => briefSiteOf(want));
  useEffect(() => {
    const upd = () =>
      setAt((prev) => {
        const n = briefSiteOf(want);
        // Re-fetch only when the site moved more than about a kilometre.
        if (
          prev &&
          n &&
          prev.site === n.site &&
          briefKey(prev.lat, prev.lon) === briefKey(n.lat, n.lon)
        )
          return prev;
        return n;
      });
    upd();
    const id = window.setInterval(upd, 5000);
    return () => clearInterval(id);
  }, [want]);
  return at;
}

export function WeatherGadget({
  g,
  frame,
  menu,
  setMenu,
  returnFocus,
}: {
  g: GadgetCfg;
  frame: WeatherFrame;
  menu: WeatherMenuAt | null;
  setMenu: (m: WeatherMenuAt | null) => void;
  returnFocus: () => void;
}) {
  const { t } = useTranslation();
  // A picture of the gadget never asks the weather service.
  const example = useContext(ExampleValues);
  const at = useSite(g);
  const site = example ? ({ site: "home", lat: 0, lon: 0 } as const) : at;
  const e = useBrief(example ? null : (site?.lat ?? null), example ? null : (site?.lon ?? null));
  useWeatherPrefs();
  const now = Date.now() / 1000;
  const d = example ? exampleBrief(now) : (e?.data ?? null);
  const hours = d?.surface ?? [];
  const h = hourAt(hours, now);
  const verdict = h
    ? assess(h, useWeatherPrefs.getState(), d?.aloft ?? null, d?.kp ?? null)
        .verdict
    : null;
  const next = hours.filter((x) => x.t > now).slice(0, 8);
  const Icon = h ? symbolIcon(h.symbol) : CloudSun;
  return (
    <div
      className="absolute inset-0 flex flex-col text-[11.5px]"
      data-testid="weather-gadget"
      onContextMenu={(ev) => (
        ev.preventDefault(),
        ev.stopPropagation(),
        setMenu({ x: ev.clientX, y: ev.clientY })
      )}
    >
      <div className="flex items-center gap-1.5 min-h-7 px-2.5 shrink-0">
        <CloudSun size={12} className="text-primary shrink-0" />
        <span
          className="text-[10px] font-semibold uppercase tracking-[0.08em] text-dim truncate"
          data-gl="title"
        >
          {t("weather.gadgetTitle")} ·{" "}
          {site ? t(`weather.sites.${site.site}`) : "—"}
        </span>
        {verdict && (
          <span className="ms-auto">
            <VerdictChip v={verdict} small />
          </span>
        )}
      </div>
      {!site ? (
        <div
          className="flex-1 grid place-items-center text-dim px-3 text-center"
          data-gl="detail"
        >
          {t("weather.noSite")}
        </div>
      ) : !h ? (
        <div
          className="flex-1 grid place-items-center text-dim px-3 text-center"
          data-gl="detail"
        >
          <span title={d?.surface_error ?? e?.error ?? undefined}>
            {e?.loading || !e
              ? t("weather.loading")
              : failedText(t, d?.surface_error ?? e?.error)}
          </span>
        </div>
      ) : (
        <button
          className="flex-1 min-h-0 flex flex-col text-start px-2.5 pb-1.5 gap-1 hover:bg-raised/40 rounded-b-xl"
          onClick={() =>
            site &&
            openBrief(site.lat, site.lon, t(`weather.sites.${site.site}`))
          }
          title={t("weather.openBriefing")}
        >
          <div className="flex items-center gap-2">
            <Icon size={22} className="text-muted shrink-0" />
            <span
              className="flex items-center gap-1 num text-[15px] font-semibold whitespace-nowrap"
              data-gl="value"
            >
              <WindArrow from={h.wind_from} speed={h.wind} size={15} />
              {h.wind !== null ? fmtWindSpeed(h.wind) : "—"}
            </span>
            {h.gust !== null && (
              <span
                className="num text-dim text-[11px] whitespace-nowrap truncate min-w-0"
                data-gl="detail"
              >
                {t("weather.gustShort", { v: fmtWindSpeed(h.gust) })}
              </span>
            )}
            <span
              className="ms-auto num text-[13px] whitespace-nowrap shrink-0"
              data-gl="value"
            >
              {h.temp !== null ? fmtUnit("temp", h.temp, 0) : ""}
            </span>
          </div>
          <div
            className="flex items-center gap-2 num text-[10.5px] text-muted whitespace-nowrap overflow-hidden"
            data-gl="detail"
          >
            <span>
              {t("weather.rainShort", {
                mm: (h.rain ?? 0).toFixed(1),
                p: Math.round(h.rain_prob ?? 0),
              })}
            </span>
            {h.cloud !== null && (
              <span>{t("weather.cloudShort", { p: Math.round(h.cloud) })}</span>
            )}
            {d?.kp && <span className="ms-auto">Kp {d.kp.now.toFixed(1)}</span>}
          </div>
          {/* The next hours: a strip of go / caution / no-go with the wind. */}
          <div className="mt-auto flex gap-[3px]">
            {next.map((x) => {
              const v = assess(
                x,
                useWeatherPrefs.getState(),
                d?.aloft ?? null,
                d?.kp ?? null,
              ).verdict;
              return (
                <div
                  key={x.t}
                  role="img"
                  className="flex-1 min-w-0 flex flex-col items-center gap-0.5"
                  title={`${fmtHour(x.t)} · ${t(`weather.verdict.${v}`)}${x.wind !== null ? ` · ${fmtWindSpeed(x.wind)}` : ""}`}
                  aria-label={`${fmtHour(x.t)}: ${t(`weather.verdict.${v}`)}`}
                >
                  <span className="num text-[9px] text-dim" data-gl="detail">
                    {new Date(x.t * 1000).getHours()}
                  </span>
                  {/* Not colour alone: caution is striped, no-go cross-hatched. */}
                  <span
                    className="w-full h-1.5 rounded-sm"
                    style={{ background: VERDICT_BG[v] }}
                  />
                </div>
              );
            })}
          </div>
        </button>
      )}
      {menu && (
        <WeatherMenu
          g={g}
          at={menu}
          frame={frame}
          onRefresh={() => site && void loadBrief(site.lat, site.lon, true)}
          onClose={() => setMenu(null)}
          returnFocus={returnFocus}
        />
      )}
    </div>
  );
}

function WeatherMenu({
  g,
  at,
  frame,
  onRefresh,
  onClose,
  returnFocus,
}: {
  g: GadgetCfg;
  at: WeatherMenuAt;
  frame: WeatherFrame;
  onRefresh: () => void;
  onClose: () => void;
  returnFocus: () => void;
}) {
  const { t } = useTranslation();
  const run = (f: () => void) => () => {
    onClose();
    f();
  };
  return (
    <MenuBox
      at={at}
      label={t("weather.gadgetTitle")}
      onClose={onClose}
      returnFocus={returnFocus}
    >
      {(["", "home", "vehicle", "map"] as const).map((s) => (
        <Item
          key={s || "follow"}
          icon={MapPin}
          onClick={run(() => frame.update({ field: s }))}
        >
          {s ? t(`weather.sites.${s}`) : t("weather.siteFollow")}
          {g.field === s && <span className="ms-auto text-primary">✓</span>}
        </Item>
      ))}
      <Sep />
      <Item icon={RefreshCw} onClick={run(onRefresh)}>
        {t("weather.refresh")}
      </Item>
      <Item icon={Palette} onClick={run(frame.appearance)}>
        {t("gadgetLook.open")}
      </Item>
      <MoveItems moves={frame.moves} run={run} />
      <Item icon={g.locked ? LockOpen : Lock} onClick={run(frame.toggleLock)}>
        {g.locked ? t("gadget.unlock") : t("gadget.lock")}
      </Item>
      <Sep />
      <Item icon={Trash2} danger onClick={run(frame.remove)}>
        {t("weather.removeGadget")}
        <span className="kbd ms-auto">Del</span>
      </Item>
    </MenuBox>
  );
}

// ---------------------------------------------------------------- full card

function Cell({
  children,
  className = "",
}: {
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <td className={`px-1.5 py-[3px] num whitespace-nowrap ${className}`}>
      {children}
    </td>
  );
}

function Hourly({ d }: { d: Briefing }) {
  const { t } = useTranslation();
  const now = Date.now() / 1000;
  const first = hourAt(d.surface ?? [], now);
  const rows = (d.surface ?? [])
    .filter((h) => first && h.t >= first.t)
    .slice(0, 24);
  return (
    <div className="max-h-[260px] overflow-y-auto">
      <table className="w-full text-[11.5px]">
        <thead className="sticky top-0 bg-panel text-[10px] uppercase tracking-wide text-dim">
          <tr>
            <th className="px-1.5 py-1 text-start font-semibold">
              {t("weather.col.time")}
            </th>
            <th className="px-1.5 py-1 text-start font-semibold" />
            <th className="px-1.5 py-1 text-start font-semibold">
              {t("weather.col.wind")}
            </th>
            <th className="px-1.5 py-1 text-start font-semibold">
              {t("weather.col.gust")}
            </th>
            <th className="px-1.5 py-1 text-start font-semibold">
              {t("weather.col.rain")}
            </th>
            <th className="px-1.5 py-1 text-start font-semibold">
              {t("weather.col.temp")}
            </th>
            <th className="px-1.5 py-1 text-start font-semibold">
              {t("weather.col.cloud")}
            </th>
            <th className="px-1.5 py-1 text-start font-semibold" />
          </tr>
        </thead>
        <tbody>
          {rows.map((h) => {
            const a = assess(h, useWeatherPrefs.getState(), d.aloft, d.kp);
            const why = reasons(t, h, d.aloft, d.kp);
            const Icon = symbolIcon(h.symbol);
            return (
              <tr
                key={h.t}
                className="border-t border-line/40"
                title={why.join("\n")}
              >
                <Cell>{fmtHour(h.t)}</Cell>
                <Cell>
                  <Icon size={14} className="text-muted" />
                </Cell>
                <Cell>
                  <span className="inline-flex items-center gap-1">
                    <WindArrow from={h.wind_from} speed={h.wind} />
                    {h.wind !== null ? fmtWindSpeed(h.wind) : "—"}
                    {h.wind_from !== null && (
                      <span className="text-dim">
                        {fmtWindFrom(h.wind_from)}
                      </span>
                    )}
                  </span>
                </Cell>
                <Cell>{h.gust !== null ? fmtWindSpeed(h.gust) : "—"}</Cell>
                <Cell>
                  {(h.rain ?? 0).toFixed(1)}{" "}
                  <span className="text-dim">
                    {h.rain_prob !== null ? isolate(`${Math.round(h.rain_prob)}%`) : ""}
                  </span>
                </Cell>
                <Cell>
                  {h.temp !== null ? fmtUnit("temp", h.temp, 0) : "—"}
                </Cell>
                <Cell>
                  {h.cloud !== null ? isolate(`${Math.round(h.cloud)}%`) : "—"}
                </Cell>
                <Cell>
                  <VerdictChip v={a.verdict} small />
                </Cell>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function AloftTable({ a, at }: { a: Aloft; at: number }) {
  const { t } = useTranslation();
  const i = aloftIndex(a, at);
  return (
    <table className="w-full text-[11.5px]">
      <tbody>
        {[...a.levels].reverse().map((l) => {
          const ht = l.height[i];
          const agl =
            ht === null || ht === undefined
              ? null
              : l.agl
                ? ht
                : ht - (a.elevation ?? 0);
          const sp = l.speed[i] ?? null;
          const fr = l.from[i] ?? null;
          return (
            <tr key={l.level} className="border-t border-line/40">
              <Cell className="text-muted">{levelName(t, l.level)}</Cell>
              <Cell className="text-dim">
                {agl !== null && !l.agl
                  ? t("weather.aboveGround", {
                      h: fmtUnit("alt", Math.max(0, agl), 0),
                    })
                  : ""}
              </Cell>
              <Cell>
                <span className="inline-flex items-center gap-1">
                  <WindArrow from={fr} speed={sp} />
                  {sp !== null ? fmtWindSpeed(sp) : "—"}
                </span>
              </Cell>
              <Cell className="text-dim">
                {fr !== null ? fmtWindFrom(fr) : ""}
              </Cell>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

function KpRow({ kp }: { kp: Kp }) {
  const { t } = useTranslation();
  const maxKp = useWeatherPrefs((p) => p.maxKp);
  const now = Date.now() / 1000;
  const slots = kp.series.filter((s) => s[0] + 3 * 3600 > now).slice(0, 8);
  return (
    <div className="flex items-end gap-3">
      <div className="leading-tight">
        <div
          className="num text-[18px] font-semibold"
          style={{ color: kp.now >= maxKp ? VERDICT_COLOR.caution : undefined }}
        >
          {kp.now.toFixed(1)}
        </div>
        <div className="text-[10px] text-dim">{t("weather.kpNow")}</div>
      </div>
      <div
        className="flex-1 flex items-end gap-[3px] h-8"
        aria-label={t("weather.kpNext", { v: kp.max24.toFixed(1) })}
      >
        {slots.map((s) => (
          <div
            key={s[0]}
            className="flex-1 rounded-t-sm"
            style={{
              height: `${Math.max(8, (s[1] / 9) * 100)}%`,
              background:
                s[1] >= maxKp
                  ? VERDICT_COLOR.caution
                  : s[1] >= 4
                    ? "#a3a3a3"
                    : "#525252",
              opacity: s[2] ? 0.7 : 1,
            }}
            title={`${fmtHour(s[0])} · Kp ${s[1].toFixed(1)}`}
          />
        ))}
      </div>
      <div className="text-[10.5px] text-muted max-w-[120px] leading-snug">
        {t("weather.kpNext", { v: kp.max24.toFixed(1) })}
      </div>
    </div>
  );
}

export function WeatherBriefCard() {
  const { t } = useTranslation();
  const at = useBriefCard((s) => s.at);
  const e = useBrief(at?.lat ?? null, at?.lon ?? null);
  useWeatherPrefs();
  const [tab, setTab] = useState<"hours" | "aloft">("hours");
  useEffect(() => {
    const onKey = (ev: KeyboardEvent) =>
      ev.key === "Escape" && useBriefCard.setState({ at: null });
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  if (!at) return null;
  const d = e?.data ?? null;
  const now = Date.now() / 1000;
  const h = d?.surface ? hourAt(d.surface, now) : null;
  const a =
    h && d ? assess(h, useWeatherPrefs.getState(), d.aloft, d.kp) : null;
  const why = h && d ? reasons(t, h, d.aloft, d.kp) : [];
  const close = () => useBriefCard.setState({ at: null });
  const Icon = h ? symbolIcon(h.symbol) : CloudSun;
  return (
    <div
      role="dialog"
      aria-label={t("weather.briefing")}
      data-testid="weather-brief"
      className="fixed z-1900 end-14 top-16 panel bg-panel shadow-2xl w-[520px] max-w-[calc(100vw-80px)] text-[12px]"
    >
      <div className="flex items-center gap-2.5 px-3.5 pt-3 pb-2 border-b border-line/70">
        <CloudSun size={15} className="text-primary" />
        <div className="flex-1 min-w-0 leading-tight">
          <div className="text-[13.5px] font-semibold">
            {t("weather.briefing")}
            {at.label ? ` · ${at.label}` : ""}
          </div>
          <div className="text-[10.5px] text-dim num truncate">
            {fmtLatLon(at.lat, at.lon).replace(/(\.\d{5})\d+/g, "$1")}
          </div>
        </div>
        <button
          className="text-dim hover:text-fg"
          title={t("weather.refresh")}
          onClick={() => void loadBrief(at.lat, at.lon, true)}
        >
          <RefreshCw size={14} className={e?.loading ? "animate-spin" : ""} />
        </button>
        <button
          className="text-dim hover:text-fg"
          onClick={close}
          aria-label={t("common.close")}
        >
          <X size={15} />
        </button>
      </div>
      {!d ? (
        <div className="px-3.5 py-6 text-center text-dim">
          <span title={e?.error ?? undefined}>
            {e?.error ? failedText(t, e.error) : t("weather.loading")}
          </span>
        </div>
      ) : (
        <>
          {h && a ? (
            <div className="px-3.5 py-2.5 flex items-center gap-3 border-b border-line/60">
              <Icon size={30} className="text-muted shrink-0" />
              <div className="flex-1 min-w-0">
                <div className="flex items-center gap-2 num text-[16px] font-semibold">
                  <WindArrow from={h.wind_from} speed={h.wind} size={16} />
                  {h.wind !== null ? fmtWindSpeed(h.wind) : "—"}
                  {h.gust !== null && (
                    <span className="text-[12px] text-muted font-normal">
                      {t("weather.gustShort", { v: fmtWindSpeed(h.gust) })}
                    </span>
                  )}
                  <span className="text-[13px] font-normal text-muted">
                    {h.temp !== null ? fmtUnit("temp", h.temp, 0) : ""}
                  </span>
                </div>
                <div className="text-[11px] text-muted leading-snug">
                  {why.length ? why.join(" · ") : t("weather.allWithin")}
                </div>
              </div>
              <VerdictChip v={a.verdict} />
            </div>
          ) : (
            <div
              className="px-3.5 py-2 text-warn border-b border-line/60"
              title={d.surface_error ?? undefined}
            >
              {failedText(t, d.surface_error)}
            </div>
          )}
          <div className="flex items-center gap-1 px-3.5 pt-2">
            <div className="seg">
              <button data-on={tab === "hours"} onClick={() => setTab("hours")}>
                {t("weather.tabHours")}
              </button>
              <button data-on={tab === "aloft"} onClick={() => setTab("aloft")}>
                {t("weather.tabAloft")}
              </button>
            </div>
          </div>
          <div className="px-2 py-1.5">
            {tab === "hours" ? (
              d.surface ? (
                <Hourly d={d} />
              ) : (
                <p
                  className="px-1.5 text-warn"
                  title={d.surface_error ?? undefined}
                >
                  {failedText(t, d.surface_error)}
                </p>
              )
            ) : d.aloft ? (
              <AloftTable a={d.aloft} at={now} />
            ) : (
              <p
                className="px-1.5 text-warn"
                title={d.aloft_error ?? undefined}
              >
                {failedText(t, d.aloft_error)}
              </p>
            )}
          </div>
          <div className="px-3.5 py-2 border-t border-line/60">
            <div className="text-[10px] font-semibold uppercase tracking-wider text-dim mb-1">
              {t("weather.kpTitle")}
            </div>
            {d.kp ? (
              <KpRow kp={d.kp} />
            ) : (
              <p className="text-warn" title={d.kp_error ?? undefined}>
                {failedText(t, d.kp_error)}
              </p>
            )}
          </div>
          <p className="px-3.5 pb-2.5 text-[10px] text-dim">
            {t("weather.briefSources")}
          </p>
        </>
      )}
    </div>
  );
}
