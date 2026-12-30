// The Plan view's mission library: save the plan by name under a site, and
// find, open, rename, move or delete saved missions. Missions are ordinary
// QGC .plan files in Documents/<app>/Missions/<site>/ (lib/missionLibrary.ts).
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { FolderOpen, Library as LibraryIcon, Loader2, MapPin, Pencil, Save, Search, Trash2, X } from "lucide-react";
import { useApp, live } from "../../lib/store";
import { inTauri, isCoreError, type MissionItem, type Opened, type PlanFence, type RallyPoint } from "../../lib/core";
import { rallyForFile } from "../../lib/geofenceImport";
import { errorText } from "../../lib/actions";
import { showsFolders } from "../../lib/device";
import { tools } from "../../lib/tools";
import { fmtDist, useUnits } from "../../lib/units";
import { useLogbook, startLogbook } from "../../lib/logbook";
import { closeFleetMission } from "../../lib/fleetMission";
import { defaultSite, groupMissions, libraryApi, missionAt, refreshLibrary, filedAs, forgetOpened, isAsOpened, siteChoices, useLibrary, type LibraryMission } from "../../lib/missionLibrary";
import { locale } from "../../lib/locale";
import { useSecondPress } from "../../lib/useSecondPress";

export interface PlanNow {
  items: MissionItem[];
  fence?: PlanFence;
  rally?: RallyPoint[];
  vehicle?: { autopilot: number; mav_type: number };
}

/** The "Library" toolbar button. */
/** Open or close the mission library card (one tool on the map at a time). */
export function toggleLibrary() {
  if (useLibrary.getState().open) return useLibrary.getState().set({ open: false });
  closeFleetMission();
  useLibrary.getState().set({ open: true });
  void refreshLibrary();
}

export function MissionLibraryButton() {
  const { t } = useTranslation();
  const open = useLibrary((s) => s.open);
  return (
    <button
      className={`btn btn-ghost h-6 px-1.5 whitespace-nowrap shrink-0 ${open ? "text-primary" : ""}`}
      title={t("missionLibrary.buttonTitle")}
      data-testid="plan-library"
      onClick={toggleLibrary}
    >
      <LibraryIcon size={13} /> {t("missionLibrary.button")}
    </button>
  );
}

const NEW_SITE = "\u0000new";

export function MissionLibraryPanel({ plan, onOpen }: { plan: () => PlanNow; onOpen: (r: Opened, from: LibraryMission) => void }) {
  const { t } = useTranslation();
  useUnits((u) => u.dist);
  const open = useLibrary((s) => s.open);
  const lib = useLibrary((s) => s.lib);
  const error = useLibrary((s) => s.error);
  const current = useLibrary((s) => s.current);
  const sites = useLogbook((s) => s.view?.data.sites) ?? [];
  const mission = useApp((s) => s.mission);
  const dirty = useApp((s) => s.missionDirty);
  const [query, setQuery] = useState("");
  const [name, setName] = useState("");
  const [site, setSite] = useState("");
  const [newSite, setNewSite] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ tone: "ok" | "bad"; text: string } | null>(null);
  const replace = useSecondPress();
  const sure = useSecondPress();
  const [editing, setEditing] = useState<string | null>(null);

  useEffect(() => startLogbook(), []);
  // Fresh defaults each time the card opens: the opened mission's name and
  // site, or the logbook site the plan lies in.
  useEffect(() => {
    if (!open) return;
    setName(current?.name ?? "");
    setSite(defaultSite(mission, sites, current));
    setNewSite("");
    setMsg(null);
    replace.drop();
    sure.drop();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);
  useEffect(replace.drop, [name, site, newSite, replace.drop]);

  // Nearest first: from the vehicle when it has a position, else from the plan.
  const tel = live.t;
  const near = tel?.has_gps_pos ? { lat: tel.lat, lon: tel.lon } : missionAt(mission);
  const groups = useMemo(() => groupMissions(lib?.missions ?? [], query, near), [lib, query, near?.lat, near?.lon]);
  const choices = siteChoices(lib?.sites ?? [], sites);

  if (!open) return null;
  if (!inTauri) {
    return (
      <Card onClose={() => useLibrary.getState().set({ open: false })} title={t("missionLibrary.title")}>
        <p className="p-2 text-dim">{t("missionLibrary.desktopOnly")}</p>
      </Card>
    );
  }

  const siteName = site === NEW_SITE ? newSite.trim() : site;
  /** Name and site as the library filed the mission in the planner: they may differ from what was typed. A field the user went on typing in (it isn't `was` any more) stays. */
  const showFiled = (path: string, was: { name: string; site: string }) => {
    const now = filedAs(path);
    if (!now) return null;
    useLibrary.getState().set({ current: now });
    setName((n) => (n.trim() === was.name ? now.name : n));
    setSite((s) => (s === was.site ? now.site : s));
    return now;
  };
  const saveNow = async () => {
    const p = plan();
    if (p.items.length < 2 || !name.trim()) return;
    // Saving over the mission that was opened needs no second click.
    const same = !!current && current.name === name.trim() && current.site === siteName;
    // The file that is there is replaced only on a press made after that was said.
    const overwrite = replace.asking !== null;
    if (overwrite && !replace.press()) return;
    setBusy(true);
    try {
      const path = await libraryApi.save({ site: siteName, name: name.trim(), items: p.items, fence: p.fence, rally: await rallyForFile(p.rally), vehicle: p.vehicle, overwrite: overwrite || same });
      forgetOpened();
      useLibrary.getState().set({ current: { path, name: name.trim(), site: siteName } });
      useApp.getState().set({ missionDirty: false });
      replace.drop();
      await refreshLibrary();
      const now = showFiled(path, { name: name.trim(), site });
      setMsg({ tone: "ok", text: t("missionLibrary.saved", { name: now?.name ?? name.trim() }) });
    } catch (e) {
      if (isCoreError(e) && e.code === "mission_exists") {
        replace.ask();
        setMsg({ tone: "bad", text: t("missionLibrary.exists", { name: e.detail }) });
      } else setMsg({ tone: "bad", text: isCoreError(e) && e.code === "mission_name" ? t("missionLibrary.needName") : errorText(e) });
    } finally {
      setBusy(false);
    }
  };

  const openOne = async (m: LibraryMission) => {
    // Unsaved changes in the planner: a second click replaces them.
    if (dirty && mission.length > 1 && !isAsOpened() && !sure.press(`open:${m.path}`)) return;
    sure.drop();
    try {
      const r = await libraryApi.open(m.path);
      onOpen(r, m);
      useLibrary.getState().set({ current: { path: m.path, name: m.name, site: m.site } });
      setName(m.name);
      setSite(m.site);
    } catch (e) {
      setMsg({ tone: "bad", text: errorText(e) });
    }
  };

  const remove = async (m: LibraryMission) => {
    if (!sure.press(`del:${m.path}`)) return;
    try {
      await libraryApi.remove(m.path);
      if (current?.path === m.path) useLibrary.getState().set({ current: null });
      await refreshLibrary();
    } catch (e) {
      setMsg({ tone: "bad", text: errorText(e) });
    }
  };

  const rename = async (m: LibraryMission, nextName: string, nextSite: string) => {
    try {
      const path = await libraryApi.move(m.path, nextSite, nextName);
      if (current?.path === m.path) useLibrary.getState().set({ current: { path, name: nextName.trim(), site: nextSite } });
      setEditing(null);
      await refreshLibrary();
      showFiled(path, m);
    } catch (e) {
      setMsg({ tone: "bad", text: isCoreError(e) && e.code === "mission_exists" ? t("missionLibrary.existsMove", { name: e.detail }) : errorText(e) });
    }
  };

  const date = (ms: number) => new Date(ms).toLocaleDateString(locale(), { year: "numeric", month: "short", day: "numeric" });
  const canSave = mission.length >= 2 && !!name.trim() && !(site === NEW_SITE && !newSite.trim());
  const total = lib?.missions.length ?? 0;

  return (
    <Card onClose={() => useLibrary.getState().set({ open: false })} title={t("missionLibrary.title")}>
      {/* save */}
      <div className="p-2 space-y-1.5 border-b border-line">
        <div className="text-dim">{t("missionLibrary.saveTitle")}</div>
        <input className="input h-7 text-xs w-full" placeholder={t("missionLibrary.namePlaceholder")} value={name} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === "Enter" && canSave && void saveNow()} />
        <div className="flex gap-1.5">
          <select className="input h-7 text-xs flex-1 min-w-0" value={site} onChange={(e) => setSite(e.target.value)} title={t("missionLibrary.siteTip")}>
            <option value="">{t("missionLibrary.noSite")}</option>
            {choices.map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
            <option value={NEW_SITE}>{t("missionLibrary.newSite")}</option>
          </select>
          {site === NEW_SITE && <input autoFocus className="input h-7 text-xs flex-1 min-w-0" placeholder={t("missionLibrary.newSitePlaceholder")} value={newSite} onChange={(e) => setNewSite(e.target.value)} />}
        </div>
        <div className="flex items-center gap-2">
          <button className={`btn h-7 px-2 whitespace-nowrap shrink-0 ${replace.asking !== null ? "border-warn/60 text-warn" : "btn-primary"}`} disabled={!canSave || busy} onClick={() => void saveNow()} title={mission.length < 2 ? t("plan.empty") : undefined}>
            {busy ? <Loader2 size={13} className="animate-spin" /> : <Save size={13} />}
            {replace.asking !== null ? t("missionLibrary.replace") : t("missionLibrary.save")}
          </button>
          {msg && <span className={`min-w-0 ${msg.tone === "ok" ? "text-ok" : "text-warn"}`}>{msg.text}</span>}
        </div>
      </div>

      {/* list */}
      <div className="p-2 space-y-1.5">
        <label className="relative block">
          <Search size={12} className="absolute start-2 top-1/2 -translate-y-1/2 text-dim" />
          <input className="input h-7 text-xs w-full ps-7" placeholder={t("missionLibrary.search")} value={query} onChange={(e) => setQuery(e.target.value)} />
        </label>
        {error && <p className="text-bad">{error}</p>}
        {lib && total === 0 && <p className="text-dim py-2">{t("missionLibrary.empty")}</p>}
        {lib && total > 0 && groups.length === 0 && <p className="text-dim py-2">{t("missionLibrary.noMatch")}</p>}
        {groups.map((g) => (
          <div key={g.site || "-"}>
            <div className="flex items-center gap-1 text-[10.5px] font-semibold uppercase tracking-wider text-dim pt-1.5 pb-0.5">
              <MapPin size={11} />
              {g.site || t("missionLibrary.noSite")}
            </div>
            {g.missions.map((m) =>
              editing === m.path ? (
                <EditRow key={m.path} m={m} choices={choices} onCancel={() => setEditing(null)} onSave={(n, s) => void rename(m, n, s)} />
              ) : (
                <div key={m.path} className={`group flex items-center gap-1.5 rounded px-1.5 py-1 hover:bg-raised ${current?.path === m.path ? "bg-raised" : ""}`}>
                  <button className="flex-1 min-w-0 text-start" disabled={!!m.error} onClick={() => void openOne(m)} title={m.error ?? t("missionLibrary.openTip")}>
                    <div className="flex items-baseline gap-2">
                      <span className="flex-1 truncate text-fg">{m.name}</span>
                      {m.distM !== null && <span className="num text-[10.5px] text-dim shrink-0">{t("missionLibrary.away", { dist: fmtDist(m.distM) })}</span>}
                    </div>
                    <div className="num text-[10.5px] text-dim truncate">
                      {m.error
                        ? t("missionLibrary.unreadable")
                        : [
                            t("missionLibrary.itemCount", { count: m.items }),
                            m.lengthM > 0 ? fmtDist(m.lengthM) : "",
                            m.fence ? t("missionLibrary.fence") : "",
                            m.rally ? t("missionLibrary.rally", { count: m.rally }) : "",
                            date(m.modifiedMs),
                          ]
                            .filter(Boolean)
                            .join(" · ")}
                    </div>
                    {sure.asking === `open:${m.path}` && <div className="text-warn text-[10.5px]">{t("missionLibrary.replacePlan")}</div>}
                  </button>
                  <button className="btn btn-ghost h-6 w-6 p-0 opacity-0 group-hover:opacity-100 focus:opacity-100 pointer-coarse:opacity-100" title={t("missionLibrary.rename")} aria-label={t("missionLibrary.rename")} onClick={() => setEditing(m.path)}>
                    <Pencil size={12} />
                  </button>
                  <button
                    className={`btn btn-ghost h-6 p-0 ${sure.asking === `del:${m.path}` ? "px-1.5 text-bad" : "w-6 opacity-0 group-hover:opacity-100 focus:opacity-100 pointer-coarse:opacity-100 text-dim"}`}
                    title={t("missionLibrary.delete")}
                    aria-label={t("missionLibrary.delete")}
                    onClick={() => void remove(m)}
                    onBlur={() => sure.asking === `del:${m.path}` && sure.drop()}
                  >
                    <Trash2 size={12} />
                    {sure.asking === `del:${m.path}` && t("missionLibrary.confirmDelete")}
                  </button>
                </div>
              ),
            )}
          </div>
        ))}
      </div>
      {lib && (
        <div className="px-2 py-1.5 border-t border-line flex items-center gap-2 text-dim">
          <span className="flex-1 truncate" title={lib.root}>
            {t("missionLibrary.count", { count: total })}
          </span>
          {showsFolders && (
            <button className="btn btn-ghost h-6 px-1.5" onClick={() => void tools.reveal(lib.root)} title={lib.root}>
              <FolderOpen size={12} /> {t("missionLibrary.openFolder")}
            </button>
          )}
        </div>
      )}
    </Card>
  );
}

function EditRow({ m, choices, onCancel, onSave }: { m: LibraryMission; choices: string[]; onCancel: () => void; onSave: (name: string, site: string) => void }) {
  const { t } = useTranslation();
  const [name, setName] = useState(m.name);
  const [site, setSite] = useState(m.site);
  const list = choices.includes(m.site) || !m.site ? choices : [...choices, m.site];
  return (
    <div className="rounded border border-line p-1.5 space-y-1.5 my-1">
      <input autoFocus className="input h-7 text-xs w-full" value={name} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => (e.key === "Enter" ? onSave(name, site) : e.key === "Escape" && onCancel())} />
      <div className="flex gap-1.5">
        <select className="input h-7 text-xs flex-1 min-w-0" value={site} onChange={(e) => setSite(e.target.value)}>
          <option value="">{t("missionLibrary.noSite")}</option>
          {list.map((s) => (
            <option key={s} value={s}>
              {s}
            </option>
          ))}
        </select>
        <button className="btn btn-primary h-7 px-2" disabled={!name.trim()} onClick={() => onSave(name, site)}>
          {t("missionLibrary.apply")}
        </button>
        <button className="btn btn-ghost h-7 px-2" onClick={onCancel}>
          {t("missionLibrary.cancel")}
        </button>
      </div>
    </div>
  );
}

function Card({ title, onClose, children }: { title: string; onClose: () => void; children: React.ReactNode }) {
  const { t } = useTranslation();
  return (
    <div
      className="absolute end-3 top-3 z-600 w-[320px] max-h-[calc(100%-24px)] overflow-y-auto rounded-lg border border-line bg-panel/95 backdrop-blur shadow-2xl text-xs"
      data-testid="mission-library"
      onMouseDown={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      onWheel={(e) => e.stopPropagation()}
    >
      <div className="flex items-center gap-1.5 px-2 h-8 border-b border-line sticky top-0 bg-panel z-10">
        <LibraryIcon size={13} className="text-primary" />
        <b className="font-semibold">{title}</b>
        <span className="flex-1" />
        <button className="text-dim hover:text-fg" onClick={onClose} title={t("common.close")}>
          <X size={14} />
        </button>
      </div>
      {children}
    </div>
  );
}
