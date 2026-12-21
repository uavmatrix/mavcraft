// Status drawer: every value the vehicle reports, grouped by area and
// searchable (Mission Planner's Status tab, made calm). The list is
// virtualised and values are written straight to the DOM four times a second,
// so telemetry never re-renders React; the row list is rebuilt only when the
// set of values changes (a new message type arrives). Star a value to pin it to
// the Quick values gadget on the Fly view; right-click for more.
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ChevronRight, ChevronsDownUp, ChevronsUpDown, Copy, Gauge, Search, Star, StarOff, X } from "lucide-react";
import { FIELDS, field, fieldLabel, fmtValue, isMav, level, rawToDisplay } from "../lib/fields";
import { mavCatalog, type MsgFields } from "../lib/mavFields";
import { definePrefs } from "../lib/prefs";
import { live, useApp } from "../lib/store";
import { useUnits } from "../lib/units";
import { GROUPS, STATUS_FIELDS, TEXT_ROWS, buildRows, filterRows, rawValues, shapeOf, type Snapshot, type StatusGroup, type StatusRow } from "../lib/status";
import { pinnedKeys } from "../lib/quickValues";
import { useDrivers } from "../lib/pluginDrivers";
import { addGadget, pinValue, unpinValue } from "./Gadgets";
import { BatteryList } from "./BatteryPanel";
import { GADGET_KINDS, Item, MenuBox, Sep } from "./GadgetMenu";

export const useStatusPrefs = definePrefs("status", { collapsed: [] as string[], tab: "values" as StatusTab });

/** Where raw MAVLink values come from; replaceable for screenshots and tests. */
export const statusSource: { catalog: () => Promise<MsgFields[]> } = { catalog: mavCatalog };

const TELE_FIELDS = [...FIELDS, ...STATUS_FIELDS];
const TEXT = new Map(TEXT_ROWS.map((r) => [r.key, r]));
const ROW_H = 24;
const HEAD_H = 30;
const POLL_MS = 500;
const PAINT_MS = 250;

type VItem = { kind: "head"; group: StatusGroup; count: number; top: number } | { kind: "row"; row: StatusRow; top: number };

export type StatusTab = "values" | "batteries";

/** Every value the vehicle reports, or its batteries in detail. */
export function StatusDrawer() {
  const { t } = useTranslation();
  const tab = useStatusPrefs((s) => s.tab);
  const setPrefs = useStatusPrefs((s) => s.set);
  return (
    <div className="h-full flex flex-col">
      <div className="px-3 pt-2.5 flex">
        <div className="seg w-full" role="tablist" aria-label={t("status.tabs")}>
          {(["values", "batteries"] as StatusTab[]).map((k) => (
            <button key={k} role="tab" aria-selected={tab === k} className="flex-1" data-on={tab === k} onClick={() => setPrefs({ tab: k })}>
              {t(`status.tab.${k}`)}
            </button>
          ))}
        </div>
      </div>
      <div className="flex-1 min-h-0">{tab === "batteries" ? <BatteryList /> : <ValuesPane />}</div>
    </div>
  );
}

function ValuesPane() {
  const { t, i18n } = useTranslation();
  useUnits((u) => `${u.dist}${u.alt}${u.speed}${u.vspeed}${u.temp}`); // units change the row units
  const [q, setQ] = useState("");
  const [pinnedOnly, setPinnedOnly] = useState(false);
  const collapsed = useStatusPrefs((s) => s.collapsed);
  const setPrefs = useStatusPrefs((s) => s.set);
  const pinnedSig = useApp((s) => pinnedKeys(s.settings.gadgets).join("\n"));
  const pinned = useMemo(() => new Set(pinnedSig ? pinnedSig.split("\n") : []), [pinnedSig]);
  const [menu, setMenu] = useState<{ x: number; y: number; row: StatusRow } | null>(null);

  // Latest snapshot and raw values live in refs; `shape` changes only when rows come or go.
  const snap = useRef<Snapshot>({ t: live.t, msgs: [] });
  const raw = useRef(new Map<string, number>());
  const [shape, setShape] = useState(() => shapeOf(snap.current));
  const [loaded, setLoaded] = useState(false);

  // Visible value cells by row key, painted from the refs.
  const cells = useRef(new Map<string, HTMLElement>());
  const paintOne = useCallback(
    (key: string, el: HTMLElement) => {
      const tel = snap.current.t;
      let s: string;
      let lv = "ok";
      const text = TEXT.get(key);
      if (text) s = tel ? text.text(tel, t as never) : "—";
      else {
        const f = field(key);
        const v = isMav(key) ? rawToDisplay(key, raw.current.get(key.slice(4)) ?? NaN) : tel ? f.get(tel) : NaN;
        s = fmtValue(v, f.decimals, f.wrap);
        lv = level(v, f.bad, f.warn, f.crit);
      }
      if (el.textContent !== s) el.textContent = s;
      if (el.dataset.level !== lv) el.dataset.level = lv;
    },
    [t],
  );
  const paint = useCallback(() => {
    snap.current.t = live.t;
    for (const [k, el] of cells.current) paintOne(k, el);
  }, [paintOne]);

  // Poll the raw catalog twice a second; paint telemetry four times a second.
  useEffect(() => {
    let alive = true;
    const load = async () => {
      let msgs: MsgFields[] = [];
      try {
        msgs = await statusSource.catalog();
      } catch {
        /* no link: telemetry rows only */
      }
      if (!alive) return;
      snap.current = { t: live.t, msgs };
      raw.current = rawValues(snap.current);
      setShape(shapeOf(snap.current));
      setLoaded(true);
      paint();
    };
    void load();
    const poll = setInterval(load, POLL_MS);
    const tick = setInterval(paint, PAINT_MS);
    return () => {
      alive = false;
      clearInterval(poll);
      clearInterval(tick);
    };
  }, [paint]);

  const groupName = useCallback((g: StatusGroup) => t(`status.g.${g}`), [t]);
  const label = useCallback((k: string) => (TEXT.has(k) ? t(TEXT.get(k)!.label[0], { ...TEXT.get(k)!.label[1] }) : fieldLabel(t, k)), [t]);
  // Rebuilt when the set of values, the language or the units change; not on every value.
  // Driver plugins' value names arrive with the plugin list, maybe after their values.
  const driverNames = useDrivers((s) => s.namesRev);
  const rows = useMemo(
    () => buildRows(snap.current, label, groupName, TELE_FIELDS),
    // `shape` stands in for snap.current, which is a ref.
    [shape, label, groupName, i18n.language, driverNames],
  );
  const searching = q.trim().length > 0;
  const shown = useMemo(() => filterRows(rows, q, pinnedOnly, pinned), [rows, q, pinnedOnly, pinned]);
  const counts = useMemo(() => {
    const c = new Map<StatusGroup, number>();
    for (const r of shown) c.set(r.group, (c.get(r.group) ?? 0) + 1);
    return c;
  }, [shown]);

  // Flatten into headers and rows with their offsets. A search opens every group.
  const { items, height } = useMemo(() => {
    const out: VItem[] = [];
    let y = 0;
    let last: StatusGroup | null = null;
    for (const r of shown) {
      if (r.group !== last) {
        last = r.group;
        out.push({ kind: "head", group: r.group, count: counts.get(r.group) ?? 0, top: y });
        y += HEAD_H;
      }
      if (!searching && !pinnedOnly && collapsed.includes(r.group)) continue;
      out.push({ kind: "row", row: r, top: y });
      y += ROW_H;
    }
    return { items: out, height: y };
  }, [shown, counts, collapsed, searching, pinnedOnly]);

  // Virtual window.
  const scroller = useRef<HTMLDivElement>(null);
  const [view, setView] = useState({ top: 0, h: 600 });
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setView({ top: el.scrollTop, h: el.clientHeight }));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const first = lowerBound(items, view.top - 8 * ROW_H);
  const end = lowerBound(items, view.top + view.h + 8 * ROW_H);
  const win = items.slice(first, end + 1);
  // The group of the first visible row stays pinned at the top while scrolling.
  const stuck = useMemo(() => {
    for (let i = lowerBound(items, view.top + 1); i >= 0; i--) {
      const it = items[i];
      if (it?.kind === "head") return it.top < view.top ? it : null;
    }
    return null;
  }, [items, view.top]);

  const toggleGroup = (g: StatusGroup) => setPrefs({ collapsed: collapsed.includes(g) ? collapsed.filter((x) => x !== g) : [...collapsed, g] });
  const groupsShown = GROUPS.filter((g) => counts.has(g));
  const allCollapsed = groupsShown.length > 0 && groupsShown.every((g) => collapsed.includes(g));
  const togglePin = (k: string) => (pinned.has(k) ? unpinValue(k) : pinValue(k));
  // Rows get the same callbacks on every render (scrolling re-renders the
  // pane), so the memoised rows skip it and their value cells stay attached.
  const pinRef = useRef(togglePin);
  pinRef.current = togglePin;
  const onPin = useCallback((k: string) => pinRef.current(k), []);
  const onMenu = useCallback((x: number, y: number, row: StatusRow) => setMenu({ x, y, row }), []);
  const paintRef = useRef(paintOne);
  paintRef.current = paintOne;
  const cellRefs = useRef(new Map<string, (el: HTMLElement | null) => void>());
  const cellFor = (key: string) => {
    let f = cellRefs.current.get(key);
    if (!f) {
      f = (el) => {
        if (el) {
          cells.current.set(key, el);
          paintRef.current(key, el);
        } else cells.current.delete(key);
      };
      cellRefs.current.set(key, f);
    }
    return f;
  };
  const messages = snap.current.msgs.length;

  const head = (it: Extract<VItem, { kind: "head" }>, sticky = false) => {
    const open = searching || pinnedOnly || !collapsed.includes(it.group);
    return (
      <button
        key={sticky ? "stuck" : `h:${it.group}`}
        className={`status-head ${sticky ? "status-head-stuck" : ""}`}
        style={sticky ? undefined : { top: it.top }}
        aria-expanded={open}
        onClick={() => !searching && !pinnedOnly && toggleGroup(it.group)}
      >
        <ChevronRight size={12} className={`shrink-0 transition-transform ${open ? "rotate-90" : ""} ${searching || pinnedOnly ? "opacity-0" : ""}`} />
        <span className="flex-1 text-start">{groupName(it.group)}</span>
        <span className="num text-[10px] text-dim">{it.count}</span>
      </button>
    );
  };

  return (
    <div className="h-full flex flex-col">
      <div className="px-3 pt-2.5 pb-2 flex items-center gap-1.5 border-b border-line/60">
        <label className="relative flex-1 min-w-0">
          <Search size={12} className="absolute start-2 top-1/2 -translate-y-1/2 text-dim pointer-events-none" />
          <input
            className="input h-7 w-full ps-7 pe-6 text-[12px]"
            placeholder={t("status.search")}
            aria-label={t("status.search")}
            value={q}
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => e.key === "Escape" && q && (e.stopPropagation(), setQ(""))}
          />
          {q && (
            <button className="absolute end-1.5 top-1/2 -translate-y-1/2 text-dim hover:text-fg" onClick={() => setQ("")} title={t("status.clear")}>
              <X size={12} />
            </button>
          )}
        </label>
        <button
          className={`btn btn-ghost h-7 w-7 p-0 ${pinnedOnly ? "text-primary" : ""}`}
          aria-pressed={pinnedOnly}
          title={t(pinnedOnly ? "status.showAll" : "status.pinnedOnly")}
          onClick={() => setPinnedOnly(!pinnedOnly)}
        >
          <Star size={13} fill={pinnedOnly ? "currentColor" : "none"} />
        </button>
        <button
          className="btn btn-ghost h-7 w-7 p-0"
          title={t(allCollapsed ? "status.expandAll" : "status.collapseAll")}
          disabled={searching || pinnedOnly}
          onClick={() => setPrefs({ collapsed: allCollapsed ? [] : [...GROUPS] })}
        >
          {allCollapsed ? <ChevronsUpDown size={13} /> : <ChevronsDownUp size={13} />}
        </button>
      </div>

      <div className="relative flex-1 min-h-0">
      <div
        ref={scroller}
        className="absolute inset-0 overflow-y-auto"
        onScroll={(e) => setView({ top: e.currentTarget.scrollTop, h: e.currentTarget.clientHeight })}
      >
        {items.length === 0 ? (
          <div className="px-6 py-10 text-center text-[12px] text-dim">
            {!loaded ? null : searching || pinnedOnly ? t(pinnedOnly && !searching ? "status.noPinned" : "status.noMatch") : t("status.noVehicle")}
          </div>
        ) : (
          <div className="relative" style={{ height }}>
            {win.map((it) =>
              it.kind === "head" ? (
                head(it)
              ) : (
                <ValueRow
                  key={it.row.key}
                  row={it.row}
                  top={it.top}
                  label={label(it.row.key)}
                  unit={TEXT.has(it.row.key) ? "" : field(it.row.key).unit}
                  pinned={pinned.has(it.row.key)}
                  onPin={onPin}
                  onMenu={onMenu}
                  cell={cellFor(it.row.key)}
                />
              ),
            )}
          </div>
        )}
      </div>
      {stuck && head(stuck, true)}
      </div>

      <div className="px-3 h-7 flex items-center gap-2 border-t border-line/60 text-[10.5px] text-dim">
        <span className="num">{t("status.count", { count: shown.length })}</span>
        {messages > 0 && <span className="num">· {t("status.messages", { count: messages })}</span>}
        <span className="ms-auto flex items-center gap-1">
          <Star size={10} />
          {t("status.pinHint")}
        </span>
      </div>

      {menu && (
        <RowMenu
          at={menu}
          row={menu.row}
          label={label(menu.row.key)}
          pinned={pinned.has(menu.row.key)}
          onPin={() => togglePin(menu.row.key)}
          onClose={() => setMenu(null)}
          sample={() => (isMav(menu.row.key) ? (raw.current.get(menu.row.key.slice(4)) ?? NaN) : NaN)}
        />
      )}
    </div>
  );
}

/** First item whose top is at or after `y` (items are sorted by top). */
function lowerBound(items: VItem[], y: number): number {
  let lo = 0;
  let hi = items.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (items[mid].top < y) lo = mid + 1;
    else hi = mid;
  }
  return Math.max(0, lo - 1);
}

const ValueRow = memo(function ValueRow({
  row,
  top,
  label,
  unit,
  pinned,
  onPin,
  onMenu,
  cell,
}: {
  row: StatusRow;
  top: number;
  label: string;
  /** Passed in, so a units change (which re-renders the pane) reaches the memoised row. */
  unit: string;
  pinned: boolean;
  onPin: (key: string) => void;
  onMenu: (x: number, y: number, row: StatusRow) => void;
  cell: (el: HTMLElement | null) => void;
}) {
  const { t } = useTranslation();
  const text = TEXT.has(row.key);
  const tip = row.src ? (row.group === "mavlink" ? undefined : row.src) : undefined;
  return (
    <div
      className="status-row group"
      style={{ top }}
      title={tip}
      onContextMenu={(e) => {
        e.preventDefault();
        onMenu(e.clientX, e.clientY, row);
      }}
    >
      <span className={`flex-1 min-w-0 truncate ${row.group === "mavlink" ? "num text-[11px]" : ""}`}>{label}</span>
      <span ref={cell} className={`status-value num ${text ? "status-text" : ""}`}>
        —
      </span>
      <span className="status-unit">{unit}</span>
      {text ? (
        <span className="w-5 shrink-0" />
      ) : (
        <button
          className={`status-pin ${pinned ? "status-pin-on" : ""}`}
          aria-pressed={pinned}
          aria-label={t(pinned ? "status.unpin" : "status.pin", { what: label })}
          title={t(pinned ? "status.unpin" : "status.pin", { what: label })}
          onClick={() => onPin(row.key)}
        >
          <Star size={11} fill={pinned ? "currentColor" : "none"} />
        </button>
      )}
    </div>
  );
});

function RowMenu({
  at,
  row,
  label,
  pinned,
  onPin,
  onClose,
  sample,
}: {
  at: { x: number; y: number };
  row: StatusRow;
  label: string;
  pinned: boolean;
  onPin: () => void;
  onClose: () => void;
  sample: () => number;
}) {
  const { t } = useTranslation();
  const run = (f: () => void) => () => {
    onClose();
    f();
  };
  const text = TEXT.has(row.key);
  return (
    <MenuBox at={at} label={label} onClose={onClose} returnFocus={() => {}}>
      <div className="px-3 pt-1.5 pb-1 text-[10px] font-semibold uppercase tracking-wider text-dim truncate">{label}</div>
      {!text && (
        <>
          <Item icon={pinned ? StarOff : Star} onClick={run(onPin)}>
            {t(pinned ? "status.unpinShort" : "status.pinShort")}
          </Item>
          <Sep />
          {GADGET_KINDS.map((k) => (
            <Item key={k} icon={Gauge} onClick={run(() => addGadget(k, row.key, sample()))}>
              {t("status.addAs", { kind: t(`gadget.kind.${k}`) })}
            </Item>
          ))}
        </>
      )}
      {row.src && (
        <>
          <Sep />
          <Item icon={Copy} onClick={run(() => void navigator.clipboard?.writeText(row.src!))}>
            {t("status.copySource", { src: row.src })}
          </Item>
        </>
      )}
    </MenuBox>
  );
}
