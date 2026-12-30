// The picked point's settings, in a small card beside it on the Plan map: the
// values most often changed first, the rest one click away. The Table under the
// map has every value of every row.
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { ArrowDown, ArrowUp, ChevronDown, Plus, Trash2, X } from "lucide-react";
import type { MissionItem } from "../../lib/core";
import { isRoutePoint, missingPosition, usesAlt } from "../../lib/mission";
import { commandDef, FRAMES, framesFor, paramField } from "../../lib/missionCommands";
import { speedOn } from "../../lib/missionSpeed";
import { useLowLegs } from "../../lib/clearance";
import { closePoint, pinOnMap, planMap, usePointCard } from "../../lib/planMap";
import { besideOf, type Placed } from "../../lib/besidePoint";
import { live, useApp } from "../../lib/store";
import { useDives, useSurfaceVehicle } from "../../lib/surveyState";
import { unitOf } from "../../lib/units";
import { wpKind, wpSvg } from "../../lib/wpLook";
import { CommandSelect, NumInput } from "../../views/PlanView";
import { ActionIcon } from "./actionIcon";

/** Params worth showing before "All settings": how long, how often, how many. */
const KEY_PARAMS = new Set(["delay", "time", "turns"]);
/** Shown as "Wait" in the point's first values. */
const WAITS = new Set([16, 82]);

export interface PointEdits {
  items: MissionItem[];
  onPatch: (i: number, p: Partial<MissionItem>) => void;
  onCommand: (i: number, c: number) => void;
  onSpeed: (i: number, v: number) => void;
  onInsert: (i: number) => void;
  onDelete: (i: number) => void;
  onNudge: (d: -1 | 1) => void;
}

/** The row whose pin the card stands beside: the picked one, or for a row without a place the point it follows. */
function pinRow(items: MissionItem[], i: number): number | null {
  // An undo can take the picked row away a moment before the pick itself is cleared.
  for (let k = Math.min(i, items.length - 1); k > 0; k--) if (isRoutePoint(items[k]) && !missingPosition(items[k])) return k;
  return null;
}

/** `i`: the picked row (not one of a delivery's: that has a card of its own). */
export function PointCard({ i, ...p }: PointEdits & { i: number }) {
  const { t } = useTranslation();
  const { items } = p;
  const it = items[i];
  const open = usePointCard((c) => c.open);
  const firmware = useApp((a) => a.t?.firmware);
  const surface = useSurfaceVehicle();
  const [more, setMore] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const [at, setAt] = useState<Placed | null>(null);
  const pin = useMemo(() => pinRow(items, i), [items, i]);
  const shown = open && !!it;

  useLayoutEffect(() => {
    if (!shown) return;
    const card = box.current!;
    const map = card.parentElement!;
    let side: Placed["side"] | undefined;
    let raf = 0;
    const place = () => {
      raf = 0;
      const others = items.flatMap((x, k) => (k > 0 && k !== pin && isRoutePoint(x) ? (pinOnMap(k) ?? []) : []));
      const keep = parseFloat(getComputedStyle(map).getPropertyValue("--plan-tools-w")) || 0;
      const rtl = getComputedStyle(map).direction === "rtl";
      const next = besideOf(pin === null ? null : pinOnMap(pin), { w: card.offsetWidth, h: card.offsetHeight }, { w: map.clientWidth, h: map.clientHeight, left: rtl ? 0 : keep, right: rtl ? keep : 0 }, others, side);
      side = next.side;
      setAt(next);
    };
    const later = () => void (raf ||= requestAnimationFrame(place));
    place();
    planMap.moved.add(later);
    const ro = new ResizeObserver(later);
    ro.observe(card);
    ro.observe(map);
    return () => {
      cancelAnimationFrame(raf);
      planMap.moved.delete(later);
      ro.disconnect();
    };
  }, [shown, items, pin]);

  useEffect(() => {
    if (!shown) return;
    const onKey = (e: KeyboardEvent) => {
      // A field being typed in, or a drag, has its own Escape.
      if (e.key === "Escape" && !e.defaultPrevented && !(e.target as HTMLElement).closest?.("input, select, textarea")) closePoint();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [shown]);

  if (!shown) return null;
  const def = commandDef(it.command, firmware) ?? commandDef(it.command);
  const name = def ? t(`plan.cmdName.${def.name}`, { defaultValue: def.name }) : t("plan.cmd.other", { id: it.command });
  const onMap = def ? def.pos || def.alt : it.frame !== 2;
  return (
    <>
      {at?.line && (
        <svg className="absolute inset-0 w-full h-full z-590 pointer-events-none" aria-hidden>
          <line x1={at.line.x1} y1={at.line.y} x2={at.line.x2} y2={at.line.y} stroke="#fff" strokeOpacity={0.65} strokeWidth={1.5} />
        </svg>
      )}
      <div
        ref={box}
        className="absolute z-600 w-[268px] max-h-[calc(100%-16px)] overflow-y-auto rounded-xl border border-line bg-panel/95 shadow-2xl text-xs"
        style={{ left: at?.left ?? 0, top: at?.top ?? 0, visibility: at ? undefined : "hidden" }}
        role="dialog"
        aria-label={name}
        data-testid="point-card"
        onMouseDown={(e) => e.stopPropagation()}
        onDoubleClick={(e) => e.stopPropagation()}
        onWheel={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-2 ps-3 pe-2 pt-2.5 pb-2">
          <span className="relative w-7 h-7 shrink-0 grid place-items-center">
            {onMap ? (
              <span className="absolute -inset-2 pointer-events-none" dangerouslySetInnerHTML={{ __html: wpSvg(String(i), "ahead", true, wpKind(it.command, false)) }} />
            ) : (
              <span className="w-7 h-7 rounded-full border border-line text-muted grid place-items-center">
                <ActionIcon command={it.command} size={14} />
              </span>
            )}
          </span>
          <b className="flex-1 min-w-0 truncate text-[13.5px] font-semibold" title={name}>
            {name}
          </b>
          {missingPosition(it) && (
            <button className="h-6 px-2 rounded border border-warn/60 bg-warn/10 text-warn hover:bg-warn/20" title={t("plan.noPositionHint")} onClick={() => live.planCenter && p.onPatch(i, { x: live.planCenter[0], y: live.planCenter[1] })}>
              {t("plan.noPosition")}
            </button>
          )}
          <button className="btn btn-ghost h-6 w-6 p-0 text-dim" onClick={closePoint} title={t("common.close")}>
            <X size={14} />
          </button>
        </div>
        <Editor i={i} it={it} p={p} surface={surface} more={more} onMore={() => setMore(!more)} />
      </div>
    </>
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

function Editor({ i, it, p, surface, more, onMore }: { i: number; it: MissionItem; p: PointEdits; surface: boolean; more: boolean; onMore: () => void }) {
  const { t } = useTranslation();
  const firmware = useApp((a) => a.t?.firmware);
  const def = commandDef(it.command, firmware) ?? commandDef(it.command);
  const hasAlt = usesAlt(it) && !surface;
  const route = isRoutePoint(it);
  const hasPos = (def ? def.pos : it.frame !== 2) && !missingPosition(it);
  const frames = framesFor(firmware);
  // How high this point is over the ground under it, once the ground is known. Not under water.
  const dives = useDives();
  const agl = useLowLegs((s) => {
    if (dives || s.mission?.[i] !== it || !s.profile) return null;
    const k = s.profile.vertices.findIndex((v) => v.seq === i);
    // Not for a row flown to at the height before it (a copter's landing): its own altitude doesn't set that height.
    if (k < 0 || s.profile.vertices[k].holds) return null;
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
    const field = paramField(def, n, firmware);
    const label = d ? (WAITS.has(it.command) && d.key === "delay" ? t("planList.row.wait") : t(`plan.p.${d.key}`)) : `P${n + 1}`;
    return (
      <Tile key={n} label={label} title={label} unit={dim ? unitOf(dim) : d?.unit}>
        <NumInput
          className={BIG}
          dim={dim}
          digits={dim ? 1 : 4}
          value={field.show(it[keys[n]])}
          onEmpty={field.empty === undefined ? undefined : () => p.onPatch(i, { [keys[n]]: field.empty })}
          onCommit={(v) => p.onPatch(i, { [keys[n]]: field.store(v) })}
        />
      </Tile>
    );
  };
  // Without a place or a height, the params are what the row is about.
  const first = [0, 1, 2, 3].filter((n) => (def?.params[n] ? !(route || hasAlt) || KEY_PARAMS.has(def.params[n]!.key) : false));
  const rest = [0, 1, 2, 3].filter((n) => !first.includes(n) && (!def || def.params[n]));
  const p5 = def?.p5;
  return (
    <div className="px-3 pb-2.5 flex flex-col gap-2" data-testid="point-editor">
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
          // Empty until the mission sets one: the vehicle flies its own then, whatever speed the times are counted with.
          <Tile label={t("planList.row.speed")} title={t("planList.row.speedHint")} unit={unitOf("speed")}>
            <NumInput className={BIG} dim="speed" digits={1} placeholder="—" value={speedOn(p.items, i)} onCommit={(v) => v > 0 && p.onSpeed(i, v)} />
          </Tile>
        )}
        {p5 && (
          <Tile label={t(`plan.p.${p5.key}`)} title={t(`plan.p.${p5.key}`)}>
            <NumInput className={BIG} digits={0} value={it.x} onCommit={(v) => p.onPatch(i, { x: Math.round(v) })} />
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
                <NumInput className={`${BIG} !text-[12px] !max-w-full`} digits={7} value={it.x} onCommit={(v) => Math.abs(v) <= 90 && p.onPatch(i, { x: v })} />
              </Tile>
              <Tile label={t("plan.lon")}>
                <NumInput className={`${BIG} !text-[12px] !max-w-full`} digits={7} value={it.y} onCommit={(v) => Math.abs(v) <= 180 && p.onPatch(i, { y: v })} />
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
