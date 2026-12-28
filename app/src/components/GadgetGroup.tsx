// A gadget group on the Fly view or the gadget board: one floating box that
// lays out its gadgets in a row, a column or a grid, with an optional title in
// one of the shared title styles. Gadgets join by drag and drop, from their
// Group button, or from the group's own + menu.
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal, flushSync } from "react-dom";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { Boxes, ChevronDown, ChevronRight, GripHorizontal, Lock, LockOpen, LogOut, Maximize2, Palette, Plus, Settings2, Trash2, Ungroup, X } from "lucide-react";
import { useApp, type GadgetCfg } from "../lib/store";
import { BOARD, SURFACE, destinations, moveGroup, surfaceEl } from "../lib/gadgetBoard";
import { MoveButton } from "./GadgetMove";
import { ORDER, VERTICAL, placementBounds, settle, useFloating } from "../lib/placement";
import { fieldLabel } from "../lib/fields";
import { isDrag } from "../lib/gadgetDrag";
import { boxStyle, cleanLook, type GadgetLook } from "../lib/gadgetLook";
import {
  GROUP_GAPS,
  GROUP_PAD,
  OPEN_ADD_GADGET,
  addToGroup,
  createGroup,
  freeLayout,
  groupOf,
  joinNextGadget,
  membersOf,
  removeFromGroup,
  removeGroupAndGadgets,
  type Spot,
  ungroup,
  updateGroup,
  useGroupDrop,
  type GadgetGroup,
  type GroupAlign,
  type GroupLayout,
} from "../lib/gadgetGroups";
import { cleanTitle, titleLift, titleStyleOf } from "../lib/groupTitle";
import { placedAt } from "../lib/placed";
import { TitleAbove, TitleFields, TitleInRow } from "./GroupTitle";
import { MenuBox, Item, MoveItems, Sep } from "./GadgetMenu";
import { check, slider, useAnchoredPos } from "./GadgetLookPanel";
import { FlowFields } from "./FlightGadget";

const EMPTY = { w: 200, h: 64 };

function patchGadget(id: string, p: Partial<GadgetCfg>) {
  const s = useApp.getState();
  s.setSettings({ gadgets: s.settings.gadgets.map((g) => (g.id === id ? { ...g, ...p } : g)) });
}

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
    case "delivery":
      return t("delivery.gadget.title");
    case "proximity":
      return t("proximity.title");
    case "battery":
      return t("battery.title");
    case "dive":
      return t("sub.dive");
    case "weather":
      return t("weather.gadgetTitle");
    case "flight":
      return t("flightStrip.label");
    case "attitude":
    case "compass":
    case "turn":
    case "clock":
      return t(`instruments.kind.${g.kind}`);
    case "gauge":
      return `${g.inst?.label || fieldLabel(t, g.field)} · ${t("instruments.kind.gauge")}`;
    default:
      return `${fieldLabel(t, g.field)} · ${t(`gadget.kind.${g.kind}`)}`;
  }
}

/** A new, empty group, upper right of the view (left of the + Gadget button). */
export function addGadgetGroup(items: string[] = [], at?: { x: number; y: number }) {
  const view = surfaceEl();
  const W = view?.clientWidth ?? 1200;
  let spot = at ?? { x: Math.max(0, W - EMPTY.w - 160), y: 48 };
  if (!at && !BOARD && placementBounds()) spot = settle("group:new", { ...spot, ...EMPTY }, VERTICAL);
  return createGroup(spot, SURFACE, items);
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
  // The group's own bar is hovered: its whole box lights up, so it reads as the group's (not a gadget's).
  const [hot, setHot] = useState(false);
  const [size, setSize] = useState<{ w: number; h: number } | null>(null);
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
    let moved = false;
    const move = (ev: PointerEvent) => {
      // A click on the grip isn't a move.
      if (!moved && !isDrag(ev.clientX - x0, ev.clientY - y0)) return;
      moved = true;
      cur = { x: Math.max(0, Math.min(parent.clientWidth - w, s0.x + ev.clientX - x0)), y: Math.max(0, Math.min(parent.clientHeight - h, s0.y + ev.clientY - y0)) };
      setDrag(cur);
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      setDrag(null);
      if (!moved) return;
      const p = BOARD ? cur : settle(`group:${gr.id}`, { ...cur, w, h });
      updateGroup(gr.id, { x: Math.round(p.x), y: Math.round(p.y) });
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  /** The whole group, laid out as it is, to another place: the Fly view, the map window or the gadget board. */
  const moves = (empty ? [] : destinations(gr.board)).map((to) => ({
    to,
    run: () => {
      const el = box.current;
      moveGroup(gr.id, to, { w: el?.offsetWidth ?? 300, h: el?.offsetHeight ?? 120 });
    },
  }));

  /** Break up the group, leaving every gadget where it is on screen. */
  const breakUp = () => {
    // A collapsed group draws only its chip: lay its gadgets out first, so each is let go where it would show.
    if (gr.collapsed) flushSync(() => updateGroup(gr.id, { collapsed: undefined }));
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
  // Free layout: each gadget where it was put. A size set by the corner is the least the content takes.
  const free = layout === "free" ? freeLayout(members, gr.spots, gap) : null;
  const minW = size?.w ?? gr.w ?? 0;
  const minH = size?.h ?? gr.h ?? 0;
  // In a card made wider than its gadgets, a row lines them up along it as the line-up says.
  const justify = gr.align === "center" ? "center" : gr.align === "end" ? "flex-end" : undefined;

  /** Drag the corner: the card's least content size (it still grows to fit its gadgets). */
  const startSize = (e: React.PointerEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (gr.locked || e.button !== 0 || !inner.current) return;
    const x0 = e.clientX;
    const y0 = e.clientY;
    const s0 = { w: inner.current.offsetWidth, h: inner.current.offsetHeight };
    let cur = s0;
    const move = (ev: PointerEvent) => {
      cur = { w: Math.max(40, Math.round(s0.w + ev.clientX - x0)), h: Math.max(30, Math.round(s0.h + ev.clientY - y0)) };
      setSize(cur);
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      setSize(null);
      updateGroup(gr.id, { w: cur.w, h: cur.h });
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };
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
  // On the gadget board, record the drawn size: the main window places new pop-outs below it.
  useEffect(() => {
    const el = box.current;
    if (!BOARD || !el) return;
    let t: ReturnType<typeof setTimeout> | null = null;
    const ro = new ResizeObserver(() => {
      if (t) clearTimeout(t);
      t = setTimeout(() => {
        const cur = (useApp.getState().settings.gadgetGroups ?? []).find((x) => x.id === gr.id);
        const d = { w: el.offsetWidth, h: el.offsetHeight };
        if (cur && (Math.abs((cur.drawn?.w ?? 0) - d.w) > 2 || Math.abs((cur.drawn?.h ?? 0) - d.h) > 2)) updateGroup(gr.id, { drawn: d });
      }, 300);
    });
    ro.observe(el);
    return () => {
      ro.disconnect();
      if (t) clearTimeout(t);
    };
  }, [gr.id]);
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
      onClick={() => {
        // Collapsing removes the bar before its pointer-leave can clear the highlight.
        setHot(false);
        updateGroup(gr.id, { collapsed: !gr.collapsed || undefined });
      }}
      title={gr.collapsed ? t("gadgetGroup.expand") : t("gadgetGroup.collapse")}
      aria-expanded={!gr.collapsed}
    >
      {gr.collapsed ? <ChevronRight size={12} /> : <ChevronDown size={12} />}
    </button>
  );

  const content = gr.collapsed ? (
    // Collapsed: no bar over it. The chip drags the group; a double-click or its arrow expands it.
    <div
      className={`flex items-center gap-1.5 h-7 ps-1 pe-2 text-[11px] text-dim whitespace-nowrap touch-none ${gr.locked ? "" : "cursor-grab active:cursor-grabbing"}`}
      onPointerDown={startMove}
      onDoubleClick={() => updateGroup(gr.id, { collapsed: undefined })}
      title={t("gadgetGroup.expandHint")}
      data-group-chip
    >
      <button
        className="shrink-0 grid place-items-center w-6 h-6 rounded-md text-fg hover:bg-raised hover:text-primary"
        onPointerDown={(e) => e.stopPropagation()}
        onClick={() => updateGroup(gr.id, { collapsed: undefined })}
        title={t("gadgetGroup.expand")}
        aria-label={t("gadgetGroup.expand")}
        aria-expanded={false}
        data-group-expand
      >
        <ChevronRight size={14} />
      </button>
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
  ) : layout === "free" ? (
    <div ref={inner} data-group-content className="relative" style={{ width: Math.max(free!.w, minW), height: Math.max(free!.h, minH) }}>
      {members.map((m) => (
        <div key={m.id} className="absolute" style={{ left: free!.at[m.id].x, top: free!.at[m.id].y }}>
          {render(m)}
        </div>
      ))}
    </div>
  ) : (
    <div
      ref={inner}
      data-group-content
      className={layout === "grid" ? "grid" : "flex"}
      style={{
        gap,
        minWidth: minW || undefined,
        minHeight: minH || undefined,
        ...(layout === "grid" ? { gridTemplateColumns: `repeat(${Math.max(1, Math.min(gr.cols ?? 2, members.length))}, max-content)`, alignItems: gr.align ?? "start", justifyContent: justify } : { flexDirection: layout === "column" ? "column" : "row", alignItems: gr.align ?? "start", justifyContent: layout === "row" ? justify : undefined }),
      }}
    >
      {members.map(render)}
    </div>
  );

  return (
    <div
      ref={box}
      data-gadget-group={gr.id}
      aria-label={t("gadgetGroup.aria", { name: title || t("gadgetGroup.untitled"), count: members.length })}
      role="group"
      className="group/grp absolute z-605 select-none"
      style={{ left: r.x, top: r.y, paddingTop: gr.collapsed ? 0 : lift }}
      onContextMenu={openMenu}
    >
      {title && !gr.collapsed && <TitleAbove cfg={gr} onRename={rename} />}
      <div
        className={`relative rounded-xl border ${frame ? "border-line/70 shadow-[0_8px_24px_rgba(0,0,0,.35)]" : "border-transparent"} ${over ? "ring-2 ring-primary/80" : hot ? "ring-2 ring-primary/60 ring-offset-2 ring-offset-transparent" : ""}`}
        style={frame ? boxStyle(gr.look) : undefined}
      >
        <div className={`flex ${side ? "flex-row items-stretch" : "flex-col"}`} style={{ padding: pad, gap: titleNode ? 0 : titleTop ? 4 : 0 }}>
          {!gr.collapsed && (titleNode ?? titleTop)}
          {content}
        </div>
      </div>
      {/* The group's bar, on the bottom edge (a gadget's own bar is on its top edge, grey and unlabelled):
          labelled "Group" in the accent colour, and the whole group lights up while it is hovered. */}
      {/* Not while collapsed: the chip itself drags, its arrow expands, and right-click has the rest. */}
      {!gr.collapsed && (
      <div
        className={`absolute left-1/2 -translate-x-1/2 -bottom-3 z-2 h-6 ps-1 pe-2 rounded-full bg-[color-mix(in_oklch,var(--primary)_22%,var(--raised))] border border-primary text-fg flex items-center gap-1.5 opacity-0 group-hover/grp:opacity-100 focus-within:opacity-100 transition-opacity touch-none whitespace-nowrap shadow-[0_4px_12px_rgba(0,0,0,.4)] ${gr.locked ? "" : "cursor-grab active:cursor-grabbing"}`}
        onPointerDown={startMove}
        onPointerEnter={() => setHot(true)}
        onPointerLeave={() => setHot(false)}
        title={gr.locked ? t("gadgetGroup.locked") : t("gadgetGroup.drag")}
        data-group-bar
      >
        <span className="inline-flex items-center gap-1 h-4 px-1.5 rounded-full bg-primary text-[color:var(--bg)] text-[9.5px] font-bold uppercase tracking-wider">
          <Boxes size={10} />
          {t("gadgetGroup.tag")}
        </span>
        {gr.locked ? <Lock size={10} className="text-dim" /> : <GripHorizontal size={12} className="text-dim" />}
        {title && <span className="max-w-[90px] truncate text-[10.5px] font-semibold">{title}</span>}
        <button className="hover:text-fg" onPointerDown={(e) => e.stopPropagation()} onClick={() => setSettings(!settings)} title={t("gadgetGroup.settings")}>
          <Settings2 size={11} />
        </button>
        <button className="hover:text-fg" onPointerDown={(e) => e.stopPropagation()} onClick={() => setAdding(!adding)} title={t("gadgetGroup.add")}>
          <Plus size={12} />
        </button>
        {collapseBtn}
        <MoveButton moves={moves} title={t("gadgetMove.groupTitle")} />
        <button className="hover:text-bad" onPointerDown={(e) => e.stopPropagation()} onClick={breakUp} title={t("gadgetGroup.ungroup")}>
          <X size={12} />
        </button>
      </div>
      )}
      {!gr.locked && !gr.collapsed && !empty && (
        <div
          className="absolute right-0 bottom-0 z-2 w-3.5 h-3.5 cursor-nwse-resize opacity-0 group-hover/grp:opacity-100 touch-none"
          style={{ background: "linear-gradient(135deg, transparent 50%, var(--primary) 50%, var(--primary) 60%, transparent 60%, transparent 72%, var(--primary) 72%, var(--primary) 82%, transparent 82%)" }}
          onPointerDown={startSize}
          data-group-resize
          onDoubleClick={() => updateGroup(gr.id, { w: undefined, h: undefined })}
          title={t("gadgetGroup.resize")}
        />
      )}
      {settings && <GroupSettings gr={gr} anchor={box} onClose={() => setSettings(false)} />}
      {adding && <GroupAdd gr={gr} anchor={box} onClose={() => setAdding(false)} />}
      {menu && (
        <MenuBox at={menu} label={t("gadgetGroup.menu")} onClose={() => setMenu(null)} returnFocus={() => box.current?.focus()}>
          <div className="px-3 pt-1 pb-1 flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-wider text-primary">
            <Boxes size={11} />
            <span className="truncate">{t("gadgetGroup.menuHead", { name: title || t("gadgetGroup.untitled") })}</span>
          </div>
          <Item icon={Settings2} onClick={() => (setMenu(null), setSettings(true))}>
            {t("gadgetGroup.settings")}
          </Item>
          <Item icon={Palette} onClick={() => (setMenu(null), setSettings(true))}>
            {t("gadgetGroup.look")}
          </Item>
          <Item icon={Plus} onClick={() => (setMenu(null), setAdding(true))}>
            {t("gadgetGroup.add")}
          </Item>
          <Item icon={gr.collapsed ? ChevronDown : ChevronRight} onClick={() => (setMenu(null), setHot(false), updateGroup(gr.id, { collapsed: !gr.collapsed || undefined }))}>
            {gr.collapsed ? t("gadgetGroup.expand") : t("gadgetGroup.collapse")}
          </Item>
          <Item icon={gr.locked ? LockOpen : Lock} onClick={() => (setMenu(null), updateGroup(gr.id, { locked: !gr.locked || undefined }))}>
            {gr.locked ? t("gadgetGroup.unlock") : t("gadgetGroup.lock")}
          </Item>
          {(gr.w || gr.h) && (
            <Item icon={Maximize2} onClick={() => (setMenu(null), updateGroup(gr.id, { w: undefined, h: undefined }))}>
              {t("gadgetGroup.fit")}
            </Item>
          )}
          <MoveItems moves={moves} run={(f) => () => (setMenu(null), f())} />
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
      style={{ ...placedAt(pos), width, maxHeight: pos?.maxH ?? "80vh" }}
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
  const gadgets = useApp((s) => s.settings.gadgets);
  const members = membersOf(gr, gadgets);
  const flights = members.filter((g) => g.kind === "flight");
  const look = gr.look ?? {};
  const saveLook = (p: Partial<GadgetLook>) => set({ look: cleanLook({ ...look, ...p }) });
  /** To Free: every gadget keeps the spot it has now, so nothing jumps. */
  const pickLayout = (v: GroupLayout) => {
    if (v !== "free") return set({ layout: v });
    const el = document.querySelector(`[data-gadget-group="${gr.id}"] [data-group-content]`);
    const r0 = el?.getBoundingClientRect();
    const spots: Record<string, Spot> = {};
    if (el && r0)
      el.querySelectorAll<HTMLElement>("[data-gadget-id]").forEach((m) => {
        if (m.closest("[data-gadget-group]") !== el.closest("[data-gadget-group]")) return;
        const r = m.getBoundingClientRect();
        spots[m.dataset.gadgetId!] = { x: Math.round(r.left - r0.left), y: Math.round(r.top - r0.top) };
      });
    set({ layout: "free", spots });
    // The content may start elsewhere in Free (a title beside a row goes above it): move the group so no gadget jumps.
    if (!r0) return;
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        const r1 = document.querySelector(`[data-gadget-group="${gr.id}"] [data-group-content]`)?.getBoundingClientRect();
        const cur = (useApp.getState().settings.gadgetGroups ?? []).find((x) => x.id === gr.id);
        if (!r1 || !cur) return;
        const dx = Math.round(r0.left - r1.left);
        const dy = Math.round(r0.top - r1.top);
        if (dx || dy) updateGroup(gr.id, { x: Math.max(0, cur.x + dx), y: Math.max(0, cur.y + dy) });
      }),
    );
  };
  return (
    <Panel anchor={anchor} deps={[gr.x, gr.y, layout]} width={270} onClose={onClose}>
      <div className="text-[10px] font-semibold uppercase tracking-wider text-dim">{t("gadgetGroup.settings")}</div>
      <TitleFields cfg={gr} update={(p) => set(p)} onDone={onClose} />
      <div className="h-px bg-line" />
      <Seg<GroupLayout>
        label={t("gadgetGroup.layout")}
        value={layout}
        options={(["row", "column", "grid", "free"] as GroupLayout[]).map((v) => ({ v, label: t(`gadgetGroup.layouts.${v}`) }))}
        onChange={pickLayout}
      />
      {layout === "free" ? (
        <div className="text-[11px] text-dim" data-group-hint="free">
          {t("gadgetGroup.freeHint")}
        </div>
      ) : (
        members.length < 2 && (
          <div className="text-[11px] text-dim" data-group-hint="one">
            {t("gadgetGroup.oneHint")}
          </div>
        )
      )}
      {layout === "grid" && (
        <Seg<number> label={t("gadgetGroup.cols")} value={gr.cols ?? 2} options={[2, 3, 4, 5, 6].map((v) => ({ v, label: String(v) }))} onChange={(v) => set({ cols: v })} />
      )}
      {layout !== "free" && (
        <Seg<GroupAlign>
          label={t("gadgetGroup.align")}
          value={gr.align ?? "start"}
          options={(["start", "center", "end"] as GroupAlign[]).map((v) => ({ v, label: t(`gadgetGroup.aligns.${layout === "column" ? "col" : "row"}.${v}`) }))}
          onChange={(v) => set({ align: v })}
        />
      )}
      <Seg<number> label={t("gadgetGroup.gap")} value={gr.gap ?? 6} options={GROUP_GAPS.map((v) => ({ v, label: `${v}` }))} onChange={(v) => set({ gap: v })} />
      {flights.map((g) => (
        <FlowFields key={g.id} g={g} update={(p) => patchGadget(g.id, p)} label={t("buttonFlow.inGroup", { name: gadgetName(t, g) })} />
      ))}
      <div className="h-px bg-line" />
      <div className="text-[10px] font-semibold uppercase tracking-wider text-dim">{t("gadgetGroup.look")}</div>
      <Toggle label={t("gadgetGroup.frame")} on={gr.frame ?? true} onChange={(v) => set({ frame: v ? undefined : false })} />
      {(gr.frame ?? true) && (
        <div className="grid gap-0.5" data-group-look>
          {slider(t, look, saveLook, "bg", t("gadgetLook.opacity"), "%")}
          <div className="flex flex-wrap gap-x-3">
            {check(t, look, saveLook, "blur", t("gadgetLook.blur"))}
            {check(t, look, saveLook, "border", t("gadgetLook.border"))}
            {check(t, look, saveLook, "shadow", t("gadgetLook.shadow"))}
          </div>
        </div>
      )}
      <Toggle label={t("gadgetGroup.seamless")} on={!!gr.seamless} onChange={(v) => set({ seamless: v || undefined })} />
      <Toggle label={t("gadgetGroup.lockAll")} on={!!gr.locked} onChange={(v) => set({ locked: v || undefined })} />
      {(gr.w || gr.h) && (
        <button className="btn h-6" onClick={() => set({ w: undefined, h: undefined })}>
          <Maximize2 size={11} />
          {t("gadgetGroup.fit")}
        </button>
      )}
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
  const here = gadgets.filter((g) => (g.board ?? undefined) === (SURFACE ?? undefined) && !gr.items.includes(g.id));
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
  const groups = useApp((s) => s.settings.gadgetGroups ?? []).filter((gr) => (gr.board ?? undefined) === (SURFACE ?? undefined));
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
