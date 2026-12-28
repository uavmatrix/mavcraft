// Searchable value picker for gadgets: the common values first, then every
// numeric field of every MAVLink message the vehicle is sending (like Mission
// Planner's "select any field"). Values refresh once a second while it is open.
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { ChevronDown, ChevronRight, Search } from "lucide-react";
import { FIELDS, field, fieldLabel, fmtValue, isMav, mavKey, MAV } from "../lib/fields";
import { mavCatalog, type MsgFields } from "../lib/mavFields";
import { namedValueName } from "../lib/status";
import { driverMsgValue } from "../lib/driverKeys";
import { onEscape } from "../lib/onEscape";
import { placedAt } from "../lib/placed";
import { live } from "../lib/store";

/** Rows shown at most while searching, to keep typing instant. */
const MAX_ROWS = 400;
const W = 340;
const H = 420;

interface Row {
  key: string;
  label: string;
  value: number;
  /** Group header the row sits under. */
  group: string;
}

/** Whether every whitespace-separated term occurs in `hay` (lowercase). */
export function matches(hay: string, terms: string[]) {
  return terms.every((t) => hay.includes(t));
}

export function FieldPicker({ value, onChange, className = "" }: { value: string; onChange: (key: string, sample: number) => void; className?: string }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const btn = useRef<HTMLButtonElement>(null);
  return (
    <>
      <button
        ref={btn}
        type="button"
        className={`input h-6 text-xs flex items-center gap-1 text-start min-w-0 ${className}`}
        onClick={() => setOpen(!open)}
        title={fieldLabel(t, value)}
      >
        <span className={`truncate flex-1 ${isMav(value) ? "num" : ""}`}>{fieldLabel(t, value)}</span>
        <ChevronDown size={12} className="shrink-0 text-dim" />
      </button>
      {open && (
        <PickerPanel
          anchor={btn}
          value={value}
          onClose={() => setOpen(false)}
          onPick={(k, v) => {
            setOpen(false);
            onChange(k, v);
          }}
        />
      )}
    </>
  );
}

export function PickerPanel({
  anchor,
  value,
  onClose,
  onPick,
}: {
  anchor: React.RefObject<HTMLElement | null>;
  value: string;
  onClose: () => void;
  onPick: (key: string, sample: number) => void;
}) {
  const { t } = useTranslation();
  const panel = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ x: number; y: number } | null>(null);
  const [q, setQ] = useState("");
  const [cat, setCat] = useState<MsgFields[] | null>(null);
  const [tick, setTick] = useState(0);
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set(isMav(value) ? [value.slice(MAV.length).split(".")[0]] : []));
  const [active, setActive] = useState(0);

  // Place under the button, or above it when there is no room below.
  useLayoutEffect(() => {
    const a = anchor.current?.getBoundingClientRect();
    if (!a) return;
    const x = Math.max(8, Math.min(a.left, window.innerWidth - W - 34));
    const y = a.bottom + H + 8 < window.innerHeight ? a.bottom + 4 : Math.max(8, a.top - H - 4);
    setPos({ x, y });
  }, [anchor]);

  // Live catalog, once a second while open.
  useEffect(() => {
    let alive = true;
    const load = () =>
      mavCatalog()
        .then((c) => alive && (setCat(c), setTick((n) => n + 1)))
        .catch(() => alive && setCat([]));
    void load();
    const id = setInterval(load, 1000);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, []);

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      const n = e.target as Node;
      if (!panel.current?.contains(n) && !anchor.current?.contains(n)) onClose();
    };
    window.addEventListener("mousedown", onDown);
    return () => window.removeEventListener("mousedown", onDown);
  }, [anchor, onClose]);

  // Escape closes the picker, not what it was opened from.
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => onEscape(() => close.current()), []);

  const terms = useMemo(() => q.trim().toLowerCase().split(/\s+/).filter(Boolean), [q]);
  const searching = terms.length > 0;
  const common = t("gadget.common");
  const scripts = t("gadget.scriptValues");

  // Visible rows, flattened, with the message headers between them.
  const { rows, headers, total } = useMemo(() => {
    const rows: Row[] = [];
    const headers: { name: string; msg?: MsgFields; at: number }[] = [];
    const tl = live.t;
    const commonRows = FIELDS.filter((f) => !searching || matches(`${f.key} ${t(`field.${f.key}`)}`.toLowerCase(), terms));
    if (commonRows.length) {
      headers.push({ name: common, at: rows.length });
      for (const f of commonRows) rows.push({ key: f.key, label: t(`field.${f.key}`), value: tl ? field(f.key).get(tl) : NaN, group: common });
    }
    // Values scripts send by name, under their own header like the common ones.
    const named = (cat ?? []).flatMap((m) => {
      const name = namedValueName(m.name);
      const v = m.fields.find(([k]) => k === "value");
      return name !== undefined && v ? [{ name, msg: m.name, value: v[1] }] : [];
    });
    named.sort((a, b) => a.name.localeCompare(b.name));
    const namedRows = named.filter((n) => !searching || matches(`${n.name} ${scripts} ${n.msg}`.toLowerCase(), terms));
    if (namedRows.length) {
      headers.push({ name: scripts, at: rows.length });
      for (const n of namedRows) rows.push({ key: mavKey(n.msg, "value"), label: n.name, value: n.value, group: scripts });
    }
    // Values driver plugins publish, by their names.
    const plugin = t("plugins.driver.pickerGroup");
    const drv = (cat ?? []).flatMap((m) => {
      const v = m.fields.find(([k]) => k === "value");
      if (driverMsgValue(m.name) === undefined || !v) return [];
      const key = mavKey(m.name, "value");
      return [{ key, label: fieldLabel(t, key), msg: m.name, value: v[1] }];
    });
    drv.sort((a, b) => a.label.localeCompare(b.label));
    const drvRows = drv.filter((n) => !searching || matches(`${n.label} ${plugin} ${n.msg}`.toLowerCase(), terms));
    if (drvRows.length) {
      headers.push({ name: plugin, at: rows.length });
      for (const n of drvRows) rows.push({ key: n.key, label: n.label, value: n.value, group: plugin });
    }
    let total = 0;
    for (const m of cat ?? []) {
      total += m.fields.length;
      if (namedValueName(m.name) !== undefined || driverMsgValue(m.name) !== undefined) continue;
      if (rows.length >= MAX_ROWS) continue;
      const lname = m.name.toLowerCase();
      const hit = searching ? m.fields.filter(([k]) => matches(`${lname}.${k.toLowerCase()}`, terms)) : m.fields;
      if (!hit.length) continue;
      headers.push({ name: m.name, msg: m, at: rows.length });
      if (!searching && !expanded.has(m.name)) continue;
      for (const [k, v] of hit.slice(0, MAX_ROWS - rows.length)) rows.push({ key: mavKey(m.name, k), label: k, value: v, group: m.name });
    }
    return { rows, headers, total };
    // `tick` refreshes the common values along with the catalog.
  }, [cat, terms, searching, expanded, tick, common, scripts, t]);

  useEffect(() => setActive(0), [q]);
  useEffect(() => {
    list.current?.querySelector(`[data-i="${active}"]`)?.scrollIntoView({ block: "nearest" });
  }, [active]);

  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowDown") setActive((a) => Math.min(rows.length - 1, a + 1));
    else if (e.key === "ArrowUp") setActive((a) => Math.max(0, a - 1));
    else if (e.key === "Enter" && rows[active]) onPick(rows[active].key, rows[active].value);
    else return;
    e.preventDefault();
  };

  const toggle = (name: string) => {
    const s = new Set(expanded);
    if (s.has(name)) s.delete(name);
    else s.add(name);
    setExpanded(s);
  };

  // Interleave headers and rows.
  const out: React.ReactNode[] = [];
  let h = 0;
  const header = (x: (typeof headers)[number]) => (
    <Header key={`h-${x.name}`} {...x} open={searching || !x.msg || expanded.has(x.name)} toggle={toggle} searching={searching} />
  );
  rows.forEach((r, i) => {
    while (h < headers.length && headers[h].at <= i) out.push(header(headers[h++]));
    out.push(
      <button
        key={r.key}
        data-i={i}
        className={`w-full grid grid-cols-[1fr_auto] items-center gap-3 ps-6 pe-2.5 h-[22px] text-start text-[11.5px] hover:bg-raised ${i === active ? "bg-raised" : ""} ${r.key === value ? "text-primary" : ""}`}
        onMouseEnter={() => setActive(i)}
        onClick={() => onPick(r.key, r.value)}
      >
        <span className={`truncate ${isMav(r.key) ? "num" : ""}`}>{r.label}</span>
        <span className="num text-muted">{fmtValue(r.value, -1)}</span>
      </button>,
    );
  });
  while (h < headers.length) out.push(header(headers[h++]));

  return createPortal(
    <div
      ref={panel}
      data-field-picker
      className="fixed z-2300 panel flex flex-col shadow-[0_12px_32px_rgba(0,0,0,.5)]"
      style={{ ...placedAt(pos), width: W, maxHeight: H }}
      onPointerDown={(e) => e.stopPropagation()}
      onMouseDown={(e) => e.stopPropagation()}
    >
      <div className="relative p-1.5 border-b border-line">
        <Search size={12} className="absolute start-3.5 top-3.5 text-dim" />
        <input
          autoFocus
          className="input h-7 w-full ps-6 text-xs"
          placeholder={t("gadget.searchFields")}
          value={q}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={onKey}
        />
      </div>
      <div ref={list} className="overflow-y-auto py-0.5 min-h-0">
        {out}
        {cat !== null && cat.length === 0 && !searching && <div className="px-3 py-2 text-[11px] text-dim">{t("gadget.noLiveFields")}</div>}
        {searching && rows.length === 0 && <div className="px-3 py-2 text-[11px] text-dim">{t("gadget.noMatch")}</div>}
        {rows.length >= MAX_ROWS && <div className="px-3 py-1 text-[10.5px] text-dim">{t("gadget.refineSearch")}</div>}
      </div>
      <div className="px-2.5 h-6 flex items-center border-t border-line text-[10px] text-dim num">
        {t("gadget.liveFieldCount", { messages: cat?.length ?? 0, fields: total })}
      </div>
    </div>,
    document.body,
  );
}

function Header({ name, msg, open, toggle, searching }: { name: string; msg?: MsgFields; open: boolean; toggle: (n: string) => void; searching: boolean }) {
  const label = <span className={`truncate ${msg ? "num" : "uppercase tracking-wider text-[10px]"}`}>{name}</span>;
  if (!msg) return <div className="flex items-center px-2.5 pt-1.5 pb-0.5 font-semibold text-dim">{label}</div>;
  const stale = msg.age_ms > 3000;
  return (
    <button
      className={`w-full flex items-center gap-1 px-2.5 h-[22px] text-start text-[11.5px] font-semibold hover:bg-raised ${stale ? "text-dim" : ""}`}
      onClick={() => !searching && toggle(name)}
    >
      {open ? <ChevronDown size={11} className="shrink-0 text-dim" /> : <ChevronRight size={11} className="shrink-0 text-dim" />}
      {label}
      <span className="ms-auto num text-[10px] font-normal text-dim whitespace-nowrap">
        {msg.fields.length} · {msg.hz >= 10 ? msg.hz.toFixed(0) : msg.hz.toFixed(1)} Hz
      </span>
    </button>
  );
}
