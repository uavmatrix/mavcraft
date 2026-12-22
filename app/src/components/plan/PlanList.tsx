// The Plan view's List layout, beside the map: the plan in four numbers, and
// its rows as a list. The picked row opens in place, with the values most
// often changed first and the rest one click away. The Table layout has them all.
import { useEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { ArrowDown, ArrowUp, Camera, ChevronDown, Clock, Compass, FolderOpen, Gauge, List, MapPin, Package, Pencil, Plus, Repeat, Table2, Trash2, Undo2, Video, Zap, type LucideIcon } from "lucide-react";
import type { MissionItem } from "../../lib/core";
import { blockAt, type FoundDelivery } from "../../lib/delivery";
import { editDeliveryAt } from "../../lib/deliveryState";
import { ignoresAltitude, isRoutePoint, missingPosition, usesAlt } from "../../lib/mission";
import { commandDef, defaultFrameFor, FRAMES, framesFor, type ParamDef } from "../../lib/missionCommands";
import { speedOn } from "../../lib/missionSpeed";
import { useLowLegs } from "../../lib/clearance";
import { live, useApp } from "../../lib/store";
import { fmtUnit, unitOf } from "../../lib/units";
import { wpKind, wpSvg } from "../../lib/wpLook";
import { deliverySummary } from "../DeliveryRow";
import { CommandSelect, NumInput } from "../../views/PlanView";

const ICONS: Record<number, LucideIcon> = { 20: Undo2, 93: Clock, 112: Clock, 115: Compass, 177: Repeat, 178: Gauge, 203: Camera, 206: Camera, 2000: Camera, 2001: Camera, 2500: Video, 2501: Video };
/** Params worth showing before "All settings": how long, how often, how many. */
const KEY_PARAMS = new Set(["delay", "time", "turns"]);
/** Shown as "Wait" in the row's first values. */
const WAITS = new Set([16, 82]);

export function ListTableSwitch() {
  const { t } = useTranslation();
  const mode = useApp((s) => s.settings.planMode);
  const set = useApp((s) => s.setSettings);
  return (
    <div className="seg seg-quiet" role="tablist">
      <button role="tab" data-on={mode === "list"} aria-selected={mode === "list"} onClick={() => set({ planMode: "list" })} title={t("planList.listHint")} data-testid="plan-mode-list">
        <span className="inline-flex items-center gap-1.5">
          <List size={13} /> {t("planList.list")}
        </span>
      </button>
      <button role="tab" data-on={mode === "table"} aria-selected={mode === "table"} onClick={() => set({ planMode: "table", planOpen: true })} title={t("planList.tableHint")} data-testid="plan-mode-table">
        <span className="inline-flex items-center gap-1.5">
          <Table2 size={13} /> {t("planList.table")}
        </span>
      </button>
    </div>
  );
}

export interface PlanListProps {
  items: MissionItem[];
  sel: number[];
  blocks: FoundDelivery[];
  dragging: Set<number>;
  /** Where the drop line goes, and whether the pointer is over Home. */
  lineY: number | null;
  overHome: boolean;
  listRef: React.RefObject<HTMLDivElement | null>;
  onSelect: (i: number, e: { shiftKey: boolean; metaKey: boolean; ctrlKey: boolean }) => void;
  onGripDown: (i: number, e: React.PointerEvent) => void;
  onPatch: (i: number, p: Partial<MissionItem>) => void;
  onCommand: (i: number, c: number) => void;
  onSpeed: (i: number, v: number) => void;
  onInsert: (i: number) => void;
  onDelete: (i: number) => void;
  onNudge: (d: -1 | 1) => void;
  onOpen: () => void;
}

export function PlanList(p: PlanListProps) {
  const { t } = useTranslation();
  const { items, sel, blocks, listRef } = p;
  const selected = useApp((s) => s.selectedWp);
  const [more, setMore] = useState(false);
  const box = useRef<HTMLDivElement>(null);

  // Picked on the map or in the height profile: its row comes into view.
  useEffect(() => {
    if (selected === null) return;
    const row = blockAt(blocks, selected)?.start ?? selected;
    box.current?.querySelector(`[data-row="${row}"]`)?.scrollIntoView({ block: "nearest" });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected]);

  const onKey = (e: React.KeyboardEvent) => {
    if ((e.target as HTMLElement).closest("input, select, button")) return;
    const d = e.key === "ArrowDown" ? 1 : e.key === "ArrowUp" ? -1 : 0;
    if (!d) return;
    e.preventDefault();
    const from = selected ?? 0;
    const blk = blockAt(blocks, from);
    const to = blk ? (d > 0 ? blk.start + blk.count : blk.start - 1) : from + d;
    if (to < 1 || to >= items.length) return;
    p.onSelect(to, { shiftKey: e.shiftKey, metaKey: false, ctrlKey: false });
  };

  return (
    <div ref={box} className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden outline-none" tabIndex={0} onKeyDown={onKey} data-testid="plan-list">
      <div ref={listRef} className="relative">
        {items.length > 0 && <HomeRow blocked={p.overHome} onInsert={() => p.onInsert(0)} />}
        {items.map((it, i) => {
          if (i === 0) return null;
          const blk = blockAt(blocks, i);
          if (blk) {
            if (i !== blk.start) return null;
            return <Delivery key={i} found={blk} head={it} selected={sel.includes(i)} dragging={p.dragging.has(i)} onSelect={(e) => p.onSelect(i, e)} onGripDown={(e) => p.onGripDown(i, e)} onDelete={() => p.onDelete(i)} />;
          }
          return <Row key={i} i={i} it={it} p={p} selected={sel.includes(i)} open={sel.length === 1 && sel[0] === i} more={more} onMore={() => setMore(!more)} />;
        })}
        {p.lineY !== null && !p.overHome && (
          <div className="absolute start-0 end-0 h-0.5 -mt-px bg-primary pointer-events-none z-20" style={{ top: p.lineY }}>
            <span className="absolute -start-px -top-[3px] w-2 h-2 rounded-full bg-primary" />
          </div>
        )}
      </div>
      {items.length < 2 && (
        <div className="px-6 py-10 text-center flex flex-col items-center gap-2">
          <span className="w-11 h-11 rounded-full grid place-items-center border-2 border-(--route) text-fg mb-1">
            <MapPin size={20} />
          </span>
          <b className="text-sm font-semibold">{t("planList.emptyTitle")}</b>
          <p className="text-xs text-muted leading-relaxed">{t("planList.emptyText")}</p>
          <button className="btn h-7 px-3 mt-1.5" onClick={p.onOpen}>
            <FolderOpen size={13} /> {t("planList.open")}
          </button>
        </div>
      )}
    </div>
  );
}

const ROW = "group flex items-center gap-3 ps-3 pe-3.5 h-11 border-b border-line/70 cursor-default";

function Disc({ children, onPointerDown, title }: { children: ReactNode; onPointerDown?: (e: React.PointerEvent) => void; title?: string }) {
  return (
    <span onPointerDown={onPointerDown} title={title} className={`relative w-7 h-7 shrink-0 grid place-items-center ${onPointerDown ? "cursor-grab touch-none" : ""}`}>
      {children}
    </span>
  );
}

function HomeRow({ blocked, onInsert }: { blocked: boolean; onInsert: () => void }) {
  const { t } = useTranslation();
  return (
    <div className={`${ROW} ${blocked ? "bg-warn/10 shadow-[inset_0_0_0_1px_var(--warn)]" : ""}`} title={t(blocked ? "plan.dragHomeFirst" : "planList.row.atHome")}>
      <Disc>
        <span className="w-6 h-6 rounded-full bg-white text-[#111214] border border-black/30 font-bold text-[12px] grid place-items-center">H</span>
      </Disc>
      <span className="text-[13px] flex-1 truncate">{t("planList.row.home")}</span>
      <button className="btn btn-ghost h-6 w-6 p-0 opacity-0 group-hover:opacity-100 focus-visible:opacity-100" onClick={onInsert} title={t("plan.insertAfter")}>
        <Plus size={14} />
      </button>
    </div>
  );
}

function Delivery({ found, head, selected, dragging, onSelect, onGripDown, onDelete }: { found: FoundDelivery; head: MissionItem; selected: boolean; dragging: boolean; onSelect: (e: React.MouseEvent) => void; onGripDown: (e: React.PointerEvent) => void; onDelete: () => void }) {
  const { t } = useTranslation();
  const edit = () => editDeliveryAt(found.start);
  return (
    <div
      data-row={found.start}
      className={`${ROW} ${selected ? "bg-raised" : "hover:bg-raised/50"} ${dragging ? "opacity-40" : ""}`}
      onMouseDown={(e) => !(e.target as HTMLElement).closest("button") && onSelect(e)}
      onDoubleClick={edit}
      title={deliverySummary(found)}
    >
      <Disc onPointerDown={onGripDown} title={t("plan.dragRow")}>
        <span className="w-6 h-6 rounded-md border border-primary text-primary bg-primary/10 grid place-items-center">
          <Package size={13} />
        </span>
      </Disc>
      <span className="flex-1 min-w-0">
        <span className="block text-[13px] truncate">{t("delivery.table.name", { method: t(`delivery.method.${found.delivery.method}`) })}</span>
        <span className="block text-[11px] text-dim truncate">{deliverySummary(found)}</span>
      </span>
      <button className="btn btn-ghost h-6 w-6 p-0" onClick={edit} title={t("delivery.table.edit")}>
        <Pencil size={13} />
      </button>
      {selected ? (
        <button className="btn btn-ghost h-6 w-6 p-0 text-bad" onClick={onDelete} title={t("delivery.table.delete")}>
          <Trash2 size={13} />
        </button>
      ) : (
        <span className="num text-[13px] text-muted">{fmtUnit("alt", head.z, 0)}</span>
      )}
    </div>
  );
}

/** What a row without a height is set to, in a few characters: "12 m/s", "10 s", "→ 3". */
function rowValue(it: MissionItem, params: (ParamDef | null)[] | undefined): string {
  if (it.command === 177) return `→ ${it.param1} · ${it.param2 < 0 ? "∞" : `${it.param2}×`}`;
  if (it.command === 178) return it.param2 > 0 ? fmtUnit("speed", it.param2, 1) : "";
  const vals = [it.param1, it.param2, it.param3, it.param4];
  const k = params?.findIndex((d, n) => d?.unit && vals[n]) ?? -1;
  if (k < 0) return "";
  const u = params![k]!.unit!;
  return u === "m" ? fmtUnit("alt", vals[k], 0) : `${+vals[k].toFixed(1)}${u === "°" || u === "%" ? u : ` ${u}`}`;
}

function Row({ i, it, p, selected, open, more, onMore }: { i: number; it: MissionItem; p: PlanListProps; selected: boolean; open: boolean; more: boolean; onMore: () => void }) {
  const { t } = useTranslation();
  const firmware = useApp((a) => a.t?.firmware);
  const surface = useApp((a) => ignoresAltitude(a.t?.firmware, a.t?.class));
  const def = commandDef(it.command, firmware) ?? commandDef(it.command);
  const low = useLowLegs((s) => (surface ? undefined : s.legs.find((l) => l.seq === i)));
  const name = def ? t(`plan.cmdName.${def.name}`, { defaultValue: def.name }) : t("plan.cmd.other", { id: it.command });
  const onMap = def ? def.pos || def.alt : it.frame !== 2;
  const hasAlt = usesAlt(it);
  const noPos = missingPosition(it);
  const Icon = ICONS[it.command] ?? Zap;
  return (
    <div
      data-row={i}
      className={`${selected ? "bg-raised" : "hover:bg-raised/50"} ${p.dragging.has(i) ? "opacity-40" : ""} [content-visibility:auto] [contain-intrinsic-size:auto_44px]`}
      onMouseDown={(e) => !(e.target as HTMLElement).closest("input, select, button, [data-editor], .touch-none") && p.onSelect(i, e)}
    >
      <div className={`${ROW} ${open ? "border-b-transparent" : ""}`}>
        <Disc onPointerDown={(e) => p.onGripDown(i, e)} title={t("plan.dragRow")}>
          {onMap ? (
            <span className="absolute -inset-2 pointer-events-none" dangerouslySetInnerHTML={{ __html: wpSvg(String(i), "ahead", selected, wpKind(it.command, false)) }} />
          ) : (
            <span className="w-6 h-6 rounded-full border border-line text-muted grid place-items-center">
              <Icon size={13} />
            </span>
          )}
        </Disc>
        <span className={`text-[13px] flex-1 truncate ${selected ? "font-semibold" : ""}`} title={name}>
          {name}
        </span>
        {noPos ? (
          <button
            className="h-6 px-2 rounded border border-warn/60 bg-warn/10 text-warn text-xs hover:bg-warn/20"
            title={t("plan.noPositionHint")}
            onClick={() => live.planCenter && p.onPatch(i, { x: live.planCenter[0], y: live.planCenter[1] })}
          >
            {t("plan.noPosition")}
          </button>
        ) : (
          <>
            {low && <span className={`text-[11px] px-1.5 rounded-full ${low.clearance < 0 ? "bg-bad/15 text-bad" : "bg-warn/15 text-warn"}`}>{t("planList.row.tooLow")}</span>}
            <span className={`num text-[13.5px] ${selected ? "text-fg" : "text-muted"}`}>{hasAlt ? (surface ? "" : fmtUnit("alt", it.z, 0)) : rowValue(it, def?.params)}</span>
          </>
        )}
      </div>
      {open && <Editor i={i} it={it} p={p} surface={surface} more={more} onMore={onMore} />}
    </div>
  );
}

/** One value of the picked row: its name over a number to type in. */
function Tile({ label, unit, title, children }: { label: string; unit?: string; title?: string; children: ReactNode }) {
  return (
    <label className="rounded-lg bg-fg/[0.055] hover:bg-fg/[0.08] focus-within:ring-1 focus-within:ring-primary px-2.5 pt-1.5 pb-1 min-w-0 cursor-text" title={title}>
      <span className="block text-[11px] text-muted truncate">{label}</span>
      <span className="flex items-baseline gap-1">
        {children}
        {unit && <span className="text-[11px] text-muted shrink-0">{unit}</span>}
      </span>
    </label>
  );
}
const BIG = "!h-6 !px-0 !text-start !text-[16px] !border-0 !bg-transparent !shadow-none !ring-0 !outline-none w-full min-w-0 field-sizing-content !w-auto max-w-[80px]";

const FRAME_LABEL: Record<number, string> = { 0: "aboveSea", 5: "aboveSea", 3: "aboveHome", 6: "aboveHome", 10: "aboveGround", 11: "aboveGround" };

function Editor({ i, it, p, surface, more, onMore }: { i: number; it: MissionItem; p: PlanListProps; surface: boolean; more: boolean; onMore: () => void }) {
  const { t } = useTranslation();
  const firmware = useApp((a) => a.t?.firmware);
  const cruise = useApp((a) => a.settings.planSpeed);
  const def = commandDef(it.command, firmware) ?? commandDef(it.command);
  const hasAlt = usesAlt(it) && !surface;
  const route = isRoutePoint(it);
  const hasPos = (def ? def.pos : it.frame !== 2) && !missingPosition(it);
  const frames = framesFor(firmware);
  // How high this point is over the ground under it, once the ground is known.
  const agl = useLowLegs((s) => {
    if (s.mission?.[i] !== it || !s.profile) return null;
    const k = s.profile.vertices.findIndex((v) => v.seq === i);
    if (k < 0) return null;
    let at = -1;
    s.profile.samples.forEach((x, j) => x.to === k && (at = j));
    const [g, a] = at < 0 ? [null, null] : [s.profile.ground[at], s.profile.planned[at]];
    return g === null || a === null ? null : a - g;
  });
  const ground = FRAME_LABEL[it.frame] === "aboveGround";
  const keys = ["param1", "param2", "param3", "param4"] as const;
  const param = (n: number) => {
    const d = def?.params[n];
    if (def && !d) return null;
    const dim = d?.unit === "m/s" ? ("speed" as const) : d?.unit === "m" ? ("alt" as const) : undefined;
    const label = d ? (WAITS.has(it.command) && d.key === "delay" ? t("planList.row.wait") : t(`plan.p.${d.key}`)) : `P${n + 1}`;
    return (
      <Tile key={n} label={label} title={label} unit={dim ? unitOf(dim) : d?.unit}>
        <NumInput className={BIG} dim={dim} digits={dim ? 1 : 4} value={it[keys[n]]} onCommit={(v) => p.onPatch(i, { [keys[n]]: v })} />
      </Tile>
    );
  };
  // Without a place or a height, the params are what the row is about.
  const first = [0, 1, 2, 3].filter((n) => (def?.params[n] ? !(route || hasAlt) || KEY_PARAMS.has(def.params[n]!.key) : false));
  const rest = [0, 1, 2, 3].filter((n) => !first.includes(n) && (!def || def.params[n]));
  return (
    <div className="ps-[52px] pe-3.5 pb-2.5 border-b border-line/70 flex flex-col gap-2" data-editor data-testid="plan-row-editor">
      <div className="grid grid-cols-2 gap-1.5">
        {hasAlt && (
          <Tile label={t(`planList.row.${FRAME_LABEL[it.frame] ?? "aboveHome"}`)} unit={unitOf("alt")}>
            <NumInput className={BIG} dim="alt" digits={1} value={it.z} onCommit={(v) => p.onPatch(i, { z: v })} />
          </Tile>
        )}
        {hasAlt && !ground && agl !== null && (
          <Tile label={t("planList.row.aboveGround")} unit={unitOf("alt")}>
            <NumInput className={BIG} dim="alt" digits={0} value={agl} onCommit={(v) => p.onPatch(i, { z: Math.round((it.z + v - agl) * 10) / 10 })} />
          </Tile>
        )}
        {route && (
          <Tile label={t("planList.row.speed")} title={t("planList.row.speedHint")} unit={unitOf("speed")}>
            <NumInput className={BIG} dim="speed" digits={1} value={speedOn(p.items, i, cruise)} onCommit={(v) => v > 0 && p.onSpeed(i, v)} />
          </Tile>
        )}
        {first.map(param)}
      </div>
      {more && (
        <div className="grid grid-cols-2 gap-1.5">
          <CommandSelect className="col-span-2 !h-7 w-full" value={it.command} onChange={(c) => p.onCommand(i, c)} />
          {hasAlt && (
            <select className="input h-7 px-1.5 text-xs col-span-2" value={it.frame} onChange={(e) => p.onPatch(i, { frame: Number(e.target.value) })} title={t("plan.frameCol")}>
              {!frames.some((f) => f.id === it.frame) && <option value={it.frame}>{FRAMES.find((f) => f.id === it.frame) ? t(FRAMES.find((f) => f.id === it.frame)!.key) : it.frame}</option>}
              {frames.map((f) => (
                <option key={f.id} value={f.id}>
                  {t(f.key)}
                </option>
              ))}
            </select>
          )}
          {rest.map(param)}
          {hasPos && (
            <>
              <Tile label={t("plan.lat")}>
                <NumInput className={`${BIG} !text-[12px] !max-w-full`} digits={7} value={it.x} onCommit={(v) => p.onPatch(i, { x: v })} />
              </Tile>
              <Tile label={t("plan.lon")}>
                <NumInput className={`${BIG} !text-[12px] !max-w-full`} digits={7} value={it.y} onCommit={(v) => p.onPatch(i, { y: v })} />
              </Tile>
            </>
          )}
        </div>
      )}
      <div className="flex items-center gap-0.5 -ms-1.5">
        <button className="btn btn-ghost h-6 px-1.5 text-muted" onClick={onMore} aria-expanded={more} data-testid="plan-row-more">
          <ChevronDown size={13} className={more ? "rotate-180" : ""} /> {t(more ? "planList.row.less" : "planList.row.more")}
        </button>
        <span className="flex-1" />
        <button className="btn btn-ghost h-6 w-6 p-0" onClick={() => p.onNudge(-1)} title={t("plan.moveUp")}>
          <ArrowUp size={13} />
        </button>
        <button className="btn btn-ghost h-6 w-6 p-0" onClick={() => p.onNudge(1)} title={t("plan.moveDown")}>
          <ArrowDown size={13} />
        </button>
        <button className="btn btn-ghost h-6 w-6 p-0" onClick={() => p.onInsert(i)} title={t("plan.insertAfter")}>
          <Plus size={14} />
        </button>
        <button className="btn btn-ghost h-6 w-6 p-0 text-bad" onClick={() => p.onDelete(i)} title={t("common.delete")}>
          <Trash2 size={13} />
        </button>
      </div>
    </div>
  );
}

/** What new waypoints get, under the list. */
export function NewWaypointRow({ surface, onClear }: { surface: boolean; onClear: () => void }) {
  const { t } = useTranslation();
  const firmware = useApp((a) => a.t?.firmware);
  const { defaultWpAlt, defaultFrame, planSpeed } = useApp((s) => s.settings);
  const set = useApp((s) => s.setSettings);
  return (
    <div className="shrink-0 border-t border-line ps-3.5 pe-2 h-10 flex items-center gap-1.5 text-xs text-dim">
      <span className="flex-1 flex items-center gap-0.5 text-muted" title={t("planList.new")} aria-label={t("planList.new")} role="img">
        <MapPin size={14} />
        <Plus size={10} className="-ms-0.5 -mt-2" />
      </span>
      {/* A rover or boat ignores waypoint altitude: there is no height or frame to pick. */}
      {!surface && (
        <>
          <NumInput className="w-11" dim="alt" digits={1} value={defaultWpAlt} title={t("plan.defaultAlt")} onCommit={(v) => set({ defaultWpAlt: v })} />
          <select className="input h-6 px-0.5 text-xs w-[104px]" value={defaultFrameFor(defaultFrame, firmware)} onChange={(e) => set({ defaultFrame: Number(e.target.value) })} title={t("plan.defaultFrame")}>
            {framesFor(firmware).map((f) => (
              <option key={f.id} value={f.id}>
                {unitOf("alt")} · {t(f.key)}
              </option>
            ))}
          </select>
        </>
      )}
      <NumInput className="w-9" dim="speed" digits={1} value={planSpeed} title={t("plan.speed")} onCommit={(v) => v > 0 && set({ planSpeed: v })} />
      <span title={t("plan.speed")}>{unitOf("speed")}</span>
      <button className="btn btn-ghost h-6 w-6 p-0 text-bad" onClick={onClear} title={t("plan.clearLocal")}>
        <Trash2 size={13} />
      </button>
    </div>
  );
}

