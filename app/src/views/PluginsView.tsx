// Plugins: the in-app store. One list on the start side with a search box on
// top and two groups, Installed and Available (each plugin's source badge
// says official, reviewed or community); the picked plugin's details,
// permissions and buttons fill the rest of the page, with what it adds to the
// app (each with a link) and, for built-in plugins, their settings.
// Installing goes through the install dialog (components/PluginInstall.tsx);
// switching plugins on and off is also in App › Plugins.
import { useEffect, useMemo, useRef, useState } from "react";
import i18n from "../i18n";
import { useTranslation } from "react-i18next";
import { BookOpen, Bot, ChevronDown, ChevronRight, CloudSun, Code2, Cpu, FolderOpen, Lightbulb, Layers, Map as MapIcon, Palette, Plug, RefreshCw, Route, Search, Ship, Video, Wrench, X, type LucideIcon } from "lucide-react";
import { useFleet } from "../lib/fleet";
import { openExternal } from "../lib/help";
import { PLUGIN_DEV_DOCS, PLUGIN_IDEA_URL } from "../lib/docs";
import { ResizeGrip } from "../components/ResizeGrip";
import {
  anyArmed,
  flies,
  fullAccess,
  isHelper,
  keptVersion,
  kindKey,
  isVoicePack,
  listings,
  pluginSearchText,
  pluginDescription,
  pluginName,
  refreshIndex,
  refreshPlugins,
  remove,
  rollback,
  setEnabled,
  SIM_ONLY,
  sideload,
  sortedPerms,
  usePlugins,
  type Category,
  type Listing,
} from "../lib/plugins";
import { askInstall, FliesBadge, FullAccessBadge, PermLine, SourceBadge } from "../components/PluginInstall";
import { PluginAdds, PluginSettings } from "../components/PluginAdds";
import { PluginDriver } from "../components/PluginDriver";
import { PluginFlightAccess } from "../components/PluginFlightAccess";
import { PluginNative } from "../components/PluginNative";
import { shortcutKey } from "../lib/windowKeys";
import { locale } from "../lib/locale";

export const CATEGORY_ICON: Record<Category, LucideIcon> = {
  maps: MapIcon,
  planning: Route,
  hardware: Cpu,
  marine: Ship,
  weather: CloudSun,
  video: Video,
  tools: Wrench,
  themes: Palette,
  ai: Bot,
  other: Layers,
};

export function PluginIcon({ l, size = 30 }: { l: Listing; size?: number }) {
  const Icon = CATEGORY_ICON[l.manifest.category] ?? Plug;
  return (
    <span className="rounded-lg bg-raised border border-line/70 grid place-items-center shrink-0" style={{ width: size, height: size }}>
      <Icon size={Math.round(size * 0.5)} className={flies(l.manifest) || fullAccess(l.manifest) ? "text-bad" : "text-primary"} strokeWidth={1.7} />
    </span>
  );
}

// The list's width: dragged by its edge, kept between starts.
const LIST_KEY = "mavcraft.pluginsListWidth";
const LIST_DEFAULT = 340;
const LIST_MIN = 260;
const LIST_MAX = 560;
export function clampList(w: number): number {
  // Never wider than half the window, so the details keep room.
  const max = typeof window !== "undefined" && window.innerWidth ? Math.max(LIST_MIN, Math.min(LIST_MAX, Math.round(window.innerWidth / 2))) : LIST_MAX;
  return Math.round(Math.min(max, Math.max(LIST_MIN, Number.isFinite(w) ? w : LIST_DEFAULT)));
}
function loadListWidth(): number {
  try {
    const v = Number(localStorage.getItem(LIST_KEY));
    return v ? clampList(v) : LIST_DEFAULT;
  } catch {
    return LIST_DEFAULT;
  }
}

type GroupId = "installed" | "available" | "voices";
const GROUP_LABEL: Record<GroupId, string> = { installed: "plugins.groupInstalled", available: "plugins.groupAvailable", voices: "plugins.groupVoices" };
/** Rows drawn per step of the infinite scroll. */
const PAGE = 40;

/** Installed first those with an update, then by name. */
function byName(a: Listing, b: Listing): number {
  return Number(!!b.update) - Number(!!a.update) || pluginName(a.manifest).localeCompare(pluginName(b.manifest));
}

function Row({ l, on, pick }: { l: Listing; on: boolean; pick: () => void }) {
  const { t } = useTranslation();
  const busy = usePlugins((s) => s.busy[l.manifest.id]);
  const m = l.manifest;
  const inst = l.installed;
  return (
    // A div, not a button: an available plugin's row holds its own Install button.
    <div
      role="button"
      tabIndex={0}
      aria-current={on || undefined}
      onClick={pick}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget || (e.key !== "Enter" && e.key !== " ")) return;
        e.preventDefault();
        pick();
      }}
      className={`scroll-mt-7 flex items-start gap-2.5 px-3 py-2 border-s-2 cursor-pointer outline-none focus-visible:bg-raised/70 ${on ? "bg-raised border-primary" : "border-transparent hover:bg-raised/50"}`}
      data-plugin-card={m.id}
      data-installed={inst ? (inst.runs ? "on" : "off") : undefined}
    >
      <PluginIcon l={l} size={34} />
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1.5 min-w-0">
          <span className="text-[12.5px] font-semibold truncate">{pluginName(m)}</span>
          <span className="shrink-0">
            <SourceBadge l={l} />
          </span>
          <span className="flex-1" />
          {l.blocked ? (
            <span className="shrink-0 text-[10.5px] text-bad font-semibold">{t("plugins.blocked")}</span>
          ) : l.update ? (
            <span className="shrink-0 text-[10.5px] text-primary font-semibold" title={t("plugins.updateTo", { v: l.update.version })}>
              {t("plugins.update")}
            </span>
          ) : inst ? (
            <span className={`shrink-0 inline-flex items-center gap-1 text-[10.5px] font-semibold ${inst.runs ? "text-ok" : "text-dim"}`} data-testid="plugin-onoff">
              <span className={`w-1.5 h-1.5 rounded-full ${inst.runs ? "bg-ok" : "bg-dim"}`} />
              {inst.runs ? t("plugins.on") : t("plugins.offShort")}
            </span>
          ) : (
            <button
              className="shrink-0 btn btn-primary h-5 px-2 text-[10.5px] disabled:opacity-40"
              disabled={!!busy}
              onClick={(e) => {
                e.stopPropagation();
                pick();
                askInstall(l);
              }}
              data-testid="plugin-card-install"
            >
              {busy ? t("plugins.installing") : t("plugins.install.button")}
            </button>
          )}
        </div>
        <div className="text-[11px] text-muted truncate">{pluginDescription(m)}</div>
        <div className="flex items-center gap-1.5 text-[10px] text-dim min-w-0 mt-0.5">
          <span className="truncate">
            {m.author} · {t(`plugins.cat.${m.category}`)}
          </span>
          {fullAccess(m) ? <FullAccessBadge small /> : flies(m) ? <FliesBadge small /> : null}
        </div>
      </div>
    </div>
  );
}

function Detail({ l }: { l: Listing }) {
  const { t } = useTranslation();
  const busy = usePlugins((s) => s.busy[l.manifest.id]);
  const armed = useFleet((s) => s.vehicles.some((v) => v.armed));
  const m = l.manifest;
  const inst = l.installed;
  const kept = keptVersion(l);
  // Its manifest can't be read: what this version may do isn't known. The registry
  // can name it, but may hold another version.
  const unread = !!inst && !inst.manifest;
  const kindNote = t(`plugins.kind.${kindKey(m)}`);
  return (
    <div className="flex flex-col gap-2.5 p-3 min-w-0" data-testid="plugin-detail">
      <div className="flex items-center gap-2.5">
        <PluginIcon l={l} size={40} />
        <div className="min-w-0 flex-1">
          <div className="text-[15px] font-semibold leading-tight">{pluginName(m)}</div>
          <div className="text-[11px] text-muted flex items-center gap-1.5 flex-wrap">
            <span>{m.author}</span>
            <SourceBadge l={l} />
          </div>
        </div>
      </div>
      {fullAccess(m) && (
        <div className="flex flex-col items-start gap-1" data-testid="full-access-note">
          <FullAccessBadge />
          <span className="text-[11px] text-muted leading-snug">{t("plugins.fullAccessNote")}</span>
        </div>
      )}
      {flies(m) && (
        <div className="flex flex-col items-start gap-1">
          <FliesBadge />
          <span className="text-[11px] text-muted leading-snug">
            {t("plugins.fliesNote")}
            {SIM_ONLY && <span className="block mt-0.5 text-warn font-semibold" data-testid="sim-only-note">{t("plugins.simOnlyText")}</span>}
          </span>
        </div>
      )}
      <div className="flex flex-wrap gap-1.5">
        {!inst && (
          <button className="btn btn-primary h-7 px-3 text-xs disabled:opacity-40" disabled={!!busy || l.blocked} onClick={() => askInstall(l)} data-testid="plugin-install">
            {busy ? t("plugins.installing") : t("plugins.install.button")}
          </button>
        )}
        {inst && l.update && (
          <button className="btn btn-primary h-7 px-3 text-xs disabled:opacity-40" disabled={!!busy || armed} title={armed ? t("plugins.updateArmed") : undefined} onClick={() => askInstall(l)} data-testid="plugin-update">
            {t("plugins.updateTo", { v: l.update.version })}
          </button>
        )}
        {inst && (
          <button className="btn h-7 px-3 text-xs" disabled={!!busy || l.blocked} onClick={() => void setEnabled(inst.id, !inst.enabled)} data-testid="plugin-toggle">
            {inst.enabled ? t("plugins.turnOff") : t("plugins.turnOn")}
          </button>
        )}
        {inst && kept && (
          <button className="btn h-7 px-3 text-xs" disabled={!!busy || armed} title={armed ? t("plugins.updateArmed") : undefined} onClick={() => void rollback(inst.id)}>
            {t(kept.newer ? "plugins.updateTo" : "plugins.rollback", { v: kept.v })}
          </button>
        )}
        {inst && (
          <button className="btn btn-danger h-7 px-3 text-xs" disabled={!!busy} onClick={() => void remove(inst.id)} data-testid="plugin-remove">
            {t("plugins.remove")}
          </button>
        )}
        {m.source && (
          <button className="btn h-7 px-2.5 text-xs inline-flex items-center gap-1" onClick={() => void openExternal(m.source!)}>
            <Code2 size={12} /> {t("plugins.source")}
          </button>
        )}
      </div>
      {l.blocked && <div className="text-[11.5px] text-bad">{t("plugins.blockedText")}</div>}
      {inst?.problem && <div className="text-[11.5px] text-bad break-words">{inst.problem}</div>}
      {l.unverified && <div className="text-[11.5px] text-warn leading-snug">{t(isHelper(m) ? "plugins.unverifiedNativeText" : "plugins.unverifiedText")}</div>}
      <p className="text-[12px] text-muted leading-relaxed">{pluginDescription(m)}</p>
      <PluginAdds m={m} runs={!!inst?.runs} />
      <PluginSettings m={m} installed={!!inst} />
      {m.kind === "driver" && <PluginDriver m={m} installed={!!inst} />}
      {isHelper(m) && <PluginNative m={m} installed={!!inst} />}
      {inst?.manifest && (inst.manifest.kind === "ui" || isHelper(inst.manifest)) && flies(inst.manifest) && <PluginFlightAccess inst={inst} />}
      {!unread && (
        <>
          <div className="text-[10px] font-semibold uppercase tracking-wider text-dim">{t("plugins.permissions")}</div>
          <div className="flex flex-col gap-1.5">
            {sortedPerms(m).map((p) => (
              <PermLine key={p} p={p} m={m} />
            ))}
            {m.permissions.length === 0 && <div className="text-[11.5px] text-muted">{t("plugins.install.nothing")}</div>}
          </div>
        </>
      )}
      <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-[11px] text-muted mt-1">
        <dt className="text-dim">{t("plugins.info.version")}</dt>
        <dd className="num">
          {inst ? inst.version : m.version}
          {m.mavcraft ? ` · ${t("plugins.info.needs", { req: m.mavcraft })}` : ""}
        </dd>
        {!unread && (
          <>
            <dt className="text-dim">{t("plugins.info.kind")}</dt>
            <dd>{kindNote}</dd>
            <dt className="text-dim">{t("plugins.info.licence")}</dt>
            <dd>{m.license}</dd>
            <dt className="text-dim">{t("plugins.info.worksWith")}</dt>
            <dd>{[...m.vehicles.map((v) => t(`plugins.veh.${v}`)), ...m.firmware.map((f) => t(`plugins.fw.${f}`))].join(", ") || t("plugins.info.any")}</dd>
          </>
        )}
        <dt className="text-dim">{t("plugins.info.id")}</dt>
        <dd className="font-mono text-[10.5px] break-all">{m.id}</dd>
      </dl>
    </div>
  );
}

export function PluginsView() {
  const { t } = useTranslation();
  const state = usePlugins((s) => s.state);
  const index = usePlugins((s) => s.index);
  const loading = usePlugins((s) => s.loadingIndex);
  const pick = usePlugins((s) => s.pick);
  const pickSeq = usePlugins((s) => s.pickSeq);
  const [q, setQ] = useState("");
  const [closed, setClosed] = useState<Partial<Record<GroupId, boolean>>>({});
  // A search starts with every group open, so no hit is out of sight; what was folded is folded again after it.
  const [closedInSearch, setClosedInSearch] = useState<Partial<Record<GroupId, boolean>>>({});
  // A plugin asked for from elsewhere (Ctrl+K, a gadget): its row still has to be brought into view.
  const [reveal, setReveal] = useState<string | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const [sel, setSel] = useState<string | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const [listW, setListW] = useState(loadListWidth);
  const listDrag = useRef<{ x: number; w: number } | null>(null);
  const [listDragging, setListDragging] = useState(false);
  const saveList = (w: number) => {
    const v = clampList(w);
    setListW(v);
    try {
      localStorage.setItem(LIST_KEY, String(v));
    } catch {
      /* private mode: the width just isn't kept */
    }
  };

  // Opening the page asks the registry for its newest list.
  useEffect(() => {
    void refreshPlugins();
    void refreshIndex(true);
  }, []);
  useEffect(() => {
    if (!pick) return;
    setSel(pick);
    setReveal(pick);
    // Taken: coming back to the page later must not go to it again.
    usePlugins.setState({ pick: null });
    setQ("");
  }, [pick, pickSeq]);
  // Ctrl/Cmd+F goes to the search box.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && shortcutKey(e) === "f") {
        e.preventDefault();
        searchRef.current?.focus();
        searchRef.current?.select();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const all = useMemo(() => listings(state, index), [state, index]);
  const ql = q.trim().toLowerCase();
  const lang = i18n.language;
  const shown = all.filter((l) => !ql || pluginSearchText(l, t, lang).includes(ql));
  const installed = shown.filter((l) => l.installed).sort(byName);
  // UAVmatrix's own plugins first, then the community's; voice packs (one per language) in their own group.
  const rest = shown.filter((l) => !l.installed).sort((a, b) => Number(b.section === "official") - Number(a.section === "official") || byName(a, b));
  const available = rest.filter((l) => !isVoicePack(l.manifest));
  const voices = rest.filter((l) => isVoicePack(l.manifest));
  const updates = all.filter((l) => l.update).length;
  const selected = all.find((l) => l.manifest.id === sel) ?? installed[0] ?? available[0] ?? voices[0] ?? null;

  // One flat list of group heads and rows, drawn a page at a time as it scrolls (infinite scroll).
  type Item = { head: GroupId; n: number } | { row: Listing };
  const items: Item[] = [];
  const folded = ql ? closedInSearch : closed;
  const fold = ql ? setClosedInSearch : setClosed;
  useEffect(() => setClosedInSearch({}), [ql]);
  const addGroup = (id: GroupId, list: Listing[]) => {
    if (!list.length) return;
    items.push({ head: id, n: list.length });
    if (!folded[id]) for (const l of list) items.push({ row: l });
  };
  addGroup("installed", installed);
  addGroup("available", available);
  addGroup("voices", voices);
  // How far the list is drawn belongs to its search: a new search starts from the top in the same render.
  const [drawn, setDrawn] = useState({ ql, n: PAGE });
  const limit = drawn.ql === ql ? drawn.n : PAGE;
  const more = items.length > limit;
  useEffect(() => {
    if (!reveal) return;
    const group: GroupId | null = installed.some((l) => l.manifest.id === reveal) ? "installed" : available.some((l) => l.manifest.id === reveal) ? "available" : voices.some((l) => l.manifest.id === reveal) ? "voices" : null;
    if (!group) return; // the list is still loading
    if (folded[group]) return fold({ ...folded, [group]: false });
    const at = items.findIndex((it) => "row" in it && it.row.manifest.id === reveal);
    if (at >= limit) return setDrawn({ ql, n: at + PAGE });
    listRef.current?.querySelector(`[data-plugin-card="${CSS.escape(reveal)}"]`)?.scrollIntoView({ block: "nearest" });
    setReveal(null);
  });
  const sentinel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = sentinel.current;
    if (!el || !more) return;
    const io = new IntersectionObserver((es) => {
      if (es.some((e) => e.isIntersecting)) setDrawn({ ql, n: limit + PAGE });
    }, { rootMargin: "200px" });
    io.observe(el);
    return () => io.disconnect();
  }, [more, limit, ql]);

  const head = (id: GroupId, n: number) => (
    <button
      key={`head-${id}`}
      className="sticky top-0 z-[1] bg-bg w-full flex items-center gap-1 px-2 h-7 text-[10.5px] font-semibold text-dim uppercase tracking-wider hover:text-fg"
      onClick={() => fold({ ...folded, [id]: !folded[id] })}
      aria-expanded={!folded[id]}
      data-plugins-group={id}
    >
      {folded[id] ? <ChevronRight size={12} /> : <ChevronDown size={12} />}
      {t(GROUP_LABEL[id])}
      <span className="num">· {n}</span>
      {id === "installed" && updates > 0 && (
        <span className="ms-auto rounded-full bg-primary text-black px-1.5 h-4 inline-flex items-center normal-case tracking-normal text-[9.5px]">{t("plugins.updatesCount", { count: updates })}</span>
      )}
    </button>
  );

  return (
    <div className="absolute inset-0 flex bg-bg" data-testid="plugins-view">
      <nav className="relative border-e border-line shrink-0 flex flex-col min-h-0" style={{ width: listW }} data-testid="plugins-list">
        <div className="p-2.5 border-b border-line flex flex-col gap-1.5">
          <div className="flex items-center gap-2 rounded-lg border border-line bg-panel px-3 h-9 focus-within:border-primary">
            <Search size={15} className="text-muted shrink-0" />
            <input
              ref={searchRef}
              value={q}
              onChange={(e) => setQ(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape" && q) {
                  e.preventDefault();
                  setQ("");
                }
              }}
              placeholder={t("plugins.search")}
              className="bg-transparent outline-none text-[13px] flex-1 min-w-0"
              data-testid="plugins-search"
            />
            {q && (
              <button className="text-dim hover:text-fg" onClick={() => setQ("")} title={t("plugins.clearSearch")} aria-label={t("plugins.clearSearch")}>
                <X size={14} />
              </button>
            )}
          </div>
          <div className="flex items-center gap-1.5 px-0.5">
            <span className="text-[10.5px] text-dim truncate flex-1" data-testid="plugins-list-status">
              {index?.error ? t("plugins.listError", { error: index.error }) : index?.fetched ? t("plugins.listFetched", { time: new Date(index.fetched * 1000).toLocaleTimeString(locale(), { hour: "2-digit", minute: "2-digit" }) }) : ""}
            </span>
            <button className="btn btn-ghost h-5 w-5 p-0 grid place-items-center" onClick={() => void refreshIndex(true)} title={t("plugins.refresh")} aria-label={t("plugins.refresh")} disabled={loading}>
              <RefreshCw size={11} className={loading ? "animate-spin" : ""} />
            </button>
          </div>
        </div>
        <div ref={listRef} className="flex-1 min-h-0 overflow-y-auto pb-2">
          {state?.safe && <div className="m-2 rounded-md border border-warn/60 bg-warn/10 px-3 py-2 text-[12px]">{t("plugins.safeStart")}</div>}
          {state?.allOff && <div className="m-2 rounded-md border border-warn/60 bg-warn/10 px-3 py-2 text-[12px]">{t("plugins.allOffBanner")}</div>}
          {items.slice(0, limit).map((it) => ("head" in it ? head(it.head, it.n) : <Row key={it.row.manifest.id} l={it.row} on={selected?.manifest.id === it.row.manifest.id} pick={() => (setSel(it.row.manifest.id), setReveal(null))} />))}
          {more && <div ref={sentinel} className="h-8" data-testid="plugins-more" />}
          {shown.length === 0 && <p className="text-[12px] text-muted mt-6 px-3 text-center">{ql ? t("plugins.nothingFound") : t("plugins.emptyList")}</p>}
          {anyArmed() && updates > 0 && <p className="text-[11px] text-dim mt-2 px-3">{t("plugins.updateArmed")}</p>}
        </div>
        <div className="border-t border-line px-2 py-1.5 flex items-center gap-1 text-[11px] flex-wrap" title={t("plugins.devHint")}>
          <button className="btn btn-ghost h-6 px-1.5 text-[11px] inline-flex items-center gap-1" onClick={() => void sideload()} data-testid="plugins-sideload">
            <FolderOpen size={12} /> {t("plugins.loadFolder")}
          </button>
          <button className="btn btn-ghost h-6 px-1.5 text-[11px] inline-flex items-center gap-1" onClick={() => void openExternal(PLUGIN_DEV_DOCS)} data-testid="plugins-howto">
            <BookOpen size={12} /> {t("plugins.howToBuild")}
          </button>
          <button className="btn btn-ghost h-6 px-1.5 text-[11px] inline-flex items-center gap-1" onClick={() => void openExternal(PLUGIN_IDEA_URL)} data-testid="plugins-suggest">
            <Lightbulb size={12} /> {t("plugins.suggest")}
          </button>
        </div>
        {/* Drag the edge to resize; double-click resets; arrow keys step it. */}
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label={t("plugins.resizeList")}
          aria-valuemin={LIST_MIN}
          aria-valuemax={LIST_MAX}
          aria-valuenow={listW}
          tabIndex={0}
          title={t("plugins.resizeList")}
          data-axis="x"
          data-active={listDragging ? "" : undefined}
          className="resize-edge end-0 me-[-6px]"
          onPointerDown={(e) => {
            e.currentTarget.setPointerCapture(e.pointerId);
            listDrag.current = { x: e.clientX, w: listW };
            setListDragging(true);
          }}
          onPointerMove={(e) => {
            if (!listDrag.current) return;
            // The list is on the start side: dragging towards the end makes it wider (mirrored in RTL).
            const dir = document.dir === "rtl" ? -1 : 1;
            setListW(clampList(listDrag.current.w + dir * (e.clientX - listDrag.current.x)));
          }}
          onPointerUp={() => {
            if (!listDrag.current) return;
            listDrag.current = null;
            setListDragging(false);
            saveList(listW);
          }}
          onPointerCancel={() => {
            listDrag.current = null;
            setListDragging(false);
            setListW(loadListWidth());
          }}
          onDoubleClick={() => saveList(LIST_DEFAULT)}
          onKeyDown={(e) => {
            if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
            e.preventDefault();
            const wider = (e.key === "ArrowRight") !== (document.dir === "rtl");
            saveList(listW + (wider ? 24 : -24));
          }}
        >
          <ResizeGrip />
        </div>
      </nav>
      <div className="rail-pad flex-1 min-w-0 overflow-y-auto overflow-x-hidden" data-testid="plugins-aside">
        <div className="max-w-[880px]">{selected ? <Detail l={selected} /> : <p className="p-4 text-[12px] text-muted">{t("plugins.pickOne")}</p>}</div>
      </div>
    </div>
  );
}
