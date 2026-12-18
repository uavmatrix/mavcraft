// A gadget group on the Fly view or the gadget board: one floating box that
// lays out its gadgets in a row, a column or a grid, with an optional title in
// one of the shared title styles. Gadgets join by drag and drop, from their
// Group button, or from the group's own + menu.
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { Boxes, ChevronDown, ChevronRight, GripHorizontal, Lock, LockOpen, LogOut, Plus, Settings2, Trash2, Ungroup, X } from "lucide-react";
import { useApp, type GadgetCfg } from "../lib/store";
import { BOARD } from "../lib/gadgetBoard";
import { ORDER, VERTICAL, placementBounds, settle, useFloating } from "../lib/placement";
import { fieldLabel } from "../lib/fields";
import { boxStyle } from "../lib/gadgetLook";
import {
  GROUP_GAPS,
  GROUP_PAD,
  OPEN_ADD_GADGET,
  addToGroup,
  createGroup,
  groupOf,
  joinNextGadget,
  removeFromGroup,
  removeGroupAndGadgets,
  ungroup,
  updateGroup,
  useGroupDrop,
  type GadgetGroup,
  type GroupAlign,
  type GroupLayout,
} from "../lib/gadgetGroups";
import { cleanTitle, titleLift, titleStyleOf } from "../lib/groupTitle";
import { TitleAbove, TitleFields, TitleInRow } from "./GroupTitle";
import { MenuBox, Item, Sep } from "./GadgetMenu";
import { useAnchoredPos } from "./GadgetLookPanel";

const EMPTY = { w: 200, h: 64 };

/** What a gadget is called in lists: its title, its kind, or the value it shows. */
export function gadgetName(t: TFunction, g: GadgetCfg) {
  if (g.title) return g.title;
  switch (g.kind) {
    case "buttons":
      return t("gadget.btn.panel");
    case "quick":
      return t("status.quick.title");
    case "payload":
      return t("payload.title");
    case "proximity":
      return t("proximity.title");
    case "battery":
      return t("battery.title");
    case "dive":
      return t("sub.dive");
    case "flight":
      return t("flightStrip.label");
    default:
      return `${fieldLabel(t, g.field)} · ${t(`gadget.kind.${g.kind}`)}`;
  }
}

/** A new, empty group, upper right of the view (left of the + Gadget button). */
export function addGadgetGroup(items: string[] = [], at?: { x: number; y: number }) {
  const view = document.querySelector(BOARD ? "[data-gadget-board]" : "[data-fly-view]") as HTMLElement | null;
  const W = view?.clientWidth ?? 1200;
  let spot = at ?? { x: Math.max(0, W - EMPTY.w - 160), y: 48 };
  if (!at && !BOARD && placementBounds()) spot = settle("group:new", { ...spot, ...EMPTY }, VERTICAL);
  return createGroup(spot, BOARD, items);
}

/** Group's box: floats, lays out its gadgets, shows the title, takes drops. */
export function GroupFrame({ gr, members, render }: { gr: GadgetGroup; members: GadgetCfg[]; render: (g: GadgetCfg) => React.ReactNode }) {
  const { t } = useTranslation();
  const box = useRef<HTMLDivElement>(null);
  const [drag, setDrag] = useState<{ x: number; y: number } | null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const [settings, setSettings] = useState(false);
  const [adding, setAdding] = useState(false);
  const over = useGroupDrop((s) => s.over === gr.id);
  const spot = useFloating(`group:${gr.id}`, box, { at: gr, order: ORDER.gadget, off: !!BOARD });
  const r = drag ?? (spot ? { x: spot.x, y: spot.y } : gr);

  const layout: GroupLayout = gr.layout ?? "row";
  const gap = gr.gap ?? 6;
  const style = titleStyleOf(gr.titleStyle);
  const title = cleanTitle(gr.title) ?? "";
  // Inline and band titles sit beside a row, above a column or grid.
  const side = layout === "row" && (style === "inline" || style === "band");
  const lift = title ? titleLift(title, style) : 0;
  const frame = gr.frame ?? true;
  const empty = members.length === 0;

  const startMove = (e: React.PointerEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (gr.locked || e.button !== 0) return;
    const parent = box.current!.offsetParent as HTMLElement;
    const x0 = e.clientX;
    const y0 = e.clientY;
    const s0 = { x: r.x, y: r.y };
    const w = box.current!.offsetWidth;
    const h = box.current!.offsetHeight;
    let cur = s0;
    const move = (ev: PointerEvent) => {
      cur = { x: Math.max(0, Math.min(parent.clientWidth - w, s0.x + ev.clientX - x0)), y: Math.max(0, Math.min(parent.clientHeight - h, s0.y + ev.clientY - y0)) };
      setDrag(cur);
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      setDrag(null);
      const p = BOARD ? cur : settle(`group:${gr.id}`, { ...cur, w, h });
      updateGroup(gr.id, { x: Math.round(p.x), y: Math.round(p.y) });
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  /** Break up the group, leaving every gadget where it is on screen. */
  const breakUp = () => {
    const parent = (box.current?.offsetParent as HTMLElement | null)?.getBoundingClientRect() ?? { left: 0, top: 0 };
    const spots: Record<string, { x: number; y: number }> = {};
    box.current?.querySelectorAll<HTMLElement>("[data-gadget-id]").forEach((el) => {
      const b = el.getBoundingClientRect();
      spots[el.dataset.gadgetId!] = { x: b.left - parent.left, y: b.top - parent.top };
    });
    ungroup(gr.id, spots);
  };

  const openMenu = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setSettings(false);
    setAdding(false);
    setMenu({ x: e.clientX, y: e.clientY });
  };

  const pad = gr.collapsed ? 0 : frame || empty ? GROUP_PAD : 0;
  // The band title fills the row's height: measured from the gadgets beside it.
  const inner = useRef<HTMLDivElement>(null);
  const [rowH, setRowH] = useState(0);
  useLayoutEffect(() => {
    const el = inner.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setRowH(el.offsetHeight));
    ro.observe(el);
    setRowH(el.offsetHeight);
    return () => ro.disconnect();
  }, [gr.collapsed, empty]);
  const rename = () => setSettings(true);
  const titleNode = title && side ? <TitleInRow cfg={gr} height={Math.max(20, rowH)} inset={pad} onRename={rename} /> : null;
  // Over a column or grid, an inline or band title is a header line.
  const titleTop =
    title && !side && (style === "inline" || style === "band") ? (
      <div className="flex">
        <TitleInRow cfg={gr} height={22} inset={pad} onRename={rename} />
      </div>
    ) : null;
  const collapseBtn = (
    <button
      className="shrink-0 grid place-items-center w-4 h-4 rounded text-dim hover:text-fg"
      onPointerDown={(e) => e.stopPropagation()}
      onClick={() => updateGroup(gr.id, { collapsed: !gr.collapsed || undefined })}
      title={gr.collapsed ? t("gadgetGroup.expand") : t("gadgetGroup.collapse")}
      aria-expanded={!gr.collapsed}
    >
      {gr.collapsed ? <ChevronRight size={12} /> : <ChevronDown size={12} />}
    </button>
  );

  const content = gr.collapsed ? (
    <div className="flex items-center gap-1.5 h-7 px-2 text-[11px] text-dim whitespace-nowrap">
      {collapseBtn}
      <Boxes size={12} />
      <span className="font-semibold text-fg">{title || t("gadgetGroup.untitled")}</span>
      <span>{t("gadgetGroup.count", { count: members.length })}</span>
    </div>
  ) : empty ? (
    <button
      className="grid place-items-center rounded-lg border border-dashed border-line text-[11px] text-dim hover:text-fg hover:border-primary/60 px-3 text-center"
      style={{ width: EMPTY.w, height: EMPTY.h }}
      onClick={() => setAdding(true)}
    >
      <span className="flex items-center gap-1.5">
        <Plus size={12} />
        {t("gadgetGroup.emptyHint")}
      </span>
    </button>
  ) : (
    <div
      ref={inner}
      className={layout === "grid" ? "grid" : "flex"}
      style={{
        gap,
        ...(layout === "grid" ? { gridTemplateColumns: `repeat(${Math.max(1, Math.min(gr.cols ?? 2, members.length))}, max-content)`, alignItems: gr.align ?? "start" } : { flexDirection: layout === "column" ? "column" : "row", alignItems: gr.align ?? "start" }),
      }}
    >
      {members.map(render)}
    </div>
  );

  return (
    <div
      ref={box}
      data-gadget-group={gr.id}
      aria-label={t("gadgetGroup.aria", { name: title || t("gadgetGroup.untitled"), n: members.length })}
      role="group"
      className="group/grp absolute z-605 select-none"
      style={{ left: r.x, top: r.y, paddingTop: gr.collapsed ? 0 : lift }}
      onContextMenu={openMenu}
    >
      {title && !gr.collapsed && <TitleAbove cfg={gr} onRename={rename} />}
      <div
        className={`relative rounded-xl border ${frame ? "border-line/70 shadow-[0_8px_24px_rgba(0,0,0,.35)]" : "border-transparent"} ${over ? "ring-2 ring-primary/80" : ""}`}
        style={frame ? boxStyle(undefined) : undefined}
      >
        <div className={`flex ${side ? "flex-row items-stretch" : "flex-col"}`} style={{ padding: pad, gap: titleNode ? 0 : titleTop ? 4 : 0 }}>
          {!gr.collapsed && (titleNode ?? titleTop)}
          {content}
        </div>
      </div>
      {/* hover chrome on the bottom edge (gadgets keep theirs on top): move, settings, add, collapse, ungroup */}
      <div
        className={`absolute start-1/2 -translate-x-1/2 -bottom-2.5 z-2 h-5 px-2 rounded-full bg-raised border border-primary/50 text-dim flex items-center gap-1.5 opacity-0 group-hover/grp:opacity-100 focus-within:opacity-100 transition-opacity touch-none ${gr.locked ? "" : "cursor-grab active:cursor-grabbing"}`}
        onPointerDown={startMove}
        title={gr.locked ? t("gadgetGroup.locked") : t("gadgetGroup.drag")}
      >
        {gr.locked ? <Lock size={10} /> : <GripHorizontal size={12} />}
        <Boxes size={11} className="text-primary" />
        <button className="hover:text-fg" onPointerDown={(e) => e.stopPropagation()} onClick={() => setSettings(!settings)} title={t("gadgetGroup.settings")}>
          <Settings2 size={11} />
        </button>
        <button className="hover:text-fg" onPointerDown={(e) => e.stopPropagation()} onClick={() => setAdding(!adding)} title={t("gadgetGroup.add")}>
          <Plus size={12} />
        </button>
        {!gr.collapsed && collapseBtn}
        <button className="hover:text-bad" onPointerDown={(e) => e.stopPropagation()} onClick={breakUp} title={t("gadgetGroup.ungroup")}>
          <X size={12} />
        </button>
      </div>
      {settings && <GroupSettings gr={gr} anchor={box} onClose={() => setSettings(false)} />}
      {adding && <GroupAdd gr={gr} anchor={box} onClose={() => setAdding(false)} />}
      {menu && (
        <MenuBox at={menu} label={t("gadgetGroup.menu")} onClose={() => setMenu(null)} returnFocus={() => box.current?.focus()}>
          <Item icon={Settings2} onClick={() => (setMenu(null), setSettings(true))}>
            {t("gadgetGroup.settings")}
          </Item>
          <Item icon={Plus} onClick={() => (setMenu(null), setAdding(true))}>
            {t("gadgetGroup.add")}
          </Item>
          <Item icon={gr.collapsed ? ChevronDown : ChevronRight} onClick={() => (setMenu(null), updateGroup(gr.id, { collapsed: !gr.collapsed || undefined }))}>
            {gr.collapsed ? t("gadgetGroup.expand") : t("gadgetGroup.collapse")}
          </Item>
          <Item icon={gr.locked ? LockOpen : Lock} onClick={() => (setMenu(null), updateGroup(gr.id, { locked: !gr.locked || undefined }))}>
            {gr.locked ? t("gadgetGroup.unlock") : t("gadgetGroup.lock")}
          </Item>
          <Sep />
          <Item icon={Ungroup} onClick={() => (setMenu(null), breakUp())}>
            {t("gadgetGroup.ungroup")}
          </Item>
          <Item icon={Trash2} danger disabled={empty} onClick={() => (setMenu(null), removeGroupAndGadgets(gr.id))}>
            {t("gadgetGroup.removeAll", { count: members.length })}
          </Item>
        </MenuBox>
      )}
    </div>
  );
}

/** A small anchored panel in a portal (settings and add lists). */
function Panel({ anchor, deps, width = 250, onClose, children }: { anchor: React.RefObject<HTMLElement | null>; deps: unknown[]; width?: number; onClose: () => void; children: React.ReactNode }) {
  const panel = useRef<HTMLDivElement>(null);
  const pos = useAnchoredPos(anchor, panel, deps);
  // Closes on a click outside it (not on its own gadget or group) and on Escape wherever focus is.
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    const onDown = (e: PointerEvent) => {
      const t = e.target as Node;
      if (!panel.current?.contains(t) && !anchor.current?.contains(t)) close.current();
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && close.current();
    window.addEventListener("pointerdown", onDown, true);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("pointerdown", onDown, true);
      window.removeEventListener("keydown", onKey);
    };
  }, [anchor]);
  return createPortal(
    <div
      ref={panel}
      className="fixed z-2200 panel p-2.5 grid gap-2 text-xs shadow-[0_12px_32px_rgba(0,0,0,.5)] overflow-y-auto overscroll-contain"
      style={{ width, left: pos?.x ?? 0, top: pos?.y ?? 0, maxHeight: pos?.maxH ?? "80vh", visibility: pos ? "visible" : "hidden" }}
      onPointerDown={(e) => e.stopPropagation()}
    >
      {children}
    </div>,
    document.body,
  );
}

function Seg<T extends string | number>({ label, value, options, onChange }: { label: string; value: T; options: { v: T; label: string }[]; onChange: (v: T) => void }) {
  return (
    <div className="grid gap-1">
      <span className="text-dim">{label}</span>
      <div className="seg w-full" role="group" aria-label={label}>
        {options.map((o) => (
          <button key={String(o.v)} className="flex-1" data-on={value === o.v} aria-pressed={value === o.v} onClick={() => onChange(o.v)}>
            {o.label}
          </button>
        ))}
      </div>
    </div>
  );
}

function Toggle({ label, on, onChange }: { label: string; on: boolean; onChange: (v: boolean) => void }) {
  return (
    <label className="flex items-center justify-between gap-2 cursor-pointer">
      <span className="text-dim">{label}</span>
      <input type="checkbox" className="accent-primary" checked={on} onChange={(e) => onChange(e.target.checked)} />
    </label>
  );
}

/** Title, title style and colour, layout, spacing, alignment and the card. */
function GroupSettings({ gr, anchor, onClose }: { gr: GadgetGroup; anchor: React.RefObject<HTMLElement | null>; onClose: () => void }) {
  const { t } = useTranslation();
  const set = (p: Partial<GadgetGroup>) => updateGroup(gr.id, p);
  const layout = gr.layout ?? "row";
  return (
    <Panel anchor={anchor} deps={[gr.x, gr.y, layout]} width={270} onClose={onClose}>
      <div className="text-[10px] font-semibold uppercase tracking-wider text-dim">{t("gadgetGroup.settings")}</div>
      <TitleFields cfg={gr} update={(p) => set(p)} onDone={onClose} />
      <div className="h-px bg-line" />
      <Seg<GroupLayout>
        label={t("gadgetGroup.layout")}
        value={layout}
        options={(["row", "column", "grid"] as GroupLayout[]).map((v) => ({ v, label: t(`gadgetGroup.layouts.${v}`) }))}
        onChange={(v) => set({ layout: v })}
      />
      {layout === "grid" && (
        <Seg<number> label={t("gadgetGroup.cols")} value={gr.cols ?? 2} options={[2, 3, 4, 5, 6].map((v) => ({ v, label: String(v) }))} onChange={(v) => set({ cols: v })} />
      )}
      <Seg<GroupAlign>
        label={t("gadgetGroup.align")}
        value={gr.align ?? "start"}
        options={(["start", "center", "end"] as GroupAlign[]).map((v) => ({ v, label: t(`gadgetGroup.aligns.${layout === "column" ? "col" : "row"}.${v}`) }))}
        onChange={(v) => set({ align: v })}
      />
      <Seg<number> label={t("gadgetGroup.gap")} value={gr.gap ?? 6} options={GROUP_GAPS.map((v) => ({ v, label: `${v}` }))} onChange={(v) => set({ gap: v })} />
      <Toggle label={t("gadgetGroup.frame")} on={gr.frame ?? true} onChange={(v) => set({ frame: v ? undefined : false })} />
      <Toggle label={t("gadgetGroup.seamless")} on={!!gr.seamless} onChange={(v) => set({ seamless: v || undefined })} />
      <Toggle label={t("gadgetGroup.lockAll")} on={!!gr.locked} onChange={(v) => set({ locked: v || undefined })} />
      <button className="btn h-6" onClick={onClose}>
        {t("common.close")}
      </button>
    </Panel>
  );
}

/** Add gadgets that are already on this view, or a new one from the + Gadget menu. */
function GroupAdd({ gr, anchor, onClose }: { gr: GadgetGroup; anchor: React.RefObject<HTMLElement | null>; onClose: () => void }) {
  const { t } = useTranslation();
  const gadgets = useApp((s) => s.settings.gadgets);
  const groups = useApp((s) => s.settings.gadgetGroups ?? []);
  const here = gadgets.filter((g) => (g.board ?? undefined) === (BOARD ?? undefined) && !gr.items.includes(g.id));
  return (
    <Panel anchor={anchor} deps={[gr.x, gr.y]} onClose={onClose}>
      <div className="text-[10px] font-semibold uppercase tracking-wider text-dim">{t("gadgetGroup.addExisting")}</div>
      {here.length === 0 && <div className="text-dim">{t("gadgetGroup.noneToAdd")}</div>}
      <div className="grid gap-0.5">
        {here.map((g) => {
          const other = groupOf(g.id, groups);
          return (
            <button key={g.id} className="flex items-center gap-2 px-1.5 h-7 rounded text-start hover:bg-raised" onClick={() => addToGroup(gr.id, g.id)}>
              <Plus size={12} className="text-primary shrink-0" />
              <span className="truncate">{gadgetName(t, g)}</span>
              {other && <span className="ms-auto text-[10px] text-dim truncate max-w-[90px]">{other.title || t("gadgetGroup.untitled")}</span>}
            </button>
          );
        })}
      </div>
      <button
        className="btn btn-primary h-7"
        onClick={() => {
          joinNextGadget(gr.id);
          onClose();
          window.dispatchEvent(new Event(OPEN_ADD_GADGET));
        }}
      >
        <Plus size={12} />
        {t("gadgetGroup.addNew")}
      </button>
    </Panel>
  );
}

/** A gadget's Group button: start a group with it, move it to another, or take it out. */
export function GroupPicker({ g, anchor, onClose }: { g: GadgetCfg; anchor: React.RefObject<HTMLElement | null>; onClose: () => void }) {
  const { t } = useTranslation();
  const groups = useApp((s) => s.settings.gadgetGroups ?? []).filter((gr) => (gr.board ?? undefined) === (BOARD ?? undefined));
  const mine = groupOf(g.id, groups);
  const done = (f: () => void) => () => {
    f();
    onClose();
  };
  return (
    <Panel anchor={anchor} deps={[g.x, g.y]} width={230} onClose={onClose}>
      <div className="text-[10px] font-semibold uppercase tracking-wider text-dim">{t("gadgetGroup.menu")}</div>
      <div className="grid gap-0.5">
        <button
          className="flex items-center gap-2 px-1.5 h-7 rounded text-start hover:bg-raised"
          onClick={done(() => {
            const b = anchor.current?.getBoundingClientRect();
            const p = (anchor.current?.closest("[data-gadget-group]") ?? anchor.current)?.parentElement?.getBoundingClientRect();
            addGadgetGroup([g.id], b && p ? { x: b.left - p.left, y: b.top - p.top } : undefined);
          })}
        >
          <Boxes size={12} className="text-primary shrink-0" />
          {t("gadgetGroup.newWith")}
        </button>
        {groups
          .filter((gr) => gr.id !== mine?.id)
          .map((gr) => (
            <button key={gr.id} className="flex items-center gap-2 px-1.5 h-7 rounded text-start hover:bg-raised" onClick={done(() => addToGroup(gr.id, g.id))}>
              <Plus size={12} className="text-primary shrink-0" />
              <span className="truncate">{t("gadgetGroup.addTo", { name: gr.title || t("gadgetGroup.untitled") })}</span>
            </button>
          ))}
        {mine && (
          <button className="flex items-center gap-2 px-1.5 h-7 rounded text-start hover:bg-raised" onClick={done(() => {
            const b = anchor.current?.getBoundingClientRect();
            const p = (anchor.current?.closest("[data-gadget-group]") as HTMLElement | null)?.offsetParent?.getBoundingClientRect();
            removeFromGroup(g.id, b && p ? { x: b.left - p.left + 16, y: b.top - p.top + 16 } : undefined);
          })}>
            <LogOut size={12} className="text-muted shrink-0" />
            {t("gadgetGroup.leave")}
          </button>
        )}
      </div>
    </Panel>
  );
}
