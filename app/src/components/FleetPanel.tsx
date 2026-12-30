// The fleet in the Fly view: one row per paired vehicle, saved groups, new
// vehicles waiting to be added, and the group command bar. Click selects, Shift/Ctrl-click adds,
// double-click makes a vehicle active, right-click opens its menu.
import { memo, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ArrowUpToLine, Crown, SquareArrowOutUpRight, Home, Pin, Layers, Minus, Shapes, Navigation, OctagonX, Plane, PlaneLanding, PlaneTakeoff, Play, Plus, Power, PowerOff, X } from "lucide-react";
import { type FleetVehicle } from "../lib/core";
import { useApp } from "../lib/store";
import {
  deleteGroup,
  makeActive,
  openAddDrone,
  openPreview,
  saveGroup,
  select,
  selectGroup,
  stopAll,
  useFleet,
  vehicleColor,
  vehicleName,
} from "../lib/fleet";
import { surfaces, type ActionKind } from "../lib/fleetPlan";
import { useFollow } from "../lib/follow";
import { NewVehicles } from "./NewVehicles";
import { FollowBadge, GroundRows, followLine } from "./FollowPanel";
import { FormationBars } from "./FormationPanel";
import { openFormation } from "../lib/formation";
import { FLEET_PAGE, openPageWindow } from "../lib/pageWindows";
import { isMobile } from "../lib/platform";
import { setMinimized } from "../lib/video";
import { modeLabelOf } from "../lib/modeLabel";
import { isolate } from "../lib/bidi";

export function HealthDot({ v, size = 7 }: { v: Pick<FleetVehicle, "health" | "age_ms">; size?: number }) {
  const { t } = useTranslation();
  const cls = v.health === "ok" ? "bg-ok" : v.health === "stale" ? "bg-warn" : "bg-bad animate-pulse";
  return (
    <i
      className={`rounded-full shrink-0 ${cls}`}
      style={{ width: size, height: size }}
      title={t(`fleet.health.${v.health}`, { s: Math.round(v.age_ms / 1000) })}
    />
  );
}

export function openMenu(e: React.MouseEvent, sysid: number) {
  e.preventDefault();
  e.stopPropagation();
  useFleet.getState().set({ menu: { x: e.clientX, y: e.clientY, sysid } });
}

/**
 * `windowed`: the panel is the whole of its own window (Fleet pop-out), so the
 * vehicle list takes the window's height and there is nothing to minimize or pop out.
 */
export function FleetPanel({ windowed = false }: { windowed?: boolean }) {
  const { t } = useTranslation();
  const vehicles = useFleet((f) => f.vehicles);
  const selection = useFleet((f) => f.selection);
  const switching = useFleet((f) => f.switching);
  const groups = useApp((s) => s.settings.groups);
  const [naming, setNaming] = useState<string | null>(null);

  const present = new Set(vehicles.map((v) => v.sysid));
  const activeGroup = groups.find((g) => {
    const m = g.members.filter((x) => present.has(x));
    return m.length > 0 && m.length === selection.length && m.every((x) => selection.includes(x));
  });

  return (
    // A short window scrolls as a whole, so the command bar and Hold to stop all can always be reached.
    <div className={windowed ? "h-full flex flex-col overflow-y-auto bg-panel" : "panel flex flex-col overflow-hidden"} data-fleet-panel>
      <div className="flex items-center gap-2 px-2.5 h-8 border-b border-line/70">
        <Layers size={13} className="text-muted" />
        <span className="text-[12px] font-semibold cursor-help" title={t("fleet.rowHelp")}>
          {t("fleet.title")}
        </span>
        <span className="text-[11px] text-dim num">
          {selection.length ? t("fleet.selectedOf", { n: selection.length, total: vehicles.length }) : t("fleet.count", { count: vehicles.length })}
        </span>
        <span className="flex-1" />
        {selection.length > 0 && (
          <button className="text-[11px] text-dim hover:text-fg" onClick={() => useFleet.getState().set({ selection: [], follow: null, fitAll: true })}>
            {t("fleet.clear")}
          </button>
        )}
        {selection.length < vehicles.length && vehicles.length > 1 && (
          <button className="text-[11px] text-dim hover:text-fg" onClick={() => useFleet.getState().set({ selection: vehicles.map((v) => v.sysid) })}>
            {t("fleet.all")}
          </button>
        )}
        <button className="btn h-[22px] px-2 text-[11px] gap-1" title={t("uavlink.addOpenHelp")} onClick={() => void openAddDrone()} data-add-drone-button>
          <Plus size={11} />
          {t("uavlink.addShort")}
        </button>
        {!windowed && (
          <>
            <button className="btn btn-ghost h-[22px] w-[22px] p-0" title={t("fleet.minimize")} aria-label={t("fleet.minimize")} onClick={() => setMinimized("fleetPanel", true)} data-fleet-minimize>
              <Minus size={12} />
            </button>
            {/* One window on a phone or tablet. */}
            {!isMobile && (
              <button className="btn btn-ghost h-[22px] w-[22px] p-0" title={t("fleet.popOut")} aria-label={t("fleet.popOut")} onClick={() => void openPageWindow(FLEET_PAGE)} data-fleet-popout>
                <SquareArrowOutUpRight size={12} />
              </button>
            )}
          </>
        )}
      </div>

      {(groups.length > 0 || selection.length >= 2) && (
        <div className="flex items-center gap-1 px-2 py-1.5 border-b border-line/70 flex-wrap">
          {groups.map((g) => (
            <span
              key={g.id}
              className={`group inline-flex items-center h-[22px] ps-2 pe-1 rounded-full text-[11px] border cursor-pointer ${
                activeGroup?.id === g.id ? "border-primary bg-primary-soft text-fg" : "border-line text-muted hover:text-fg hover:bg-raised"
              }`}
              title={g.members.map((m) => vehicleName(m)).join(", ")}
              onClick={() => selectGroup(g.id)}
            >
              {g.name}
              <span className="num text-dim ms-1">{g.members.filter((m) => present.has(m)).length}</span>
              <button
                // By touch only on the group that is picked, so a tap that picks one can't delete it.
                className={`ms-0.5 w-4 h-4 grid place-items-center rounded-full opacity-0 group-hover:opacity-100 focus-visible:opacity-100 pointer-coarse:opacity-100 hover:bg-raised ${
                  activeGroup?.id === g.id ? "pointer-coarse:w-6 pointer-coarse:h-6" : "pointer-coarse:hidden"
                }`}
                title={t("fleet.deleteGroup")}
                onClick={(e) => {
                  e.stopPropagation();
                  deleteGroup(g.id);
                }}
              >
                <X size={10} />
              </button>
            </span>
          ))}
          {selection.length >= 2 && !activeGroup && naming === null && (
            <button className="inline-flex items-center gap-1 h-[22px] px-2 rounded-full text-[11px] border border-dashed border-line text-dim hover:text-fg" onClick={() => setNaming("")}>
              <Plus size={11} /> {t("fleet.saveGroup")}
            </button>
          )}
          {naming !== null && (
            <form
              className="inline-flex"
              onSubmit={(e) => {
                e.preventDefault();
                if (naming.trim()) saveGroup(naming.trim(), selection);
                setNaming(null);
              }}
            >
              <input
                autoFocus
                className="input h-[22px] w-32 text-[11px]"
                placeholder={t("fleet.groupName")}
                value={naming}
                onChange={(e) => setNaming(e.target.value)}
                onBlur={() => setNaming(null)}
                onKeyDown={(e) => e.key === "Escape" && setNaming(null)}
              />
            </form>
          )}
        </div>
      )}

      <div className={windowed ? "flex-1 min-h-[96px] overflow-y-auto" : "max-h-[260px] overflow-y-auto"}>
        {vehicles.map((v) => (
          <VehicleRow key={v.sysid} v={v} name={vehicleName(v.sysid)} color={vehicleColor(v.sysid)} selected={selection.includes(v.sysid)} switching={switching === v.sysid} />
        ))}
      </div>
      <GroundRowsM />

      <NewVehicles />

      <FormationBars />
      <GroupBarM />
    </div>
  );
}

/**
 * What a vehicle row shows, as shown (rounded like the row rounds it). The
 * fleet list is new four times a second; a row re-renders only when this
 * changes, not for every sub-metre or sub-degree wobble.
 */
export function rowShows(v: FleetVehicle): string {
  return [
    v.sysid,
    v.health,
    // Seconds since last heard: in the row when lost, in the health dot's tooltip when not OK.
    v.health === "ok" ? "" : Math.round(v.age_ms / 1000),
    Math.round(v.heading),
    v.active,
    v.mode,
    v.airborne ? v.alt_rel.toFixed(0) : "",
    v.has_home && v.dist_to_home > 5 ? fmtShort(v.dist_to_home) : "",
    v.warning ?? "",
    v.armed,
    v.battery_remaining,
    v.battery_voltage.toFixed(1),
  ].join("|");
}

type RowProps = { v: FleetVehicle; name: string; color: string; selected: boolean; switching: boolean };
const sameRow = (a: RowProps, b: RowProps) =>
  a.name === b.name && a.color === b.color && a.selected === b.selected && a.switching === b.switching && (a.v === b.v || rowShows(a.v) === rowShows(b.v));

// The parts below the rows read their own stores; the panel's 4 Hz re-render needn't reach them.
// (Not the formation bars: they name their vehicles from settings and refresh with the fleet.)
const GroundRowsM = memo(GroundRows);

const VehicleRow = memo(function VehicleRow({ v, name, color, selected, switching }: RowProps) {
  const { t } = useTranslation();
  const lost = v.health === "lost";
  const pinned = useApp((s) => s.settings.hudPinned);
  const fromYou = useFollow((s) => followLine(s.o.follow, v.sysid, t));
  return (
    <div
      role="button"
      tabIndex={0}
      className={`relative flex items-center gap-2 ps-2.5 pe-2 h-[38px] border-b border-line/50 last:border-b-0 cursor-pointer select-none ${
        selected ? "bg-primary-soft" : "hover:bg-raised/70"
      } ${lost ? "opacity-70" : ""}`}
      onClick={(e) => select(v.sysid, e.shiftKey || e.ctrlKey || e.metaKey)}
      onDoubleClick={() => void makeActive(v.sysid)}
      onContextMenu={(e) => openMenu(e, v.sysid)}
      onKeyDown={(e) => {
        if (e.key === "Enter") void makeActive(v.sysid);
        if (e.key === " ") (e.preventDefault(), select(v.sysid, true));
      }}
    >
      {selected && <span className="absolute start-0 inset-y-0 w-[3px] bg-primary" />}
      <span className="w-[18px] h-[18px] rounded-full grid place-items-center shrink-0" style={{ background: lost ? "var(--dim)" : color }}>
        <Navigation size={10} className="text-black" style={{ transform: `rotate(${v.heading - 45}deg)` }} fill="currentColor" />
      </span>
      <div className="min-w-0 flex-1 leading-tight">
        <div className="flex items-center gap-1.5">
          <span className="text-[12.5px] font-semibold truncate">{name}</span>
          {v.active && (
            <span className="inline-flex items-center gap-0.5 text-[9.5px] font-bold uppercase tracking-wide text-primary" title={t("fleet.activeHelp")}>
              <Crown size={9} /> {t("fleet.active")}
            </span>
          )}
          {v.active && pinned && (
            <span className="inline-flex shrink-0 text-primary" title={t("fleet.pinnedHelp")} aria-label={t("fleet.pinnedHelp")}>
              <Pin size={10} aria-hidden />
            </span>
          )}
          <FollowBadge sysid={v.sysid} />
          {switching && <span className="text-[10px] text-dim animate-pulse">{t("fleet.switching")}</span>}
        </div>
        <div className="text-[10.5px] text-dim num truncate">
          {modeLabelOf(v.mode, v.sysid)}
          {v.airborne && ` · ${isolate(`${v.alt_rel.toFixed(0)} m`)}`}
          {fromYou ? ` · ${fromYou}` : v.has_home && v.dist_to_home > 5 && ` · ${fmtShort(v.dist_to_home)}`}
          {lost && ` · ${t("fleet.lostFor", { s: Math.round(v.age_ms / 1000) })}`}
          {!lost && v.warning && <span className="text-warn"> · {v.warning}</span>}
        </div>
      </div>
      <span className={`text-[10px] px-1.5 py-px rounded-sm ${v.armed ? "bg-bad text-white font-bold tracking-wide" : "text-dim"}`}>{v.armed ? t("fleet.armedShort") : t("fleet.disarmedShort")}</span>
      <Battery pct={v.battery_remaining} volts={v.battery_voltage} />
      <HealthDot v={v} />
    </div>
  );
}, sameRow);

function fmtShort(d: number) {
  return d >= 1000 ? isolate(`${(d / 1000).toFixed(1)} km`) : isolate(`${Math.round(d)} m`);
}

function Battery({ pct, volts }: { pct: number; volts: number }) {
  if (pct < 0) return <span className="num text-[10.5px] text-dim w-[34px] text-end">{volts.toFixed(1)}V</span>;
  const tone = pct < 20 ? "text-bad" : pct < 35 ? "text-warn" : "text-muted";
  return <span className={`num text-[10.5px] w-[34px] text-end ${tone}`} title={isolate(`${volts.toFixed(1)} V`)}>{pct}%</span>;
}

// ---------------------------------------------------------------- new vehicles

// ---------------------------------------------------------------- group commands

const ACTIONS: { kind: ActionKind; icon: React.ReactNode; tone?: string }[] = [
  { kind: "arm", icon: <Power size={13} /> },
  { kind: "takeoff", icon: <PlaneTakeoff size={13} /> },
  { kind: "startMission", icon: <Play size={13} /> },
  { kind: "rtl", icon: <Home size={13} /> },
  { kind: "land", icon: <PlaneLanding size={13} /> },
  { kind: "disarm", icon: <PowerOff size={13} /> },
];

/** Who group commands go to: the selection, or the whole fleet. */
export function useTargets() {
  // The ids as one string: the same array until a vehicle comes or goes, not a new one each fleet update.
  const ids = useFleet((f) => f.vehicles.map((v) => v.sysid).join(","));
  const selection = useFleet((f) => f.selection);
  const all = useMemo(() => (ids ? ids.split(",").map(Number) : []), [ids]);
  return selection.length ? selection : all;
}

const GroupBarM = memo(GroupBar);

function GroupBar() {
  const { t } = useTranslation();
  const targets = useTargets();
  const selection = useFleet((f) => f.selection);
  const anyArmed = useFleet((f) => f.vehicles.some((v) => v.armed));
  const [modeMenu, setModeMenu] = useState<DOMRect | null>(null);
  return (
    <div className="border-t border-line/70 px-2 py-2 flex flex-col gap-1.5 bg-raised/30">
      <div className="flex items-center text-[10.5px] text-dim">
        <span className="uppercase tracking-wider font-semibold">{t("fleet.commandTo")}</span>
        <span className="ms-1.5 num">{selection.length ? t("fleet.toSelected", { n: targets.length }) : t("fleet.toAll", { count: targets.length })}</span>
      </div>
      <div className="grid grid-cols-7 gap-1">
        {ACTIONS.slice(0, 3).map((a) => (
          <ActionButton key={a.kind} kind={a.kind} icon={a.icon} targets={targets} />
        ))}
        <button
          className="btn h-[42px] flex-col gap-0.5 px-0 text-[10px]"
          disabled={!targets.length}
          onClick={(e) => setModeMenu(e.currentTarget.getBoundingClientRect())}
          title={t("fleet.action.modeHelp")}
        >
          <Plane size={13} />
          {t("fleet.action.mode")}
        </button>
        {ACTIONS.slice(3).map((a) => (
          <ActionButton key={a.kind} kind={a.kind} icon={a.icon} targets={targets} />
        ))}
      </div>
      <div className="flex gap-1">
        <button
          className="btn h-8 px-2.5 gap-1.5 text-[11px] shrink-0"
          disabled={targets.length < 2}
          title={t("formation.buttonHelp")}
          onClick={() => openFormation(targets)}
          data-formation-button
        >
          <Shapes size={13} />
          {t("formation.button")}
        </button>
        <div className="flex-1 flex flex-col">
          <HoldToStop disabled={!anyArmed} />
        </div>
      </div>
      {modeMenu && <ModeMenu at={modeMenu} targets={targets} onClose={() => setModeMenu(null)} />}
    </div>
  );
}

export function ActionButton({ kind, icon, targets }: { kind: ActionKind; icon: React.ReactNode; targets: number[] }) {
  const { t } = useTranslation();
  // Submarines only: their Return is Surface.
  const up = useFleet((f) => kind === "rtl" && surfaces(f.vehicles.filter((v) => targets.includes(v.sysid))));
  return (
    <button
      className="btn h-[42px] flex-col gap-0.5 px-0 text-[10px]"
      disabled={!targets.length}
      title={t(up ? "fleet.impact.surface" : `fleet.action.${kind}Help`)}
      onClick={() => openPreview(kind, targets)}
    >
      {up ? <ArrowUpToLine size={13} /> : icon}
      <span className="truncate max-w-full">{t(up ? "sub.mode.SURFACE" : `fleet.action.${kind}Short`)}</span>
    </button>
  );
}

/** Modes offered by the targets: those all of them have come first. */
export function fleetModes(targets: number[]) {
  const modes = useFleet.getState().modes;
  const lists = targets.map((s) => modes[s] ?? []).filter((l) => l.length);
  const all = new Set(lists.flat());
  const common = [...all].filter((m) => lists.every((l) => l.includes(m)));
  const partial = [...all].filter((m) => !common.includes(m));
  return { common, partial };
}

const MODE_MENU_W = 200;
const MODE_MENU_MAX_H = 360;

/**
 * Where the Mode menu opens: under its button, or above it when there is more
 * room there (the command bar sits at the bottom of a Fleet window), never
 * taller than the room it has, so every mode can be scrolled to.
 */
export function modeMenuSpot(at: Pick<DOMRect, "left" | "top" | "bottom">, vw: number, vh: number) {
  const gap = 4;
  const margin = 8;
  const below = vh - at.bottom - gap - margin;
  const above = at.top - gap - margin;
  const left = Math.max(margin, Math.min(at.left, vw - MODE_MENU_W - margin));
  if (below >= Math.min(MODE_MENU_MAX_H, 200) || below >= above) return { left, top: at.bottom + gap, maxHeight: Math.max(80, Math.min(MODE_MENU_MAX_H, below)) };
  return { left, bottom: vh - at.top + gap, maxHeight: Math.max(80, Math.min(MODE_MENU_MAX_H, above)) };
}

function ModeMenu({ at, targets, onClose }: { at: DOMRect; targets: number[]; onClose: () => void }) {
  const { t } = useTranslation();
  // Re-render when a vehicle's modes arrive or change (fleetModes reads them from the store).
  useFleet((f) => f.modes);
  const { common, partial } = fleetModes(targets);
  const spot = modeMenuSpot(at, window.innerWidth, window.innerHeight);
  return (
    <div className="fixed inset-0 z-2100" onMouseDown={onClose} onContextMenu={(e) => (e.preventDefault(), onClose())}>
      <div
        className="absolute panel py-1 w-[200px] overflow-y-auto text-[12.5px] shadow-2xl"
        style={spot}
        onMouseDown={(e) => e.stopPropagation()}
      >
        {common.length === 0 && partial.length === 0 && <div className="px-3 py-2 text-dim text-xs">{t("fleet.noModes")}</div>}
        {common.map((m) => (
          <button
            key={m}
            className="w-full text-start px-3 h-7 hover:bg-raised"
            onClick={() => {
              onClose();
              openPreview("mode", targets, { mode: m });
            }}
          >
            {t(`mode.${m}`, { defaultValue: m })}
          </button>
        ))}
        {partial.length > 0 && <div className="px-3 pt-2 pb-1 text-[10px] font-semibold uppercase tracking-wider text-dim">{t("fleet.modesSome")}</div>}
        {partial.map((m) => (
          <button
            key={m}
            className="w-full text-start px-3 h-7 hover:bg-raised text-muted"
            onClick={() => {
              onClose();
              openPreview("mode", targets, { mode: m });
            }}
          >
            {t(`mode.${m}`, { defaultValue: m })}
          </button>
        ))}
      </div>
    </div>
  );
}

/** Stop all: hold for a second, then every armed vehicle brakes or loiters. */
function HoldToStop({ disabled }: { disabled: boolean }) {
  const { t } = useTranslation();
  const [p, setP] = useState(0);
  const timer = useRef(0);
  const start = useRef(0);
  const HOLD = 1000;
  const cancel = () => {
    cancelAnimationFrame(timer.current);
    setP(0);
  };
  useEffect(() => () => cancelAnimationFrame(timer.current), []);
  const down = (e: React.PointerEvent) => {
    if (disabled) return;
    e.preventDefault();
    start.current = performance.now();
    const tick = () => {
      const k = Math.min(1, (performance.now() - start.current) / HOLD);
      setP(k);
      if (k >= 1) {
        setP(0);
        void stopAll();
        return;
      }
      timer.current = requestAnimationFrame(tick);
    };
    timer.current = requestAnimationFrame(tick);
  };
  return (
    <button
      className="relative h-8 rounded-md border border-bad/60 bg-bad/10 text-bad text-[12px] font-bold tracking-wide overflow-hidden disabled:opacity-40 select-none"
      disabled={disabled}
      title={t("fleet.stopAllHelp")}
      onPointerDown={down}
      onPointerUp={cancel}
      onPointerLeave={cancel}
      onKeyDown={(e) => e.key === "Enter" && !disabled && void stopAll()}
    >
      <span className="absolute inset-y-0 start-0 bg-bad/35" style={{ width: `${p * 100}%` }} />
      <span className="relative inline-flex items-center gap-1.5">
        <OctagonX size={14} />
        {p > 0 ? t("fleet.stopAllHolding") : t("fleet.stopAll")}
      </span>
    </button>
  );
}
