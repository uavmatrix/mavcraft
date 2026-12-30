// Terrain profile strip in the Plan drawer: ground along the route (filled)
// and the planned altitude (line), with waypoint ticks and red stretches where
// the route comes closer to the ground than the minimum clearance.
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { AlertTriangle } from "lucide-react";
import type { MissionItem } from "../lib/core";
import { fmtDistance } from "../lib/geo";
import { useVehicleHomeKey } from "../lib/homeItem";
import { groundElevation } from "../lib/offline";
import { niceStep } from "../lib/heightChart";
import { computeProfile, groundMissing, inFrame, useFlightKey, useMissingGround, useProfileCursor, useProfilePrefs, type Profile, type ProfileFrame } from "../lib/terrainProfile";
import { fmtNum, fromDisplay, toDisplay, unitOf, useUnits } from "../lib/units";
import { useApp } from "../lib/store";
import { legClearance, lowSamples, topsFor, useBuildingTops } from "../lib/clearance";
import { useMap3d } from "../lib/map3d";

const H = 118;
const PAD = { l: 44, r: 10, t: 8, b: 16 };
const FRAMES: ProfileFrame[] = ["rel", "amsl", "agl"];

export function TerrainProfile({ items, onSelect }: { items: MissionItem[]; onSelect: (seq: number) => void }) {
  const { t } = useTranslation();
  useUnits((u) => `${u.alt}${u.dist}`);
  const frame = useProfilePrefs((p) => p.frame);
  const minClearance = useProfilePrefs((p) => p.minClearance);
  const provider = useApp((s) => s.settings.elevationProvider);
  const [profile, setProfile] = useState<Profile | null>(null);
  const [busy, setBusy] = useState(false);
  const [hover, setHover] = useState<number | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const [w, setW] = useState(600);
  const vHome = useVehicleHomeKey();

  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setW(Math.max(200, Math.round(e.contentRect.width))));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Recompute after edits settle; a newer run wins. Also for another vehicle: it may fly home and to a landing another way.
  const flight = useFlightKey();
  const retry = useMissingGround(profile);
  const turn = useRef(0);
  useEffect(() => {
    const my = ++turn.current;
    const timer = window.setTimeout(async () => {
      setBusy(true);
      const p = await computeProfile(items, minClearance, groundElevation).catch(() => null);
      if (my === turn.current) {
        setProfile(p);
        setBusy(false);
      }
    }, 250);
    return () => window.clearTimeout(timer);
  }, [items, minClearance, provider, vHome, flight, retry]);

  useEffect(() => () => useProfileCursor.setState({ at: null }), []);

  // Building tops, when the 3D view measured them for this route.
  const buildings = useMap3d((s) => s.buildings);
  const tops = useBuildingTops((st) => topsFor(profile, st, buildings));
  const legs = useMemo(() => (profile ? legClearance(profile, tops, minClearance, (seq) => items[seq]?.z ?? 0) : []), [profile, tops, minClearance, items]);

  const missing = !!profile && profile.total > 0 && groundMissing(profile);

  const chart = useMemo(() => {
    if (!profile || profile.total <= 0) return null;
    const v = inFrame(profile, frame);
    // Building tops in the same frame as the ground (only where they stand above it).
    const bTop = profile.ground.map((g, i) => {
      const b = tops?.[i] ?? null;
      if (b === null || g === null || b <= g + 0.5) return null;
      const vg = v.ground[i];
      return vg === null ? null : vg + (b - g);
    });
    const all = [...v.ground, ...v.planned, ...bTop].filter((x): x is number => x !== null);
    if (!all.length) return { v, sx: () => 0, sy: () => 0, ticks: [] as number[], ground: "", plan: "", bad: [] as string[], bld: "" };
    let lo = Math.min(...all);
    let hi = Math.max(...all);
    const span = Math.max(10, hi - lo);
    lo -= span * 0.08;
    hi += span * 0.12;
    const iw = w - PAD.l - PAD.r;
    const ih = H - PAD.t - PAD.b;
    const sx = (d: number) => PAD.l + (d / profile.total) * iw;
    const sy = (a: number) => PAD.t + (1 - (a - lo) / (hi - lo)) * ih;
    const s = profile.samples;
    // Ground: a filled area, broken where heights are unknown.
    let ground = "";
    let run: string[] = [];
    const flush = (endD: number) => {
      if (run.length > 1) ground += `M${run[0].split(",")[0]},${sy(lo)}L${run.join("L")}L${sx(endD)},${sy(lo)}Z`;
      run = [];
    };
    s.forEach((p, i) => {
      const g = v.ground[i];
      if (g === null) flush(s[Math.max(0, i - 1)].d);
      else run.push(`${sx(p.d).toFixed(1)},${sy(g).toFixed(1)}`);
    });
    flush(s[s.length - 1].d);
    // Buildings: bars from the ground up to their tops.
    let bld = "";
    s.forEach((p, i) => {
      const b = bTop[i];
      const g = v.ground[i];
      if (b === null || g === null) return;
      const x0 = sx(Math.max(0, p.d - profile.total / 600));
      const x1 = sx(Math.min(profile.total, p.d + profile.total / 600));
      bld += `M${x0.toFixed(1)},${sy(g).toFixed(1)}V${sy(b).toFixed(1)}H${x1.toFixed(1)}V${sy(g).toFixed(1)}Z`;
    });
    // Planned path, and the stretches under the minimum clearance.
    const low = lowSamples(profile, tops, minClearance);
    let plan = "";
    let pen = false;
    const bad: string[] = [];
    let badRun = "";
    s.forEach((p, i) => {
      const a = v.planned[i];
      if (a === null) {
        pen = false;
        return;
      }
      const pt = `${sx(p.d).toFixed(1)},${sy(a).toFixed(1)}`;
      plan += `${pen ? "L" : "M"}${pt}`;
      pen = true;
      if (low[i]) badRun += `${badRun ? "L" : "M"}${pt}`;
      else if (badRun) {
        bad.push(badRun + `L${pt}`);
        badRun = "";
      }
    });
    if (badRun) bad.push(badRun);
    const step = niceStep((hi - lo) / 3);
    const ticks: number[] = [];
    for (let y = Math.ceil(lo / step) * step; y <= hi; y += step) ticks.push(y);
    return { v, sx, sy, ticks, ground, plan, bad, bld };
  }, [profile, frame, w, minClearance, tops]);

  const onMove = (e: React.MouseEvent<SVGSVGElement>) => {
    if (!profile || !chart) return;
    const r = e.currentTarget.getBoundingClientRect();
    const d = ((e.clientX - r.left - PAD.l) / (w - PAD.l - PAD.r)) * profile.total;
    if (d < 0 || d > profile.total) return leave();
    let best = 0;
    for (let i = 1; i < profile.samples.length; i++) if (Math.abs(profile.samples[i].d - d) < Math.abs(profile.samples[best].d - d)) best = i;
    setHover(best);
    const sm = profile.samples[best];
    useProfileCursor.setState({ at: { lat: sm.lat, lon: sm.lon } });
  };
  const leave = () => {
    setHover(null);
    useProfileCursor.setState({ at: null });
  };

  const hv = hover !== null && profile && chart ? hover : null;
  const hg = hv !== null ? profile!.ground[hv] : null;
  const hp = hv !== null ? profile!.planned[hv] : null;

  const drawn = !!chart?.ticks.length;

  return (
    <div className="shrink-0 border-b border-line flex text-[10.5px]" style={{ height: H }}>
      <div className="w-[150px] shrink-0 border-e border-line px-2 py-1.5 flex flex-col gap-1">
        <b className="text-xs">{t("profile.title")}</b>
        <div className="flex shrink-0 rounded border border-line overflow-hidden">
          {FRAMES.map((f) => (
            <button
              key={f}
              className={`flex-1 h-5 ${frame === f ? "bg-primary/20 text-fg" : "text-dim hover:text-fg"}`}
              onClick={() => useProfilePrefs.getState().set({ frame: f })}
              title={t(`profile.frameHint.${f}`)}
            >
              {t(`profile.frame.${f}`)}
            </button>
          ))}
        </div>
        {!profile?.surface && (
          <label className="flex items-center gap-1 text-dim" title={t("profile.minClearanceHint")}>
            {t("profile.minClearance")}
            <input
              className="input h-5 w-10 px-1 num text-end text-[10.5px]"
              type="number"
              min={0}
              value={Math.round(toDisplay("alt", minClearance))}
              onChange={(e) => {
                const n = Number(e.target.value);
                if (isFinite(n) && n >= 0) useProfilePrefs.getState().set({ minClearance: fromDisplay("alt", n) });
              }}
            />
            {unitOf("alt")}
          </label>
        )}
        {profile && legs.length > 0 ? (
          <button className="flex items-center gap-1 text-bad text-start" onClick={() => onSelect(legs[0].seq)} title={t("profile.warnHint")}>
            <AlertTriangle size={11} className="shrink-0" />
            {t("profile.warn", { count: legs.length, clearance: fmtNum("alt", Math.min(...legs.map((x) => x.clearance)), 0), unit: unitOf("alt") })}
          </button>
        ) : (
          profile && profile.total > 0 && !profile.surface && (missing ? drawn && <span className="text-warn line-clamp-2" title={t("planList.height.unchecked")}>{t("planList.height.unchecked")}</span> : <span className="text-ok">{t("profile.clear")}</span>)
        )}
      </div>
      <div ref={box} className="relative flex-1 min-w-0">
        {provider === "off" ? (
          <p className="p-3 text-dim">{t("profile.noElevation")}</p>
        ) : missing && !drawn ? (
          <p className="p-3 text-dim">
            {!profile?.surface && <span className="block text-warn">{t("planList.height.unchecked")}</span>}
            {t("terrain.why.noData")}
          </p>
        ) : !profile || !chart || profile.total <= 0 ? (
          <p className="p-3 text-dim">{busy ? t("profile.loading") : t("profile.empty")}</p>
        ) : (
          <svg width={w} height={H} className="block select-none" onMouseMove={onMove} onMouseLeave={leave}>
            {chart.ticks.map((y) => (
              <g key={y}>
                <line x1={PAD.l} x2={w - PAD.r} y1={chart.sy(y)} y2={chart.sy(y)} stroke="var(--line)" strokeWidth={1} />
                <text x={PAD.l - 4} y={chart.sy(y) + 3} textAnchor="end" className="fill-(--dim) num" fontSize={9.5}>
                  {fmtNum("alt", y, 0)}
                </text>
              </g>
            ))}
            <path d={chart.ground} fill="color-mix(in oklab, var(--muted) 28%, transparent)" stroke="var(--muted)" strokeWidth={1} />
            {chart.bld && <path d={chart.bld} fill="color-mix(in oklab, var(--muted) 55%, transparent)" />}
            <path d={chart.plan} fill="none" stroke="var(--route)" strokeWidth={1.8} />
            {chart.bad.map((d, i) => (
              <path key={i} d={d} fill="none" stroke="var(--bad)" strokeWidth={3} strokeLinecap="round" />
            ))}
            {profile.vertices.map((v, k) => {
              const a = chart.v.planned[profile.samples.findIndex((s) => s.to === k && s.d >= v.d - 0.01)] ?? null;
              if (v.seq === 0 || a === null) return null;
              return (
                <g key={k} className="cursor-pointer" onClick={() => onSelect(v.seq)}>
                  <line x1={chart.sx(v.d)} x2={chart.sx(v.d)} y1={chart.sy(a)} y2={H - PAD.b} stroke="var(--route)" strokeOpacity={0.35} />
                  <circle cx={chart.sx(v.d)} cy={chart.sy(a)} r={6.5} fill="var(--route)" />
                  <text x={chart.sx(v.d)} y={chart.sy(a) + 3} textAnchor="middle" fontSize={8.5} fontWeight={700} fill="#fff">
                    {v.seq}
                  </text>
                </g>
              );
            })}
            <text x={PAD.l} y={H - 4} className="fill-(--dim) num" fontSize={9.5}>
              0
            </text>
            <text x={w - PAD.r} y={H - 4} textAnchor="end" className="fill-(--dim) num" fontSize={9.5}>
              {fmtDistance(profile.total)}
            </text>
            {hv !== null && (
              <line x1={chart.sx(profile.samples[hv].d)} x2={chart.sx(profile.samples[hv].d)} y1={PAD.t} y2={H - PAD.b} stroke="var(--fg)" strokeOpacity={0.5} pointerEvents="none" />
            )}
          </svg>
        )}
        {hv !== null && (
          <div className="absolute top-1 end-2 px-2 py-0.5 rounded bg-panel/90 border border-line num pointer-events-none flex gap-2">
            <span>{fmtDistance(profile!.samples[hv].d)}</span>
            <span className="text-dim">{t("profile.ground")}</span>
            <span>{hg !== null ? `${fmtNum("alt", hg, 0)} ${unitOf("alt")}` : "—"}</span>
            {!profile!.surface && (
              <>
                <span className="text-dim">{t("profile.clearance")}</span>
                <span className={hp !== null && hg !== null && hp - hg < minClearance ? "text-bad" : ""}>{hp !== null && hg !== null ? `${fmtNum("alt", hp - hg, 0)} ${unitOf("alt")}` : "—"}</span>
              </>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
