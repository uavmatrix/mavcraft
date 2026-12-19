// Plugins: the in-app store (mock B). Sections and categories on the left,
// a dense card grid split into By UAVmatrix and Community in the middle, and
// the picked plugin's details, permissions and buttons on the right, with
// what it adds to the app (each with a link) and, for built-in plugins,
// their settings.
// Installing goes through the install dialog (components/PluginInstall.tsx);
// switching plugins on and off is also in App › Plugins.
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { BookOpen, Bot, Check, CloudSun, Code2, Cpu, FolderOpen, Lightbulb, Layers, Map as MapIcon, Palette, Plug, RefreshCw, Route, Search, Ship, Video, Wrench, type LucideIcon } from "lucide-react";
import { useFleet } from "../lib/fleet";
import { openExternal } from "../lib/help";
import { PLUGIN_DEV_DOCS, PLUGIN_IDEA_URL } from "../lib/docs";
import { ResizeGrip } from "../components/ResizeGrip";
import {
  anyArmed,
  CATEGORIES,
  flies,
  fullAccess,
  isHelper,
  kindKey,
  listings,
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
  worksWith,
  type Category,
  type Listing,
} from "../lib/plugins";
import { askInstall, FliesBadge, FullAccessBadge, PermLine, SourceBadge } from "../components/PluginInstall";
import { PluginAdds, PluginSettings } from "../components/PluginAdds";
import { PluginDriver } from "../components/PluginDriver";
import { PluginFlightAccess } from "../components/PluginFlightAccess";
import { PluginNative } from "../components/PluginNative";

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

type Nav = "official" | "community" | "installed" | "updates" | Category;
type Chip = "all" | "packs" | "reviewed" | "updates" | "fits";

export function PluginIcon({ l, size = 30 }: { l: Listing; size?: number }) {
  const Icon = CATEGORY_ICON[l.manifest.category] ?? Plug;
  return (
    <span className="rounded-lg bg-raised border border-line/70 grid place-items-center shrink-0" style={{ width: size, height: size }}>
      <Icon size={Math.round(size * 0.5)} className={flies(l.manifest) || fullAccess(l.manifest) ? "text-bad" : "text-primary"} strokeWidth={1.7} />
    </span>
  );
}

// The detail panel's width: dragged by its edge, kept between starts.
const ASIDE_KEY = "mavcraft.pluginsAsideWidth";
const ASIDE_DEFAULT = 360;
const ASIDE_MIN = 280;
const ASIDE_MAX = 760;
export function clampAside(w: number): number {
  // Never wider than half the window, so the card grid keeps room.
  const max = typeof window !== "undefined" && window.innerWidth ? Math.max(ASIDE_MIN, Math.min(ASIDE_MAX, Math.round(window.innerWidth / 2))) : ASIDE_MAX;
  return Math.round(Math.min(max, Math.max(ASIDE_MIN, Number.isFinite(w) ? w : ASIDE_DEFAULT)));
}
function loadAsideWidth(): number {
  try {
    const v = Number(localStorage.getItem(ASIDE_KEY));
    return v ? clampAside(v) : ASIDE_DEFAULT;
  } catch {
    return ASIDE_DEFAULT;
  }
}

function Card({ l, on, pick }: { l: Listing; on: boolean; pick: () => void }) {
  const { t } = useTranslation();
  const busy = usePlugins((s) => s.busy[l.manifest.id]);
  const m = l.manifest;
  const inst = l.installed;
  return (
    // A div, not a button: an available plugin's card holds its own Install button.
    <div
      role="button"
      tabIndex={0}
      onClick={pick}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget || (e.key !== "Enter" && e.key !== " ")) return;
        e.preventDefault();
        pick();
      }}
      className={`relative text-start rounded-lg border p-2.5 flex flex-col gap-1.5 min-w-0 cursor-pointer outline-none focus-visible:ring-1 focus-visible:ring-primary ${inst ? "bg-panel" : "bg-panel/50"} hover:border-muted/60 ${on ? "border-primary ring-1 ring-primary/40" : "border-line"}`}
      data-plugin-card={m.id}
      data-installed={inst ? (inst.runs ? "on" : "off") : undefined}
    >
      <div className="flex items-center gap-2 min-w-0">
        <PluginIcon l={l} />
        <div className="min-w-0 flex-1">
          <div className="text-[12.5px] font-semibold truncate">{pluginName(m)}</div>
          <div className="text-[10.5px] text-muted flex items-center gap-1 min-w-0">
            <span className="truncate">{m.author}</span>
            <SourceBadge l={l} />
          </div>
        </div>
        {inst && (
          <span className="self-start shrink-0 inline-flex items-center gap-0.5 rounded-full bg-ok/15 text-ok px-1.5 h-4 text-[9.5px] font-semibold" data-testid="plugin-installed-badge">
            <Check size={10} strokeWidth={3} /> {t("plugins.installedBadge")}
          </span>
        )}
      </div>
      <div className="text-[11px] text-muted leading-snug line-clamp-2 min-h-[29px]">{pluginDescription(m)}</div>
      <div className="flex items-center gap-1.5 text-[10px] text-dim min-w-0 h-5">
        {/* A plugin that flies shows that instead of its category: the card has room for one. */}
        {fullAccess(m) ? <FullAccessBadge small /> : flies(m) ? <FliesBadge small /> : <span className="rounded border border-line px-1.5 h-4 inline-flex items-center">{t(`plugins.cat.${m.category}`)}</span>}
        <span className="flex-1" />
        {/* The version only where there's room: a flying plugin's two badges take it (the panel shows it). */}
        {!flies(m) && <span className="num">v{inst?.version ?? m.version}</span>}
        {l.blocked ? (
          <span className="text-bad font-semibold">{t("plugins.blocked")}</span>
        ) : l.update ? (
          <span className="text-primary font-semibold">{t("plugins.updateTo", { v: l.update.version })}</span>
        ) : inst ? (
          <span className={`inline-flex items-center gap-1 rounded-full border px-1.5 h-[18px] font-semibold ${inst.runs ? "border-ok/50 text-ok" : "border-line text-dim"}`} data-testid="plugin-onoff">
            <span className={`w-1.5 h-1.5 rounded-full ${inst.runs ? "bg-ok" : "bg-dim"}`} />
            {inst.runs ? t("plugins.on") : t("plugins.offShort")}
          </span>
        ) : (
          <button
            className="btn btn-primary h-5 px-2 text-[10.5px] disabled:opacity-40"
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
    </div>
  );
}

function Detail({ l }: { l: Listing }) {
  const { t } = useTranslation();
  const busy = usePlugins((s) => s.busy[l.manifest.id]);
  const armed = useFleet((s) => s.vehicles.some((v) => v.armed));
  const m = l.manifest;
  const inst = l.installed;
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
        {inst?.previous && inst.source === "registry" && (
          <button className="btn h-7 px-3 text-xs" disabled={!!busy || armed} onClick={() => void rollback(inst.id)}>
            {t("plugins.rollback", { v: inst.previous })}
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
      {/* What runs is the installed version; a newer listing may add things it doesn't have yet. */}
      <PluginAdds m={inst?.manifest ?? m} runs={!!inst?.runs} />
      <PluginSettings m={inst?.manifest ?? m} installed={!!inst} />
      {(inst?.manifest ?? m).kind === "driver" && <PluginDriver m={inst?.manifest ?? m} installed={!!inst} />}
      {isHelper(inst?.manifest ?? m) && <PluginNative m={inst?.manifest ?? m} installed={!!inst} />}
      {inst?.manifest && (inst.manifest.kind === "ui" || isHelper(inst.manifest)) && flies(inst.manifest) && <PluginFlightAccess inst={inst} />}
      <div className="text-[10px] font-semibold uppercase tracking-wider text-dim">{t("plugins.permissions")}</div>
      <div className="flex flex-col gap-1.5">
        {sortedPerms(m).map((p) => (
          <PermLine key={p} p={p} m={m} />
        ))}
        {m.permissions.length === 0 && <div className="text-[11.5px] text-muted">{t("plugins.install.nothing")}</div>}
      </div>
      <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-[11px] text-muted mt-1">
        <dt className="text-dim">{t("plugins.info.version")}</dt>
        <dd className="num">
          {inst ? inst.version : m.version}
          {m.mavcraft ? ` · ${t("plugins.info.needs", { req: m.mavcraft })}` : ""}
        </dd>
        <dt className="text-dim">{t("plugins.info.kind")}</dt>
        <dd>{kindNote}</dd>
        <dt className="text-dim">{t("plugins.info.licence")}</dt>
        <dd>{m.license}</dd>
        <dt className="text-dim">{t("plugins.info.worksWith")}</dt>
        <dd>{[...m.vehicles.map((v) => t(`plugins.veh.${v}`)), ...m.firmware.map((f) => t(`plugins.fw.${f}`))].join(", ") || t("plugins.info.any")}</dd>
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
  // The active vehicle's kind only, as a string: no re-render on every telemetry tick.
  const vehicleKey = useFleet((s) => {
    const v = s.vehicles.find((x) => x.active);
    return v ? JSON.stringify({ class: v.class, firmware: v.firmware, vtol: v.vtol, mav_type: v.mav_type }) : "";
  });
  const vehicle = useMemo(() => (vehicleKey ? (JSON.parse(vehicleKey) as { class: string | null; firmware: string | null; vtol: string; mav_type: number }) : null), [vehicleKey]);
  const [q, setQ] = useState("");
  const [nav, setNav] = useState<Nav | null>(null);
  const [chip, setChip] = useState<Chip>("all");
  const [sel, setSel] = useState<string | null>(null);
  const [asideW, setAsideW] = useState(loadAsideWidth);
  const asideDrag = useRef<{ x: number; w: number } | null>(null);
  const [asideDragging, setAsideDragging] = useState(false);
  const saveAside = (w: number) => {
    const v = clampAside(w);
    setAsideW(v);
    try {
      localStorage.setItem(ASIDE_KEY, String(v));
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
    if (pick) setSel(pick);
  }, [pick, pickSeq]);

  const all = useMemo(() => listings(state, index), [state, index]);
  const counts = {
    installed: all.filter((l) => l.installed).length,
    updates: all.filter((l) => l.update).length,
  };
  const ql = q.trim().toLowerCase();
  const shown = all.filter((l) => {
    const m = l.manifest;
    if (ql && ![pluginName(m), m.name, m.author, pluginDescription(m), m.description, t(`plugins.cat.${m.category}`)].some((s) => s.toLowerCase().includes(ql))) return false;
    if (nav === "official" && l.section !== "official") return false;
    if (nav === "community" && l.section !== "community") return false;
    if (nav === "installed" && !l.installed) return false;
    if (nav === "updates" && !l.update) return false;
    if (nav && (CATEGORIES as readonly string[]).includes(nav) && m.category !== nav) return false;
    if (chip === "packs" && m.kind !== "pack") return false;
    if (chip === "reviewed" && !(l.reviewed || l.section === "official")) return false;
    if (chip === "updates" && !l.update) return false;
    if (chip === "fits" && !worksWith(m, vehicle)) return false;
    return true;
  });
  const official = shown.filter((l) => l.section === "official");
  const community = shown.filter((l) => l.section !== "official");
  const selected = all.find((l) => l.manifest.id === sel) ?? shown[0] ?? null;
  const cats = CATEGORIES.filter((c) => all.some((l) => l.manifest.category === c));

  const navItem = (id: Nav, label: string) => (
    <button
      key={id}
      onClick={() => setNav(nav === id ? null : id)}
      className={`w-[calc(100%-12px)] mx-1.5 flex items-center gap-2 text-start px-2 py-1 rounded text-[12px] ${nav === id ? "bg-raised text-fg" : "text-muted hover:text-fg"}`}
      data-plugins-nav={id}
    >
      {label}
    </button>
  );

  const grid = (list: Listing[]) => (
    <div className="grid gap-2" style={{ gridTemplateColumns: "repeat(auto-fill, minmax(210px, 1fr))" }}>
      {list.map((l) => (
        <Card key={l.manifest.id} l={l} on={selected?.manifest.id === l.manifest.id} pick={() => setSel(l.manifest.id)} />
      ))}
    </div>
  );

  return (
    <div className="absolute inset-0 flex bg-bg" data-testid="plugins-view">
      <nav className="w-[200px] border-e border-line py-2 overflow-y-auto shrink-0 flex flex-col">
        <div className="mx-2 mb-2 flex items-center gap-1.5 rounded-md border border-line bg-panel px-2 h-7">
          <Search size={12} className="text-dim shrink-0" />
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder={t("plugins.search")} className="bg-transparent outline-none text-[12px] flex-1 min-w-0" data-testid="plugins-search" />
        </div>
        {navItem("official", t("plugins.byUavmatrix"))}
        {navItem("community", t("plugins.community"))}
        {navItem("installed", t("plugins.installedN", { n: counts.installed }))}
        {navItem("updates", t("plugins.updatesN", { n: counts.updates }))}
        {cats.length > 0 && <h5 className="px-3 pt-3 pb-1 text-[10.5px] font-semibold text-dim uppercase tracking-wider">{t("plugins.categories")}</h5>}
        {cats.map((c) => navItem(c, t(`plugins.cat.${c}`)))}
        <span className="flex-1" />
        <div className="px-3 pt-3 text-[10.5px] text-dim leading-snug">{t("plugins.devHint")}</div>
        <button className="mx-2 mt-1.5 btn h-7 px-2 text-xs inline-flex items-center gap-1.5" onClick={() => void sideload()} data-testid="plugins-sideload">
          <FolderOpen size={12} /> {t("plugins.loadFolder")}
        </button>
        <button className="mx-2 mt-1.5 btn btn-ghost h-7 px-2 text-xs inline-flex items-center gap-1.5 justify-start" onClick={() => void openExternal(PLUGIN_DEV_DOCS)} data-testid="plugins-howto">
          <BookOpen size={12} /> {t("plugins.howToBuild")}
        </button>
        <button className="mx-2 btn btn-ghost h-7 px-2 text-xs inline-flex items-center gap-1.5 justify-start" onClick={() => void openExternal(PLUGIN_IDEA_URL)} data-testid="plugins-suggest">
          <Lightbulb size={12} /> {t("plugins.suggest")}
        </button>
      </nav>
      <div className="rail-pad flex-1 min-w-0 flex">
        <div className="flex-1 min-w-0 overflow-y-auto p-3">
          {state?.safe && <div className="mb-2 rounded-md border border-warn/60 bg-warn/10 px-3 py-2 text-[12px]">{t("plugins.safeStart")}</div>}
          {state?.allOff && <div className="mb-2 rounded-md border border-warn/60 bg-warn/10 px-3 py-2 text-[12px]">{t("plugins.allOffBanner")}</div>}
          <div className="flex items-center gap-1.5 mb-3 flex-wrap">
            {(["all", "packs", "reviewed", "updates", "fits"] as Chip[]).map((c) => (
              <button key={c} className={`h-6 px-2.5 rounded-full border text-[11px] ${chip === c ? "border-primary text-primary bg-primary/10" : "border-line text-muted hover:text-fg"}`} onClick={() => setChip(c)} data-plugins-chip={c}>
                {t(`plugins.chip.${c}`)}
              </button>
            ))}
            <span className="flex-1" />
            <span className="text-[10.5px] text-dim" data-testid="plugins-list-status">
              {index?.error ? t("plugins.listError", { error: index.error }) : index?.fetched ? t("plugins.listFetched", { time: new Date(index.fetched * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) }) : ""}
            </span>
            <button className="btn btn-ghost h-6 w-6 p-0 grid place-items-center" onClick={() => void refreshIndex(true)} title={t("plugins.refresh")} disabled={loading}>
              <RefreshCw size={12} className={loading ? "animate-spin" : ""} />
            </button>
          </div>
          {official.length > 0 && (
            <>
              <h5 className="text-[10.5px] font-semibold text-dim uppercase tracking-wider mb-1.5">{t("plugins.byUavmatrix")}</h5>
              {grid(official)}
            </>
          )}
          {(community.length > 0 || nav === "community") && (
            <>
              <h5 className={`text-[10.5px] font-semibold text-dim uppercase tracking-wider mb-1.5 ${official.length ? "mt-4" : ""}`}>{t("plugins.community")}</h5>
              {community.length ? grid(community) : <p className="text-[12px] text-muted">{t("plugins.noCommunity")}</p>}
            </>
          )}
          {shown.length === 0 && nav !== "community" && <p className="text-[12px] text-muted mt-6 text-center">{t("plugins.nothingFound")}</p>}
          {anyArmed() && counts.updates > 0 && <p className="text-[11px] text-dim mt-3">{t("plugins.updateArmed")}</p>}
        </div>
        <aside className="relative border-s border-line shrink-0 bg-panel/40 flex" style={{ width: asideW }} data-testid="plugins-aside">
          {/* Drag the edge to resize; double-click resets; arrow keys step it. */}
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label={t("plugins.resizeDetail")}
            aria-valuemin={ASIDE_MIN}
            aria-valuemax={ASIDE_MAX}
            aria-valuenow={asideW}
            tabIndex={0}
            title={t("plugins.resizeDetail")}
            data-axis="x"
            data-active={asideDragging ? "" : undefined}
            className="resize-edge start-0 ms-[-6px]"
            onPointerDown={(e) => {
              e.currentTarget.setPointerCapture(e.pointerId);
              asideDrag.current = { x: e.clientX, w: asideW };
              setAsideDragging(true);
            }}
            onPointerMove={(e) => {
              if (!asideDrag.current) return;
              // The panel is on the end side: dragging towards the start makes it wider (mirrored in RTL).
              const dir = document.dir === "rtl" ? 1 : -1;
              setAsideW(clampAside(asideDrag.current.w + dir * (e.clientX - asideDrag.current.x)));
            }}
            onPointerUp={() => {
              if (!asideDrag.current) return;
              asideDrag.current = null;
              setAsideDragging(false);
              saveAside(asideW);
            }}
            onPointerCancel={() => {
              asideDrag.current = null;
              setAsideDragging(false);
              setAsideW(loadAsideWidth());
            }}
            onDoubleClick={() => saveAside(ASIDE_DEFAULT)}
            onKeyDown={(e) => {
              if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
              e.preventDefault();
              const wider = (e.key === "ArrowLeft") !== (document.dir === "rtl");
              saveAside(asideW + (wider ? 24 : -24));
            }}
          >
            <ResizeGrip />
          </div>
          <div className="flex-1 min-w-0 overflow-y-auto overflow-x-hidden">{selected ? <Detail l={selected} /> : <p className="p-4 text-[12px] text-muted">{t("plugins.pickOne")}</p>}</div>
        </aside>
      </div>
    </div>
  );
}
