// Details for the aircraft picked on the map: identity, the numbers that
// matter, and an altitude profile from its trail. Updates twice a second.
import { useTranslation } from "react-i18next";
import { Crosshair, X } from "lucide-react";
import { fmtDistance } from "../lib/geo";
import { signedFixed } from "../lib/units";
import { useRef } from "react";
import { live, useApp } from "../lib/store";
import { useBlocker } from "../lib/placement";
import { DROP_MS, NET_PROVIDERS, THREAT_COLOR, activeNetProvider, altColor, emitterKey, fmtRelAlt, targetName, trails } from "../lib/traffic";
import { isolate } from "../lib/bidi";
import { locale } from "../lib/locale";

const KT = 0.514444;
const FT = 0.3048;

function Stat({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div className="px-2.5 py-1.5">
      <small className="block text-[10px] uppercase tracking-wider text-dim">{label}</small>
      <b className="num text-[15px] font-semibold leading-tight">{value}</b>
      {sub && <span className="block num text-[10px] text-muted leading-tight">{sub}</span>}
    </div>
  );
}

/** Altitude over the trail, as a small filled profile. */
function Profile({ icao }: { icao: string }) {
  const { t } = useTranslation();
  const pts = (trails.get(icao) ?? []).filter((p) => p.alt !== null);
  if (pts.length < 2) return null;
  const W = 236;
  const H = 38;
  const t0 = pts[0].t;
  const span = Math.max(1, pts[pts.length - 1].t - t0);
  const alts = pts.map((p) => p.alt as number);
  let lo = Math.min(...alts);
  let hi = Math.max(...alts);
  if (hi - lo < 50) {
    lo -= 25;
    hi += 25;
  }
  const xy = pts.map((p) => [((p.t - t0) / span) * W, H - 3 - (((p.alt as number) - lo) / (hi - lo)) * (H - 6)] as const);
  // Pieces in the trail's colours, so the profile also reads as its key.
  const parts: { color: string; from: number; to: number }[] = [];
  for (let i = 1; i < pts.length; i++) {
    const color = altColor(pts[i].ground ? 0 : pts[i].alt);
    const last = parts[parts.length - 1];
    if (last?.color === color) last.to = i;
    else parts.push({ color, from: i - 1, to: i });
  }
  return (
    <div className="px-2.5 pb-2">
      <small className="flex justify-between text-[10px] uppercase tracking-wider text-dim">
        <span>{t("adsb.panel.profile")}</span>
        <span className="num normal-case tracking-normal">
          {Math.round(lo)}–{Math.round(hi)} m · {Math.round(span / 1000)} s
        </span>
      </small>
      <svg width={W} height={H} className="mt-1 block">
        {parts.map(({ color, from, to }) => {
          const line = xy
            .slice(from, to + 1)
            .map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`)
            .join(" ");
          return (
            <g key={from}>
              <polygon points={`${xy[from][0].toFixed(1)},${H} ${line} ${xy[to][0].toFixed(1)},${H}`} fill={color} opacity={0.18} />
              <polyline points={line} fill="none" stroke={color} strokeWidth={1.6} strokeLinejoin="round" strokeLinecap="round" />
            </g>
          );
        })}
      </svg>
    </div>
  );
}

/** "Internet · airplanes.live (delayed)". */
function InternetSource() {
  const { t } = useTranslation();
  const active = useApp((s) => activeNetProvider(s.settings.adsbSource, s.net));
  return <>{t("adsb.source.internet", { name: active ? NET_PROVIDERS[active].name : "" })}</>;
}

export function TrafficPanel() {
  const { t } = useTranslation();
  const a = useApp((s) => s.trafficSelTarget);
  const set = useApp((s) => s.set);
  const box = useRef<HTMLDivElement>(null);
  useBlocker("trafficPanel", box);
  if (!a) return null;
  const lost = a.age_ms >= DROP_MS;
  const close = () => set({ trafficSel: null, trafficSelTarget: null });
  const kind = emitterKey(a.emitter);
  const threat = a.threat !== "none";
  return (
    <div ref={box} className="absolute end-2.5 top-12 z-640 w-[256px] panel overflow-hidden shadow-[0_12px_32px_rgba(0,0,0,.45)]">
      <div className="flex items-start gap-2 px-2.5 pt-2 pb-1.5 border-b border-line" style={{ boxShadow: `inset 3px 0 0 ${threat ? THREAT_COLOR[a.threat] : THREAT_COLOR.none}` }}>
        <div className="flex-1 min-w-0">
          <b className="block text-[17px] leading-tight truncate">{targetName(a)}</b>
          <span className="num text-[10.5px] text-muted">
            {a.icao}
            {kind && ` · ${t(kind)}`}
            {a.squawk !== null && ` · ${t("adsb.tip.squawk")} ${String(a.squawk).padStart(4, "0")}`}
          </span>
        </div>
        <button className="btn btn-ghost h-6 w-6 p-0" title={t("adsb.panel.centre")} onClick={() => (live.panTo = [a.lat, a.lon])}>
          <Crosshair size={13} />
        </button>
        <button className="btn btn-ghost h-6 w-6 p-0" title={t("common.close")} onClick={close}>
          <X size={14} />
        </button>
      </div>
      {(threat || lost || a.on_ground) && (
        <div
          className="px-2.5 py-1 text-[11px] font-semibold"
          style={{ background: lost ? "var(--raised)" : threat ? THREAT_COLOR[a.threat] : "var(--raised)", color: threat && !lost ? (a.threat === "warning" ? "#fff" : "#111") : undefined }}
        >
          {lost ? t("adsb.panel.lost") : threat ? t(a.threat === "warning" ? "adsb.banner.warning" : "adsb.banner.advisory") : t("adsb.onGround")}
          {threat && !lost && a.tcpa !== null && a.tcpa < 120 && ` · ${t("adsb.cpaIn", { s: Math.round(a.tcpa) })}`}
        </div>
      )}
      <div className={`grid grid-cols-2 divide-x divide-line/60 ${lost ? "opacity-50" : ""}`}>
        <Stat label={t("adsb.tip.alt")} value={a.alt === null ? "—" : isolate(`${Math.round(a.alt)} m`)} sub={a.alt === null ? undefined : `${Math.round(a.alt / FT).toLocaleString(locale())} ft`} />
        <Stat label={t("adsb.tip.dalt")} value={fmtRelAlt(a.dalt)} />
      </div>
      <div className={`grid grid-cols-2 divide-x divide-line/60 border-t border-line/60 ${lost ? "opacity-50" : ""}`}>
        <Stat label={t("adsb.tip.speed")} value={a.speed === null ? "—" : `${Math.round(a.speed / KT)} kt`} sub={a.speed === null ? undefined : isolate(`${Math.round(a.speed)} m/s`)} />
        <Stat label={t("adsb.tip.track")} value={a.track === null ? "—" : isolate(`${Math.round(a.track)}°`)} />
      </div>
      <div className={`grid grid-cols-2 divide-x divide-line/60 border-t border-line/60 ${lost ? "opacity-50" : ""}`}>
        <Stat label={t("adsb.tip.climb")} value={a.climb === null ? "—" : isolate(`${signedFixed(a.climb, 1)} m/s`)} />
        <Stat label={t("adsb.tip.dist")} value={a.dist === null ? "—" : fmtDistance(a.dist)} sub={a.bearing === null ? undefined : isolate(`${Math.round(a.bearing)}°`)} />
      </div>
      <div className="border-t border-line/60 pt-1.5">
        <Profile icao={a.icao} />
      </div>
      <div className="flex justify-between px-2.5 py-1.5 border-t border-line/60 text-[10.5px] text-dim">
        <span>{a.source === "internet" ? <InternetSource /> : t(`adsb.source.${a.source}`)}</span>
        <span className="num">{lost ? "—" : t("adsb.panel.age", { s: (a.age_ms / 1000).toFixed(a.age_ms < 10_000 ? 1 : 0) })}</span>
      </div>
    </div>
  );
}

