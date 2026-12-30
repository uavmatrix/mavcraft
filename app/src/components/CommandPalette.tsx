// ⌘K: one search for views, settings, vehicle commands, flight modes, live
// values, parameters, Setup pages and mission items. Results come in groups;
// the pane on the right previews the selected one (a live value with its
// last minute, a parameter with its docs and an inline editor, a vehicle
// command with who it goes to and whether it asks first). Empty, it offers
// what fits the vehicle's state now, recent items and recent searches.
// Typed commands ("mode loiter", "alt 30", "wp 3", "set BATT_LOW_VOLT 14.2",
// "pin hdop") show up as the first result.
//
// Live values are painted straight into the DOM four times a second, so
// telemetry never re-renders the palette.
import { isMobile } from "../lib/platform";
import { changeMode, takeoffOrArm, missionOrArm } from "../lib/armFirst";
import { canSwapView } from "../lib/swapView";
import { openAddDrone, shownSysid, stopAll, useFleet, vehicleName } from "../lib/fleet";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import {
  Activity,
  Clock,
  CornerDownLeft,
  ArrowRight,
  FileText,
  Gauge,
  Hash,
  History,
  Layers,
  LayoutGrid,
  Monitor,
  Navigation,
  Pin,
  PinOff,
  Plug,
  Route,
  Search,
  SlidersHorizontal,
  Sparkles,
  Wrench,
  X,
  Zap,
  Hammer,
  Puzzle,
} from "lucide-react";
import i18n from "../i18n";
import { core, type Param } from "../lib/core";
import { useAlerts } from "../lib/alerts";
import { stopSpeaking } from "../lib/speech";
import { run } from "../lib/actions";
import { askFor, guard, guardLinkChange, type Action } from "../lib/safety";
import { startDemoMode, startSim, stopDemoMode, userDisconnected } from "../lib/demo";
import { addVideoTile, availableCameras, openAddCamera, sourceName } from "../lib/video";
import { openCockpitAnywhere } from "../lib/gadgetBoard";
import { PRESETS, addDiveCard, addGadget, addProximityRadar, pinValue, unpinValue } from "./Gadgets";
import { addBookmark, closeReplay, openReplay, useLogs } from "../lib/logs";
import { shouldArmNow } from "../lib/preflight";
import { live, useApp, type DrawerId, type View } from "../lib/store";
import { useTakeoffHeight } from "../lib/takeoffHeight";
import { openSetup, SETUP_PAGES } from "../views/SetupView";
import { setupPageState } from "../lib/setupAvailability";
import { openWizard } from "../views/setup/Wizard";
import { goParams, goView } from "../lib/calCancel";
import { newestFirst, openTools, setAutoLogs, TOOLS_PAGES, tools, useTools } from "../lib/tools";
import { joyEnable, joy, useJoy } from "../lib/joystick";
import { FIELDS, field, fieldLabel, fmtValue, level } from "../lib/fields";
import { STATUS_FIELDS, statusGroupOf } from "../lib/status";
import { pinnedKeys } from "../lib/quickValues";
import { jumpToRow, mapCommand } from "../lib/mapTools";
import { commandDef } from "../lib/missionCommands";
import { isNavWithPosition } from "../lib/mission";
import { loadPx4Meta, unitLabel, usePx4Meta, type ParamMeta } from "../lib/px4";
import { fmtAlt, fmtUnit, fromDisplay, toDisplay, unitOf, useUnits } from "../lib/units";
import { docFor, loadArduPilotDocs, useParamDocs, type Docs } from "../lib/paramDocs";
import { mayWrite } from "../lib/paramRange";
import { parseNumberText } from "../lib/numberText";
import { speedNow } from "../lib/speed";
import { changeSpeed, openSpeed } from "../lib/speedControl";
import { SETTINGS_INDEX, revealSetting } from "../lib/settingsIndex";
import { pluginManifest, pluginName, usePlugins } from "../lib/plugins";
import { pluginCommands, runPluginCommand } from "../lib/pluginCommands";
import { openPluginPage } from "../lib/pluginNav";
import { useAiTab } from "../lib/ai/settings";
import { forgetOpenLinks } from "../lib/savedFleets";
import {
  GROUP_ORDER,
  parseCommand,
  pickItem,
  remember,
  search,
  splitRanges,
  suggest,
  usePaletteRecents,
  RECENT_ITEMS,
  VIEW_WORDS,
  type Command,
  type GroupId,
  type Hit,
  type PaletteItem,
  type PickHow,
  type Ranges,
  type Section,
} from "../lib/palette";
import { modeLabelOf } from "../lib/modeLabel";
import { isolate } from "../lib/bidi";

const LIVE_FIELDS = [...FIELDS, ...STATUS_FIELDS];
const PAINT_MS = 250;
/** Seconds of history drawn in a live value's preview. */
const HISTORY_S = 60;
const JUMP_TAG = 600;

const SCOPES = ["all", "views", "settings", "commands", "params", "live", "setup"] as const;
type Scope = (typeof SCOPES)[number];
const SCOPE_GROUPS: Record<Scope, GroupId[] | null> = {
  all: null,
  views: ["views", "display"],
  settings: ["settings"],
  commands: ["vehicle", "modes", "mission", "fleet", "link", "plugins"],
  params: ["params"],
  live: ["live"],
  setup: ["setup", "tools"],
};

const GROUP_ICON: Record<GroupId, typeof Activity> = {
  suggested: Sparkles,
  recent: Clock,
  vehicle: Zap,
  modes: Navigation,
  live: Activity,
  views: LayoutGrid,
  settings: SlidersHorizontal,
  setup: Wrench,
  params: Hash,
  mission: Route,
  fleet: Layers,
  tools: Hammer,
  plugins: Puzzle,
  display: Monitor,
  link: Plug,
  logs: FileText,
};

/** One row of the list: a hit, or the "N more" line under a cut group. */
type Row = { kind: "hit"; hit: Hit; group: GroupId } | { kind: "more"; group: GroupId; count: number };

export function CommandPalette() {
  const open = useApp((s) => s.paletteOpen);
  return open ? <Palette /> : null;
}

function Palette() {
  const { t } = useTranslation();
  const s = useApp();
  const modes = useApp((s) => s.modes);
  const [q, setQ] = useState("");
  const [scope, setScope] = useState<Scope>("all");
  const [sel, setSel] = useState(0);
  const [expanded, setExpanded] = useState<Set<GroupId>>(new Set());
  const recents = usePaletteRecents();
  const input = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const close = useCallback(() => s.set({ paletteOpen: false }), [s]);

  const haveParams = Object.keys(s.params).length > 0;
  useEffect(() => {
    if (s.t?.firmware === "px4") void loadPx4Meta();
    if (s.t?.firmware === "ardupilot" && s.t.sysid && haveParams) void loadArduPilotDocs(`${s.t.sysid}:ardupilot`);
  }, [s.t?.firmware, s.t?.sysid, haveParams]);
  const px4Meta = usePx4Meta((m) => m.params);
  const apDocs = useParamDocs((d) => d.params);
  const meta = s.t?.firmware === "px4" ? px4Meta : s.t?.firmware === "ardupilot" ? apDocs : null;

  // ---------------------------------------------------------------- items
  // Plugin commands and pages follow installs, updates and on/off while the palette is open.
  const plugins = usePlugins((p) => p.state);
  // Labels name heights in the altitude unit: rebuild when it changes.
  const altUnit = useUnits((u) => u.alt);
  const takeoffAlt = useTakeoffHeight();
  const items = useMemo(() => buildItems(t, s.demo, modes, s.params, s.settings, s.mission, meta, takeoffAlt), [t, s.demo, modes, s.params, s.settings, s.mission, meta, takeoffAlt, plugins, altUnit]); // eslint-disable-line react-hooks/exhaustive-deps
  const byId = useMemo(() => new Map(items.map((i) => [i.id, i])), [items]);

  const cmd = useMemo(
    () =>
      parseCommand(
        q,
        modes.map((m) => m.name),
        (n) => !!s.params[n],
      ),
    [q, modes, s.params],
  );
  const cmdItem = useMemo(() => (cmd ? commandItem(t, cmd, s.params, byId) : null), [cmd, t, s.params, byId]);

  // ---------------------------------------------------------------- sections
  const sections = useMemo<Section[]>(() => {
    const allowed = SCOPE_GROUPS[scope];
    const inScope = (i: PaletteItem) => !allowed || allowed.includes(i.group);
    if (!q.trim()) {
      const out: Section[] = [];
      const pick = (ids: string[], group: GroupId) => {
        const hits = ids
          .map((id) => byId.get(id))
          .filter((i): i is PaletteItem => !!i && inScope(i))
          .map((item) => ({ item, ranges: [] as Ranges, score: 0 }));
        if (hits.length) out.push({ group, hits, total: hits.length });
      };
      const sug = suggest(vehicleNow());
      pick(sug, "suggested");
      pick(
        recents.items.filter((id) => !sug.includes(id) && byId.has(id)).slice(0, RECENT_ITEMS),
        "recent",
      );
      if (allowed) {
        // A scope with nothing typed lists the whole scope.
        for (const g of GROUP_ORDER) {
          if (!allowed.includes(g)) continue;
          const hits = items.filter((i) => i.group === g).map((item) => ({ item, ranges: [] as Ranges, score: 0 }));
          const limit = expanded.has(g) ? Infinity : 8;
          if (hits.length) out.push({ group: g, hits: hits.slice(0, limit), total: hits.length });
        }
      }
      return out;
    }
    const found = search(items.filter(inScope), q, expanded);
    if (cmdItem && inScope(cmdItem)) found.unshift({ group: "vehicle", hits: [{ item: cmdItem, ranges: [], score: 99 }], total: 1 });
    return found;
  }, [q, scope, items, byId, recents.items, expanded, cmdItem]);

  const rows = useMemo<Row[]>(() => {
    const out: Row[] = [];
    for (const sec of sections) {
      for (const hit of sec.hits) out.push({ kind: "hit", hit, group: sec.group });
      if (sec.total > sec.hits.length) out.push({ kind: "more", group: sec.group, count: sec.total - sec.hits.length });
    }
    return out;
  }, [sections]);
  const cur = rows[Math.min(sel, rows.length - 1)];
  const curItem = cur?.kind === "hit" ? cur.hit.item : undefined;

  useEffect(() => setSel(0), [q, scope]);
  useEffect(() => {
    setTimeout(() => input.current?.focus(), 0);
  }, []);
  useEffect(() => {
    listRef.current?.querySelector(`[data-row="${sel}"]`)?.scrollIntoView({ block: "nearest" });
  }, [sel]);

  // ---------------------------------------------------------------- live values
  // Value cells by field key, painted outside React.
  const cells = useRef(new Map<string, Set<Cell>>());
  const cellRef = useCallback(
    (key: string) => (el: Cell | null) => {
      if (!el) return;
      let set = cells.current.get(key);
      if (!set) cells.current.set(key, (set = new Set()));
      set.add(el);
      paintCell(key, el);
    },
    [],
  );
  useEffect(() => {
    const tick = setInterval(() => {
      for (const [key, set] of cells.current) {
        for (const el of set) {
          if (!el.isConnected) set.delete(el);
          else paintCell(key, el);
        }
      }
    }, PAINT_MS);
    return () => clearInterval(tick);
  }, []);

  // ---------------------------------------------------------------- running
  const choose = (item: PaletteItem | undefined, how: PickHow = "run") => {
    if (!item) return;
    remember(item.id, q);
    close();
    pickItem(item, how, pinValue);
  };
  const activate = (row: Row | undefined) => {
    if (!row) return;
    if (row.kind === "more") return setExpanded((e) => new Set(e).add(row.group));
    choose(row.hit.item);
  };

  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") {
      // Handled here: the dialog's own Escape (below) and the open drawer's
      // must not see it too, or the first Escape closes everything.
      e.preventDefault();
      e.stopPropagation();
      if (q) setQ("");
      else close();
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      setSel((x) => Math.min(x + 1, rows.length - 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setSel((x) => Math.max(x - 1, 0));
    } else if (e.key === "PageDown" || e.key === "PageUp") {
      e.preventDefault();
      // Jump to the first row of the next or previous group.
      const dir = e.key === "PageDown" ? 1 : -1;
      const g = cur?.group;
      let i = sel;
      while (i + dir >= 0 && i + dir < rows.length && rows[i + dir].group === g) i += dir;
      i = Math.max(0, Math.min(rows.length - 1, i + dir));
      if (dir < 0) while (i > 0 && rows[i - 1].group === rows[i].group) i--;
      setSel(i);
    } else if (e.key === "Tab") {
      e.preventDefault();
      const i = SCOPES.indexOf(scope);
      setScope(SCOPES[(i + (e.shiftKey ? SCOPES.length - 1 : 1)) % SCOPES.length]);
      setExpanded(new Set());
    } else if (e.key === "Enter") {
      e.preventDefault();
      if ((e.metaKey || e.ctrlKey) && curItem?.live) choose(curItem, "pin");
      else activate(cur);
    } else if (e.key === "ArrowRight" && curItem && (e.target as HTMLInputElement).selectionStart === q.length) {
      // Into the preview's buttons.
      const b = document.querySelector<HTMLElement>("[data-preview] button, [data-preview] input");
      if (b) (e.preventDefault(), b.focus());
    }
  };

  let rowIndex = -1;
  return (
    <div className="fixed inset-0 z-2000 bg-black/45 flex justify-center pt-[11vh]" onMouseDown={close}>
      <div
        role="dialog"
        aria-label={t("palette.title")}
        className="w-[min(900px,94vw)] h-[min(600px,78vh)] flex flex-col bg-panel/95 backdrop-blur-md border border-line rounded-2xl shadow-[0_30px_80px_rgba(0,0,0,.55)] overflow-hidden"
        onMouseDown={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          // Stop it here so the drawer under the palette stays open.
          if (e.key === "Escape") (e.preventDefault(), e.stopPropagation(), close());
          // Left from a preview button goes back to the search; in a text box
          // (the parameter value) it moves the cursor as usual.
          if (e.key === "ArrowLeft" && e.target !== input.current && !(e.target instanceof HTMLInputElement)) input.current?.focus();
        }}
      >
        {/* Search */}
        <div className="flex items-center gap-2.5 h-[52px] px-4 border-b border-line shrink-0">
          <Search size={17} className="text-dim shrink-0" />
          <input
            ref={input}
            className="flex-1 bg-transparent outline-hidden text-[15px] placeholder:text-dim"
            placeholder={t("palette.placeholder")}
            value={q}
            spellCheck={false}
            onChange={(e) => {
              setQ(e.target.value);
              setExpanded(new Set());
            }}
            onKeyDown={onKey}
          />
          {q && (
            <button className="text-dim hover:text-fg" aria-label={t("palette.clear")} onClick={() => (setQ(""), input.current?.focus())}>
              <X size={15} />
            </button>
          )}
          <span className="kbd">{navigator.platform.startsWith("Mac") ? "⌘K" : "Ctrl K"}</span>
        </div>

        {/* Scopes */}
        <div className="flex items-center gap-0.5 px-3 h-10 border-b border-line shrink-0" role="tablist">
          {SCOPES.map((sc) => (
            <button
              key={sc}
              role="tab"
              aria-selected={sc === scope}
              onClick={() => (setScope(sc), setExpanded(new Set()), input.current?.focus())}
              className={`px-2.5 h-7 rounded-md text-[12px] transition-colors ${sc === scope ? "bg-raised text-fg shadow-[inset_0_-2px_0_var(--primary)]" : "text-dim hover:text-muted"}`}
            >
              {t(`palette.scope.${sc}`)}
            </button>
          ))}
          <span className="ms-auto text-[11px] text-dim flex items-center gap-1.5">
            <span className="kbd">Tab</span>
            {t("palette.foot.scope")}
          </span>
        </div>

        <div className="flex flex-1 min-h-0">
          {/* Results */}
          <div ref={listRef} className="w-[52%] min-w-0 border-e border-line overflow-y-auto py-1.5">
            {!q.trim() && recents.queries.length > 0 && (
              <div className="px-4 pt-1.5 pb-2 flex flex-wrap items-center gap-1.5">
                <History size={13} className="text-dim me-0.5" aria-label={t("palette.recentSearches")} />
                {recents.queries.map((rq) => (
                  <button key={rq} className="h-6 px-2.5 rounded-full border border-line bg-raised text-[11.5px] text-muted hover:text-fg" onClick={() => (setQ(rq), input.current?.focus())}>
                    {rq}
                  </button>
                ))}
                <button className="text-[11px] text-dim hover:text-muted ms-1" onClick={() => recents.set({ queries: [], items: [] })}>
                  {t("palette.clearRecent")}
                </button>
              </div>
            )}
            {rows.length === 0 && <div className="px-4 py-6 text-center text-dim">{q.trim() ? t("palette.nothing") : t("palette.typeToSearch")}</div>}
            {sections.map((sec) => {
              const Icon = GROUP_ICON[sec.group];
              return (
                <div key={sec.group} role="group" aria-label={t(`palette.group.${sec.group}`)}>
                  <div className="flex items-center gap-1.5 px-4 pt-2.5 pb-1 text-[10.5px] font-semibold uppercase tracking-[.06em] text-dim">
                    <Icon size={13} />
                    {t(`palette.group.${sec.group}`)}
                    {sec.group !== "suggested" && sec.group !== "recent" && <span className="ms-auto font-normal normal-case tracking-normal num">{sec.total}</span>}
                    {sec.group === "suggested" && <span className="ms-auto font-normal normal-case tracking-normal">{stateLabel(t)}</span>}
                  </div>
                  {sec.hits.map((hit) => {
                    rowIndex++;
                    const idx = rowIndex;
                    return resultRow(hit, idx === sel, idx, () => setSel(idx), () => activate(rows[idx]), t, cellRef);
                  })}
                  {sec.total > sec.hits.length &&
                    (() => {
                      rowIndex++;
                      const idx = rowIndex;
                      return (
                        <div
                          key="more"
                          data-row={idx}
                          onMouseMove={() => idx !== sel && setSel(idx)}
                          onClick={() => activate(rows[idx])}
                          className={`relative flex items-center h-7 ps-10 pe-4 text-[11.5px] text-dim cursor-default ${idx === sel ? "bg-primary/8" : ""}`}
                        >
                          {t("palette.more", { count: sec.total - sec.hits.length })}
                        </div>
                      );
                    })()}
                </div>
              );
            })}
          </div>

          {/* Preview */}
          <div className="flex-1 min-w-0 overflow-y-auto" data-preview>
            {curItem ? preview(curItem, t, s.params, meta, cellRef, (how) => choose(curItem, how), close) : cur?.kind === "more" ? null : emptyPreview(t)}
          </div>
        </div>

        {/* Keys */}
        <div className="flex items-center gap-4 h-[34px] px-4 border-t border-line text-[11px] text-dim bg-black/10 shrink-0">
          <span className="flex items-center gap-1">
            <span className="kbd">↑</span>
            <span className="kbd">↓</span>
            {t("palette.foot.move")}
          </span>
          <span className="flex items-center gap-1">
            <span className="kbd">↵</span>
            {t("palette.foot.open")}
          </span>
          <span className="flex items-center gap-1">
            <span className="kbd">→</span>
            {t("palette.foot.actions")}
          </span>
          {curItem?.live && (
            <span className="flex items-center gap-1">
              <span className="kbd">{navigator.platform.startsWith("Mac") ? "⌘↵" : "Ctrl ↵"}</span>
              {t("palette.foot.pin")}
            </span>
          )}
          <span className="ms-auto flex items-center gap-1">
            <span className="kbd">Esc</span>
            {t("palette.foot.close")}
          </span>
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- rendering helpers (plain functions, not components)

function highlight(text: string, ranges: Ranges): ReactNode {
  if (!ranges.length) return text;
  return splitRanges(text, ranges).map((p, i) =>
    p.hit ? (
      <b key={i} className="text-primary font-semibold">
        {p.s}
      </b>
    ) : (
      <span key={i}>{p.s}</span>
    ),
  );
}

type Cell = HTMLElement | SVGElement;
type CellRef = (key: string) => (el: Cell | null) => void;

function resultRow(hit: Hit, on: boolean, idx: number, hover: () => void, click: () => void, t: TFunction, cellRef: CellRef) {
  const i = hit.item;
  const Icon = GROUP_ICON[i.group];
  return (
    <div
      key={i.id}
      data-row={idx}
      role="option"
      aria-selected={on}
      onMouseMove={() => !on && hover()}
      onClick={click}
      className={`relative flex items-center gap-2.5 h-8 px-4 text-[12.5px] cursor-default ${on ? "bg-primary/8" : ""}`}
    >
      {on && <span className="absolute start-0 top-1.5 bottom-1.5 w-[2px] rounded-full bg-primary" />}
      <Icon size={14} className={`shrink-0 ${on ? "text-primary" : "text-dim"}`} />
      <span className="flex-1 min-w-0 truncate">
        <span className={i.param ? "num text-[12px]" : ""}>{highlight(i.label, hit.ranges)}</span>
        {i.crumb && <span className="text-dim text-[11.5px] ms-1.5">{i.crumb}</span>}
      </span>
      {i.vehicle && <span className="text-[9.5px] font-bold tracking-wide uppercase px-1.5 rounded-sm text-warn bg-warn/12 border border-warn/35">{t("palette.vehicleTag")}</span>}
      {i.live && <span ref={cellRef(i.live)} data-cell="row" className="num text-[12px] text-fg whitespace-nowrap" />}
      {i.param && <span className="num text-[12px] text-fg whitespace-nowrap">{i.hint}</span>}
      {i.key && <span className="kbd">{i.key}</span>}
    </div>
  );
}

/** Write a live value into a cell: "15.62 V" in the list, the bare number in the preview. */
function paintCell(key: string, el: Cell) {
  const f = field(key);
  const tel = live.t;
  const v = tel ? f.get(tel) : NaN;
  const shown = fmtValue(v, f.decimals);
  const mode = el.dataset.cell;
  if (mode === "big") {
    if (el.textContent !== shown) el.textContent = shown;
  } else if (mode === "spark") {
    const hist = sparkHistory(key, v);
    el.setAttribute("d", hist.path);
    const box = el.parentElement?.parentElement;
    const mm = box?.querySelector("[data-minmax]");
    if (mm) mm.textContent = hist.minmax;
    const w = box?.querySelector("[data-window]");
    if (w && hist.window) w.textContent = hist.window;
    const rate = el.parentElement?.parentElement?.parentElement?.querySelector("[data-rate]");
    if (rate) rate.textContent = hist.rate;
  } else {
    const unit = f.dim ? unitOf(f.dim) : f.unit;
    const txt = Number.isFinite(v) ? `${shown}${unit ? ` ${unit}` : ""}` : "—";
    if (el.textContent !== txt) el.textContent = txt;
  }
  const lv = Number.isFinite(v) ? level(v, f.bad, f.warn, f.crit) : "ok";
  if (el.dataset.level !== lv) {
    el.dataset.level = lv;
    el.style.color = lv === "crit" ? "var(--bad)" : lv === "warn" ? "var(--warn)" : "";
  }
}

// The selected live value's last minute, sampled as it is painted.
const history = { key: "", samples: [] as { at: number; v: number }[] };
function sparkHistory(key: string, v: number) {
  const now = performance.now();
  if (history.key !== key) Object.assign(history, { key, samples: [] });
  const h = history.samples;
  if (Number.isFinite(v) && (!h.length || now - h[h.length - 1].at >= PAINT_MS - 20)) h.push({ at: now, v });
  while (h.length && now - h[0].at > HISTORY_S * 1000) h.shift();
  if (h.length < 2) return { path: "", window: "", minmax: "", rate: "" };
  let mn = Infinity;
  let mx = -Infinity;
  for (const s of h) (mn = Math.min(mn, s.v)), (mx = Math.max(mx, s.v));
  const W = 300;
  const H = 64;
  // The window grows from 10 s to a minute as samples come in, so the line fills the box from the start.
  const win = Math.min(HISTORY_S * 1000, Math.max(10_000, now - h[0].at));
  const y = (v: number) => (mx > mn ? H - 4 - ((v - mn) / (mx - mn)) * (H - 8) + 2 : H / 2);
  const path = h.map((s, i) => `${i ? "L" : "M"}${(W - ((now - s.at) / win) * W).toFixed(1)},${y(s.v).toFixed(1)}`).join("");
  const f = field(key);
  const per = (h[h.length - 1].v - h[0].v) / ((h[h.length - 1].at - h[0].at) / 60000);
  const d = Math.max(f.decimals, 1);
  return {
    path,
    window: isolate(`−${Math.round(win / 1000)} s`),
    minmax: i18n.t("palette.preview.minmax", { min: fmtValue(mn, f.decimals), max: fmtValue(mx, f.decimals) }),
    rate: h[h.length - 1].at - h[0].at > 3000 && Math.abs(per) > 10 ** -d ? i18n.t("palette.preview.perMin", { v: `${per > 0 ? "+" : "−"}${fmtValue(Math.abs(per), d)}` }) : "",
  };
}

function emptyPreview(t: TFunction) {
  return (
    <div className="h-full grid place-items-center text-center px-8">
      <div className="text-dim text-[12px] leading-relaxed max-w-[300px]">
        <div className="text-muted font-medium mb-1.5">{t("palette.tips.title")}</div>
        {["mode loiter", "alt 30", "speed 8", "wp 3", "set BATT_LOW_VOLT 14.2", "pin hdop"].map((x) => (
          <div key={x} className="num text-[11.5px] text-muted">
            {x}
          </div>
        ))}
      </div>
    </div>
  );
}

function badge(text: ReactNode, tone: "live" | "veh" | "plain") {
  const cls =
    tone === "live" ? "text-ok bg-ok/12" : tone === "veh" ? "text-warn bg-warn/12 border border-warn/35" : "text-muted bg-raised";
  return <span className={`inline-flex items-center gap-1 text-[9.5px] font-bold tracking-wide uppercase px-1.5 py-px rounded-sm ${cls}`}>{text}</span>;
}

function preview(i: PaletteItem, t: TFunction, params: Record<string, Param>, meta: Record<string, ParamMeta> | null, cellRef: CellRef, choose: (how: PickHow) => void, close: () => void) {
  const head = (tag: ReactNode, where: string) => (
    <div className="flex items-center gap-2 text-[11.5px] text-dim">
      {tag}
      <span className="truncate">{where}</span>
    </div>
  );
  const pad = "p-5 flex flex-col gap-3.5 min-h-full";

  if (i.live) {
    const key = i.live;
    const f = field(key);
    const unit = f.dim ? unitOf(f.dim) : f.unit;
    const pinned = pinnedKeys(useApp.getState().settings.gadgets).includes(key);
    return (
      <div className={pad} key={key}>
        {head(
          badge(
            <>
              <span className="w-1.5 h-1.5 rounded-full bg-ok" />
              {t("palette.preview.live")}
            </>,
            "live",
          ),
          [t("palette.group.live"), i.crumb, vehicleLabel()].filter(Boolean).join(" · "),
        )}
        <div className="text-[15px] font-semibold">{i.label}</div>
        <div className="flex items-baseline gap-1.5">
          <span ref={cellRef(key)} data-cell="big" className="num text-[44px] leading-none font-semibold tracking-tight" />
          <span className="text-dim text-[16px]">{unit}</span>
          <span data-rate className="ms-auto num text-[11.5px] text-muted" />
        </div>
        <div className="bg-raised rounded-lg p-2.5">
          <svg viewBox="0 0 300 64" className="w-full h-16" preserveAspectRatio="none">
            <path ref={cellRef(key)} data-cell="spark" fill="none" stroke="var(--primary)" strokeWidth={1.5} strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
          </svg>
          <div className="flex justify-between text-[10.5px] text-dim num mt-1">
            <span data-window />
            <span data-minmax />
            <span>{t("palette.preview.now")}</span>
          </div>
        </div>
        {f.key && <div className="text-[11px] text-dim num">{key}</div>}
        <div className="flex gap-2 mt-auto flex-wrap">
          {pinned ? (
            <button className="btn" onClick={() => (unpinValue(key), close())}>
              <PinOff size={13} />
              {t("palette.preview.unpin")}
            </button>
          ) : (
            <button className="btn btn-primary" onClick={() => choose("pin")}>
              <Pin size={13} />
              {t("palette.preview.pin")}
            </button>
          )}
          <button className="btn" onClick={() => (addGadget("dial", key), useApp.getState().set({ paletteOpen: false }))}>
            <Gauge size={13} />
            {t("palette.preview.addGadget")}
          </button>
          <button className="btn" onClick={() => choose("open")}>
            <ArrowRight size={13} />
            {t("palette.preview.openStatus")}
          </button>
        </div>
      </div>
    );
  }

  if (i.param) return paramPreview(i.param, i.value, t, params, meta, choose, pad, head);

  if (i.vehicle) {
    const ask = i.action ? askFor(i.action, !!live.t?.armed) : null;
    return (
      <div className={pad}>
        {head(badge(t("palette.preview.vehicleCommand"), "veh"), vehicleLabel())}
        <div className="text-[15px] font-semibold">{i.label}</div>
        {i.detail && <div className="text-muted leading-relaxed">{i.detail}</div>}
        <div className="text-[11.5px] text-dim leading-relaxed">{ask ? t(ask.danger ? "palette.preview.asksDanger" : "palette.preview.asks") : t(i.preview ? "palette.preview.previewFirst" : "palette.preview.sendsNow")}</div>
        <div className="flex gap-2 mt-auto">
          <button className="btn border-warn/45 text-warn bg-warn/10" onClick={() => choose("run")}>
            <Zap size={13} />
            {t("palette.preview.send")}
            <CornerDownLeft size={12} className="opacity-70" />
          </button>
        </div>
      </div>
    );
  }

  const Icon = GROUP_ICON[i.group];
  return (
    <div className={pad}>
      {head(badge(t(`palette.group.${i.group}`), "plain"), i.crumb ?? "")}
      <div className="flex items-center gap-3">
        <span className="w-10 h-10 rounded-xl bg-raised grid place-items-center text-primary">
          <Icon size={20} />
        </span>
        <div className="text-[15px] font-semibold">{i.label}</div>
      </div>
      {i.detail && <div className="text-muted leading-relaxed">{i.detail}</div>}
      {i.key && (
        <div className="text-[11.5px] text-dim flex items-center gap-1.5">
          {t("palette.preview.shortcut")} <span className="kbd">{i.key}</span>
        </div>
      )}
      <div className="flex gap-2 mt-auto">
        <button className="btn btn-primary" onClick={() => choose("run")}>
          {t("palette.preview.open")}
          <CornerDownLeft size={12} className="opacity-80" />
        </button>
      </div>
    </div>
  );
}

/** The parameter docs of the shown vehicle: the ones there, or the ones on their way (asked for as the palette opens). */
function docsReady(firmware: string | null | undefined): Promise<Docs | null> {
  const now = () => (firmware === "px4" ? usePx4Meta.getState().params : firmware === "ardupilot" ? useParamDocs.getState().params : null);
  const coming = () => (firmware === "px4" ? !usePx4Meta.getState().params : firmware === "ardupilot" && useParamDocs.getState().loading);
  if (!coming()) return Promise.resolve(now());
  return new Promise((resolve) => {
    const end = () => {
      stop.forEach((f) => f());
      clearTimeout(limit);
      resolve(now());
    };
    const look = () => !coming() && end();
    const stop = [usePx4Meta.subscribe(look), useParamDocs.subscribe(look)];
    const limit = setTimeout(end, 5000);
  });
}

/** Write a parameter with the same checks as the Params page. */
async function writeParam(name: string, value: number) {
  const { t, params } = useApp.getState();
  const target = shownSysid();
  const doc = docFor(await docsReady(t?.firmware), name);
  if (!(await mayWrite(name, value, t?.firmware, doc, params[name]?.ptype))) return;
  const ok = await run(core.setParam(name, value, target), "palette.preview.paramSet", { name, value });
  if (ok !== undefined && doc?.r) useApp.getState().toast("warn", i18n.t("paramDocs.rebootAfter"));
}

function paramPreview(
  name: string,
  /** What a typed "set NAME value" would write. */
  typed: number | undefined,
  t: TFunction,
  params: Record<string, Param>,
  meta: Record<string, ParamMeta> | null,
  choose: (how: PickHow) => void,
  pad: string,
  head: (tag: ReactNode, where: string) => ReactNode,
) {
  const p = params[name];
  const m = docFor(meta, name);
  const unit = unitLabel(m?.u);
  const value = p ? +p.value.toPrecision(7) : NaN;
  const def = useApp.getState().paramDefaults[name] as number | undefined;
  const write = (v: number) => {
    if (Number.isFinite(v)) void writeParam(name, v);
  };
  return (
    <div className={pad} key={name}>
      {head(badge(t("palette.preview.parameter"), "plain"), [m?.g, vehicleLabel()].filter(Boolean).join(" · "))}
      <div className="num text-[16px] font-semibold">{name}</div>
      {def !== undefined && (
        <div className="text-[11.5px] text-dim num">
          {t("palette.preview.default", { value: +def.toPrecision(7) })}
          {Math.abs(def - value) > 1e-6 * Math.max(1, Math.abs(def)) && <span className="ms-2 text-primary">●</span>}
        </div>
      )}
      {m?.s && <div className="text-muted leading-relaxed">{m.s}</div>}
      {m?.l && <div className="text-dim text-[11.5px] leading-relaxed line-clamp-4">{m.l}</div>}
      {m?.v ? (
        <div className="flex flex-col gap-0.5">
          {Object.entries(m.v).map(([v, label]) => {
            const on = Number(v) === value;
            return (
              <button
                key={v}
                onClick={() => write(Number(v))}
                className={`flex items-center gap-2.5 h-[26px] px-2.5 rounded-md text-start ${on ? "bg-primary-soft text-fg shadow-[inset_2px_0_0_var(--primary)]" : "text-muted hover:bg-raised"}`}
              >
                <span className="num w-5 text-dim">{v}</span>
                <span className="flex-1 truncate">{label}</span>
                {on && <span className="text-[10.5px] text-dim">{t("palette.preview.current")}</span>}
              </button>
            );
          })}
        </div>
      ) : (
        <form
          className="flex items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            const el = e.currentTarget.elements.namedItem("v") as HTMLInputElement;
            // An empty box is not 0, and neither is one that holds no number.
            const v = parseNumberText(el.value, unit === "mAh");
            if (v !== null) write(v);
          }}
        >
          <input key={`${name}:${typed ?? value}`} name="v" defaultValue={Number.isFinite(typed ?? value) ? String(typed ?? value) : ""} className="input h-8 w-36 num text-[14px] text-end" aria-label={name} />
          {unit && <span className="text-dim">{unit}</span>}
          <button className="btn" type="submit">
            {t("palette.preview.set")}
          </button>
          {m && (m.min !== undefined || m.max !== undefined) && (
            <span className="text-[11px] text-dim num ms-auto">
              {m.min ?? "…"} – {m.max ?? "…"}
            </span>
          )}
        </form>
      )}
      <div className="flex gap-2 mt-auto">
        <button className="btn" onClick={() => choose("open")}>
          <ArrowRight size={13} />
          {t("palette.preview.openParams")}
        </button>
      </div>
    </div>
  );
}

function vehicleLabel(): string {
  const id = live.t?.sysid;
  return id ? vehicleName(id) : "";
}

function stateLabel(t: TFunction): string {
  const v = vehicleNow();
  if (!v.connected) return t("palette.state.offline");
  return `${t(v.armed ? "palette.state.armed" : "palette.state.disarmed")} · ${modeLabelOf(v.mode)}`;
}

/** What the vehicle is doing now, for suggestions. */
function vehicleNow() {
  const s = useApp.getState();
  const tel = s.vehicleSeen ? live.t : null;
  const act = useFleet.getState().vehicles.find((v) => v.active);
  const flying = act ? act.airborne : !!tel?.armed && (tel?.alt_rel ?? 0) > 1;
  const warnings: string[] = [];
  if (tel) {
    for (const key of ["battery_remaining", "battery_voltage", "gps_sats", "gps_hdop", "vibe_x", "vibe_y", "vibe_z", "ekf_pos", "ekf_compass", "link_loss"]) {
      const f = field(key);
      const v = f.get(tel);
      if (Number.isFinite(v) && level(v, f.bad, f.warn, f.crit) !== "ok") warnings.push(key);
    }
  }
  return {
    connected: s.connected && !!tel,
    armed: !!tel?.armed,
    flying,
    mode: tel?.mode ?? "",
    auto: tel?.mode === "AUTO" || tel?.mode === "MISSION",
    warnings,
  };
}

// ---------------------------------------------------------------- items

function buildItems(
  t: TFunction,
  demo: boolean,
  modes: { name: string }[],
  params: Record<string, Param>,
  settings: ReturnType<typeof useApp.getState>["settings"],
  mission: ReturnType<typeof useApp.getState>["mission"],
  meta: Record<string, ParamMeta> | null,
  takeoffAlt: number,
): PaletteItem[] {
  const s = useApp.getState();
  const out: PaletteItem[] = [];
  const go = (view: View) => () => void goView(view);
  const drawer = (d: DrawerId) => () => s.showDrawer(d);
  (["fly", "plan", "setup", "params", "tools", "plugins"] as View[]).forEach((v) => out.push({ id: `view.${v}`, group: "views", label: t(`nav.${v}`), keywords: `go view page ${VIEW_WORDS[v] ?? ""}`, run: go(v) }));

  // Plugins: the commands they add (a link or their own code), and each installed plugin's page.
  for (const pc of pluginCommands("palette"))
    out.push({ id: `plugin.cmd.${pc.key}`, group: "plugins", label: pc.name, crumb: pc.plugin, keywords: `plugin ${pc.c.keywords ?? ""}`, run: () => void runPluginCommand(pc.m, pc.c) });
  for (const p of usePlugins.getState().state?.installed ?? [])
    if (p.manifest) out.push({ id: `plugin.page.${p.id}`, group: "plugins", label: pluginName(p.manifest), crumb: t("nav.plugins"), keywords: "plugin page settings", run: () => void openPluginPage(p.id) });

  // Settings: each drawer, and each setting in it (opens the drawer at that row).
  (["vehicle", "outputs", "preflight", "safety", "alerts", "video", "link", "sim", "map", "status", "share", "assistant", "logs", "app", "help"] as DrawerId[]).filter((d) => d !== "sim" || !isMobile).forEach((d) =>
    out.push({ id: `drawer.${d}`, group: "settings", label: t(`drawer.${d}`), crumb: t("palette.drawer"), keywords: t(`palette.kw.${d}`, { defaultValue: "" }), run: drawer(d) }),
  );
  for (const e of SETTINGS_INDEX) {
    const label = t(e.key);
    // A built-in plugin's settings live on its page in the Plugins view.
    const at = e.plugin ? `${t("nav.plugins")} › ${pluginName(pluginManifest(e.plugin)) || e.plugin}` : t(`drawer.${e.drawer}`);
    out.push({
      id: `set.${e.key}`,
      group: "settings",
      label,
      crumb: at,
      keywords: e.kw,
      detail: t("palette.preview.opensAt", { drawer: at }),
      // A setting row ranks just under its drawer and the live values.
      weight: -1,
      run: () => {
        if (e.plugin) return void openPluginPage(e.plugin, label);
        if (e.drawer === "assistant") useAiTab.setState({ tab: "settings" });
        s.showDrawer(e.drawer);
        revealSetting(label, e.fold);
      },
    });
  }
  out.push({ id: "shortcuts", group: "settings", label: t("app.showShortcuts"), crumb: t("drawer.help"), keywords: "keys keyboard shortcuts hotkeys bindings ?", key: "?", run: () => s.set({ shortcutsOpen: true }) });
  out.push({ id: "fs", group: "settings", label: t("palette.failsafe"), crumb: t("drawer.safety"), keywords: "fs failsafe battery batt radio rc gcs rtl fence", run: drawer("safety") });

  // Vehicle commands: every one goes through guard() and its confirm, as from the buttons.
  const veh = (id: string, label: string, action: Action | undefined, run: () => void, keywords = ""): PaletteItem => ({ id, group: "vehicle", label, vehicle: true, action, keywords, run });
  out.push(
    veh("arm", t("actions.arm"), { kind: "arm" }, () => (shouldArmNow() ? void guard({ kind: "arm" }, () => run(core.arm(true), "actions.armed")) : s.set({ drawer: "vehicle" }))),
    veh("disarm", t("actions.disarm"), { kind: "disarm" }, () => void guard({ kind: "disarm" }, () => run(core.arm(false), "actions.disarmed"))),
    veh("takeoff", t("actions.takeoff", { alt: fmtAlt(takeoffAlt) }), { kind: "takeoff", alt: takeoffAlt }, () => void takeoffOrArm()),
    // A submarine has no Return: it comes up to the surface.
    veh("rtl", t(s.profile?.commands?.rtl === "SURFACE" ? "sub.mode.SURFACE" : "actions.rtl"), { kind: "rtl" }, () => void guard({ kind: "rtl" }, () => run(core.rtl())), "rtl return home"),
    veh("land", t("actions.land"), { kind: "land" }, () => void guard({ kind: "land" }, () => run(core.land())), "land down"),
    veh("hold", t("palette.hold"), { kind: "hold" }, () => mapCommand("hold", {}), "hold brake pause loiter stop"),
    veh("speed", t("speed.change"), undefined, () => openSpeed(), "speed change airspeed groundspeed cruise faster slower velocity"),
    veh("mission", t("actions.startMission"), { kind: "mission" }, () => void missionOrArm(), "auto mission start"),
    veh("tools.safetyOff", t("tools.vehicle.safetyOff"), { kind: "safetyOff" }, () => void guard({ kind: "safetyOff" }, () => run(tools.setSafety(false), "tools.vehicle.safetyIsOff")), "safety switch"),
    veh("tools.safetyOn", t("tools.vehicle.safetyOn"), undefined, () => void run(tools.setSafety(true), "tools.vehicle.safetyIsOn"), "safety switch"),
  );
  for (const m of modes) {
    const name = modeLabelOf(m.name);
    out.push({
      id: `mode.${m.name}`,
      group: "modes",
      label: t("palette.modeTo", { mode: name }),
      keywords: `change mode ${m.name}`,
      vehicle: true,
      action: { kind: "mode", mode: m.name },
      run: () => void changeMode(m.name),
    });
  }

  // Live values: every telemetry value the Status drawer lists.
  for (const f of LIVE_FIELDS) {
    const g = statusGroupOf(f.key);
    const n = /^(?:rc_in|servo)(\d+)$/.exec(f.key)?.[1];
    out.push({
      id: `live.${f.key}`,
      group: "live",
      label: fieldLabel(t, f.key),
      crumb: g ? t(`status.g.${g}`) : undefined,
      keywords: `${f.key} ${n ? (f.key.startsWith("servo") ? `ch${n}out out${n} servo${n}` : `ch${n}in ch${n} rc${n}`) : ""}`,
      live: f.key,
      // Values the vehicle doesn't send (a second battery) sink below the ones it does.
      weight: live.t && Number.isFinite(f.get(live.t)) ? 0 : -4,
      run: () => s.showDrawer("status"),
    });
  }

  // Setup and tools pages.
  out.push({ id: "setup.wizard", group: "setup", label: t("wizard.title"), crumb: t("setup.title"), keywords: t("wizard.keywords"), run: () => openWizard() });
  // Every page is listed; one the vehicle can't use says why in its crumb and sinks a little.
  const setupCtx = { fw: s.t?.firmware, cls: s.t?.class, params: s.params, wifiBridge: !!s.t?.wifi_bridge };
  for (const p of SETUP_PAGES) {
    const st = setupPageState(p, setupCtx);
    const hint = st.kind === "unavailable" ? t(`pageInfo.hint.${st.why}`) : st.kind === "off" ? t("pageInfo.hint.off") : null;
    out.push({ id: `setup.${p}`, group: "setup", label: t(`setup.pages.${p}`), crumb: hint ? `${t("setup.title")} · ${hint}` : t("setup.title"), keywords: t(`setup.kw.${p}`), weight: st.kind === "unavailable" ? -2 : undefined, run: () => openSetup(p) });
  }
  for (const p of TOOLS_PAGES) out.push({ id: `tools.${p}`, group: "tools", label: t(`tools.pages.${p}`), crumb: t("tools.title"), keywords: t(`tools.kw.${p}`), run: () => void openTools(p) });
  const auto = useTools.getState().autoLogs;
  out.push(
    { id: "tools.newestLog", group: "tools", label: t("tools.palette.newestLog"), keywords: "log dataflash bin ulog download", run: () => void downloadNewestLog() },
    { id: "tools.autoLogs", group: "tools", label: t(auto ? "tools.palette.autoOff" : "tools.palette.autoOn"), keywords: "log auto download landing", run: () => void setAutoLogs(!auto) },
    { id: "tools.bootloader", group: "tools", label: t("tools.vehicle.bootloader"), keywords: "bootloader dfu flash firmware", run: () => void openTools("firmware") },
    { id: "tools.reboot", group: "tools", label: t("tools.vehicle.reboot"), keywords: "restart autopilot", run: () => void openTools("vehicle") },
  );
  const joyOn = !!useJoy.getState().status?.enabled;
  out.push({
    id: "joystick.toggle",
    group: "tools",
    label: t(joyOn ? "palette.joyOff" : "palette.joyOn"),
    keywords: "joystick gamepad controller sticks",
    // Starting the joystick goes through the page when the vehicle is armed (it asks to confirm there).
    run: () => {
      if (joyOn) void run(joy.disable());
      else
        void joyEnable().then((ok) => {
          if (!ok && useJoy.getState().confirmArmed) openSetup("joystick");
        });
    },
  });

  // Display.
  out.push(
    { id: "hud", group: "display", label: t("app.keys.hud"), key: "H", run: toggleHud },
    { id: "swap", group: "display", label: t("app.keys.swap"), key: "V", run: swapView },
    { id: "theme", group: "display", label: t("palette.theme"), keywords: "dark light mode", run: () => s.setSettings({ theme: settings.theme === "dark" ? "light" : "dark", pluginTheme: null }) },
    {
      id: "mute",
      group: "display",
      label: t(useAlerts.getState().speech ? "alerts.mute" : "alerts.unmute"),
      keywords: "mute unmute speech voice audio sound quiet",
      run: () => {
        const a = useAlerts.getState();
        if (a.speech) stopSpeaking();
        a.set({ speech: !a.speech });
      },
    },
    { id: "joystick.onScreen", group: "display", label: t(settings.virtualSticks ? "palette.vjoyHide" : "palette.vjoyShow"), keywords: "virtual on-screen joystick sticks touch thumbstick", run: () => s.setSettings({ virtualSticks: !settings.virtualSticks }) },
    { id: "telemetry.strip", group: "display", label: t(settings.teleStrip ? "palette.teleHide" : "palette.teleShow"), keywords: "telemetry strip readout alt gs vs hdg home wp thr current values", run: () => s.setSettings({ teleStrip: !settings.teleStrip }) },
    { id: "camera.add", group: "display", label: `${t("video.addCamera")}…`, keywords: "camera video stream second another tile", run: () => openAddCamera() },
    ...availableCameras().map((c) => ({ id: `camera.${c.url}`, group: "display" as const, label: `${t("video.addCamera")}: ${sourceName(c.url).text}`, keywords: "camera video stream", run: () => addVideoTile(c.url) })),
    ...PRESETS.map((g) => ({
      id: `gadget.${g.kind}.${g.field}`,
      group: "display" as const,
      label: t("gadget.paletteAdd", { what: t(`field.${g.field}`), kind: t(`gadget.kind.${g.kind}`) }),
      keywords: "gadget gauge dial widget overlay",
      run: () => addGadget(g.kind, g.field),
    })),
    { id: "proximity-radar", group: "display" as const, label: t("proximity.paletteAdd"), keywords: "proximity radar obstacle avoidance distance sensor lidar collision", run: () => addProximityRadar() },
    { id: "dive-card", group: "display" as const, label: t("sub.paletteAdd"), keywords: "ardusub sub rov dive depth lights tilt gain underwater", run: () => addDiveCard() },
    ...settings.cockpits.map((c) => ({ id: `cockpit.${c.id}`, group: "display" as const, label: t("gadget.openCockpitNamed", { name: c.name }), keywords: "cockpit gadget board window template", run: () => void openCockpitAnywhere(c.id) })),
  );

  // Link and fleet.
  out.push(
    demo
      ? { id: "demo-stop", group: "link", label: t("demo.stop"), keywords: "demo sim simulator end quit", run: () => void stopDemoMode() }
      : { id: "demo-mode", group: "link", label: t("demo.start"), keywords: "demo sim simulator tour showcase swarm adsb", run: () => void guardLinkChange(() => startDemoMode()) },
    { id: "demo", group: "link", label: t("link.startDemo"), keywords: "sim simulator", run: () => void guardLinkChange(() => startSim(core.startDemo, "link.demoStarted")) },
    { id: "demo-px4", group: "link", label: t("link.startDemoPx4"), keywords: "sim simulator px4", run: () => void guardLinkChange(() => startSim(core.startDemoPx4, "link.demoStarted")) },
    { id: "demo-balloon", group: "link", label: t("link.simBalloon"), keywords: "sim simulator balloon high altitude hab weather", run: () => void guardLinkChange(() => startSim(() => core.startDemoFlight("balloon", 30), "link.demoStarted")) },
    { id: "demo-rocket", group: "link", label: t("link.simRocket"), keywords: "sim simulator rocket apogee", run: () => void guardLinkChange(() => startSim(() => core.startDemoFlight("rocket", 1), "link.demoStarted")) },
    { id: "demo-fleet", group: "link", label: t("fleet.demo"), keywords: "sim simulator swarm fleet multi", run: () => void guardLinkChange(() => startSim(() => core.startDemoFleet(5), "fleet.demoStarted")) },
    { id: "disconnect", group: "link", label: t("link.disconnect"), run: () => void guard({ kind: "disconnect" }, () => { if (useLogs.getState().replay) return closeReplay(); forgetOpenLinks(); userDisconnected(); return run(core.disconnect()); }) },
    { id: "add-drone", group: "fleet", label: t("uavlink.addTitle"), keywords: "add drone vehicle swarm fleet multi connect id uavcast link second another pair", run: () => openAddDrone() },
    { id: "stop-all", group: "fleet", label: t("fleet.stopAll"), keywords: "swarm fleet hold brake stop", vehicle: true, run: () => void stopAll() },
  );
  for (const v of useFleet.getState().vehicles) {
    out.push({ id: `fleet.${v.sysid}`, group: "fleet", label: vehicleName(v.sysid), crumb: t("palette.makeActive"), keywords: `vehicle sys ${v.sysid}`, run: () => void core.setActive(v.sysid) });
  }

  // Logs.
  out.push(
    { id: "replay", group: "logs", label: t("logs.openFile"), keywords: "replay tlog log playback", run: () => void openReplay() },
    { id: "bookmark", group: "logs", label: t("logs.addBookmark"), key: "B", keywords: "bookmark mark", run: () => void addBookmark() },
  );

  // Mission items to jump to (a vehicle command, previewed per vehicle first).
  mission.forEach((it, i) => {
    if (i === 0 || !(isNavWithPosition(it) || it.command === JUMP_TAG)) return;
    const def = commandDef(it.command);
    const name = def ? t(`plan.cmdName.${def.name}`, { defaultValue: def.name }) : `CMD ${it.command}`;
    out.push({ id: `wp.${i}`, group: "mission", label: t("palette.jumpTo", { n: i, what: name }), crumb: isolate(fmtAlt(it.z)), keywords: `wp waypoint ${i} jump goto`, vehicle: true, preview: true, run: () => jumpToRow(i) });
  });

  // Parameters last: there are hundreds.
  for (const p of Object.values(params)) {
    const m = docFor(meta, p.name);
    out.push({
      id: `param.${p.name}`,
      group: "params",
      label: p.name,
      param: p.name,
      crumb: m?.s,
      keywords: m?.s,
      hint: `${+p.value.toPrecision(7)}${m?.u ? ` ${unitLabel(m.u)}` : ""}`,
      run: () => openParam(p.name),
    });
  }
  return out;
}

/** The Params page, filtered on one parameter. */
const openParam = (name: string) => void goParams(name);

/** The item a typed command stands for. */
export function commandItem(t: TFunction, c: Command, params: Record<string, Param>, byId: Map<string, PaletteItem>): PaletteItem | null {
  const base = { id: `cmd.${c.kind}`, group: "vehicle" as const, vehicle: true };
  switch (c.kind) {
    case "mode":
      return byId.get(`mode.${c.mode}`) ?? null;
    case "takeoff": {
      const alt = fromDisplay("alt", c.alt);
      return { ...base, label: t("palette.cmd.takeoff", { alt: c.alt, unit: unitOf("alt") }), action: { kind: "takeoff", alt }, run: () => void takeoffOrArm(alt) };
    }
    case "alt": {
      const alt = fromDisplay("alt", c.alt);
      const tel = live.t;
      // In the same unit as the label ("to 100 ft · now at 98 ft").
      const from = tel ? Math.round(toDisplay("alt", tel.alt_rel)) : null;
      return {
        ...base,
        label: t("palette.cmd.alt", { alt: c.alt, unit: unitOf("alt") }),
        detail: from !== null ? t("palette.cmd.altFrom", { from, unit: unitOf("alt") }) : undefined,
        preview: true,
        run: () => {
          const p = live.t;
          if (!p?.has_position) return useApp.getState().toast("info", t("palette.cmd.noPosition"));
          mapCommand("flyTo", { point: { lat: p.lat, lon: p.lon }, flyAlt: alt }, true);
        },
      };
    }
    case "speed": {
      const speed = fromDisplay("speed", c.speed);
      const type = useApp.getState().profile?.commands.speed;
      const now = speedNow(type, live.t);
      return {
        ...base,
        label: t("palette.cmd.speed", { speed: c.speed, unit: unitOf("speed") }),
        detail: now !== null ? t(type === "air" ? "palette.cmd.speedFromAir" : "palette.cmd.speedFrom", { from: fmtUnit("speed", now) }) : undefined,
        action: { kind: "speed", to: speed, now },
        run: () => void changeSpeed(speed),
      };
    }
    case "wp":
      return byId.get(`wp.${c.seq}`) ?? { ...base, label: t("palette.cmd.wp", { n: c.seq }), preview: true, run: () => mapCommand("missionCurrent", { seq: c.seq }) };
    case "param": {
      const p = params[c.name];
      return {
        ...base,
        id: `cmd.param.${c.name}`,
        group: "params",
        vehicle: false,
        label: t("palette.cmd.param", { name: c.name, value: c.value }),
        detail: p ? t("palette.cmd.paramFrom", { value: +p.value.toPrecision(7) }) : undefined,
        param: c.name,
        hint: String(c.value),
        value: c.value,
        run: () => void writeParam(c.name, c.value),
        open: () => openParam(c.name),
      };
    }
    case "pin": {
      const hit = search([...byId.values()].filter((i) => i.live), c.query)[0]?.hits[0]?.item;
      return hit ? { ...hit, id: `cmd.pin`, label: t("palette.cmd.pin", { what: hit.label }), run: () => pinValue(hit.live!), open: hit.run } : null;
    }
  }
}

/** Download the newest onboard log into the logs folder. */
async function downloadNewestLog() {
  if (!(await openTools("logs"))) return;
  const list = await run(tools.logList());
  if (!list?.length) return;
  const newest = newestFirst(list)[0];
  await run(tools.logDownload([newest.id]), "tools.logs.savedOne", { id: newest.id });
}

export function toggleHud() {
  const s = useApp.getState();
  const order = ["full", "minimal", "off"] as const;
  const next = order[(order.indexOf(s.settings.hudOverVideo) + 1) % order.length];
  s.setSettings({ hudOverVideo: next });
}

export function swapView() {
  const s = useApp.getState();
  if (!canSwapView(s)) return s.toast("info", i18n.t("video.noSource"));
  s.setSettings({ mainView: s.settings.mainView === "map" ? "video" : "map" });
}
