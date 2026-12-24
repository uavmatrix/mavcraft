// Gadgets: opt-in gauges and readouts the user places on the Fly view.
// Values are drawn from `live.t` in an animation-frame loop that writes to the
// DOM directly, so telemetry never re-renders React.
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import i18n from "../i18n";
import { BatteryFull, Boxes, CircleDot, Clock, CloudSun, Compass, Crosshair, Gauge, Navigation, Palette, GripHorizontal, LayoutGrid, Lock, Plane, Plug, Plus, Radar, Settings2, Waves, X } from "lucide-react";
import { watchCanvasSize } from "../lib/canvasSize";
import { field, fieldLabel, fmtValue, hasName, isMav, level, MAV, mavValues, startRange, type Field, type Level } from "../lib/fields";
import { diveCardShown, subOf } from "../lib/sub";
import { mavCatalog, mavSource, watchMavKeys } from "../lib/mavFields";
import { FieldPicker, PickerPanel } from "./FieldPicker";
import { GadgetMenu, type GadgetActions } from "./GadgetMenu";
import { GadgetLookPanel, useAnchoredPos, useCloseOutside } from "./GadgetLookPanel";
import { axisColor, boxAttrs, boxStyle, contentStyle, detailScale, fitPatch, flightRowH, gridColor, packRows, labelColor, labelScale, panelFixedSize, partScale, valueOpacity, valueScale } from "../lib/gadgetLook";
import { valuesOld } from "../lib/staleness";
import { unitsSig, useUnits } from "../lib/units";
import { isDrag, resizePatch } from "../lib/gadgetDrag";
import { wrapCrossing } from "../lib/angles";
import { setAttr, setStyle, setText } from "../lib/domWrite";
import { typedLimit } from "../lib/gadgetLimits";
import { live, useApp, type GadgetCfg, type GadgetKind } from "../lib/store";
import { onEscape } from "../lib/onEscape";
import { BOARD, SURFACE, destinations, fitOnBoard, moveGadget, surfaceEl } from "../lib/gadgetBoard";
import { MoveButton } from "./GadgetMove";
import { ORDER, VERTICAL, placementBounds, settle, useBlocker, useFloating } from "../lib/placement";
import { CockpitList } from "./Cockpits";
import { ButtonPanel, bindTo, type PanelMenuAt } from "./ButtonPanel";
import { claimPanelRequest, panelRequestDone, usePanelRequest } from "../lib/panelRequest";
import { PanelTemplateList } from "./PanelTemplates";
import { panelFrom } from "../lib/panelTemplates";
import { gridOf, panelSize, starterButtons } from "../lib/actionButtons";
import { QuickPanel, type QuickFrame, type QuickMenuAt } from "./QuickPanel";
import { PayloadPanel, type PayloadMenuAt } from "./PayloadPanel";
import { PAYLOAD_SIZE } from "../lib/payload";
import { ProximityRadar, type RadarMenuAt } from "./ProximityRadar";
import { RADAR_SIZE } from "../lib/proximity";
import { DIVE_SIZE, DiveCard, type DiveMenuAt } from "./DiveCard";
import { BATTERY_SIZE } from "../lib/battery";
import { BatteryGadget, type BatteryMenuAt } from "./BatteryPanel";
import { WEATHER_SIZE, WeatherGadget, type WeatherMenuAt } from "./WeatherBrief";
import { PluginGadget, type PluginMenuAt } from "./PluginGadget";
import { gadgetName, pluginGadgets, pluginName, usePlugins } from "../lib/plugins";
import { FLIGHT_ROW_H, FlightGadget, useFlightTallest } from "./FlightGadget";
import { TitleAbove } from "./GroupTitle";
import { GROUPS, entriesFor, useFlightBar } from "../lib/flightBar";
import { cleanTitle, titleLift, titleStyleOf } from "../lib/groupTitle";
import { isMobile } from "../lib/platform";
import { addField, quickSize, removeField, replaceField, withFields } from "../lib/quickValues";
import { OPEN_ADD_GADGET, addToGroup, dropIndex, joinNextGadget, groupAt, groupOf, membersOf, placeInGroup, pruneGroups, removeFromGroup, snapSpot, takeJoinNext, useGroupDrop, type GadgetGroup, type Spot } from "../lib/gadgetGroups";
import { GroupFrame, GroupPicker, addGadgetGroup } from "./GadgetGroup";
import { Instrument, type InstMenuAt } from "./Instruments";
import { InstrumentSettings, presetPatch } from "./InstrumentSettings";
import { GAUGE_PRESETS, INST_SIZE, instForField, isInst, type InstKind } from "../lib/instruments";

const COLORS: Record<Level, string> = { ok: "var(--fg)", warn: "var(--warn)", crit: "var(--bad)" };
/** A value's own colour: none when fine, so Appearance can colour it (Accent colour). */
const valueColor = (lv: Level) => (lv === "ok" ? "" : COLORS[lv]);
const SIZES: Record<GadgetKind, [number, number]> = { dial: [190, 190], readout: [150, 76], bar: [220, 64], spark: [260, 130], buttons: [300, 124], quick: [124, 62], payload: [PAYLOAD_SIZE.w, PAYLOAD_SIZE.h], proximity: [RADAR_SIZE.w, RADAR_SIZE.h], battery: [BATTERY_SIZE.w, BATTERY_SIZE.h], dive: [DIVE_SIZE.w, DIVE_SIZE.h], flight: [420, FLIGHT_ROW_H], weather: [WEATHER_SIZE.w, WEATHER_SIZE.h], attitude: [INST_SIZE.attitude, INST_SIZE.attitude], gauge: [INST_SIZE.gauge, INST_SIZE.gauge], compass: [INST_SIZE.compass, INST_SIZE.compass], turn: [INST_SIZE.turn, INST_SIZE.turn], clock: [INST_SIZE.clock, INST_SIZE.clock], plugin: [240, 140] };

export const PRESETS: { kind: GadgetKind; field: string }[] = [
  { kind: "dial", field: "airspeed" },
  { kind: "dial", field: "groundspeed" },
  { kind: "readout", field: "alt_rel" },
  { kind: "spark", field: "climb" },
  { kind: "bar", field: "battery_remaining" },
  { kind: "readout", field: "battery_voltage" },
  { kind: "dial", field: "throttle" },
  { kind: "readout", field: "dist_to_home" },
];

/**
 * Add a gadget in the first free spot, scanning columns from the right edge
 * (below the add button) towards the left panel.
 */
export function addGadget(kind: GadgetKind, fieldKey: string, sample = NaN, extra: Partial<GadgetCfg> = {}) {
  const s = useApp.getState();
  const w = extra.w ?? SIZES[kind][0];
  const h = extra.h ?? SIZES[kind][1];
  // Only gadgets on this surface (Fly view, map window or board window) take up room.
  const list = s.settings.gadgets.filter((g) => g.board === SURFACE);
  const view = surfaceEl();
  const W = view?.clientWidth ?? 1200;
  const H = (view?.clientHeight ?? 700) - (BOARD ? 0 : 140);
  const minX = BOARD ? 0 : 400;
  const gap = 10;
  const hits = (x: number, y: number) => list.some((o) => x < o.x + o.w + gap && x + w + gap > o.x && y < o.y + o.h + gap && y + h + gap > o.y);
  const id = `${Date.now().toString(36)}${list.length}`;
  let spot = { x: Math.max(0, W - w - 12), y: 48 };
  let found = false;
  // On the Fly view the layout manager knows about every card, drawer and button.
  if (!BOARD && placementBounds()) spot = settle(`gadget:${id}`, { ...spot, w, h }, VERTICAL);
  else
    search: for (let x = W - w - 12; x >= minX; x -= 20) {
    for (let y = 48; y + h <= H; y += 12) {
      if (!hits(x, y)) {
        spot = { x, y };
        found = true;
        break search;
      }
    }
  }
  const g: GadgetCfg = { id, kind, field: fieldKey, x: Math.round(spot.x), y: Math.round(spot.y), w, h, board: SURFACE, ...(s.settings.gadgetLook ? { look: s.settings.gadgetLook } : {}), ...(kind === "buttons" || kind === "quick" || kind === "payload" || kind === "proximity" || kind === "battery" || kind === "dive" || kind === "flight" || kind === "weather" || kind === "plugin" || (isInst(kind) && kind !== "gauge") ? {} : rawRange(kind, fieldKey, sample)), ...extra };
  s.setSettings({ gadgets: [...s.settings.gadgets, g] });
  // Asked for from a group's "Add a new gadget": it goes straight in.
  const into = takeJoinNext();
  if (into && (s.settings.gadgetGroups ?? []).some((gr) => gr.id === into)) addToGroup(into, id);
  // The Gadgets window grows when it has no room for it.
  else if (BOARD && !found) void fitOnBoard(id);
  return id;
}

/** A control panel with return, land, hold, mission, arm and disarm, ready to edit. */
export function addButtonPanel() {
  const buttons = starterButtons();
  addGadget("buttons", "", NaN, { buttons, ...panelSize(buttons.length) });
}

/** The payload control panel (gimbal and camera); one per surface is enough. */
export function addPayloadPanel() {
  const s = useApp.getState();
  if (s.settings.gadgets.some((g) => g.kind === "payload" && g.board === SURFACE)) {
    s.toast("info", i18n.t("payload.alreadyOpen"));
    return;
  }
  addGadget("payload", "");
}

/** The battery panel; one per surface is enough. */
export function addBatteryPanel() {
  const s = useApp.getState();
  if (s.settings.gadgets.some((g) => g.kind === "battery" && g.board === SURFACE)) {
    s.toast("info", i18n.t("battery.alreadyOpen"));
    return;
  }
  addGadget("battery", "");
}

/** The proximity radar; one per surface is enough. */
export function addProximityRadar() {
  const s = useApp.getState();
  if (s.settings.gadgets.some((g) => g.kind === "proximity" && g.board === SURFACE)) {
    s.toast("info", i18n.t("proximity.alreadyOpen"));
    return;
  }
  addGadget("proximity", "");
}

/** The launch-site weather gadget; one per surface is enough. */
export function addWeatherGadget() {
  const s = useApp.getState();
  if (s.settings.gadgets.some((g) => g.kind === "weather" && g.board === SURFACE)) {
    s.toast("info", i18n.t("weather.alreadyOpen"));
    return;
  }
  addGadget("weather", "");
}

/** A gadget from a plugin ("<plugin id>/<gadget id>"), at the size its manifest asks for. */
export function addPluginGadget(key: string, size: { w: number; h: number }, name: string) {
  addGadget("plugin", name, NaN, { plugin: key, w: size.w, h: size.h + 24 });
}

/** A round instrument: attitude, compass, turn coordinator, clock, or a gauge (from a preset, or a dial for any value). */
export function addInstrument(kind: InstKind, preset?: string) {
  if (kind !== "gauge") return addGadget(kind, "");
  const p = preset ? presetPatch(preset) : null;
  if (p) return addGadget("gauge", p.field!, NaN, { min: p.min, max: p.max, ...(p.inst ? { inst: p.inst } : {}) });
  addGadget("gauge", "airspeed");
}

/** The ArduSub Dive card; one per surface is enough. */
export function addDiveCard() {
  const s = useApp.getState();
  if (s.settings.gadgets.some((g) => g.kind === "dive" && g.board === SURFACE)) {
    s.toast("info", i18n.t("sub.diveOpen"));
    return;
  }
  addGadget("dive", "");
}

/** Flight controls rows opened by the + Gadget menu, to start in edit mode (read once by their frame). */
const editOnOpen = new Set<string>();

/**
 * A Flight controls row. The first one on a surface uses the shared button
 * lists (the built-ins by default); every further one is a group of its own
 * that starts empty and opens in edit mode, ready for its buttons.
 */
export function addFlightGadget() {
  const s = useApp.getState();
  const extra = s.settings.gadgets.some((g) => g.kind === "flight" && g.board === SURFACE && !g.flightLayouts);
  const before = new Set(s.settings.gadgets.map((g) => g.id));
  addGadget("flight", "", NaN, { ...flightSpot(), ...(extra ? { flightLayouts: {} } : {}) });
  const added = useApp.getState().settings.gadgets.find((g) => !before.has(g.id));
  if (added && extra) editOnOpen.add(added.id);
}

/** Upper right of the Fly map (or the map window), just left of the + Gadget button. */
function flightSpot(): Partial<GadgetCfg> {
  const view = surfaceEl();
  const add = document.querySelector("[data-add-gadget]") as HTMLElement | null;
  if (BOARD || !view) return {};
  const v = view.getBoundingClientRect();
  const a = add?.getBoundingClientRect();
  const [w, h] = SIZES.flight;
  const right = a ? a.left - v.left - 8 : v.width - 150;
  const at = { x: Math.max(0, Math.round(right - w)), y: a ? Math.round(a.top - v.top + a.height / 2 - h / 2) : 6, w, h };
  const p = placementBounds() ? settle(`gadget:flight-new`, at, VERTICAL) : at;
  return { x: Math.round(p.x), y: Math.round(p.y) };
}

/**
 * The Fly view starts with a Flight controls row, once: after that it is the
 * user's to remove, and stays removed. Phones and tablets start with the
 * buttons under the thumb instead (FlightStrip).
 */
function useDefaultFlightGadget() {
  const placed = useFlightBar((p) => p.placed);
  useEffect(() => {
    if (placed || SURFACE || isMobile) return;
    const id = window.setTimeout(() => {
      const s = useApp.getState();
      if (!document.querySelector("[data-fly-view]")) return;
      if (!s.settings.gadgets.some((g) => g.kind === "flight")) addGadget("flight", "", NaN, flightSpot());
      useFlightBar.getState().set({ placed: true });
    }, 300);
    return () => window.clearTimeout(id);
  }, [placed]);
}

/** A graph scales itself; dials and bars on a raw MAVLink field need a range to start with. */
const rawRange = (kind: GadgetKind, key: string, sample: number) =>
  isMav(key) && kind !== "spark" ? startRange(key, sample) : { min: undefined, max: undefined };

/**
 * Pin a value to the Quick values gadget (the first one, preferring the Fly
 * view's). Makes one when there is none.
 */
export function pinValue(key: string) {
  const all = useApp.getState().settings.gadgets.filter((g) => g.kind === "quick");
  const q = all.find((g) => !g.board) ?? all[0];
  if (!q) addGadget("quick", "", NaN, { fields: [key], ...quickSize(1, undefined) });
  else updateGadget(q.id, addField(q, key));
}

/** Take a value off every Quick values gadget; one left empty goes away. */
export function unpinValue(key: string) {
  const s = useApp.getState();
  const gadgets = s.settings.gadgets
    .map((g) => (g.kind === "quick" && g.fields?.includes(key) ? { ...g, ...removeField(g, key) } : g))
    .filter((g) => g.kind !== "quick" || (g.fields?.length ?? 0) > 0);
  s.setSettings({ gadgets });
}

function updateGadget(id: string, p: Partial<GadgetCfg>) {
  const s = useApp.getState();
  s.setSettings({ gadgets: s.settings.gadgets.map((g) => (g.id === id ? { ...g, ...p } : g)) });
}

function removeGadget(id: string) {
  const s = useApp.getState();
  const gadgets = s.settings.gadgets.filter((g) => g.id !== id);
  s.setSettings({ gadgets, gadgetGroups: pruneGroups(gadgets, s.settings.gadgetGroups ?? []) });
}

/** Switch style at that style's default size. A raw field graphed on auto scale has no range yet; give the dial or bar one. */
function changeKind(g: GadgetCfg, k: GadgetKind) {
  updateGadget(g.id, {
    kind: k,
    w: SIZES[k][0],
    h: SIZES[k][1],
    ...(isMav(g.field) && g.min === undefined && g.max === undefined ? rawRange(k, g.field, mavValues.get(g.field) ?? NaN) : {}),
  });
}

/** Back to the value's own range and thresholds (a raw field's guessed from its current value). */
function resetRange(g: GadgetCfg) {
  updateGadget(g.id, { ...rawRange(g.kind, g.field, mavValues.get(g.field) ?? NaN), warn: undefined, crit: undefined });
}

/** A copy just below and right of the original, kept inside the view. */
function duplicateGadget(g: GadgetCfg, view: { w: number; h: number }) {
  const s = useApp.getState();
  const copy: GadgetCfg = {
    ...g,
    id: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`,
    x: Math.max(0, Math.min(view.w - g.w, g.x + 18)),
    y: Math.max(0, Math.min(view.h - g.h, g.y + 18)),
    locked: undefined,
    home: undefined,
    // A copied control panel becomes its own template.
    template: undefined,
  };
  s.setSettings({ gadgets: [...s.settings.gadgets, copy] });
  // A copy of a grouped gadget sits right after it in the same group.
  const gr = groupOf(g.id);
  if (gr) addToGroup(gr.id, copy.id, gr.items.indexOf(g.id) + 1);
}

/** Calls `draw` every frame with the field's current value (NaN without telemetry). */
function useLive(f: Field, draw: (v: number, dt: number) => void) {
  const ref = useRef(draw);
  ref.current = draw;
  useEffect(() => {
    let raf = 0;
    let last = performance.now();
    const frame = (now: number) => {
      raf = requestAnimationFrame(frame);
      const dt = Math.min(0.1, (now - last) / 1000);
      last = now;
      const t = live.t;
      // Raw MAVLink fields come from their own poll, not the telemetry snapshot.
      ref.current(t || isMav(f.key) ? f.get(t!) : NaN, dt);
    };
    raf = requestAnimationFrame(frame);
    return () => cancelAnimationFrame(raf);
  }, [f]);
}

/** The gadgets on this surface: the Fly view, the map window, or the gadget board in its own window. */
export function GadgetLayer() {
  const all = useApp((s) => s.settings.gadgets);
  // The Dive card is the sub's: not over another kind of vehicle.
  const dive = useApp((s) => diveCardShown(s.t));
  const gadgets = all.filter((g) => g.board === SURFACE && (dive || g.kind !== "dive"));
  // Raw values gadgets show, and those control panel button rules read.
  const ruleKeys = (g: (typeof gadgets)[number]) => (g.buttons ?? []).flatMap((b) => [...(b.litWhen ? [b.litWhen.v] : []), ...(b.offWhen ?? []).map((c) => c.v)]);
  // The Flight controls row keeps its buttons in its own prefs (one list per kind of vehicle).
  const shared = useFlightBar((p) => p.layouts);
  // Each row's own lists, or the shared ones.
  const flightButtons = gadgets
    .filter((g) => g.kind === "flight")
    .flatMap((g) => GROUPS.flatMap((gr) => entriesFor({ layouts: g.flightLayouts ?? shared }, gr, !!g.flightLayouts).flatMap((e) => (e.button ? [e.button] : []))));
  const flightKeys = ruleKeys({ buttons: flightButtons } as (typeof gadgets)[number]);
  const rawKeys = [...new Set([...gadgets.flatMap((g) => [g.field, ...(g.fields ?? []), g.inst?.sub ?? "", ...ruleKeys(g)]), ...flightKeys].filter(isMav))].sort().join("\n");
  useEffect(() => watchMavKeys(rawKeys ? rawKeys.split("\n") : []), [rawKeys]);
  useEffect(() => () => watchMavKeys([]), []);
  useDefaultFlightGadget();
  usePanelRequests();
  const allGroups = useApp((s) => s.settings.gadgetGroups);
  const groups = (allGroups ?? []).filter((gr) => (gr.board ?? undefined) === (SURFACE ?? undefined));
  const members = groups.map((gr) => membersOf(gr, gadgets));
  const grouped = new Set(members.flat().map((g) => g.id));
  return (
    <>
      {gadgets
        .filter((g) => !grouped.has(g.id))
        .map((g) => (
          <GadgetFrame key={g.id} g={g} />
        ))}
      {groups.map((gr, i) => (
        <GroupFrame key={gr.id} gr={gr} members={members[i]} render={(g) => <GadgetFrame key={g.id} g={g} group={gr} />} />
      ))}
    </>
  );
}

/**
 * A button asked for from outside the Fly view (the assistant's "Add to Fly
 * view"): into the named Control panel when it is still open here, else a new
 * panel; then its editor opens. Adding it sends nothing.
 */
function usePanelRequests() {
  const pending = usePanelRequest((r) => r.request);
  useEffect(() => {
    if (!pending || SURFACE) return;
    // Claimed once: a replayed effect (StrictMode) finds nothing left to add.
    const req = claimPanelRequest();
    if (!req) return;
    const b = bindTo(req.button);
    const s = useApp.getState();
    const into = req.into ? s.settings.gadgets.find((g) => g.id === req.into && g.kind === "buttons" && g.board === SURFACE) : undefined;
    if (into) {
      const buttons = [...(into.buttons ?? []), b];
      const fit = panelSize(buttons.length, into.cols, !!into.title);
      const grow = into.locked ? {} : { w: Math.max(into.w, fit.w), h: Math.max(into.h, fit.h) };
      s.setSettings({ gadgets: s.settings.gadgets.map((g) => (g.id === into.id ? { ...g, buttons, ...grow } : g)) });
    } else {
      addGadget("buttons", "", NaN, { buttons: [b], ...(req.title ? { title: req.title } : {}), ...panelSize(1, undefined, !!req.title) });
    }
    panelRequestDone(req, b.id);
  }, [pending]);
}

/** A control panel's set size from its button size, or null when its buttons fill it. */
function panelFixed(g: GadgetCfg): { w: number | null; h: number | null } | null {
  const n = g.buttons?.length ?? 0;
  if (!n) return null;
  const { cols } = gridOf(n, g.cols);
  const rows = packRows((g.buttons ?? []).map((b) => b.size ?? {}), cols);
  const f = panelFixedSize(g.look, cols, rows, !!g.title);
  return f.w === null && f.h === null ? null : f;
}

/** Where a group's gadgets are drawn now, inside its content box (not counting `except`). */
function spotsIn(groupEl: Element, except?: string): Record<string, Spot> {
  const inner = groupEl.querySelector("[data-group-content]");
  const c = inner?.getBoundingClientRect();
  const out: Record<string, Spot> = {};
  if (!inner || !c) return out;
  inner.querySelectorAll<HTMLElement>("[data-gadget-id]").forEach((m) => {
    if (m.closest("[data-gadget-group]") !== groupEl || m.dataset.gadgetId === except) return;
    const r = m.getBoundingClientRect();
    out[m.dataset.gadgetId!] = { x: Math.round(r.left - c.left), y: Math.round(r.top - c.top) };
  });
  return out;
}

/** One gadget: floating on its own, or one of a group's (`group`), laid out by the group. */
function GadgetFrame({ g: cfg, group }: { g: GadgetCfg; group?: GadgetGroup }) {
  // A Flight controls row is as tall as its row plus a title over its top edge, whatever was stored.
  const lift = cfg.kind === "flight" ? titleLift(cleanTitle(cfg.title), titleStyleOf(cfg.titleStyle)) : 0;
  // A control panel whose buttons have a set height or width fits its rows or columns (Appearance › Buttons).
  const fixed = cfg.kind === "buttons" ? panelFixed(cfg) : null;
  const tallest = useFlightTallest(cfg);
  // A row is as tall as its buttons; a column or grid of buttons takes the height it measured (its fit).
  const flowRow = (cfg.flow ?? "row") === "row";
  const g = cfg.kind === "flight" ? (flowRow ? { ...cfg, h: flightRowH(cfg.look, tallest) + lift } : cfg) : fixed ? { ...cfg, w: fixed.w ?? cfg.w, h: fixed.h ?? cfg.h } : cfg;
  // Store that height too: placement and stacking (the gadget board above all) read the stored one.
  // A control panel keeps its own size aside while it is fitted, and gets it back when the button sizes are cleared.
  const fit = cfg.kind === "buttons" ? fitPatch(cfg, fixed) : null;
  const fitKey = fit ? JSON.stringify(fit) : "";
  useEffect(() => {
    if (cfg.kind === "buttons") {
      if (fit) updateGadget(cfg.id, fit);
    } else if (g.h !== cfg.h || g.w !== cfg.w) updateGadget(cfg.id, { h: g.h, w: g.w });
  }, [cfg.id, cfg.h, g.h, cfg.w, g.w, fitKey]);
  const { t } = useTranslation();
  useUnits(unitsSig); // re-render on a unit change
  // The link went quiet: these values are the last ones heard, not the present ones.
  const old = useApp(valuesOld);
  const f = field(g.field);
  const box = useRef<HTMLDivElement>(null);
  const [live2, setLive2] = useState<{ x: number; y: number; w: number; h: number } | null>(null);
  const [editing, setEditing] = useState(() => editOnOpen.delete(g.id));
  const [styling, setStyling] = useState(false);
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const [panelMenu, setPanelMenu] = useState<PanelMenuAt | null>(null);
  const [picking, setPicking] = useState(false);
  const [quickMenu, setQuickMenu] = useState<QuickMenuAt | null>(null);
  const [payloadMenu, setPayloadMenu] = useState<PayloadMenuAt | null>(null);
  const [radarMenu, setRadarMenu] = useState<RadarMenuAt | null>(null);
  const [diveMenu, setDiveMenu] = useState<DiveMenuAt | null>(null);
  const [batteryMenu, setBatteryMenu] = useState<BatteryMenuAt | null>(null);
  const [weatherMenu, setWeatherMenu] = useState<WeatherMenuAt | null>(null);
  const [pluginMenu, setPluginMenu] = useState<PluginMenuAt | null>(null);
  const [flightMenu, setFlightMenu] = useState<{ x: number; y: number } | null>(null);
  const [instMenu, setInstMenu] = useState<InstMenuAt | null>(null);
  const [flightNaming, setFlightNaming] = useState(false);
  const [grouping, setGrouping] = useState(false);
  // This gadget's own bar is hovered while it is in a group: only it lights up.
  const [hot, setHot] = useState(false);
  // While a grouped gadget is dragged: how far it has moved from its place in the group.
  const [shift, setShift] = useState<{ x: number; y: number } | null>(null);
  // Quick values: which value the picker replaces (-1 adds one).
  const [quickPick, setQuickPick] = useState<number | null>(null);
  const isPanel = g.kind === "buttons";
  const isQuick = g.kind === "quick";
  const isPayload = g.kind === "payload";
  const isRadar = g.kind === "proximity";
  const isDive = g.kind === "dive";
  const isBattery = g.kind === "battery";
  const isFlight = g.kind === "flight";
  const isWeather = g.kind === "weather";
  const isPlugin = g.kind === "plugin";
  const isInstr = isInst(g.kind);
  // On the Fly view the layout manager keeps it clear of panels, drawers and other cards.
  // In a group the group's box is the one that floats.
  const spot = useFloating(`gadget:${g.id}`, box, { at: g, size: { w: g.w, h: g.h }, order: ORDER.gadget, off: !!BOARD || !!group });
  const locked = g.locked || group?.locked;
  const r = live2 ?? (spot ? { ...g, x: spot.x, y: spot.y } : g);

  const view = () => {
    const p = box.current?.offsetParent as HTMLElement | null;
    return { w: p?.clientWidth ?? window.innerWidth, h: p?.clientHeight ?? window.innerHeight };
  };
  const actions: GadgetActions = {
    edit: () => setEditing(true),
    appearance: () => setStyling(true),
    changeValue: () => setPicking(true),
    setKind: (k) => changeKind(g, k),
    duplicate: () => duplicateGadget(g, view()),
    // A gadget in a group goes on its own, out of the group (the group's own menu moves the whole group).
    moves: destinations(g.board).map((to) => ({ to, run: () => moveGadget(g.id, to) })),
    resetRange: () => resetRange(g),
    toggleLock: () => updateGadget(g.id, { locked: !g.locked || undefined }),
    remove: () => removeGadget(g.id),
    group: () => setGrouping(true),
    resetInst: () => updateGadget(g.id, { inst: undefined }),
  };
  const quick: QuickFrame = {
    appearance: actions.appearance,
    moves: actions.moves,
    toggleLock: actions.toggleLock,
    remove: actions.remove,
    pick: (i) => setQuickPick(i ?? -1),
    removeValue: (i) => {
      const k = g.fields?.[i];
      if (k !== undefined) updateGadget(g.id, removeField(g, k));
    },
    setCols: (c) => updateGadget(g.id, withFields(g, g.fields ?? [], c)),
  };
  const menuAt = (at: { x: number; y: number }) => (isInstr ? setInstMenu(at) : isPanel ? setPanelMenu(at) : isQuick ? setQuickMenu(at) : isPayload ? setPayloadMenu(at) : isRadar ? setRadarMenu(at) : isBattery ? setBatteryMenu(at) : isWeather ? setWeatherMenu(at) : isPlugin ? setPluginMenu(at) : isDive ? setDiveMenu(at) : isFlight ? setFlightMenu(at) : setMenu(at));
  const openMenu = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setEditing(false);
    setStyling(false);
    menuAt({ x: e.clientX, y: e.clientY });
  };
  const onKey = (e: React.KeyboardEvent) => {
    if (e.target !== box.current) return;
    if (e.key === "ContextMenu" || (e.key === "F10" && e.shiftKey)) {
      const a = box.current!.getBoundingClientRect();
      menuAt({ x: a.left + 8, y: a.top + 8 });
    } else if (e.key === "Delete") removeGadget(g.id);
    else if (e.key === "Enter" && !isPayload && !isRadar && !isBattery && !isDive && !isWeather && !isPlugin) setEditing(true);
    else if (e.key === "Escape" && isFlight && editing) setEditing(false);
    else return;
    e.preventDefault();
  };

  // Drag (move) or resize with pointer capture; commit once on release.
  const start = (e: React.PointerEvent, mode: "move" | "size") => {
    e.preventDefault();
    e.stopPropagation();
    if (locked || e.button !== 0) return;
    if (group && mode === "move") return dragOut(e);
    const parent = box.current!.offsetParent as HTMLElement;
    const x0 = e.clientX;
    const y0 = e.clientY;
    const s0 = { x: r.x, y: r.y, w: g.w, h: g.h };
    let cur = s0;
    let moved = false;
    const square = g.kind === "dial" || isInstr;
    // The radar keeps its circle round: the header and footer add 60 px.
    const radarH = (w: number) => w + RADAR_SIZE.h - RADAR_SIZE.w;
    const move = (ev: PointerEvent) => {
      const dx = ev.clientX - x0;
      const dy = ev.clientY - y0;
      // A click on the grip isn't a move.
      if (!moved && !isDrag(dx, dy)) return;
      moved = true;
      if (mode === "move") useGroupDrop.getState().set(groupAt(ev.clientX, ev.clientY));
      if (mode === "move") {
        cur = {
          ...s0,
          x: Math.max(0, Math.min(parent.clientWidth - s0.w, s0.x + dx)),
          y: Math.max(0, Math.min(parent.clientHeight - s0.h, s0.y + dy)),
        };
      } else {
        const w = Math.max(isPayload || isDive ? 260 : isRadar ? 160 : isInstr ? 100 : isBattery || isWeather ? 200 : isPlugin ? 120 : 90, s0.w + dx);
        // The payload panel's height follows what it shows; the Dive card's needs its room.
        const h = square ? w : isRadar ? radarH(w) : isPayload ? s0.h : isDive ? Math.max(DIVE_SIZE.h, s0.h + dy) : Math.max(isBattery || isWeather ? 120 : isPlugin ? 60 : 52, s0.h + dy);
        cur = { ...s0, w, h };
      }
      setLive2(cur);
    };
    const up = (ev: PointerEvent) => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      setLive2(null);
      useGroupDrop.getState().set(null);
      if (!moved) return;
      // In a group only the size changes; the group lays it out.
      if (group) return updateGadget(g.id, { w: cur.w, h: cur.h });
      // Dropped on a group: it joins it, where it was let go.
      const into = mode === "move" ? groupAt(ev.clientX, ev.clientY) : null;
      if (into) return joinAt(into, ev.clientX, ev.clientY);
      // Dropped on something else: slide to the nearest free spot.
      const place = (at: typeof cur) => (BOARD ? at : settle(`gadget:${g.id}`, at));
      if (mode === "size") return updateGadget(g.id, resizePatch(g, s0, cur, place));
      const p = place(cur);
      updateGadget(g.id, { ...cur, x: Math.round(p.x), y: Math.round(p.y) });
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  /** Into that group, before the gadget the pointer is over. */
  const joinAt = (groupId: string, x: number, y: number) => {
    const el = document.querySelector(`[data-gadget-group="${groupId}"]`);
    const gr = (useApp.getState().settings.gadgetGroups ?? []).find((o) => o.id === groupId);
    if (!el || !gr) return;
    if (gr.layout === "free") {
      // Where it was let go, inside the group's content.
      const inner = el.querySelector("[data-group-content]");
      const c = inner?.getBoundingClientRect();
      const b = box.current?.getBoundingClientRect();
      return placeInGroup(groupId, g.id, c && b ? { x: Math.max(0, b.left - c.left), y: Math.max(0, b.top - c.top) } : { x: 0, y: 0 }, spotsIn(el, g.id));
    }
    const rects = [...el.querySelectorAll<HTMLElement>("[data-gadget-id]")].filter((m) => m.closest("[data-gadget-group]") === el).map((m) => ({ id: m.dataset.gadgetId!, r: m.getBoundingClientRect() }));
    addToGroup(groupId, g.id, dropIndex(gr.layout ?? "row", rects, x, y, g.id));
  };

  /**
   * A grouped gadget follows the pointer; let go inside its group it moves
   * there, over another group it joins that one, anywhere else it leaves the
   * group and stays where it was dropped.
   */
  const dragOut = (e: React.PointerEvent) => {
    const x0 = e.clientX;
    const y0 = e.clientY;
    const start0 = box.current!.getBoundingClientRect();
    // Free layout: the gadget moves inside its group, snapping to the others' edges (Alt: no snapping).
    const own = box.current!.closest("[data-gadget-group]") as HTMLElement | null;
    const free = group?.layout === "free" && own ? spotsIn(own) : null;
    const mine = free?.[g.id];
    const others = free
      ? Object.entries(free)
          .filter(([id]) => id !== g.id)
          .map(([id, p]) => {
            const o = own!.querySelector<HTMLElement>(`[data-gadget-id="${id}"]`);
            return { ...p, w: o?.offsetWidth ?? 0, h: o?.offsetHeight ?? 0 };
          })
      : [];
    let target: Spot | null = null;
    const move = (ev: PointerEvent) => {
      const dx = ev.clientX - x0;
      const dy = ev.clientY - y0;
      const at = groupAt(ev.clientX, ev.clientY, undefined);
      if (mine && at === group!.id) {
        target = ev.altKey ? { x: mine.x + dx, y: mine.y + dy } : snapSpot({ x: mine.x + dx, y: mine.y + dy }, { w: start0.width, h: start0.height }, others);
        setShift({ x: target.x - mine.x, y: target.y - mine.y });
        useGroupDrop.getState().set(null);
        return;
      }
      target = null;
      setShift({ x: dx, y: dy });
      useGroupDrop.getState().set(at);
    };
    const up = (ev: PointerEvent) => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      setShift(null);
      useGroupDrop.getState().set(null);
      if (Math.hypot(ev.clientX - x0, ev.clientY - y0) < 4) return;
      if (target && free) return placeInGroup(group!.id, g.id, target, free);
      const into = groupAt(ev.clientX, ev.clientY);
      if (into) return joinAt(into, ev.clientX, ev.clientY);
      const surface = (box.current?.closest("[data-gadget-group]") as HTMLElement | null)?.offsetParent as HTMLElement | null;
      const s = surface?.getBoundingClientRect() ?? { left: 0, top: 0 };
      const want = { x: Math.max(0, start0.left - s.left + ev.clientX - x0), y: Math.max(0, start0.top - s.top + ev.clientY - y0), w: g.w, h: g.h };
      const p = BOARD ? want : settle(`gadget:${g.id}`, want);
      removeFromGroup(g.id, p);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  return (
    <div
      ref={box}
      data-gadget-id={g.id}
      tabIndex={0}
      aria-label={isInstr ? t(`instruments.kind.${g.kind}`) : isPanel ? t("gadget.btn.panelAria", { n: g.buttons?.length ?? 0 }) : isQuick ? t("status.quick.aria", { n: g.fields?.length ?? 0 }) : isPayload ? t("payload.title") : isRadar ? t("proximity.title") : isBattery ? t("battery.title") : isWeather ? t("weather.gadgetTitle") : isPlugin ? t("plugins.gadget.aria") : isDive ? t("sub.dive") : isFlight ? t("flightStrip.label") : t("gadget.aria", { what: fieldLabel(t, g.field), kind: t(`gadget.kind.${g.kind}`) })}
      aria-haspopup="menu"
      className={`group ${group ? "relative shrink-0" : "absolute"} z-610 select-none outline-hidden focus-visible:ring-2 focus-visible:ring-primary/70 rounded-xl ${hot ? "ring-2 ring-fg/50" : ""}`}
      style={group ? { width: r.w, height: r.h, ...(shift ? { transform: `translate(${shift.x}px, ${shift.y}px)`, zIndex: 700, pointerEvents: "none" } : {}) } : { left: r.x, top: r.y, width: r.w, height: r.h }}
      onContextMenu={openMenu}
      onKeyDown={onKey}
    >
      {isFlight && <TitleAbove cfg={g} onRename={() => setFlightNaming(true)} />}
      <div
        className={`gl absolute inset-0 rounded-xl border overflow-hidden ${group?.seamless ? "border-transparent" : "border-line/70 shadow-[0_8px_24px_rgba(0,0,0,.35)]"}`}
        style={{ ...boxStyle(g.look), ...(group?.seamless ? { background: "transparent", backdropFilter: "none", boxShadow: "none" } : {}), ...(lift ? { top: lift } : {}) }}
        {...boxAttrs(g.look, g.kind)}
      >
        {(g.kind === "dial" || g.kind === "readout" || g.kind === "bar" || g.kind === "spark") && (
          <div className={`h-full ${old ? "opacity-50" : ""}`} data-old={old || undefined} style={contentStyle(g.look)}>
            {g.kind === "dial" && <Dial g={g} f={f} />}
            {g.kind === "readout" && <Readout g={g} f={f} />}
            {g.kind === "bar" && <Bar g={g} f={f} />}
            {g.kind === "spark" && <Spark g={g} f={f} />}
          </div>
        )}
        {isInstr && <Instrument g={g} actions={actions} menu={instMenu} setMenu={setInstMenu} onSettings={() => setEditing(true)} returnFocus={() => box.current?.focus()} />}
        {isPayload && <PayloadPanel g={g} frame={{ appearance: actions.appearance, moves: actions.moves, toggleLock: actions.toggleLock, remove: actions.remove, fit: (h) => Math.abs(h - g.h) > 2 && updateGadget(g.id, { h }) }} menu={payloadMenu} setMenu={setPayloadMenu} returnFocus={() => box.current?.focus()} />}
        {isRadar && <ProximityRadar g={g} frame={{ appearance: actions.appearance, moves: actions.moves, toggleLock: actions.toggleLock, remove: actions.remove, update: (p) => updateGadget(g.id, p) }} menu={radarMenu} setMenu={setRadarMenu} returnFocus={() => box.current?.focus()} />}
        {isDive && <DiveCard g={g} frame={{ appearance: actions.appearance, moves: actions.moves, toggleLock: actions.toggleLock, remove: actions.remove }} menu={diveMenu} setMenu={setDiveMenu} returnFocus={() => box.current?.focus()} />}
        {isWeather && <WeatherGadget g={g} frame={{ appearance: actions.appearance, moves: actions.moves, toggleLock: actions.toggleLock, remove: actions.remove, update: (p) => updateGadget(g.id, p) }} menu={weatherMenu} setMenu={setWeatherMenu} returnFocus={() => box.current?.focus()} />}
        {isPlugin && <PluginGadget g={g} frame={{ appearance: actions.appearance, moves: actions.moves, toggleLock: actions.toggleLock, remove: actions.remove, update: (p) => updateGadget(g.id, p) }} menu={pluginMenu} setMenu={setPluginMenu} returnFocus={() => box.current?.focus()} />}
        {isBattery && <BatteryGadget g={g} frame={{ appearance: actions.appearance, moves: actions.moves, toggleLock: actions.toggleLock, remove: actions.remove, update: (p) => updateGadget(g.id, p) }} menu={batteryMenu} setMenu={setBatteryMenu} returnFocus={() => box.current?.focus()} />}
        {isFlight && (
          <FlightGadget
            g={g}
            frame={{ appearance: actions.appearance, moves: actions.moves, toggleLock: actions.toggleLock, remove: actions.remove, update: (p) => updateGadget(g.id, p), fit: (w, h) => {
                const hh = flowRow ? g.h : h + lift;
                if (Math.abs(w - g.w) > 2 || Math.abs(hh - g.h) > 2) updateGadget(g.id, { w, h: hh, x: Math.max(0, g.x + g.w - w) });
              } }}
            menu={flightMenu}
            setMenu={setFlightMenu}
            edit={editing}
            setEdit={setEditing}
            naming={flightNaming}
            setNaming={setFlightNaming}
            returnFocus={() => box.current?.focus()}
          />
        )}
        {isQuick && (
          <div className={`h-full ${old ? "opacity-50" : ""}`} data-old={old || undefined}>
            <QuickPanel g={g} frame={quick} menu={quickMenu} setMenu={setQuickMenu} returnFocus={() => box.current?.focus()} />
          </div>
        )}
        {isPanel && (
          <ButtonPanel
            g={g}
            frame={{ appearance: actions.appearance, moves: actions.moves, toggleLock: actions.toggleLock, remove: actions.remove }}
            menu={panelMenu}
            setMenu={setPanelMenu}
            settings={editing}
            setSettings={setEditing}
            returnFocus={() => box.current?.focus()}
          />
        )}
      </div>
      {/* hover chrome: drag handle, settings, remove, resize */}
      <div
        className={`absolute left-1/2 -translate-x-1/2 -top-2.5 z-1 h-5 px-2 rounded-full bg-raised border border-line text-dim flex items-center gap-1.5 opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100 transition-opacity touch-none ${locked ? "" : "cursor-grab active:cursor-grabbing"}`}
        onPointerDown={(e) => start(e, "move")}
        onPointerEnter={() => group && setHot(true)}
        onPointerLeave={() => setHot(false)}
        title={locked ? t("gadget.locked") : group ? (group.layout === "free" ? t("gadgetGroup.dragFree") : t("gadgetGroup.dragMember")) : t("gadget.drag")}
        data-gadget-bar
      >
        {locked ? <Lock size={10} /> : <GripHorizontal size={12} />}
        <button
          className="hover:text-fg"
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => (isQuick ? setQuickMenu({ x: e.clientX, y: e.clientY + 8 }) : isPayload ? setPayloadMenu({ x: e.clientX, y: e.clientY + 8 }) : isRadar ? setRadarMenu({ x: e.clientX, y: e.clientY + 8 }) : isBattery ? setBatteryMenu({ x: e.clientX, y: e.clientY + 8 }) : isWeather ? setWeatherMenu({ x: e.clientX, y: e.clientY + 8 }) : isPlugin ? setPluginMenu({ x: e.clientX, y: e.clientY + 8 }) : isDive ? setDiveMenu({ x: e.clientX, y: e.clientY + 8 }) : setEditing(!editing))}
          title={group ? t("gadgetGroup.gadgetSettings") : t("gadget.settings")}
        >
          <Settings2 size={11} />
        </button>
        <button className={`hover:text-fg ${group ? "text-primary" : ""}`} onPointerDown={(e) => e.stopPropagation()} onClick={() => setGrouping(true)} title={t("gadgetGroup.groupButton")}>
          <Boxes size={11} />
        </button>
        <MoveButton moves={actions.moves ?? []} />
        <button className="hover:text-bad" onPointerDown={(e) => e.stopPropagation()} onClick={() => removeGadget(g.id)} title={t("gadget.remove")}>
          <X size={12} />
        </button>
      </div>
      {!locked && !isFlight && (
        <div
          className="absolute right-0 bottom-0 w-3.5 h-3.5 cursor-nwse-resize opacity-0 group-hover:opacity-100 touch-none"
          style={{ background: "linear-gradient(135deg, transparent 50%, var(--muted) 50%, var(--muted) 60%, transparent 60%, transparent 72%, var(--muted) 72%, var(--muted) 82%, transparent 82%)" }}
          onPointerDown={(e) => start(e, "size")}
        />
      )}
      {editing && isInstr && (
        <InstrumentSettings
          g={g}
          anchor={box}
          onClose={() => setEditing(false)}
          onAppearance={() => {
            setEditing(false);
            setStyling(true);
          }}
        />
      )}
      {editing && !isInstr && !isPanel && !isQuick && !isPayload && !isRadar && !isBattery && !isDive && !isFlight && !isWeather && !isPlugin && (
        <GadgetSettings
          g={g}
          anchor={box}
          onClose={() => setEditing(false)}
          onAppearance={() => {
            setEditing(false);
            setStyling(true);
          }}
        />
      )}
      {styling && (
        <GadgetLookPanel
          g={g}
          anchor={box}
          onClose={() => {
            setStyling(false);
            box.current?.focus();
          }}
        />
      )}
      {grouping && (
        <GroupPicker
          g={g}
          anchor={box}
          onClose={() => {
            setGrouping(false);
            box.current?.focus();
          }}
        />
      )}
      {menu && <GadgetMenu g={g} at={menu} actions={actions} onClose={() => setMenu(null)} returnFocus={() => box.current?.focus()} />}
      {quickPick !== null && (
        <PickerPanel
          anchor={box}
          value={quickPick >= 0 ? (g.fields?.[quickPick] ?? "") : ""}
          onClose={() => setQuickPick(null)}
          onPick={(k) => {
            updateGadget(g.id, quickPick >= 0 ? replaceField(g, quickPick, k) : addField(g, k));
            setQuickPick(null);
            box.current?.focus();
          }}
        />
      )}
      {picking && (
        <PickerPanel
          anchor={box}
          value={g.field}
          onClose={() => setPicking(false)}
          onPick={(k, v) => {
            setPicking(false);
            updateGadget(g.id, { field: k, ...rawRange(g.kind, k, v), warn: undefined, crit: undefined, ...(g.kind === "gauge" ? { inst: instForField(g.inst, g.field, k) } : {}) });
            box.current?.focus();
          }}
        />
      )}
    </div>
  );
}

const range = (g: GadgetCfg, f: Field) => ({
  min: g.min ?? f.min,
  max: g.max ?? f.max,
  warn: g.warn ?? f.warn,
  crit: g.crit ?? f.crit,
});

const fmt = (v: number, f: Field) => fmtValue(v, f.decimals, f.wrap);
/** On the gadget itself a raw field shows just its name; the message is in the tooltip. */
const shortLabel = (t: TFunction, k: string) => (isMav(k) && !hasName(k) ? k.slice(k.lastIndexOf(".") + 1) : fieldLabel(t, k));

// ---------------------------------------------------------------- dial

const A0 = 135; // degrees, clockwise from +x: start of the 270° arc
const SWEEP = 270;
const polar = (cx: number, cy: number, r: number, deg: number) => [cx + r * Math.cos((deg * Math.PI) / 180), cy + r * Math.sin((deg * Math.PI) / 180)];
function arc(r: number, a: number, b: number) {
  const [x0, y0] = polar(100, 100, r, a);
  const [x1, y1] = polar(100, 100, r, b);
  return `M${x0} ${y0} A${r} ${r} 0 ${b - a > 180 ? 1 : 0} 1 ${x1} ${y1}`;
}

function Dial({ g, f }: { g: GadgetCfg; f: Field }) {
  const { t } = useTranslation();
  const { min, max, warn, crit } = range(g, f);
  const needle = useRef<SVGGElement>(null);
  const value = useRef<SVGTextElement>(null);
  const prog = useRef<SVGPathElement>(null);
  const sm = useRef(min);
  const toDeg = (v: number) => A0 + (Math.max(min, Math.min(max, v)) - min) / (max - min || 1) * SWEEP;

  useLive(f, (v, dt) => {
    const target = isFinite(v) ? v : min;
    sm.current += (target - sm.current) * (1 - Math.exp(-dt * 14));
    const deg = toDeg(sm.current);
    // Rounded so a needle that has settled stops touching the DOM.
    const shown = Math.round(deg * 10) / 10;
    if (needle.current) setAttr(needle.current, "transform", `rotate(${shown} 100 100)`);
    const lv = level(v, f.bad, warn, crit);
    if (value.current) {
      setText(value.current, fmt(v, f));
      setStyle(value.current, "fill", valueColor(lv));
    }
    if (prog.current) {
      setAttr(prog.current, "d", arc(84, A0, Math.max(A0 + 0.01, shown)));
      setStyle(prog.current, "stroke", lv === "ok" ? "var(--primary)" : COLORS[lv]);
    }
  });

  // Threshold bands along the outer edge.
  const bands: { a: number; b: number; c: string }[] = [];
  if (f.bad === "high") {
    if (warn !== undefined) bands.push({ a: toDeg(warn), b: toDeg(crit ?? max), c: "var(--warn)" });
    if (crit !== undefined) bands.push({ a: toDeg(crit), b: toDeg(max), c: "var(--bad)" });
  } else if (f.bad === "low") {
    if (warn !== undefined) bands.push({ a: toDeg(crit ?? min), b: toDeg(warn), c: "var(--warn)" });
    if (crit !== undefined) bands.push({ a: toDeg(min), b: toDeg(crit), c: "var(--bad)" });
  }
  const majors = 5;
  const track = gridColor(g.look) ?? "var(--line)";
  const axis = axisColor(g.look);
  const showAxes = g.look?.axes ?? true;
  const showLabel = g.look?.label ?? true;
  const ticks = Array.from({ length: majors * 5 + 1 }, (_, i) => i);
  return (
    <svg viewBox="0 0 200 200" className="w-full h-full">
      <path d={arc(84, A0, A0 + SWEEP)} fill="none" stroke={track} strokeWidth="10" strokeLinecap="round" />
      <path ref={prog} d={arc(84, A0, A0 + 0.01)} fill="none" stroke="var(--primary)" strokeWidth="10" strokeLinecap="round" opacity="0.9" />
      {bands.map((b, i) => (
        <path key={i} d={arc(94, b.a, b.b)} fill="none" stroke={b.c} strokeWidth="3" />
      ))}
      {ticks.map((i) => {
        const deg = A0 + (i / (majors * 5)) * SWEEP;
        const major = i % 5 === 0;
        const [x0, y0] = polar(100, 100, major ? 66 : 70, deg);
        const [x1, y1] = polar(100, 100, 75, deg);
        const [lx, ly] = polar(100, 100, 54, deg);
        const val = min + ((max - min) * i) / (majors * 5);
        return (
          <g key={i}>
            <line x1={x0} y1={y0} x2={x1} y2={y1} stroke={axis ?? (major ? "var(--muted)" : "var(--dim)")} strokeWidth={major ? 2 : 1} />
            {major && showAxes && (
              <text x={lx} y={ly + 3.5} textAnchor="middle" fontSize={10 * partScale(g.look, "detailScale")} fill={axis ?? "var(--dim)"} className="num">
                {+val.toFixed(stepDecimals((max - min) / majors))}
              </text>
            )}
          </g>
        );
      })}
      <g ref={needle} transform={`rotate(${A0} 100 100)`}>
        <path d="M100 96.5 L178 100 L100 103.5 Z" fill="var(--primary)" />
        <path d="M100 98 L74 100 L100 102 Z" fill="var(--muted)" />
      </g>
      <circle cx="100" cy="100" r="7" fill="var(--raised)" stroke="var(--primary)" strokeWidth="2.5" />
      <text ref={value} x="100" y={showLabel ? 181 : 188} textAnchor="middle" fontSize={28 * valueScale(g.look)} fontWeight="600" fill="var(--fg)" opacity={valueOpacity(g.look)} className="num" data-gl="v">
        —
      </text>
      {showLabel && (
        <text x="100" y="196" textAnchor="middle" fontSize={9.5 * labelScale(g.look)} fill={labelColor(g.look) ?? "var(--dim)"} letterSpacing="0.06em">
          <title>{fieldLabel(t, f.key)}</title>
          {`${shortLabel(t, f.key).toUpperCase()}${f.unit ? ` · ${f.unit}` : ""}`}
        </text>
      )}
    </svg>
  );
}

// ---------------------------------------------------------------- readout

function Readout({ g, f }: { g: GadgetCfg; f: Field }) {
  const { t } = useTranslation();
  const { warn, crit } = range(g, f);
  const value = useRef<HTMLSpanElement>(null);
  useLive(f, (v) => {
    if (!value.current) return;
    setText(value.current, fmt(v, f));
    setStyle(value.current, "color", valueColor(level(v, f.bad, warn, crit)));
  });
  const size = Math.max(18, Math.min(g.h * 0.5, g.w * 0.26)) * valueScale(g.look);
  return (
    <div className="h-full flex flex-col justify-center px-3">
      {(g.look?.label ?? true) && (
        <span className="uppercase tracking-wider text-dim truncate" style={{ color: labelColor(g.look), fontSize: 10 * labelScale(g.look) }} title={fieldLabel(t, f.key)}>
          {shortLabel(t, f.key)}
        </span>
      )}
      <span dir="ltr" className="self-start flex items-baseline gap-1 leading-none" style={{ opacity: valueOpacity(g.look) }}>
        <span ref={value} className="num font-semibold" style={{ fontSize: size }} data-gl="v">
          —
        </span>
        <span className="text-muted" style={{ fontSize: 12 * detailScale(g.look) }}>
          {f.unit}
        </span>
      </span>
    </div>
  );
}

// ---------------------------------------------------------------- bar

function Bar({ g, f }: { g: GadgetCfg; f: Field }) {
  const { t } = useTranslation();
  const { min, max, warn, crit } = range(g, f);
  const fill = useRef<HTMLDivElement>(null);
  const value = useRef<HTMLSpanElement>(null);
  const sm = useRef(min);
  const pct = (v: number) => Math.max(0, Math.min(1, (v - min) / (max - min || 1))) * 100;
  useLive(f, (v, dt) => {
    sm.current += ((isFinite(v) ? v : min) - sm.current) * (1 - Math.exp(-dt * 10));
    const lv = level(v, f.bad, warn, crit);
    if (fill.current) {
      setStyle(fill.current, "width", `${Math.round(pct(sm.current) * 10) / 10}%`);
      setStyle(fill.current, "background", lv === "ok" ? "var(--primary)" : COLORS[lv]);
    }
    if (value.current) setText(value.current, `${fmt(v, f)} ${f.unit}`);
  });
  return (
    <div className="h-full flex flex-col justify-center gap-1.5 px-3">
      <div className="flex justify-between items-baseline text-[10px] uppercase tracking-wider text-dim">
        {(g.look?.label ?? true) && (
          <span className="truncate" style={{ color: labelColor(g.look), fontSize: 10 * labelScale(g.look) }} title={fieldLabel(t, f.key)}>
            {shortLabel(t, f.key)}
          </span>
        )}
        <span ref={value} className="num normal-case text-fg font-semibold ms-auto" style={{ fontSize: 12 * valueScale(g.look), opacity: valueOpacity(g.look) }} data-gl="v">
          —
        </span>
      </div>
      {/* Fills from the left in every language, as its limit marks and the graph run. */}
      <div dir="ltr" className="relative h-2.5 rounded-full bg-line overflow-hidden" style={{ background: gridColor(g.look) }}>
        <div ref={fill} className="absolute inset-y-0 start-0 rounded-full" style={{ width: 0 }} />
        {[warn, crit].map((x, i) => x !== undefined && <div key={i} className="absolute inset-y-0 w-px bg-black/60" style={{ left: `${pct(x)}%` }} />)}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- graph

const SAMPLE_S = 0.1; // 10 Hz
export const GRAPH_SPANS = [10, 30, 60, 120, 300];
const MONO = '"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';

/** A "nice" tick step (1, 2, 2.5 or 5 × 10^k) that splits `span` into about `n` parts. */
function niceStep(span: number, n: number) {
  const raw = span / Math.max(1, n);
  const p = 10 ** Math.floor(Math.log10(raw));
  const m = raw / p;
  return (m <= 1 ? 1 : m <= 2 ? 2 : m <= 2.5 ? 2.5 : m <= 5 ? 5 : 10) * p;
}
/**
 * Widen an auto-scaled graph range to at least one display step (10^-decimals)
 * per tick, around its middle, so noise below the value's precision stays
 * flat. Ends the gadget fixes stay where they are; raw fields (decimals < 0)
 * keep their range.
 */
export function minSpan(lo: number, hi: number, decimals: number, ticks: number, fixedLo = false, fixedHi = false): [number, number] {
  if (decimals < 0 || (fixedLo && fixedHi)) return [lo, hi];
  const span = 10 ** -decimals * Math.max(2, ticks);
  if (hi - lo >= span) return [lo, hi];
  if (fixedLo) return [lo, lo + span];
  if (fixedHi) return [hi - span, hi];
  const mid = (lo + hi) / 2;
  return [mid - span / 2, mid + span / 2];
}
const stepDecimals = (step: number) => (String(+step.toPrecision(3)).split(".")[1] ?? "").length;

/**
 * A time graph on a canvas: Y axis with nice ticks (auto-scaled unless the
 * gadget fixes min or max), X axis in seconds back from now, warn/crit lines,
 * min/max over the window, and a hover readout of the exact value and time.
 */
/** What a graph's samples are of: while this stays the same they go on one trace. */
export const traceSource = (f: Pick<Field, "key" | "unit">, sysid: number | undefined) => `${f.key}|${f.unit}|${sysid ?? ""}`;

/** The CSS colours a spark graph draws with. */
const SPARK_VARS = ["--line", "--dim", "--fg", "--primary", "--warn", "--bad", "--raised"];

function Spark({ g, f }: { g: GadgetCfg; f: Field }) {
  const { t } = useTranslation();
  const { warn, crit } = range(g, f);
  const span = g.span ?? 30;
  const canvas = useRef<HTMLCanvasElement>(null);
  const value = useRef<HTMLSpanElement>(null);
  const stats = useRef<HTMLSpanElement>(null);
  const ts = useRef<number[]>([]);
  const vs = useRef<number[]>([]);
  const acc = useRef(SAMPLE_S);
  const hover = useRef<number | null>(null);
  const dirty = useRef(true);
  // Theme colours, read from CSS every 2 s or after a look change, not on each
  // 10 Hz draw (getComputedStyle forces a style recalculation each time).
  const colours = useRef<{ at: number; vals: Map<string, string> }>({ at: -Infinity, vals: new Map() });
  const theme = useApp((s) => s.settings.theme);
  const nowLabel = t("gadget.now");

  // Match the backing store to the element size and screen density.
  useEffect(() => {
    const c = canvas.current;
    if (!c) return;
    const stopSize = watchCanvasSize(c, () => {
      const dpr = window.devicePixelRatio || 1;
      c.width = Math.round(c.clientWidth * dpr);
      c.height = Math.round(c.clientHeight * dpr);
      dirty.current = true;
    });
    return stopSize;
  }, []);
  useEffect(() => {
    dirty.current = true;
  }, [g.min, g.max, g.warn, g.crit, span, f, g.look]);
  // Only the accent (it sets --primary on the gadget) and the app theme change the colours.
  const accent = g.look?.accent;
  useEffect(() => {
    colours.current.at = -Infinity;
    dirty.current = true;
  }, [accent, theme]);

  const draw = (now: number) => {
    const c = canvas.current;
    const ctx = c?.getContext("2d");
    if (!c || !ctx || !c.clientWidth || !c.clientHeight) return;
    const dpr = window.devicePixelRatio || 1;
    const W = c.clientWidth;
    const H = c.clientHeight;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);
    // Time runs left to right in every language, so "-30s" and "12 m" do too.
    ctx.direction = "ltr";
    const pal = colours.current;
    if (now - pal.at > 2000) {
      const css = getComputedStyle(c);
      pal.at = now;
      pal.vals = new Map(SPARK_VARS.map((v) => [v, css.getPropertyValue(v).trim() || "#888"]));
    }
    const col = (v: string) => pal.vals.get(v) ?? "#888";
    const cLine = col("--line");
    const cDim = col("--dim");
    const cFg = col("--fg");
    const cPrimary = col("--primary");
    const L = g.look;
    const showAxes = L?.axes ?? true;
    // Unset keeps the built-in colours; set, the axis text and grid are the foreground at that brightness.
    const cAxis = L?.axisAlpha === undefined ? cDim : cFg;
    const aAxis = L?.axisAlpha === undefined ? 1 : L.axisAlpha / 100;
    const cGrid = L?.gridAlpha === undefined ? cLine : cFg;
    const aGrid = L?.gridAlpha === undefined ? 1 : L.gridAlpha / 100;

    // Visible samples and their range.
    const T = ts.current;
    const V = vs.current;
    const t0 = now - span * 1000;
    let lo = Infinity;
    let hi = -Infinity;
    for (let i = 0; i < T.length; i++) {
      if (T[i] < t0 || !isFinite(V[i])) continue;
      if (V[i] < lo) lo = V[i];
      if (V[i] > hi) hi = V[i];
    }
    const has = lo <= hi;
    if (stats.current) setText(stats.current, has ? `↓${fmt(lo, f)}  ↑${fmt(hi, f)}` : "");

    // Y scale: fixed ends where set, the rest from the data, snapped to ticks.
    // Axis text follows "All text" too.
    const fs = (L?.axisSize ?? 9) * ((L?.textScale ?? 100) / 100);
    const xAxisH = showAxes ? fs + 5 : 0;
    const plotH = H - xAxisH - 4;
    const nTicks = Math.max(2, Math.min(5, Math.floor(plotH / 22)));
    let yLo = g.min ?? (has ? lo : f.min);
    let yHi = g.max ?? (has ? hi : f.max);
    if (!(yHi > yLo)) {
      const pad = Math.max(Math.abs(yLo) * 0.1, f.decimals < 0 ? 0 : 10 ** -f.decimals, 0.5);
      if (g.min === undefined) yLo -= pad;
      if (g.max === undefined) yHi += pad;
      if (!(yHi > yLo)) yHi = yLo + 1;
    }
    // Auto-scaled, never finer than the value is shown: a hovering copter's
    // climb rate (±0.0003 m/s) filled the graph with noise on a 0.0001 axis.
    [yLo, yHi] = minSpan(yLo, yHi, f.decimals, nTicks, g.min !== undefined, g.max !== undefined);
    const pad = (yHi - yLo) * 0.06;
    if (g.min === undefined) yLo -= pad;
    if (g.max === undefined) yHi += pad;
    const step = niceStep(yHi - yLo, nTicks);
    if (g.min === undefined) yLo = Math.floor(yLo / step) * step;
    if (g.max === undefined) yHi = Math.ceil(yHi / step) * step;
    const dec = stepDecimals(step);

    ctx.font = `${fs}px ${MONO}`;
    const ticks: number[] = [];
    for (let v = Math.ceil(yLo / step - 1e-9) * step; v <= yHi + step * 1e-6; v += step) ticks.push(Math.abs(v) < step * 1e-9 ? 0 : v);
    const labels = ticks.map((v) => v.toFixed(dec));
    const axisW = showAxes ? Math.ceil(Math.max(...labels.map((l) => ctx.measureText(l).width), 8)) + 5 : 2;
    const X0 = axisW;
    const X1 = W - 2;
    const Y0 = 4;
    const Y1 = Y0 + plotH;
    const pw = X1 - X0;
    const yOf = (v: number) => Y1 - ((v - yLo) / (yHi - yLo)) * plotH;
    const xOf = (tm: number) => X1 - ((now - tm) / (span * 1000)) * pw;

    // Grid and Y labels.
    ctx.lineWidth = 1;
    ctx.textAlign = "right";
    ctx.textBaseline = "middle";
    ticks.forEach((v, i) => {
      const y = Math.round(yOf(v)) + 0.5;
      ctx.strokeStyle = cGrid;
      ctx.globalAlpha = (v === 0 && yLo < 0 ? 1 : 0.6) * aGrid;
      ctx.beginPath();
      ctx.moveTo(X0, y);
      ctx.lineTo(X1, y);
      ctx.stroke();
      if (showAxes) {
        ctx.globalAlpha = aAxis;
        ctx.fillStyle = cAxis;
        ctx.fillText(labels[i], X0 - 4, Math.max(Y0 + fs / 2, Math.min(Y1, y)));
      }
      ctx.globalAlpha = 1;
    });

    // X labels: seconds back from now.
    const xs = niceStep(span, 3);
    ctx.textBaseline = "alphabetic";
    for (let s = 0; s <= span + 1e-6; s += xs) {
      const x = X1 - (s / span) * pw;
      ctx.strokeStyle = cGrid;
      ctx.globalAlpha = 0.35 * aGrid;
      ctx.beginPath();
      ctx.moveTo(Math.round(x) + 0.5, Y0);
      ctx.lineTo(Math.round(x) + 0.5, Y1);
      ctx.stroke();
      if (showAxes) {
        ctx.globalAlpha = aAxis;
        ctx.fillStyle = cAxis;
        ctx.textAlign = s === 0 ? "right" : x - 20 < X0 ? "left" : "center";
        ctx.fillText(s === 0 ? nowLabel : `-${+s.toFixed(1)}s`, s === 0 ? X1 : Math.max(X0, x), H - 2);
      }
      ctx.globalAlpha = 1;
    }

    // Limit lines.
    ctx.save();
    ctx.beginPath();
    ctx.rect(X0, Y0 - 1, pw, plotH + 2);
    ctx.clip();
    if (f.bad !== "none") {
      ctx.setLineDash([3, 3]);
      const lim = (x: number | undefined, c: string) => {
        if (x === undefined) return;
        for (const v of f.bad === "both" ? [x, -x] : [x]) {
          if (v < yLo || v > yHi) continue;
          ctx.strokeStyle = c;
          ctx.globalAlpha = 0.7;
          ctx.beginPath();
          ctx.moveTo(X0, Math.round(yOf(v)) + 0.5);
          ctx.lineTo(X1, Math.round(yOf(v)) + 0.5);
          ctx.stroke();
        }
      };
      lim(warn, col("--warn"));
      lim(crit, col("--bad"));
      ctx.setLineDash([]);
      ctx.globalAlpha = 1;
    }

    // The trace (gaps where there was no value), with a soft fill. A compass
    // angle that crosses north leaves at one edge and comes back at the other,
    // instead of a line straight down from 359° to 0°.
    const segs: [number, number][][] = [];
    let cur: [number, number][] = [];
    let prev = NaN;
    let prevT = 0;
    for (let i = 0; i < T.length; i++) {
      if (T[i] < t0 - SAMPLE_S * 2000) continue;
      if (!isFinite(V[i])) {
        if (cur.length) segs.push(cur);
        cur = [];
        prev = NaN;
        continue;
      }
      const cross = f.wrap && isFinite(prev) ? wrapCrossing(prev, V[i]) : null;
      if (cross) {
        const tc = prevT + (T[i] - prevT) * cross.frac;
        cur.push([xOf(tc), yOf(cross.out)]);
        segs.push(cur);
        cur = [[xOf(tc), yOf(cross.in)]];
      }
      cur.push([xOf(T[i]), yOf(V[i])]);
      prev = V[i];
      prevT = T[i];
    }
    if (cur.length) segs.push(cur);
    const grad = ctx.createLinearGradient(0, Y0, 0, Y1);
    grad.addColorStop(0, cPrimary);
    // Fade to the same hue (fading to "transparent" goes grey on light themes).
    grad.addColorStop(1, cPrimary.endsWith(")") && !/[,/]/.test(cPrimary) ? cPrimary.replace(/\)$/, " / 0)") : "transparent");
    for (const s of segs) {
      if (s.length < 2) continue;
      ctx.beginPath();
      s.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
      ctx.lineTo(s[s.length - 1][0], Y1);
      ctx.lineTo(s[0][0], Y1);
      ctx.closePath();
      ctx.globalAlpha = (L?.fill ?? 30) / 100;
      ctx.fillStyle = grad;
      ctx.fill();
      ctx.globalAlpha = 1;
      ctx.beginPath();
      s.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
      ctx.strokeStyle = cPrimary;
      ctx.lineWidth = L?.lineWidth ?? 1.5;
      ctx.lineJoin = "round";
      ctx.stroke();
    }
    ctx.restore();

    // Hover: the nearest sample, with its value and age.
    const hx = hover.current;
    if (hx !== null && hx >= X0 && hx <= X1) {
      const tm = now - ((X1 - hx) / pw) * span * 1000;
      let best = -1;
      for (let i = 0; i < T.length; i++) if (T[i] >= t0 && isFinite(V[i]) && (best < 0 || Math.abs(T[i] - tm) < Math.abs(T[best] - tm))) best = i;
      if (best >= 0 && Math.abs(T[best] - tm) < 1000) {
        const x = xOf(T[best]);
        const y = yOf(V[best]);
        ctx.strokeStyle = cDim;
        ctx.globalAlpha = 0.6;
        ctx.beginPath();
        ctx.moveTo(Math.round(x) + 0.5, Y0);
        ctx.lineTo(Math.round(x) + 0.5, Y1);
        ctx.stroke();
        ctx.globalAlpha = 1;
        ctx.fillStyle = cPrimary;
        ctx.beginPath();
        ctx.arc(x, Math.max(Y0, Math.min(Y1, y)), 2.5, 0, Math.PI * 2);
        ctx.fill();
        const age = (now - T[best]) / 1000;
        const text = `${fmt(V[best], f)} ${f.unit}  ${age < 0.15 ? nowLabel : `-${age.toFixed(1)}s`}`;
        ctx.font = `${fs + 1}px ${MONO}`;
        const tw = ctx.measureText(text).width + 10;
        const bx = x + 8 + tw > X1 ? x - 8 - tw : x + 8;
        const by = Y0 + 1;
        ctx.fillStyle = col("--raised");
        ctx.globalAlpha = 0.95;
        ctx.fillRect(bx, by, tw, fs + 7);
        ctx.globalAlpha = 1;
        ctx.strokeStyle = cLine;
        ctx.strokeRect(bx + 0.5, by + 0.5, tw - 1, fs + 6);
        ctx.fillStyle = cFg;
        ctx.textAlign = "left";
        ctx.textBaseline = "middle";
        ctx.fillText(text, bx + 5, by + (fs + 7) / 2 + 0.5);
      }
    }
  };

  const source = useRef<string | null>(null);
  useLive(f, (v, dt) => {
    acc.current += dt;
    // Samples of another value, in another unit or from another vehicle don't belong on this trace: start over.
    const src = traceSource(f, live.t?.sysid);
    if (source.current !== src) {
      if (source.current !== null) {
        ts.current = [];
        vs.current = [];
        hover.current = null;
      }
      source.current = src;
    }
    if (value.current) {
      setText(value.current, fmt(v, f));
      setStyle(value.current, "color", valueColor(level(v, f.bad, warn, crit)));
    }
    const now = performance.now();
    if (acc.current >= SAMPLE_S) {
      acc.current = 0;
      ts.current.push(now);
      // Raw fields come with their own poll: until it has read this vehicle, they are the last one's.
      const mine = !isMav(f.key) || mavSource.sysid === live.t?.sysid;
      vs.current.push(isFinite(v) && mine ? v : NaN);
      const keep = now - span * 1000 - 1000;
      let cut = 0;
      while (cut < ts.current.length && ts.current[cut] < keep) cut++;
      if (cut) {
        ts.current.splice(0, cut);
        vs.current.splice(0, cut);
      }
      dirty.current = true;
    }
    if (dirty.current) {
      dirty.current = false;
      draw(now);
    }
  });

  const onMove = (e: React.PointerEvent) => {
    hover.current = e.clientX - e.currentTarget.getBoundingClientRect().left;
    dirty.current = true;
  };
  const onLeave = () => {
    hover.current = null;
    dirty.current = true;
  };

  return (
    <div className="h-full flex flex-col px-2.5 pt-1.5 pb-1">
      <div className="flex items-baseline gap-2 text-[10px] uppercase tracking-wider text-dim min-w-0">
        {(g.look?.label ?? true) && (
          <span className="truncate" style={{ color: labelColor(g.look), fontSize: 10 * labelScale(g.look) }} title={fieldLabel(t, f.key)}>
            {shortLabel(t, f.key)}
            {f.unit && <span className="normal-case tracking-normal"> · {f.unit}</span>}
          </span>
        )}
        <span ref={stats} className="ms-auto num normal-case tracking-normal whitespace-nowrap" style={{ display: g.w < 210 ? "none" : undefined, color: labelColor(g.look), fontSize: 9.5 * detailScale(g.look) }} title={t("gadget.minMax")} />
        <span ref={value} className={`num normal-case tracking-normal font-semibold text-fg ${g.w < 210 || !(g.look?.label ?? true) ? "ms-auto" : ""}`} style={{ fontSize: 13 * valueScale(g.look), opacity: valueOpacity(g.look) }} data-gl="v">
          —
        </span>
      </div>
      <canvas ref={canvas} className="flex-1 w-full min-h-0 mt-0.5 cursor-crosshair" onPointerMove={onMove} onPointerLeave={onLeave} />
    </div>
  );
}

// ---------------------------------------------------------------- settings

function GadgetSettings({ g, anchor, onClose, onAppearance }: { g: GadgetCfg; anchor: React.RefObject<HTMLDivElement | null>; onClose: () => void; onAppearance: () => void }) {
  const { t } = useTranslation();
  const panel = useRef<HTMLDivElement>(null);
  // Drawn in a portal above everything, placed under the gadget (or above it,
  // or to its left) so it stays fully on screen and clear of the drawer tabs.
  const pos = useAnchoredPos(anchor, panel, [g.x, g.y, g.w, g.h]);
  // The gadget itself (its settings button toggles this) doesn't count as outside.
  useCloseOutside(panel, onClose, anchor);
  const f = field(g.field);
  const r = range(g, f);
  // The graph scales itself unless min or max is set.
  const graph = g.kind === "spark";
  const num = (k: "min" | "max" | "warn" | "crit") => (
    <label className="flex items-center justify-between gap-2">
      <span className="text-dim">{t(`gadget.${k}`)}</span>
      <input
        className="input h-6 w-20 num text-end text-xs"
        type="number"
        key={`${k}-${g.kind}-${g.field}`}
        defaultValue={graph && (k === "min" || k === "max") ? (g[k] ?? "") : (r[k] ?? "")}
        placeholder={graph ? t("gadget.auto") : undefined}
        onBlur={(e) => {
          const v = typedLimit(e.target);
          if (v !== null) updateGadget(g.id, { [k]: v });
        }}
      />
    </label>
  );
  return createPortal(
    <div
      ref={panel}
      className="fixed z-2200 w-[220px] overflow-y-auto overscroll-contain panel p-2.5 grid gap-1.5 text-xs shadow-[0_12px_32px_rgba(0,0,0,.5)]"
      style={{ left: pos?.x ?? 0, top: pos?.y ?? 0, maxHeight: pos?.maxH ?? "calc(100vh - 16px)", visibility: pos ? "visible" : "hidden" }}
      onPointerDown={(e) => e.stopPropagation()}
    >
      <label className="flex items-center justify-between gap-2">
        <span className="text-dim">{t("gadget.value")}</span>
        <FieldPicker
          className="w-36"
          value={g.field}
          onChange={(k, v) => updateGadget(g.id, { field: k, ...rawRange(g.kind, k, v), warn: undefined, crit: undefined })}
        />
      </label>
      <div className="seg w-full">
        {(["dial", "readout", "bar", "spark"] as GadgetKind[]).map((k) => (
          <button
            key={k}
            className="flex-1"
            data-on={g.kind === k}
            onClick={() => changeKind(g, k)}
          >
            {t(`gadget.kind.${k}`)}
          </button>
        ))}
      </div>
      {num("min")}
      {num("max")}
      {graph && (
        <label className="flex items-center justify-between gap-2">
          <span className="text-dim">{t("gadget.span")}</span>
          <select className="input h-6 w-20 text-xs" value={g.span ?? 30} onChange={(e) => updateGadget(g.id, { span: Number(e.target.value) })}>
            {GRAPH_SPANS.map((s) => (
              <option key={s} value={s}>
                {t("gadget.seconds", { n: s })}
              </option>
            ))}
          </select>
        </label>
      )}
      {f.bad !== "none" && num("warn")}
      {f.bad !== "none" && num("crit")}
      <div className="flex gap-1.5 mt-1">
        <button className="btn h-6 px-2 flex items-center gap-1" onClick={onAppearance}>
          <Palette size={11} />
          {t("gadgetLook.open")}
        </button>
        <button className="btn h-6 flex-1" onClick={onClose}>
          {t("common.close")}
        </button>
      </div>
    </div>,
    document.body,
  );
}

// ---------------------------------------------------------------- add menu

const INST_ICONS = { attitude: CircleDot, compass: Compass, turn: Navigation, clock: Clock } as const;

/** The + Gadget menu's round instruments: the four fixed ones, then the gauge presets this vehicle has data for. */
function InstrumentList({ onDone }: { onDone: () => void }) {
  const { t } = useTranslation();
  // A connected vehicle that doesn't send a preset's value doesn't get it offered; with none, all are.
  const tel = useApp((s) => s.t);
  // What the vehicle sends, from its whole message catalog (the gadgets' raw-value cache only
  // holds fields some gadget already shows). Until it answers, nothing that needs a raw field is offered.
  const [catalog, setCatalog] = useState<Map<string, number> | null>(null);
  useEffect(() => {
    let alive = true;
    mavCatalog()
      .then((msgs) => alive && setCatalog(new Map(msgs.flatMap((m) => m.fields.map(([f, v]) => [`${MAV}${m.name}.${f}`, v] as const)))))
      .catch(() => alive && setCatalog(new Map()));
    return () => {
      alive = false;
    };
  }, [tel?.sysid]);
  const raw = (k: string) => catalog?.get(k) ?? mavValues.get(k) ?? NaN;
  const presets = GAUGE_PRESETS.filter((p) => !tel || !p.needs || p.needs(tel, raw));
  const row = (key: string, icon: typeof Gauge, name: string, hint: string, run: () => void) => (
    <button
      key={key}
      className="w-full flex items-center gap-2 px-3 h-9 text-start hover:bg-raised"
      data-add-inst={key}
      onClick={() => {
        run();
        onDone();
      }}
    >
      {(() => {
        const I = icon;
        return <I size={14} className="text-primary shrink-0" />;
      })()}
      <span className="min-w-0 leading-tight">
        <span className="block">{name}</span>
        <span className="block text-[10.5px] text-dim truncate">{hint}</span>
      </span>
    </button>
  );
  return (
    <>
      <div className="my-1 h-px bg-line" />
      <div className="px-3 pt-1.5 pb-1 text-[10px] font-semibold uppercase tracking-wider text-dim">{t("instruments.title")}</div>
      {(["attitude", "compass", "turn", "clock"] as const).map((k) => row(k, INST_ICONS[k], t(`instruments.kind.${k}`), t(`instruments.hint.${k}`), () => addInstrument(k)))}
      {presets.map((p) => (
        <button
          key={p.id}
          className="w-full flex items-center gap-2 px-3 h-7 text-start hover:bg-raised"
          data-add-inst={p.id}
          onClick={() => {
            addInstrument("gauge", p.id);
            onDone();
          }}
        >
          <Gauge size={13} className="text-muted shrink-0" />
          {t(`instruments.preset.${p.id}`)}
        </button>
      ))}
      {row("gauge", Gauge, t("instruments.customGauge"), t("instruments.hint.gauge"), () => addInstrument("gauge"))}
    </>
  );
}

/** `beside`: another button holds the top-right corner, so this one sits left of it. */
/** `beside`: left of the corner button. `inline`: part of a toolbar, which places it. */
export function AddGadgetButton({ beside = false, inline = false }: { beside?: boolean; inline?: boolean }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [custom, setCustom] = useState({ kind: "dial" as GadgetKind, field: "airspeed", sample: NaN });
  const ref = useRef<HTMLDivElement>(null);
  // The Dive card is offered when the vehicle is a sub.
  const isSubNow = useApp((s) => !!subOf(s.t));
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
      {open && (
        <div className="absolute end-0 top-full mt-1.5 w-[250px] max-h-[calc(100vh-90px)] overflow-y-auto panel py-1 text-[12.5px]">
          <button
            className="w-full flex items-center gap-2 px-3 h-9 text-start hover:bg-raised"
            onClick={() => {
              addGadgetGroup();
              setOpen(false);
            }}
          >
            <Boxes size={14} className="text-primary shrink-0" />
            <span className="min-w-0 leading-tight">
              <span className="block">{t("gadgetGroup.new")}</span>
              <span className="block text-[10.5px] text-dim truncate">{t("gadgetGroup.newHint")}</span>
            </span>
          </button>
          <button
            className="w-full flex items-center gap-2 px-3 h-9 text-start hover:bg-raised"
            onClick={() => {
              addButtonPanel();
              setOpen(false);
            }}
          >
            <LayoutGrid size={14} className="text-primary shrink-0" />
            <span className="min-w-0 leading-tight">
              <span className="block">{t("gadget.btn.panel")}</span>
              <span className="block text-[10.5px] text-dim truncate">{t("gadget.btn.panelHint")}</span>
            </span>
          </button>
          <button
            className="w-full flex items-center gap-2 px-3 h-9 text-start hover:bg-raised"
            onClick={() => {
              addFlightGadget();
              setOpen(false);
            }}
          >
            <Plane size={14} className="text-primary shrink-0" />
            <span className="min-w-0 leading-tight">
              <span className="block">{t("flightStrip.label")}</span>
              <span className="block text-[10.5px] text-dim truncate">{t("flightBar.addHint")}</span>
            </span>
          </button>
          <button
            className="w-full flex items-center gap-2 px-3 h-9 text-start hover:bg-raised"
            onClick={() => {
              addPayloadPanel();
              setOpen(false);
            }}
          >
            <Crosshair size={14} className="text-primary shrink-0" />
            <span className="min-w-0 leading-tight">
              <span className="block">{t("payload.title")}</span>
              <span className="block text-[10.5px] text-dim truncate">{t("payload.addHint")}</span>
            </span>
          </button>
          <button
            className="w-full flex items-center gap-2 px-3 h-9 text-start hover:bg-raised"
            onClick={() => {
              addProximityRadar();
              setOpen(false);
            }}
          >
            <Radar size={14} className="text-primary shrink-0" />
            <span className="min-w-0 leading-tight">
              <span className="block">{t("proximity.title")}</span>
              <span className="block text-[10.5px] text-dim truncate">{t("proximity.addHint")}</span>
            </span>
          </button>
          <button
            className="w-full flex items-center gap-2 px-3 h-9 text-start hover:bg-raised"
            onClick={() => {
              addBatteryPanel();
              setOpen(false);
            }}
          >
            <BatteryFull size={14} className="text-primary shrink-0" />
            <span className="min-w-0 leading-tight">
              <span className="block">{t("battery.title")}</span>
              <span className="block text-[10.5px] text-dim truncate">{t("battery.addHint")}</span>
            </span>
          </button>
          <button
            className="w-full flex items-center gap-2 px-3 h-9 text-start hover:bg-raised"
            onClick={() => {
              addWeatherGadget();
              setOpen(false);
            }}
          >
            <CloudSun size={14} className="text-primary shrink-0" />
            <span className="min-w-0 leading-tight">
              <span className="block">{t("weather.gadgetTitle")}</span>
              <span className="block text-[10.5px] text-dim truncate">{t("weather.addHint")}</span>
            </span>
          </button>
          <PluginGadgetList onDone={() => setOpen(false)} />
          <InstrumentList onDone={() => setOpen(false)} />
          {isSubNow && (
            <button
              className="w-full flex items-center gap-2 px-3 h-9 text-start hover:bg-raised"
              onClick={() => {
                addDiveCard();
                setOpen(false);
              }}
            >
              <Waves size={14} className="text-primary shrink-0" />
              <span className="min-w-0 leading-tight">
                <span className="block">{t("sub.dive")}</span>
                <span className="block text-[10.5px] text-dim truncate">{t("sub.diveHint")}</span>
              </span>
            </button>
          )}
          <PanelTemplateList
            onOpen={(tpl) => {
              addGadget("buttons", "", NaN, panelFrom(tpl));
              setOpen(false);
            }}
          />
          <div className="my-1 h-px bg-line" />
          <div className="px-3 pt-1.5 pb-1 text-[10px] font-semibold uppercase tracking-wider text-dim">{t("gadget.suggested")}</div>
          {PRESETS.map((p) => (
            <button
              key={`${p.kind}-${p.field}`}
              className="w-full flex items-center gap-2 px-3 h-7 text-start hover:bg-raised"
              onClick={() => {
                addGadget(p.kind, p.field);
                setOpen(false);
              }}
            >
              {t(`field.${p.field}`)}
              <span className="ms-auto text-[10.5px] text-dim">{t(`gadget.kind.${p.kind}`)}</span>
            </button>
          ))}
          <div className="my-1 h-px bg-line" />
          <CockpitList onDone={() => setOpen(false)} />
          <div className="my-1 h-px bg-line" />
          <div className="px-3 pt-1 pb-1 text-[10px] font-semibold uppercase tracking-wider text-dim">{t("gadget.custom")}</div>
          <div className="px-3 pb-2 grid gap-1.5">
            <FieldPicker value={custom.field} onChange={(k, v) => setCustom({ ...custom, field: k, sample: v })} />
            <div className="seg w-full">
              {(["dial", "readout", "bar", "spark"] as GadgetKind[]).map((k) => (
                <button key={k} className="flex-1" data-on={custom.kind === k} onClick={() => setCustom({ ...custom, kind: k })}>
                  {t(`gadget.kind.${k}`)}
                </button>
              ))}
            </div>
            <button
              className="btn btn-primary h-6"
              onClick={() => {
                addGadget(custom.kind, custom.field, custom.sample);
                setOpen(false);
              }}
            >
              {t("gadget.addOne")}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

/** Gadgets from installed, running plugins, in the Add gadget list with the plugin mark. */
function PluginGadgetList({ onDone }: { onDone: () => void }) {
  const { t } = useTranslation();
  usePlugins((s) => s.state);
  const list = pluginGadgets();
  if (!list.length) return null;
  return (
    <>
      {list.map(({ plugin, gadget, key }) => (
        <button
          key={key}
          className="w-full flex items-center gap-2 px-3 h-9 text-start hover:bg-raised"
          data-testid={`add-plugin-gadget-${key}`}
          onClick={() => {
            addPluginGadget(key, { w: gadget.width, h: gadget.height }, gadgetName(plugin, gadget));
            onDone();
          }}
        >
          <Plug size={14} className="text-primary shrink-0" />
          <span className="min-w-0 leading-tight">
            <span className="block">{gadgetName(plugin, gadget)}</span>
            <span className="block text-[10.5px] text-dim truncate">{t("plugins.gadget.addHint", { name: pluginName(plugin) })}</span>
          </span>
        </button>
      ))}
    </>
  );
}
