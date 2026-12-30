// The Plan view's height profile (List layout): the ground under the route,
// the route over it, and every waypoint as a point to drag up or down. Where
// it comes too close to the ground it is yellow (red: into the ground), with
// the height it is at and one button that raises the waypoint just enough.
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { ArrowUpFromLine } from "lucide-react";
import { useApp } from "../../lib/store";
import { useLowLegs } from "../../lib/clearance";
import { blockAt, deliveryBlocks } from "../../lib/delivery";
import { fmtDistance } from "../../lib/geo";
import { heightChart, ticksFor, type Chart, type Mark } from "../../lib/heightChart";
import { useVehicleHomeKey, withVehicleHome } from "../../lib/homeItem";
import { usesAlt } from "../../lib/mission";
import { useDives, useSurfaceVehicle } from "../../lib/surveyState";
import { groundMissing, raiseRow, routeVertices, useProfileCursor, useProfilePrefs, type Profile, type ProfileFrame } from "../../lib/terrainProfile";
import { fmtNum, fromDisplay, toDisplay, unitOf, useUnits } from "../../lib/units";
import { actionGroups, tellingGroups } from "../../lib/heightActions";
import type { MissionItem } from "../../lib/core";
import { commandDef } from "../../lib/missionCommands";
import { ActionIcon, rowValue } from "./actionIcon";
import { wpArrow, wpKind, wpLook } from "../../lib/wpLook";
import { NumInput } from "../../views/PlanView";

const PAD = { l: 60, r: 26, t: 48, b: 24 };
const FRAMES: ProfileFrame[] = ["rel", "amsl", "agl"];
const height = (m: number) => `${fmtNum("alt", m, 0)} ${unitOf("alt")}`;

interface Drag {
  seq: number;
  /** Raised by, metres. */
  dz: number;
  /** The profile it moves on. */
  on: Profile;
  range: { lo: number; hi: number };
  done?: boolean;
}

/** `lead`: what stands at the start of its bar. `empty`: shown while the plan has no route to draw. */
export function HeightProfile({ onSelect, onOpen, lead, empty }: { onSelect: (seq: number) => void; onOpen: (seq: number) => void; lead?: ReactNode; empty?: ReactNode }) {
  const { t } = useTranslation();
  useUnits((u) => `${u.alt}${u.dist}`);
  const items = useApp((s) => s.mission);
  const selected = useApp((s) => s.selectedWp);
  const provider = useApp((s) => s.settings.elevationProvider);
  const { profile: found, tops, legs: lowLegs, mission: checkedFor } = useLowLegs();
  // A leg flown by a jump isn't on this chart: the toolbar's list has it.
  const legs = lowLegs.filter((l) => !l.jump);
  const frame = useProfilePrefs((p) => p.frame);
  const minClearance = useProfilePrefs((p) => p.minClearance);
  const [drag, setDrag] = useState<Drag | null>(null);
  const [hover, setHover] = useState<number | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ w: 900, h: 220 });

  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setSize({ w: Math.max(240, Math.round(e.contentRect.width)), h: Math.max(100, Math.round(e.contentRect.height)) }));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  useEffect(() => () => useProfileCursor.setState({ at: null }), []);

  // A point let go stays where it was dropped until the ground is worked out for the new plan.
  const moving = drag && drag.on === found ? drag : null;
  const profile = useMemo(() => (found && moving ? raiseRow(found, moving.seq, moving.dz) : found), [found, moving]);
  const fresh = checkedFor === items && !moving;
  // The buttons of what the drone does get a strip of their own, so they never cover a point.
  const lane = useMemo(() => (profile && size.h > 130 && actionGroups(items, profile.vertices.map((v) => ({ seq: v.seq, x: 0 })), 0).length ? 24 : 0), [profile, items, size.h]);
  const chart = useMemo(
    () => (profile ? heightChart(profile, { ...size, pad: PAD, frame, minClearance, tops, markW: items.length > 1000 ? 34 : items.length > 100 ? 27 : 22, lane, range: moving?.range }) : null),
    [profile, size, frame, minClearance, tops, lane, moving, items.length],
  );
  const surface = useSurfaceVehicle();
  // Nothing to stay clear of: it drives on the ground, or dives below the water.
  const free = useDives() || surface;
  const blocks = useMemo(() => deliveryBlocks(items), [items]);
  const holds = useMemo(() => new Set(found?.vertices.filter((v) => v.holds).map((v) => v.seq)), [found]);
  /** Whether a row's height can be changed here. */
  const movable = useCallback((seq: number) => !!items[seq] && !surface && usesAlt(items[seq]) && !blockAt(blocks, seq) && !holds.has(seq), [items, blocks, holds, surface]);

  const setZ = (seq: number, z: number) => {
    const s = useApp.getState();
    s.set({ mission: s.mission.map((x, i) => (i === seq ? { ...x, z } : x)), missionDirty: true, selectedWp: seq });
  };
  /** The row's height moved by `dz`, in whole units shown, and never under home. */
  const snapped = (seq: number, dz: number) => {
    const z0 = items[seq].z;
    const z = fromDisplay("alt", Math.round(toDisplay("alt", z0 + dz)));
    return items[seq].frame === 0 || items[seq].frame === 5 ? z : Math.max(Math.min(0, z0), z);
  };

  const startDrag = (seq: number, e: React.PointerEvent) => {
    if (e.button !== 0 || !found || !chart) return;
    e.preventDefault();
    e.stopPropagation();
    (e.currentTarget as Element & { focus?: () => void }).focus?.();
    onSelect(seq);
    if (!movable(seq) || checkedFor !== items) return onOpen(seq);
    const y0 = e.clientY;
    const { mPerPx, lo, hi } = chart;
    let z = items[seq].z;
    let moved = false;
    const move = (ev: PointerEvent) => {
      if (!moved && Math.abs(ev.clientY - y0) < 3) return;
      moved = true;
      z = snapped(seq, (y0 - ev.clientY) * mPerPx);
      setDrag({ seq, dz: z - items[seq].z, on: found, range: { lo, hi } });
    };
    const end = (keep: boolean) => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", cancel);
      window.removeEventListener("keydown", key, true);
      document.body.style.cursor = "";
      // A click, not a drag: its settings.
      if (!moved) return keep ? onOpen(seq) : undefined;
      if (keep && useApp.getState().mission === items && z !== items[seq].z) {
        setDrag({ seq, dz: z - items[seq].z, on: found, range: { lo, hi }, done: true });
        setZ(seq, z);
      } else setDrag(null);
    };
    const up = () => end(true);
    const cancel = () => end(false);
    const key = (ev: KeyboardEvent) => {
      if (ev.key !== "Escape") return;
      ev.preventDefault();
      ev.stopPropagation();
      end(false);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", cancel);
    window.addEventListener("keydown", key, true);
    document.body.style.cursor = "ns-resize";
  };
  const onKey = (seq: number, e: React.KeyboardEvent) => {
    if (e.key === "Enter") return onOpen(seq);
    const step = e.key === "ArrowUp" ? 1 : e.key === "ArrowDown" ? -1 : 0;
    if (!step || !movable(seq)) return;
    e.preventDefault();
    setZ(seq, snapped(seq, step * fromDisplay("alt", e.shiftKey ? 10 : 1)));
  };

  const latest = useRef({ onSelect, onOpen, startDrag, onKey });
  latest.current = { onSelect, onOpen, startDrag, onKey };
  /** The same functions all along, so what they are given to isn't drawn again for them. */
  const [act] = useState<PointActs>(() => ({
    select: (seq) => latest.current.onSelect(seq),
    open: (seq) => latest.current.onOpen(seq),
    drag: (seq, e) => latest.current.startDrag(seq, e),
    key: (seq, e) => latest.current.onKey(seq, e),
  }));

  const onMove = (e: React.MouseEvent) => {
    if (!profile || !chart || (moving && !moving.done)) return;
    const r = box.current!.getBoundingClientRect();
    const d = ((e.clientX - r.left - PAD.l) / (size.w - PAD.l - PAD.r)) * profile.total;
    if (d < 0 || d > profile.total) return leave();
    let best = 0;
    for (let i = 1; i < profile.samples.length; i++) if (Math.abs(profile.samples[i].d - d) < Math.abs(profile.samples[best].d - d)) best = i;
    setHover(best);
    useProfileCursor.setState({ at: { lat: profile.samples[best].lat, lon: profile.samples[best].lon } });
  };
  const leave = () => {
    setHover(null);
    useProfileCursor.setState({ at: null });
  };

  const worst = fresh && legs.length ? legs.reduce((a, b) => (b.clearance < a.clearance ? b : a)) : null;
  const callout = worst && profile && chart ? { x: chart.sx(worst.d), y: calloutY(worst.d) } : null;
  function calloutY(d: number) {
    const i = profile!.samples.findIndex((s) => Math.abs(s.d - d) < 1e-6);
    const v = i < 0 ? null : profile!.planned[i];
    if (v === null) return PAD.t;
    const shown = frame === "amsl" ? v : frame === "rel" ? v - (profile!.homeGround ?? 0) : v - (profile!.ground[i] ?? 0);
    return chart!.sy(shown);
  }

  // Nothing to draw: no route yet (a takeoff and a return stay in one place), or a ground nobody could read.
  const vHome = useVehicleHomeKey();
  const going = useMemo(() => (routeVertices(withVehicleHome(items)).at(-1)?.d ?? 0) > 0, [items, vHome]); // eslint-disable-line react-hooks/exhaustive-deps
  const nothing = provider === "off" ? "profile.noElevation" : !going ? "planList.height.empty" : checkedFor === items && found && groundMissing(found) ? "terrain.why.noData" : "profile.loading";

  const unit = fromDisplay("alt", 1);
  const hv = hover !== null && profile && hover < profile.samples.length && chart ? hover : null;
  const [hg, hp] = hv === null ? [null, null] : [profile!.ground[hv], profile!.planned[hv]];
  const distUnit = distStep(profile?.total ?? 0);

  return (
    <div className="flex-1 min-h-0 flex flex-col" data-testid="height-profile">
      <div className="flex items-center gap-3 ps-3 pe-4 pt-2 text-xs whitespace-nowrap shrink-0">
        {lead}
        <span className="flex-1" />
        {chart && !free && found && groundMissing(found) && hv === null && (
          <span className="text-warn truncate min-w-0" title={t("planList.height.unchecked")}>
            {t("planList.height.unchecked")}
          </span>
        )}
        {/* The place under the pointer: up here, where it covers no point. */}
        {hv !== null && !moving && chart && (
          <div className="num text-[11px] flex gap-2.5 truncate max-lg:hidden">
            <span>{fmtDistance(profile!.samples[hv].d)}</span>
            {!free && (
              <span>
                <span className="text-dim">{t("profile.clearance")}</span> <span className={hp !== null && hg !== null && hp - hg < minClearance ? "text-warn" : ""}>{hp !== null && hg !== null ? height(hp - hg) : "—"}</span>
              </span>
            )}
            <span>
              <span className="text-dim">{t("profile.ground")}</span> {hg !== null ? height(frame === "rel" ? hg - (profile!.homeGround ?? 0) : hg) : "—"}
            </span>
          </div>
        )}
        <div className="seg seg-quiet self-center">
          {FRAMES.map((f) => (
            <button key={f} data-on={frame === f} onClick={() => useProfilePrefs.getState().set({ frame: f })} title={t(`profile.frameHint.${f}`)}>
              {t(`profile.frame.${f}`)}
            </button>
          ))}
        </div>
        {!free && (
          <label className="flex items-center gap-1.5 text-muted self-center" title={t("profile.minClearanceHint")}>
            <svg width="26" height="8" aria-hidden>
              <line x1="1" x2="25" y1="4" y2="4" stroke="currentColor" strokeWidth="1.6" strokeDasharray="4 4" />
            </svg>
            <NumInput className="w-11" dim="alt" digits={0} value={minClearance} onCommit={(v) => v >= 0 && useProfilePrefs.getState().set({ minClearance: v })} />
            {unitOf("alt")} <span className="max-xl:hidden">{t("planList.height.minimum")}</span>
          </label>
        )}
      </div>
      <div ref={box} className="relative flex-1 min-h-0 overflow-hidden" dir="ltr">
        {items.length < 2 && empty ? (
          empty
        ) : provider === "off" || !chart || !profile ? (
          <p className="absolute inset-0 grid place-items-center text-dim px-6 text-center">{t(nothing)}</p>
        ) : (
          <svg width={size.w} height={size.h} className="block select-none absolute inset-0" onMouseMove={onMove} onMouseLeave={leave}>
            <defs>
              <linearGradient id="hp-ground" x1="0" x2="0" y1="0" y2="1">
                <stop offset="0" stopColor="var(--hp-ground-1)" />
                <stop offset="1" stopColor="var(--hp-ground-2)" />
              </linearGradient>
            </defs>
            {ticksFor(chart.lo, chart.hi, Math.max(2, Math.round((size.h - PAD.t - PAD.b) / 44)), unit).map((y) => (
              <g key={y}>
                <line x1={PAD.l} x2={size.w - PAD.r} y1={chart.sy(y)} y2={chart.sy(y)} stroke="var(--line)" />
                <text x={PAD.l - 10} y={chart.sy(y) + 3.5} textAnchor="end" className="fill-(--dim) num" fontSize={10.5}>
                  {fmtNum("alt", y, 0)}
                </text>
              </g>
            ))}
            <path d={chart.curtain} fill="var(--route)" fillOpacity={0.17} />
            <path d={chart.ground} fill="url(#hp-ground)" />
            {chart.buildings && <path d={chart.buildings} fill="var(--hp-ground-1)" />}
            {chart.floor && <path d={chart.floor} fill="none" stroke="var(--muted)" strokeOpacity={0.75} strokeWidth={1.3} strokeDasharray="4 5" />}
            {chart.marks.map((m) => m.y !== null && !m.small && <line key={m.seq} x1={m.x} x2={m.x} y1={m.y} y2={size.h - PAD.b} stroke="var(--route)" strokeOpacity={0.42} strokeWidth={1.2} />)}
            <path d={chart.route} fill="none" stroke="var(--route)" strokeWidth={2.6} strokeLinejoin="round" />
            {chart.low.map((l, i) => (
              <g key={i} style={{ color: l.hits ? "var(--bad)" : "#facc15" }}>
                <path d={l.area} fill="currentColor" fillOpacity={l.hits ? 0.32 : 0.5} />
                <path d={l.line} fill="none" stroke="currentColor" strokeWidth={4.5} strokeLinejoin="round" />
              </g>
            ))}
            {hv !== null && !moving && (
              <g pointerEvents="none">
                <line x1={chart.sx(profile.samples[hv].d)} x2={chart.sx(profile.samples[hv].d)} y1={PAD.t - 12} y2={size.h - PAD.b} stroke="var(--fg)" strokeOpacity={0.45} />
              </g>
            )}
            {callout && <line x1={callout.x} x2={callout.x} y1={34} y2={callout.y} stroke={worst!.clearance < 0 ? "var(--bad)" : "#facc15"} strokeWidth={1.5} pointerEvents="none" />}
            <Points chart={chart} items={items} selected={selected} movable={movable} act={act} />
            {ticksFor(0, profile.total, Math.max(2, Math.round((size.w - PAD.l - PAD.r) / 150)), distUnit.m).map((d) => (
              <text key={d} x={chart.sx(d)} y={size.h - 8} textAnchor={d === 0 ? "start" : chart.sx(d) > size.w - PAD.r - 14 ? "end" : "middle"} className="fill-(--dim) num" fontSize={10.5}>
                {d === 0 ? `0 ${distUnit.name}` : +(d / distUnit.m).toFixed(2)}
              </text>
            ))}
          </svg>
        )}
        {chart && profile && !moving && <Actions chart={chart} items={items} w={size.w} selected={selected} onOpen={act.open} />}
        {callout && worst && (
          <Callout x={callout.x} w={size.w} hit={worst.clearance < 0} fix={!!worst.fix}>
            <span className="truncate">
              {t(`planList.height.${worst.clearance < 0 ? "hit" : "low"}${worst.by === "building" ? "Building" : ""}`, { h: height(Math.abs(worst.clearance)) })}
              {legs.length > 1 && <span className="opacity-70"> {t("planList.height.more", { count: legs.length - 1 })}</span>}
            </span>
            {worst.fix && (
              <button
                className="h-[26px] px-2.5 rounded-md bg-[#14110a] text-[#fff6dc] font-semibold flex items-center gap-1.5 whitespace-nowrap hover:bg-black shrink-0"
                onClick={() => setZ(worst.fix!.seq, worst.fix!.z)}
                data-testid="raise-waypoint"
              >
                <ArrowUpFromLine size={13} />
                {t("planList.height.raise", { n: worst.fix.seq, by: height(worst.fix.z - (items[worst.fix.seq]?.z ?? 0)) })}
              </button>
            )}
          </Callout>
        )}
        {moving && !moving.done && chart && (
          <DragTip chart={chart} seq={moving.seq} w={size.w}>
            {height(items[moving.seq].z + moving.dz)}
            <span className="text-dim ms-1.5">
              {moving.dz >= 0 ? "+" : "−"}
              {height(Math.abs(moving.dz))}
            </span>
          </DragTip>
        )}
      </div>
    </div>
  );
}

/** Up to this many points all show, however close. */
const ALL_POINTS = 60;
/** Px between the small dots of a longer plan. */
const DOT_GAP = 6;

/** The points there is room for: in a plan of hundreds the small dots would lie on top of each other. */
function thinned(marks: Mark[], selected: number | null): Mark[] {
  if (marks.length <= ALL_POINTS) return [...marks];
  let last = -Infinity;
  return marks.filter((m) => {
    if (m.small && m.seq !== selected && m.x - last < DOT_GAP) return false;
    last = m.x;
    return true;
  });
}

interface PointActs {
  select: (seq: number) => void;
  open: (seq: number) => void;
  drag: (seq: number, e: React.PointerEvent) => void;
  key: (seq: number, e: React.KeyboardEvent) => void;
}

/** The waypoints on the route. On their own, so the mouse going over the profile doesn't draw them again. */
const Points = memo(function Points({ chart, items, selected, movable, act }: { chart: Chart; items: MissionItem[]; selected: number | null; movable: (seq: number) => boolean; act: PointActs }) {
  const { t } = useTranslation();
  return thinned(chart.marks, selected)
    // The small dots under the numbered points, and the selected one over them all.
    .sort((a, b) => Number(a.seq === selected) - Number(b.seq === selected) || Number(b.small) - Number(a.small))
    .map((m) => {
      if (m.y === null) return null;
      const isSel = m.seq === selected;
      const l = wpLook("ahead", isSel);
      const canMove = movable(m.seq);
      const r = isSel ? 13 : 10;
      return (
        <g
          key={m.seq}
          transform={`translate(${m.x.toFixed(1)},${m.y.toFixed(1)})`}
          className={`outline-none group ${canMove ? "cursor-ns-resize" : "cursor-pointer"}`}
          onPointerDown={(e) => act.drag(m.seq, e)}
          onKeyDown={(e) => act.key(m.seq, e)}
          onFocus={() => !isSel && act.select(m.seq)}
          tabIndex={0}
          role="slider"
          aria-orientation="vertical"
          aria-label={t("planList.height.point", { n: m.seq })}
          aria-valuenow={Math.round(toDisplay("alt", items[m.seq]?.z ?? 0))}
          aria-valuetext={height(items[m.seq]?.z ?? 0)}
          data-hp-point={m.seq}
        >
          <circle r={15} fill="transparent" />
          {m.small && !isSel ? (
            <circle r={3.2} fill="var(--route)" />
          ) : (
            <>
              <circle r={r + 3} fill="none" stroke="var(--fg)" strokeWidth={1.5} className="opacity-0 group-focus-visible:opacity-80" />
              <circle r={r} fill={l.fill} stroke="var(--route)" strokeWidth={2.4} />
              {!isSel && <path d={wpArrow(wpKind(items[m.seq]?.command, false), r)} fill="var(--route)" />}
              <text y={0.5} textAnchor="middle" dominantBaseline="central" fontFamily="Inter, sans-serif" fontWeight={700} fontSize={m.seq > 999 ? 7.2 : m.seq > 99 ? 8.5 : isSel ? 12.5 : 10.5} fill={l.text}>
                {m.seq}
              </text>
            </>
          )}
          {isSel && canMove && (
            <g fill="none" stroke="var(--fg)" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" pointerEvents="none">
              <path d="M0,-19V-29M-4,-25.5L0,-29.5L4,-25.5" />
              <path d="M0,19V29M-4,25.5L0,29.5L4,25.5" />
            </g>
          )}
        </g>
      );
    });
});

/**
 * What the drone does on the way (photos, waits, speed changes…), under the leg
 * it happens on. Rows without a place of their own have no point to stand on.
 */
const Actions = memo(function Actions({ chart, items, w, selected, onOpen }: { chart: NonNullable<ReturnType<typeof heightChart>>; items: MissionItem[]; w: number; selected: number | null; onOpen: (seq: number) => void }) {
  const { t } = useTranslation();
  const firmware = useApp((s) => s.t?.firmware);
  const groups = useMemo(() => tellingGroups(items, actionGroups(items, chart.marks, w - PAD.r)), [items, chart, w]);
  const open = useMemo(() => (selected === null ? null : (actionGroups(items, chart.marks, w - PAD.r).find((g) => g.rows.includes(selected)) ?? null)), [items, chart, w, selected]);
  // The one that is open always stands there.
  return (open && !groups.some((g) => g.rows[0] === open.rows[0]) ? [...groups.filter((g) => Math.abs(g.x - open.x) >= 44), open] : groups).map((g) => {
    const on = selected !== null && g.rows.includes(selected);
    const row = on ? selected : g.rows[0];
    const it = items[row];
    const def = commandDef(it.command, firmware) ?? commandDef(it.command);
    const name = def ? t(`plan.cmdName.${def.name}`, { defaultValue: def.name }) : t("plan.cmd.other", { id: it.command });
    const value = rowValue(it, def?.params);
    const more = g.rows.length > 1 ? `${on ? `${g.rows.indexOf(row) + 1}/` : ""}${g.rows.length}` : "";
    return (
      <button
        key={g.rows[0]}
        className={`absolute bottom-[30px] h-6 -translate-x-1/2 rounded-full border px-2 flex items-center gap-1.5 text-[11.5px] whitespace-nowrap ${on ? "bg-raised border-(--route) text-fg" : "bg-panel/92 border-line text-muted hover:text-fg"}`}
        style={{ left: g.x }}
        title={`${row} · ${name}${value ? ` · ${value}` : ""}`}
        // More than one there: each click goes to the next.
        onClick={() => onOpen(on ? g.rows[(g.rows.indexOf(row) + 1) % g.rows.length] : row)}
        data-hp-action={row}
      >
        <ActionIcon command={it.command} size={13} />
        {g.room > 150 + (more ? 24 : 0) && <span className="truncate max-w-[110px]">{value || name}</span>}
        {more && <span className="num text-[11px]">{more}</span>}
      </button>
    );
  });
});

/** The distance unit under the profile: small ones for a short route. */
function distStep(total: number): { m: number; name: string } {
  const imperial = unitOf("dist") === "ft";
  if (imperial) return total > 1609 * 1.5 ? { m: 1609.344, name: "mi" } : { m: 0.3048, name: "ft" };
  return total > 1500 ? { m: 1000, name: "km" } : { m: 1, name: "m" };
}

/** The yellow (or red) note over the lowest spot, kept inside the profile. */
function Callout({ x, w, hit, fix, children }: { x: number; w: number; hit: boolean; /** Ends in a button. */ fix: boolean; children: React.ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const [cw, setCw] = useState(420);
  useLayoutEffect(() => {
    if (ref.current && ref.current.offsetWidth !== cw) setCw(ref.current.offsetWidth);
  });
  const left = Math.max(8, Math.min(x - 18, w - cw - 8));
  return (
    <div
      ref={ref}
      className={`absolute top-1.5 h-[34px] ps-3 ${fix ? "pe-1" : "pe-3"} rounded-lg flex items-center gap-3 text-[12.5px] font-semibold shadow-lg max-w-[calc(100%-16px)] ${hit ? "bg-[#ef4b45] text-white" : "bg-[#facc15] text-[#1b1603]"}`}
      style={{ left }}
      role="status"
    >
      {children}
    </div>
  );
}

function DragTip({ chart, seq, w, children }: { chart: NonNullable<ReturnType<typeof heightChart>>; seq: number; w: number; children: React.ReactNode }) {
  const m = chart.marks.find((x) => x.seq === seq);
  if (!m || m.y === null) return null;
  const right = m.x > w - 150;
  return (
    <div className="absolute px-2 py-1 rounded-md bg-panel border border-line shadow-lg num text-xs pointer-events-none whitespace-nowrap" style={{ top: Math.max(4, m.y - 13), ...(right ? { right: w - m.x + 24 } : { left: m.x + 24 }) }}>
      {children}
    </div>
  );
}
