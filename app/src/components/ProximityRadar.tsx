// Proximity radar gadget: what the vehicle's proximity sensors see around it,
// nose up (or north up), with the autopilot's avoidance margin and state.
// Lives in a gadget frame, so the layout manager places it and it can be
// locked and popped out. Data comes from lib/proximity.ts (polled while open);
// what the sensors see and what avoidance does is decided in the core.
import { useContext, useEffect } from "react";
import { useTranslation } from "react-i18next";
import { EXAMPLE_PROXIMITY, ExampleValues } from "../lib/gadgetExample";
import { ArrowDown, ArrowUp, Compass, Lock, Palette, LockOpen, Radar, Ruler, Trash2 } from "lucide-react";
import type { ProximityView } from "../lib/core";
import { LEVEL_COLOR, arcPath, directionKey, hasData, radarRange, rings, sectorLevel, stateTone, useProximity, watchProximity, wedgePath } from "../lib/proximity";
import { fmtNum, fmtUnit, useUnits } from "../lib/units";
import type { GadgetCfg } from "../lib/store";
import { detailScale } from "../lib/gadgetLook";
import { Item, MenuBox, Sep, MoveItems, type MoveTo } from "./GadgetMenu";

export type RadarMenuAt = { x: number; y: number };

export interface RadarFrame {
  /** Open the gadget appearance panel. */
  appearance: () => void;
  moves?: MoveTo[];
  toggleLock: () => void;
  remove: () => void;
  update: (p: Partial<GadgetCfg>) => void;
}

const C = 100; // centre of the 200 x 200 view box
const R = 92; // outer ring

const TONE: Record<string, string> = {
  bad: "bg-bad/90 text-white",
  warn: "bg-warn/20 text-warn",
  ok: "bg-ok/15 text-ok",
  dim: "bg-raised text-dim",
};

export function ProximityRadar({ g, frame, menu, setMenu, returnFocus }: { g: GadgetCfg; frame: RadarFrame; menu: RadarMenuAt | null; setMenu: (m: RadarMenuAt | null) => void; returnFocus: () => void }) {
  const { t } = useTranslation();
  useUnits((u) => u.dist);
  const view = useProximity((s) => s.view);
  const v = useContext(ExampleValues) ? EXAMPLE_PROXIMITY : view;
  useEffect(() => watchProximity(), []);
  const a = v?.avoidance;
  const state = a?.supported ? a.state : null;
  const tone = state ? stateTone(state) : "dim";

  return (
    <div className="absolute inset-0 flex flex-col text-[11.5px]" onContextMenu={(e) => (e.preventDefault(), e.stopPropagation(), setMenu({ x: e.clientX, y: e.clientY }))}>
      <div className="flex items-center gap-1.5 h-7 px-2.5 shrink-0">
        <Radar size={12} className="text-primary shrink-0" />
        <span className="text-[10px] font-semibold uppercase tracking-[0.08em] text-dim truncate" data-gl="title">
          {t("proximity.title")}
        </span>
        {state && (
          <span
            data-avoid-state={state}
            data-gl="detail"
            className={`ms-auto rounded px-1.5 leading-[16px] text-[10px] font-semibold uppercase tracking-wider whitespace-nowrap ${TONE[tone]} ${state === "holding" ? "animate-pulse" : ""}`}
            title={a?.margin != null ? t(`proximity.avoidHelp.${a.behaviour}`, { margin: fmtUnit("dist", a.margin) }) : undefined}
          >
            {t(`proximity.state.${state}`)}
          </span>
        )}
      </div>
      <div className="relative flex-1 min-h-0">
        <RadarSvg v={v} range={g.max} northUp={!!g.northUp} textScale={detailScale(g.look)} />
        {!hasData(v) && (
          <div className="absolute inset-0 grid place-items-center pointer-events-none">
            <span className="max-w-[70%] text-center leading-snug text-dim bg-[color-mix(in_oklch,var(--panel),transparent_25%)] rounded px-2 py-1">{emptyText(t, v)}</span>
          </div>
        )}
      </div>
      <Footer v={v} />
      {menu && <RadarMenu g={g} at={menu} frame={frame} onClose={() => setMenu(null)} returnFocus={returnFocus} />}
    </div>
  );
}

function emptyText(t: (k: string) => string, v: ProximityView | null): string {
  if (!v?.sysid) return t("proximity.noVehicle");
  if (v.sensor_healthy === false) return t("proximity.sensorSilent");
  if (v.avoidance.sensor_configured === false) return t("proximity.noSensor");
  return t("proximity.noData");
}

function RadarSvg({ v, range: fixed, northUp, textScale = 1 }: { v: ProximityView | null; range?: number; northUp: boolean; textScale?: number }) {
  const data = hasData(v);
  const range = data ? radarRange(v, fixed) : (fixed ?? 10);
  const scale = (d: number) => Math.min(R, (Math.max(0, d) / range) * R);
  const margin = v?.avoidance.margin ?? null;
  const turn = northUp && v ? v.heading : 0;
  const ringList = rings(range);
  return (
    <svg viewBox="0 0 200 200" className="absolute inset-0 w-full h-full" aria-hidden>
      <defs>
        <pattern id="prx-blind" width="5" height="5" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
          <line x1="0" y1="0" x2="0" y2="5" stroke="var(--line)" strokeWidth="1.4" />
        </pattern>
        <radialGradient id="prx-bg">
          <stop offset="0%" stopColor="var(--primary)" stopOpacity="0.07" />
          <stop offset="100%" stopColor="var(--primary)" stopOpacity="0" />
        </radialGradient>
      </defs>
      <circle cx={C} cy={C} r={R} fill="url(#prx-bg)" stroke="var(--line)" strokeWidth="1" />
      {ringList.slice(0, -1).map((r) => (
        <circle key={r} cx={C} cy={C} r={scale(r)} fill="none" stroke="var(--line)" strokeWidth="0.75" strokeDasharray="2 3" />
      ))}
      <line x1={C} y1={C - R} x2={C} y2={C + R} stroke="var(--line)" strokeWidth="0.5" opacity="0.6" />
      <line x1={C - R} y1={C} x2={C + R} y2={C} stroke="var(--line)" strokeWidth="0.5" opacity="0.6" />
      {ringList.map((r) => {
        const p = scale(r) * Math.SQRT1_2;
        return (
          <text key={r} x={C + p + 2} y={C - p - 2} fontSize={8 * textScale} fill="var(--muted)" className="num">
            {fmtNum("dist", r, 0)}
          </text>
        );
      })}
      {data && (
        <g transform={`rotate(${turn} ${C} ${C})`} data-sectors={v.sectors.length}>
          {v.sectors.map((s, i) => {
            const gap = s.width >= 20 ? 2 : 0.4;
            const a0 = s.angle - s.width / 2 + gap;
            const a1 = s.angle + s.width / 2 - gap;
            const lvl = sectorLevel(s, margin);
            if (lvl === "unknown") return <path key={i} d={wedgePath(C, C, R * 0.18, R, a0, a1)} fill="url(#prx-blind)" opacity="0.55" />;
            if (lvl === "clear") return <path key={i} d={arcPath(C, C, R - 1.5, a0, a1)} fill="none" stroke="var(--muted)" strokeOpacity="0.35" strokeWidth="2" />;
            const r = scale(s.distance!);
            const col = LEVEL_COLOR[lvl];
            return (
              <g key={i} data-level={lvl}>
                <path d={wedgePath(C, C, r, R, a0, a1)} fill={col} fillOpacity={lvl === "ok" ? 0.12 : 0.22} />
                <path d={arcPath(C, C, Math.max(r, 2), a0, a1)} fill="none" stroke={col} strokeWidth={s.width >= 20 ? 4 : 3} strokeLinecap="round" />
              </g>
            );
          })}
        </g>
      )}
      {margin !== null && margin > 0 && margin < range && <circle cx={C} cy={C} r={scale(margin)} fill="none" stroke="var(--bad)" strokeOpacity="0.7" strokeWidth="1" strokeDasharray="3 2.5" />}
      {northUp ? (
        <>
          <text x={C} y={C - R + 9} fontSize={8 * textScale} textAnchor="middle" fill="var(--muted)" fontWeight="600">
            N
          </text>
          <g transform={`rotate(${v?.heading ?? 0} ${C} ${C})`}>
            <Vehicle />
          </g>
        </>
      ) : (
        <Vehicle />
      )}
    </svg>
  );
}

function Vehicle() {
  return <path d={`M${C} ${C - 8}L${C + 6} ${C + 6}L${C} ${C + 3}L${C - 6} ${C + 6}Z`} fill="var(--fg)" stroke="var(--panel)" strokeWidth="1" strokeLinejoin="round" />;
}

function Footer({ v }: { v: ProximityView | null }) {
  const { t } = useTranslation();
  const c = v?.closest;
  const lvl = c ? sectorLevel({ known: true, distance: c.distance }, v!.avoidance.margin) : "clear";
  return (
    <div className="flex items-center gap-2 min-h-8 px-2.5 shrink-0 border-t border-line/50">
      {c ? (
        <span className="flex items-baseline gap-1.5 min-w-0" data-closest={c.distance.toFixed(1)}>
          <span className="num text-[15px] font-semibold" style={{ color: LEVEL_COLOR[lvl] }} data-gl="value" data-gl-tone>
            {fmtUnit("dist", c.distance)}
          </span>
          <span className="text-dim truncate" data-gl="label">
            {t(`proximity.dir.${directionKey(c.angle)}`)}
          </span>
        </span>
      ) : (
        <span className="text-dim" data-gl="label">
          {hasData(v) ? t("proximity.clear") : "–"}
        </span>
      )}
      <span className="ms-auto flex items-center gap-2 text-dim num" data-gl="detail">
        {v?.up != null && (
          <span className="flex items-center gap-0.5" title={t("proximity.up")}>
            <ArrowUp size={10} />
            {fmtUnit("dist", v.up)}
          </span>
        )}
        {v?.down != null && (
          <span className="flex items-center gap-0.5" title={t("proximity.down")}>
            <ArrowDown size={10} />
            {fmtUnit("dist", v.down)}
          </span>
        )}
      </span>
    </div>
  );
}

const RANGES = [0, 5, 10, 20, 50];

function RadarMenu({ g, at, frame, onClose, returnFocus }: { g: GadgetCfg; at: RadarMenuAt; frame: RadarFrame; onClose: () => void; returnFocus: () => void }) {
  const { t } = useTranslation();
  const run = (f: () => void) => () => {
    onClose();
    f();
  };
  return (
    <MenuBox at={at} label={t("proximity.title")} onClose={onClose} returnFocus={returnFocus}>
      <Item icon={Compass} onClick={run(() => frame.update({ northUp: !g.northUp || undefined }))}>
        {g.northUp ? t("proximity.noseUp") : t("proximity.northUp")}
      </Item>
      {RANGES.map((r) => (
        <Item key={r} icon={Ruler} onClick={run(() => frame.update({ max: r || undefined }))}>
          {r ? t("proximity.rangeFixed", { range: fmtUnit("dist", r, 0) }) : t("proximity.rangeAuto")}
          {(g.max ?? 0) === r && <span className="ms-auto text-primary">✓</span>}
        </Item>
      ))}
      <Sep />
      <Item icon={Palette} onClick={run(frame.appearance)}>
        {t("gadgetLook.open")}
      </Item>
      <MoveItems moves={frame.moves} run={run} />
      <Item icon={g.locked ? LockOpen : Lock} onClick={run(frame.toggleLock)}>
        {g.locked ? t("gadget.unlock") : t("gadget.lock")}
      </Item>
      <Sep />
      <Item icon={Trash2} danger onClick={run(frame.remove)}>
        {t("proximity.remove")}
        <span className="kbd ms-auto">Del</span>
      </Item>
    </MenuBox>
  );
}
