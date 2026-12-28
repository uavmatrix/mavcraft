// The + Gadget button and its menu: a picture of every gadget, in tabs, with a
// search over all of them. A picture shows the connected vehicle's own values
// (GadgetPicture.tsx); clicking it adds the gadget.
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { ArrowLeft, Gauge, Plus, Search } from "lucide-react";
import { MAV, mavValues } from "../lib/fields";
import { mavCatalog } from "../lib/mavFields";
import { onEscape } from "../lib/onEscape";
import { useApp, type GadgetKind } from "../lib/store";
import { subOf } from "../lib/sub";
import { surfaceEl } from "../lib/gadgetBoard";
import { useBlocker } from "../lib/placement";
import { panelFrom, templateList } from "../lib/panelTemplates";
import { panelSize, starterButtons } from "../lib/actionButtons";
import { gadgetName, pluginGadgets, pluginName, usePlugins } from "../lib/plugins";
import { isMobile } from "../lib/platform";
import { OPEN_ADD_GADGET, joinNextGadget } from "../lib/gadgetGroups";
import { GAUGE_PRESETS } from "../lib/instruments";
import { addGadgetGroup } from "./GadgetGroup";
import { CockpitList } from "./Cockpits";
import { FieldPicker, matches } from "./FieldPicker";
import { GadgetPicture, GroupPicture, PluginPicture, useNeedsExample, type PictureCfg } from "./GadgetPicture";
import { GadgetTile, STAGE } from "./GadgetTile";
import { presetPatch } from "./InstrumentSettings";
import { PanelTemplateTiles } from "./PanelTemplates";
import { PRESETS, addBatteryPanel, addButtonPanel, addDeliveryPanel, addDiveCard, addFlightGadget, addGadget, addInstrument, addPayloadPanel, addPluginGadget, addProximityRadar, addWeatherGadget, rawRange } from "./Gadgets";

type Tab = "panels" | "instruments" | "values" | "saved";
/** The tab the menu was last on, for the next time it opens. */
let lastTab: Tab = "panels";

const WIDTH = 690;
const EDGE = 8;

/** `beside`: left of the corner button. `inline`: part of a toolbar, which places it. */
export function AddGadgetButton({ beside = false, inline = false }: { beside?: boolean; inline?: boolean }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useBlocker("addGadget", ref);
  // A group's "Add a new gadget" opens this menu; what is picked goes into that group.
  useEffect(() => {
    const onOpen = () => setOpen(true);
    window.addEventListener(OPEN_ADD_GADGET, onOpen);
    return () => window.removeEventListener(OPEN_ADD_GADGET, onOpen);
  }, []);
  useEffect(() => {
    if (!open) {
      // Closed without picking: the next gadget is not meant for the group.
      const id = window.setTimeout(() => joinNextGadget(null), 0);
      return () => window.clearTimeout(id);
    }
    const onDown = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && setOpen(false);
    window.addEventListener("mousedown", onDown);
    const offEscape = onEscape(() => setOpen(false));
    return () => {
      window.removeEventListener("mousedown", onDown);
      offEscape();
    };
  }, [open]);
  return (
    // Open, its menu goes over the video cards and the messages dock (z-650).
    <div ref={ref} data-add-gadget className={inline ? "relative shrink-0" : `absolute top-2.5 ${open ? "z-670" : "z-640"} ${beside ? "end-[48px]" : "end-2.5"}`}>
      {/* Phones and tablets open this menu from the More page. */}
      <button hidden={isMobile} className="btn h-7 px-2 shadow-[0_4px_14px_rgba(0,0,0,.35)]" onClick={() => setOpen(!open)} title={t("gadget.addTitle")}>
        <Gauge size={14} /> <Plus size={12} className="-ms-1" />
        <span className={inline ? "@max-[340px]:hidden" : undefined}>{t("gadget.add")}</span>
      </button>
      {open && <Menu onDone={() => setOpen(false)} />}
    </div>
  );
}

interface Item {
  id: string;
  tab: Tab;
  name: string;
  hint?: string;
  /** The gadget to draw; without one, `art`. */
  cfg?: PictureCfg;
  art?: ReactNode;
  add: () => void;
  /** Opens a page of the menu instead of adding. */
  opens?: boolean;
  data?: { "data-add-inst"?: string; "data-testid"?: string };
}

/**
 * What the vehicle sends, from its whole message catalog (the gadgets' raw-value cache only
 * holds fields some gadget already shows); null until it answers.
 */
function useCatalog(sysid: number | undefined) {
  const [catalog, setCatalog] = useState<Map<string, number> | null>(null);
  useEffect(() => {
    let alive = true;
    mavCatalog()
      .then((msgs) => alive && setCatalog(new Map(msgs.flatMap((m) => m.fields.map(([f, v]) => [`${MAV}${m.name}.${f}`, v] as const)))))
      .catch(() => alive && setCatalog(new Map()));
    return () => {
      alive = false;
    };
  }, [sysid]);
  return catalog;
}

/** Every gadget the menu offers, the saved ones aside. */
function useItems(openCustom: (kind: GadgetKind) => void): Item[] {
  const { t } = useTranslation();
  const tel = useApp((s) => s.t);
  usePlugins((s) => s.state);
  const catalog = useCatalog(tel?.sysid);
  const raw = (k: string) => catalog?.get(k) ?? mavValues.get(k) ?? NaN;
  // A new panel's buttons get new ids each time: the picture keeps its own.
  const [starter] = useState(() => {
    const buttons = starterButtons();
    return { buttons, ...panelSize(buttons.length) };
  });
  const items: Item[] = [
    { id: "group", tab: "panels", name: t("gadgetGroup.new"), hint: t("gadgetGroup.newHint"), art: <GroupPicture title={t("gadgetGroup.untitled")} />, add: () => void addGadgetGroup() },
    { id: "buttons", tab: "panels", name: t("gadget.btn.panel"), hint: t("gadget.btn.panelHint"), cfg: { kind: "buttons", ...starter }, add: addButtonPanel },
    { id: "flight", tab: "panels", name: t("flightStrip.label"), hint: t("flightBar.addHint"), cfg: { kind: "flight" }, add: addFlightGadget },
    { id: "payload", tab: "panels", name: t("payload.title"), hint: t("payload.addHint"), cfg: { kind: "payload" }, add: addPayloadPanel },
    { id: "delivery", tab: "panels", name: t("delivery.gadget.title"), hint: t("delivery.gadget.addHint"), cfg: { kind: "delivery" }, add: addDeliveryPanel },
    { id: "proximity", tab: "panels", name: t("proximity.title"), hint: t("proximity.addHint"), cfg: { kind: "proximity" }, add: addProximityRadar },
    { id: "battery", tab: "panels", name: t("battery.title"), hint: t("battery.addHint"), cfg: { kind: "battery" }, add: addBatteryPanel },
    { id: "weather", tab: "panels", name: t("weather.gadgetTitle"), hint: t("weather.addHint"), cfg: { kind: "weather" }, add: addWeatherGadget },
  ];
  // The Dive card is offered when the vehicle is a sub.
  if (subOf(tel)) items.push({ id: "dive", tab: "panels", name: t("sub.dive"), hint: t("sub.diveHint"), cfg: { kind: "dive" }, add: addDiveCard });
  for (const { plugin, gadget, key } of pluginGadgets()) {
    const name = gadgetName(plugin, gadget);
    const from = pluginName(plugin);
    items.push({ id: key, tab: "panels", name, hint: t("plugins.gadget.addHint", { name: from }), art: <PluginPicture from={from} />, add: () => addPluginGadget(key, { w: gadget.width, h: gadget.height }, name), data: { "data-testid": `add-plugin-gadget-${key}` } });
  }
  for (const k of ["attitude", "compass", "turn", "clock"] as const)
    items.push({ id: k, tab: "instruments", name: t(`instruments.kind.${k}`), hint: t(`instruments.hint.${k}`), cfg: { kind: k }, add: () => addInstrument(k), data: { "data-add-inst": k } });
  // A connected vehicle that doesn't send a preset's value doesn't get it offered; with none, all are.
  for (const p of GAUGE_PRESETS.filter((p) => !tel || !p.needs || p.needs(tel, raw)))
    items.push({ id: p.id, tab: "instruments", name: t(`instruments.preset.${p.id}`), cfg: { kind: "gauge", ...presetPatch(p.id) }, add: () => addInstrument("gauge", p.id), data: { "data-add-inst": p.id } });
  items.push({ id: "gauge", tab: "instruments", name: t("instruments.customGauge"), hint: t("instruments.hint.gauge"), art: <AnyArt />, opens: true, add: () => openCustom("gauge"), data: { "data-add-inst": "gauge" } });
  for (const p of PRESETS)
    items.push({ id: `${p.kind}-${p.field}`, tab: "values", name: t(`field.${p.field}`), hint: t(`gadget.kind.${p.kind}`), cfg: { ...p, ...rawRange(p.kind, p.field, NaN) }, add: () => void addGadget(p.kind, p.field) });
  items.push({ id: "any", tab: "values", name: t("gadget.btn.rule.src.field"), hint: t("gadgetMenu.anyHint"), art: <AnyArt />, opens: true, add: () => openCustom("dial") });
  return items;
}

const AnyArt = () => (
  <span className="w-full h-full grid place-items-center text-primary">
    <span className="h-12 w-12 rounded-full border-2 border-dashed border-primary/50 grid place-items-center">
      <Search size={20} />
    </span>
  </span>
);

function ItemTile({ it, onDone }: { it: Item; onDone: () => void }) {
  const { t } = useTranslation();
  const connected = useApp((s) => !!s.t);
  const example = useNeedsExample(it.cfg?.kind);
  return (
    <GadgetTile
      name={it.name}
      hint={it.hint}
      picture={it.cfg ? <GadgetPicture cfg={it.cfg} example={example} max={0.95} /> : it.art}
      tag={it.cfg && example && connected && it.cfg.kind !== "buttons" ? t("gadgetMenu.example") : undefined}
      badge={!it.opens}
      onAdd={() => {
        it.add();
        if (!it.opens) onDone();
      }}
      data-tile={`${it.tab}:${it.id}`}
      {...it.data}
    />
  );
}

/** Round and small gadgets go five in a row, the wider panels four. */
const grid = (wide: boolean) => `grid gap-2 ${wide ? "grid-cols-[repeat(auto-fill,minmax(148px,1fr))]" : "grid-cols-[repeat(auto-fill,minmax(118px,1fr))]"}`;

function Menu({ onDone }: { onDone: () => void }) {
  const { t } = useTranslation();
  const box = useRef<HTMLDivElement>(null);
  const [tab, setTabState] = useState<Tab>(lastTab);
  const [q, setQ] = useState("");
  const [custom, setCustom] = useState<GadgetKind | null>(null);
  const items = useItems(setCustom);
  const templates = useApp((s) => s.settings.panelTemplates);
  const gadgets = useApp((s) => s.settings.gadgets);
  const cockpits = useApp((s) => s.settings.cockpits.length);
  const connected = useApp((s) => !!s.t);
  const setTab = (k: Tab) => {
    lastTab = k;
    setTabState(k);
    setQ("");
  };
  const [place, setPlace] = useState<{ width: number; right: number; maxHeight: number } | null>(null);
  // As wide as the view it is in allows, under the button and moved in from the view's edges.
  useLayoutEffect(() => {
    const fit = () => {
      const anchor = box.current?.offsetParent?.getBoundingClientRect();
      if (!anchor) return;
      const view = surfaceEl()?.getBoundingClientRect();
      const from = Math.max(0, view?.left ?? 0) + EDGE;
      const to = Math.min(window.innerWidth, view?.right ?? window.innerWidth) - EDGE;
      const width = Math.min(WIDTH, to - from);
      const rtl = document.documentElement.dir === "rtl";
      const left = Math.max(from, Math.min(rtl ? anchor.left : anchor.right - width, to - width));
      setPlace({ width, right: anchor.right - left - width, maxHeight: Math.max(200, window.innerHeight - anchor.bottom - 28) });
    };
    fit();
    window.addEventListener("resize", fit);
    return () => window.removeEventListener("resize", fit);
  }, []);

  const terms = q.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const list = templateList(templates, gadgets);
  const counts: Record<Tab, number> = {
    panels: items.filter((i) => i.tab === "panels").length,
    instruments: items.filter((i) => i.tab === "instruments").length,
    values: items.filter((i) => i.tab === "values").length,
    saved: list.length + cockpits,
  };
  const found = (name: string, hint = "") => matches(`${name} ${hint}`.toLowerCase(), terms);
  const shown = terms.length ? items.filter((i) => found(i.name, i.hint)) : items.filter((i) => i.tab === tab);
  const savedHits = terms.length ? list.filter((tpl) => found(tpl.name)) : [];
  const names: Record<Tab, string> = { panels: t("gadgetMenu.panels"), instruments: t("instruments.title"), values: t("gadgetMenu.values"), saved: t("gadgetMenu.saved") };
  const openSaved = (tpl: Parameters<typeof panelFrom>[0]) => {
    addGadget("buttons", "", NaN, panelFrom(tpl));
    onDone();
  };
  return (
    <div
      ref={box}
      data-gadget-menu
      className="absolute top-full mt-1.5 panel bg-panel/97! shadow-[0_16px_48px_rgba(0,0,0,.55)] flex flex-col text-[12.5px]"
      style={place ?? { width: WIDTH, right: 0, visibility: "hidden" }}
    >
      {custom ? (
        <AnyValue first={custom} onBack={() => setCustom(null)} onDone={onDone} />
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-2 p-2.5 shrink-0">
            <div className="seg max-w-full">
              {(["panels", "instruments", "values", "saved"] as const).map((k) => (
                <button key={k} type="button" className="px-3! min-h-7! min-w-0" data-tab={k} data-on={!terms.length && tab === k} aria-pressed={!terms.length && tab === k} onClick={() => setTab(k)}>
                  {names[k]} <span className="text-dim num">{counts[k]}</span>
                </button>
              ))}
            </div>
            <label className="relative ms-auto grow max-w-[200px] min-w-[120px]">
              <Search size={12} className="absolute start-2 top-2 text-dim" />
              <input className="input h-7 w-full ps-6 text-xs" placeholder={t("gadgetMenu.find")} aria-label={t("gadgetMenu.find")} value={q} onChange={(e) => setQ(e.target.value)} />
            </label>
          </div>
          <div className="overflow-y-auto min-h-0 px-2.5 pb-2.5">
            {(shown.length > 0 || savedHits.length > 0) && (
              <div className={grid(terms.length > 0 || tab === "panels")}>
                {shown.map((it) => (
                  <ItemTile key={`${it.tab}:${it.id}`} it={it} onDone={onDone} />
                ))}
                {savedHits.length > 0 && <PanelTemplateTiles list={savedHits} onOpen={openSaved} />}
              </div>
            )}
            {terms.length > 0 && !shown.length && !savedHits.length && <p className="py-6 text-center text-dim">{t("gadgetMenu.noMatch")}</p>}
            {!terms.length && tab === "saved" && (
              <>
                <PanelTemplateTiles header list={list} onOpen={openSaved} grid={grid(true)} />
                <div className="mt-2.5 mb-1 h-px bg-line" />
                <CockpitList onDone={onDone} />
              </>
            )}
          </div>
          {!connected && (terms.length > 0 || tab !== "saved") && <div className="shrink-0 border-t border-line px-2.5 py-1.5 text-[11px] text-dim">{t("gadgetMenu.exampleNote")}</div>}
        </>
      )}
    </div>
  );
}

const KINDS: GadgetKind[] = ["dial", "readout", "bar", "spark", "gauge"];

/** Any value the vehicle sends, as the picked kind, with a picture of it before it is added. */
function AnyValue({ first, onBack, onDone }: { first: GadgetKind; onBack: () => void; onDone: () => void }) {
  const { t } = useTranslation();
  const [kind, setKind] = useState(first);
  const [value, setValue] = useState({ field: "airspeed", sample: NaN });
  // The graph is the real one here: it draws the vehicle's values as they come.
  const example = useNeedsExample(undefined);
  return (
    <>
      <div className="flex items-center gap-2 p-2.5 shrink-0">
        <button type="button" className="btn h-7 px-2" onClick={onBack}>
          <ArrowLeft size={13} className="rtl:-scale-x-100" /> {t("gadgetMenu.back")}
        </button>
        <span className="font-semibold">{t("gadget.btn.rule.src.field")}</span>
      </div>
      <div className="overflow-y-auto min-h-0 px-2.5 pb-2.5 flex flex-wrap gap-2.5">
        <div className={`grow basis-[240px] h-[210px] p-2.5 rounded-lg border border-line ${STAGE}`}>
          <GadgetPicture cfg={{ kind, field: value.field, ...rawRange(kind, value.field, value.sample) }} example={example} />
        </div>
        <div className="grow basis-[260px] flex flex-col gap-2">
          <p className="text-[11.5px] text-muted">{t("gadgetMenu.anyHint")}</p>
          <FieldPicker className="h-7! w-full" value={value.field} onChange={(field, sample) => setValue({ field, sample })} />
          <div className="grid grid-cols-2 gap-1.5">
            {KINDS.map((k) => (
              <button key={k} type="button" data-kind={k} data-on={kind === k} aria-pressed={kind === k} className={`btn h-7 min-w-0 px-1.5 text-xs ${kind === k ? "border-primary! text-primary!" : ""}`} onClick={() => setKind(k)}>
                <span className="truncate">{t(k === "gauge" ? "instruments.kind.gauge" : `gadget.kind.${k}`)}</span>
              </button>
            ))}
          </div>
          {example && <p className="text-[11px] text-dim">{t("gadgetMenu.exampleNote")}</p>}
          <button
            type="button"
            className="btn btn-primary h-8 mt-auto w-full"
            data-add-any
            onClick={() => {
              addGadget(kind, value.field, value.sample);
              onDone();
            }}
          >
            <Plus size={14} /> {t("gadget.addOne")}
          </button>
        </div>
      </div>
    </>
  );
}
