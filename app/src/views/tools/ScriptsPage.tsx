// Lua scripts (ArduPilot): the scripts on the vehicle with an editor and the
// engine's output side by side, ArduPilot's applet gallery, and the scripting
// parameters. Layout: list on the left, editor in the middle, output below.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { AlertTriangle, Cpu, Download, Globe, FileCode2, LibraryBig, Plus, Power, RefreshCw, RotateCcw, Save, Search, Terminal, Trash2, Upload, X } from "lucide-react";
import { errorText, run } from "../../lib/actions";
import { core } from "../../lib/core";
import { guard } from "../../lib/safety";
import { useApp } from "../../lib/store";
import { fmtBytes, tools } from "../../lib/tools";
import {
  appletPage,
  appletVehicle,
  filterApplets,
  isEngineInfo,
  lastError,
  linesForScript,
  markChanged,
  newScriptTemplate,
  patchScripts,
  scriptName,
  scripting,
  scriptsOwner,
  scriptStatus,
  useScripts,
  watchConsole,
  type Applet,
  type ConsoleLine,
  type ScriptStatus,
} from "../../lib/scripts";
import { LuaEditor, type LuaEditorHandle } from "../../components/LuaEditor";
import { Markdown } from "../../components/Markdown";
import { ParamNumber, ParamSeg, Row, setParamBit, useParam } from "../../components/ParamControls";
import { useAdded } from "../setup/hardware/common";
import { openExternal } from "../../lib/help";
import { NeedVehicle, useHasVehicle } from "./common";

const DOT: Record<ScriptStatus, string> = { ok: "bg-ok", error: "bg-bad", pending: "bg-warn", off: "bg-dim/60" };

function clock(ms: number | null): string {
  if (ms === null) return "--:--:--";
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function sevClass(sev: number): string {
  if (sev <= 3) return "text-bad";
  if (sev === 4) return "text-warn";
  if (sev >= 7) return "text-dim";
  return "text-fg/85";
}

/** Reload the scripts folder listing. */
async function reload() {
  const own = scriptsOwner();
  patchScripts(own, () => ({ loading: true, error: null }));
  try {
    const listing = await scripting.list(own);
    patchScripts(own, () => ({ listing, loading: false }));
  } catch (e) {
    patchScripts(own, () => ({ error: errorText(e), loading: false }));
  }
}

async function openScript(path: string, name: string) {
  const s = useScripts.getState();
  s.set({ open: path, tab: "vehicle" });
  if (s.buffers[path]) return;
  const own = scriptsOwner();
  try {
    const text = await scripting.read(path, own);
    patchScripts(own, (n) => ({ buffers: { ...n.buffers, [path]: { path, name, text, saved: text } } }));
  } catch (e) {
    useApp.getState().toast("error", errorText(e));
  }
}

async function save(path: string) {
  const s = useScripts.getState();
  const b = s.buffers[path];
  const dir = s.listing?.dir;
  if (!b || !dir || s.busy) return;
  const own = scriptsOwner();
  s.set({ busy: "save" });
  try {
    const at = await scripting.save(dir, b.name, b.text);
    patchScripts(own, (cur) => {
      const buffers = { ...cur.buffers };
      delete buffers[path];
      buffers[at] = { ...b, path: at, saved: b.text, isNew: false };
      return { buffers, open: cur.open === path ? at : cur.open };
    });
    markChanged(b.name, own);
    if (own === scriptsOwner()) void reload();
  } catch (e) {
    useApp.getState().toast("error", errorText(e));
  } finally {
    patchScripts(own, () => ({ busy: null }));
  }
}

async function restart() {
  let ok: boolean | undefined;
  const own = scriptsOwner();
  patchScripts(own, () => ({ busy: "restart" }));
  // Pinned to this drone: the question may be answered after changing to another.
  await guard({ kind: "scripts" }, async () => void (ok = await run(scripting.restart(own).then(() => true), "scripts.restarted")));
  patchScripts(own, () => ({ busy: null, ...(ok ? { changed: new Set<string>() } : {}) }));
}

export function ScriptsPage() {
  const { t } = useTranslation();
  const has = useHasVehicle();
  const firmware = useApp((s) => s.t?.firmware ?? null);
  const enable = useParam("SCR_ENABLE");
  const needsReboot = useScripts((s) => s.needsReboot);
  const tab = useScripts((s) => s.tab);
  const settingsOpen = useScripts((s) => s.settingsOpen);
  const set = useScripts((s) => s.set);

  useEffect(() => watchConsole(), []);
  useEffect(() => {
    if (has && firmware === "ardupilot") void reload();
  }, [has, firmware]);

  if (!has) return <NeedVehicle />;
  if (firmware && firmware !== "ardupilot") return <p className="p-4 text-sm text-dim">{t("scripts.ardupilotOnly")}</p>;

  return (
    <div className="absolute inset-0 flex flex-col">
      <div className="tools-header flex items-center gap-3 px-3 h-10 border-b border-line shrink-0">
        <h2 className="text-[13px] font-semibold">{t("tools.pages.scripts")}</h2>
        <span className="text-line">|</span>
        <EngineStatus />
        <div className="ms-auto flex items-center gap-1.5">
          <RestartButton />
          <button className={`btn ${settingsOpen ? "bg-raised" : ""}`} onClick={() => set({ settingsOpen: !settingsOpen })}>
            <Cpu size={14} />
            {t("scripts.settings.title")}
          </button>
        </div>
      </div>
      {(enable === 0 || needsReboot) && <EnableBanner needsReboot={needsReboot} />}
      <div className="flex-1 min-h-0 flex">
        <aside className="w-[260px] border-e border-line flex flex-col shrink-0">
          <div className="p-2">
            <div className="seg w-full">
              <button className="flex-1" data-on={tab === "vehicle"} onClick={() => set({ tab: "vehicle" })}>
                {t("scripts.onVehicle")}
              </button>
              <button className="flex-1" data-on={tab === "applets"} onClick={() => set({ tab: "applets" })}>
                {t("scripts.applets")}
              </button>
            </div>
          </div>
          {tab === "vehicle" ? <ScriptList /> : <AppletList />}
        </aside>
        <section className="flex-1 min-w-0 flex flex-col">{tab === "vehicle" ? <Workbench /> : <AppletView />}</section>
        {settingsOpen && <SettingsPanel />}
      </div>
    </div>
  );
}

function EngineStatus() {
  const { t } = useTranslation();
  const enable = useParam("SCR_ENABLE");
  const heap = useParam("SCR_HEAP_SIZE");
  const changed = useScripts((s) => s.changed.size);
  const needsReboot = useScripts((s) => s.needsReboot);
  if (enable === undefined) return <span className="text-[11.5px] text-dim">{t("scripts.noScripting")}</span>;
  return (
    <div className="flex items-center gap-3 text-[11.5px]">
      <span className="flex items-center gap-1.5">
        <i className={`w-1.5 h-1.5 rounded-full ${enable > 0 ? (needsReboot ? "bg-warn" : "bg-ok") : "bg-dim"}`} />
        <span className="text-fg">{enable > 0 ? t("scripts.on") : t("scripts.off")}</span>
      </span>
      {heap !== undefined && (
        <span className="text-dim">
          {t("scripts.heap")} <span className="num text-muted">{fmtBytes(heap)}</span>
        </span>
      )}
      {changed > 0 && enable > 0 && !needsReboot && <span className="text-warn">{t("scripts.restartToApply", { count: changed })}</span>}
    </div>
  );
}

function RestartButton() {
  const { t } = useTranslation();
  const busy = useScripts((s) => s.busy);
  const changed = useScripts((s) => s.changed.size);
  const enable = useParam("SCR_ENABLE");
  const needsReboot = useScripts((s) => s.needsReboot);
  return (
    <button className={`btn ${changed && !needsReboot ? "btn-primary" : "btn-ghost"}`} disabled={!enable || needsReboot || busy === "restart"} title={t("scripts.restartHelp")} onClick={() => void restart()}>
      <RotateCcw size={14} className={busy === "restart" ? "animate-spin" : ""} />
      {t("scripts.restart")}
    </button>
  );
}

function EnableBanner({ needsReboot }: { needsReboot: boolean }) {
  const { t } = useTranslation();
  return (
    <div className="flex items-center gap-3 px-3 py-2 border-b border-line bg-primary-soft text-[12px]">
      <Power size={14} className="text-primary shrink-0" />
      <span className="flex-1">{needsReboot ? t("scripts.enabledReboot") : t("scripts.disabled")}</span>
      {!needsReboot ? (
        <button className="btn btn-primary h-6" onClick={() => void run(core.setParam("SCR_ENABLE", 1))}>
          {t("scripts.enable")}
        </button>
      ) : (
        <RebootButton />
      )}
    </div>
  );
}

function RebootButton() {
  const { t } = useTranslation();
  const armed = useApp((s) => s.t?.armed ?? false);
  return (
    <button className="btn btn-primary h-6" disabled={armed} title={armed ? t("scripts.rebootArmed") : undefined} onClick={() => run(core.reboot(), "tools.vehicle.rebooting")}>
      <RefreshCw size={12} />
      {t("tools.vehicle.rebootBtn")}
    </button>
  );
}

// ------------------------------------------------------------------ vehicle tab

function ScriptList() {
  const { t } = useTranslation();
  const listing = useScripts((s) => s.listing);
  const loading = useScripts((s) => s.loading);
  const error = useScripts((s) => s.error);
  const open = useScripts((s) => s.open);
  const buffers = useScripts((s) => s.buffers);
  const lines = useScripts((s) => s.lines);
  const changed = useScripts((s) => s.changed);
  const busy = useScripts((s) => s.busy);
  const enable = useParam("SCR_ENABLE");
  const needsReboot = useScripts((s) => s.needsReboot);
  const [naming, setNaming] = useState<string | null>(null);

  const unsavedNew = Object.values(buffers).filter((b) => b.isNew);
  const create = () => {
    const name = scriptName(naming ?? "");
    setNaming(null);
    if (!name || !listing) return;
    const path = `${listing.dir}/${name}`;
    if (listing.scripts.some((s) => s.name === name)) return void openScript(path, name);
    const text = newScriptTemplate(name);
    useScripts.getState().set({ buffers: { ...buffers, [path]: { path, name, text: text, saved: "", isNew: true } }, open: path });
  };

  return (
    <>
      <div className="px-2 pb-2 flex gap-1">
        <button className="btn flex-1 justify-center" disabled={!listing} onClick={() => setNaming("")}>
          <Plus size={14} />
          {t("scripts.new")}
        </button>
        <button
          className="btn flex-1 justify-center"
          disabled={!listing || busy === "upload"}
          onClick={async () => {
            if (!listing) return;
            const own = scriptsOwner();
            patchScripts(own, () => ({ busy: "upload" }));
            const names = await run(scripting.upload(listing.dir));
            patchScripts(own, () => ({ busy: null }));
            if (names?.length) {
              names.forEach((n) => markChanged(n, own));
              useApp.getState().toast("ok", t("scripts.uploaded", { count: names.length }));
              if (own === scriptsOwner()) void reload();
            }
          }}
        >
          <Upload size={14} />
          {t("scripts.upload")}
        </button>
      </div>
      {naming !== null && (
        <form
          className="px-2 pb-2"
          onSubmit={(e) => {
            e.preventDefault();
            create();
          }}
        >
          <input autoFocus className="input w-full num" placeholder={t("scripts.namePlaceholder")} value={naming} onChange={(e) => setNaming(e.target.value)} onKeyDown={(e) => e.key === "Escape" && setNaming(null)} onBlur={() => !naming && setNaming(null)} />
        </form>
      )}
      <div className="flex-1 overflow-y-auto">
        {error && <p className="px-3 py-2 text-[11.5px] text-bad">{t("scripts.listFailed", { error })}</p>}
        {listing && !listing.exists && <p className="px-3 py-2 text-[11.5px] text-dim">{t("scripts.noFolder")}</p>}
        {listing?.exists && listing.scripts.length === 0 && unsavedNew.length === 0 && <p className="px-3 py-2 text-[11.5px] text-dim">{t("scripts.empty")}</p>}
        {unsavedNew.map((b) => (
          <ScriptRow key={b.path} name={b.name} path={b.path} size={null} status="pending" note={t("scripts.notSaved")} active={open === b.path} dirty />
        ))}
        {listing?.scripts.map((s) => {
          const path = `${listing.dir}/${s.name}`;
          const st = scriptStatus(s.name, lines, changed, (enable ?? 0) > 0 && !needsReboot);
          const err = lastError(s.name, lines);
          const said = linesForScript(s.name, lines).filter((l) => !l.error && !l.text.startsWith("Scripting: "));
          const note = st === "pending" ? t("scripts.pendingNote") : err?.error ? (err.error.line ? `${t("scripts.errorAt", { line: err.error.line })}: ${err.error.message}` : err.error.message) : (said[said.length - 1]?.text ?? "");
          const b = buffers[path];
          return <ScriptRow key={s.name} name={s.name} path={path} size={s.size} status={st} note={note} active={open === path} dirty={!!b && b.text !== b.saved} />;
        })}
      </div>
      <p className="px-3 py-2 text-[10.5px] text-dim border-t border-line num flex items-center gap-1">
        <span className="truncate flex-1">{listing ? t("scripts.footer", { dir: listing.dir, count: listing.scripts.length, size: fmtBytes(listing.scripts.reduce((a, s) => a + s.size, 0)) }) : "…"}</span>
        <button className="btn btn-ghost h-5 px-1" title={t("tools.files.refresh")} onClick={() => void reload()}>
          <RefreshCw size={11} className={loading ? "animate-spin" : ""} />
        </button>
      </p>
    </>
  );
}

function ScriptRow({ name, path, size, status, note, active, dirty }: { name: string; path: string; size: number | null; status: ScriptStatus; note: string; active: boolean; dirty: boolean }) {
  const { t } = useTranslation();
  return (
    <button onClick={() => void openScript(path, name)} className={`w-full text-start px-3 py-1.5 border-s-2 ${active ? "border-primary bg-raised" : "border-transparent hover:bg-raised/50"}`}>
      <div className="flex items-center gap-2 text-[12px]">
        <i className={`w-1.5 h-1.5 rounded-full shrink-0 ${DOT[status]}`} title={t(`scripts.status.${status}`)} />
        <span className="num truncate flex-1">{name}</span>
        {dirty && <i className="w-1.5 h-1.5 rounded-full bg-warn shrink-0" title={t("scripts.edited")} />}
        {size !== null && <span className="num text-dim text-[10.5px]">{fmtBytes(size)}</span>}
      </div>
      {note && <div className={`ps-3.5 text-[10.5px] truncate ${status === "error" ? "text-bad" : status === "pending" ? "text-warn" : "text-dim"}`}>{note}</div>}
    </button>
  );
}

function Workbench() {
  const { t } = useTranslation();
  const open = useScripts((s) => s.open);
  const buffer = useScripts((s) => (s.open ? s.buffers[s.open] : undefined));
  const lines = useScripts((s) => s.lines);
  const busy = useScripts((s) => s.busy);
  const changed = useScripts((s) => s.changed);
  const editor = useRef<LuaEditorHandle>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const err = buffer ? lastError(buffer.name, lines) : null;
  const dirty = !!buffer && buffer.text !== buffer.saved;

  const jump = useCallback((l: ConsoleLine) => {
    const e = l.error;
    if (!e?.script) return;
    const s = useScripts.getState();
    const dir = s.listing?.dir;
    if (!dir) return;
    const path = `${dir}/${e.script}`;
    void openScript(path, e.script).then(() => {
      if (e.line) setTimeout(() => editor.current?.goToLine(e.line!), 30);
    });
  }, []);

  return (
    <>
      {buffer ? (
        <>
          <div className="flex items-center gap-2 px-3 h-9 border-b border-line text-[12px] shrink-0">
            <FileCode2 size={13} className="text-primary" />
            <span className="num">{buffer.name}</span>
            {dirty && <span className="text-[10.5px] text-warn">● {t("scripts.edited")}</span>}
            {!dirty && changed.has(buffer.name) && <span className="text-[10.5px] text-warn">{t("scripts.pendingNote")}</span>}
            {err && (
              <button className="text-[10.5px] text-bad truncate max-w-[40%] flex items-center gap-1" onClick={() => err.error?.line && editor.current?.goToLine(err.error.line)}>
                <AlertTriangle size={11} />
                {err.error?.line ? t("scripts.errorAt", { line: err.error.line }) : t("scripts.status.error")}
              </button>
            )}
            <div className="ms-auto flex items-center gap-1">
              {dirty && !buffer.isNew && (
                <button className="btn btn-ghost h-6 text-[11px]" onClick={() => useScripts.getState().set({ buffers: { ...useScripts.getState().buffers, [buffer.path]: { ...buffer, text: buffer.saved } } })}>
                  {t("scripts.revert")}
                </button>
              )}
              {!buffer.isNew && (
                <button className="btn btn-ghost h-6 px-1.5" title={t("tools.files.download")} onClick={() => run(tools.ftpDownload(buffer.path))}>
                  <Download size={13} />
                </button>
              )}
              <button
                className={`btn h-6 px-1.5 ${confirmDelete ? "btn-danger" : "btn-ghost"}`}
                title={t("common.delete")}
                onBlur={() => setConfirmDelete(false)}
                onClick={async () => {
                  if (!confirmDelete) return setConfirmDelete(true);
                  setConfirmDelete(false);
                  const own = scriptsOwner();
                  if (!buffer.isNew && (await run(tools.ftpRemove(buffer.path, false).then(() => true), "tools.files.deleted", { name: buffer.name })) !== true) return;
                  patchScripts(own, (s) => {
                    const buffers = { ...s.buffers };
                    delete buffers[buffer.path];
                    return { buffers, open: null };
                  });
                  if (!buffer.isNew) {
                    markChanged(buffer.name, own);
                    if (own === scriptsOwner()) void reload();
                  }
                }}
              >
                <Trash2 size={13} />
                {confirmDelete && <span className="text-[11px]">{t("tools.files.confirmDelete")}</span>}
              </button>
              <button className="btn btn-primary h-6" disabled={(!dirty && !buffer.isNew) || busy === "save"} title={t("scripts.saveHelp")} onClick={() => void save(buffer.path)}>
                <Save size={13} />
                {t("scripts.save")}
              </button>
            </div>
          </div>
          <div className="flex-1 min-h-0">
            <LuaEditor
              ref={editor}
              label={buffer.name}
              value={buffer.text}
              errorLine={err?.error?.line ?? null}
              onSave={() => void save(buffer.path)}
              onChange={(text) => {
                const s = useScripts.getState();
                const b = s.buffers[buffer.path];
                if (b) s.set({ buffers: { ...s.buffers, [buffer.path]: { ...b, text } } });
              }}
            />
          </div>
        </>
      ) : (
        <div className="flex-1 min-h-0 flex items-center justify-center text-[12px] text-dim">{open ? t("scripts.loading") : t("scripts.pick")}</div>
      )}
      <Output onJump={jump} />
    </>
  );
}

function Output({ onJump }: { onJump: (l: ConsoleLine) => void }) {
  const { t } = useTranslation();
  const all = useScripts((s) => s.lines);
  const filter = useScripts((s) => s.filter);
  const name = useScripts((s) => (s.open ? s.buffers[s.open]?.name : undefined));
  const set = useScripts((s) => s.set);
  const box = useRef<HTMLDivElement>(null);
  const atBottom = useRef(true);
  const lines = useMemo(() => {
    if (filter === "errors") return all.filter((l) => l.error || (l.severity <= 3 && !isEngineInfo(l.text)));
    if (filter === "script" && name) return linesForScript(name, all);
    return all;
  }, [all, filter, name]);

  useEffect(() => {
    const el = box.current;
    if (el && atBottom.current) el.scrollTop = el.scrollHeight;
  }, [lines]);

  return (
    <div className="h-[200px] border-t border-line flex flex-col shrink-0">
      <div className="flex items-center gap-2 px-3 h-8 border-b border-line text-[11.5px] shrink-0">
        <Terminal size={13} className="text-dim" />
        <span className="font-semibold">{t("scripts.output")}</span>
        <div className="seg ms-2">
          <button data-on={filter === "all"} onClick={() => set({ filter: "all" })}>
            {t("scripts.filter.all")}
          </button>
          <button data-on={filter === "script"} disabled={!name} onClick={() => set({ filter: "script" })}>
            {t("scripts.filter.script")}
          </button>
          <button data-on={filter === "errors"} onClick={() => set({ filter: "errors" })}>
            {t("scripts.filter.errors")}
          </button>
        </div>
        <button className="btn btn-ghost h-6 ms-auto text-[11px]" onClick={() => set({ lines: [] })}>
          {t("scripts.clear")}
        </button>
      </div>
      <div
        ref={box}
        className="flex-1 overflow-y-auto py-1 font-mono text-[11.5px] leading-[19px]"
        onScroll={(e) => {
          const el = e.currentTarget;
          atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
        }}
      >
        {lines.length === 0 && <p className="px-3 text-dim font-sans text-[11.5px]">{t("scripts.noOutput")}</p>}
        {lines.map((l) => {
          const jumpable = !!l.error?.script;
          return (
            <div key={l.id} className={`flex gap-3 px-3 ${jumpable ? "cursor-pointer hover:bg-bad/10" : "hover:bg-raised/40"}`} onClick={jumpable ? () => onJump(l) : undefined} title={jumpable ? t("scripts.jump") : undefined}>
              <span className="text-dim num shrink-0">{clock(l.at)}</span>
              <span className={`${l.error ? "text-bad" : isEngineInfo(l.text) ? "text-muted" : sevClass(l.severity)} whitespace-pre-wrap break-all`}>{l.text}</span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ applets tab

async function loadApplets(force = false) {
  const s = useScripts.getState();
  if (s.appletsLoading || (s.applets && !force)) return;
  s.set({ appletsLoading: true, appletsError: null });
  try {
    const applets = await scripting.applets();
    const cur = useScripts.getState();
    cur.set({ applets, appletsLoading: false, applet: cur.applet ?? applets.applets[0]?.file ?? null });
  } catch (e) {
    useScripts.getState().set({ appletsError: errorText(e), appletsLoading: false });
  }
}

function AppletList() {
  const { t } = useTranslation();
  const index = useScripts((s) => s.applets);
  const loading = useScripts((s) => s.appletsLoading);
  const error = useScripts((s) => s.appletsError);
  const selected = useScripts((s) => s.applet);
  const query = useScripts((s) => s.query);
  const allVehicles = useScripts((s) => s.allVehicles);
  const installed = useScripts((s) => s.listing?.scripts);
  const set = useScripts((s) => s.set);
  const vclass = useApp((s) => s.t?.class ?? null);
  const vehicle = appletVehicle(vclass);
  useEffect(() => void loadApplets(), []);
  const list = useMemo(() => filterApplets(index?.applets ?? [], query, allVehicles ? null : vehicle), [index, query, allVehicles, vehicle]);
  const have = new Set(installed?.map((s) => s.name));

  return (
    <>
      <div className="px-2 pb-2">
        <label className="input h-7 flex items-center gap-1.5">
          <Search size={12} className="text-dim shrink-0" />
          <input className="bg-transparent outline-none flex-1 min-w-0 text-[11.5px]" placeholder={t("scripts.searchApplets")} value={query} onChange={(e) => set({ query: e.target.value })} />
          {query && (
            <button onClick={() => set({ query: "" })}>
              <X size={12} className="text-dim" />
            </button>
          )}
        </label>
      </div>
      {vehicle && (
        <div className="px-2 pb-1.5 flex gap-1 text-[10.5px]">
          <button className={`px-1.5 rounded-sm ${!allVehicles ? "bg-primary-soft text-primary" : "text-muted hover:text-fg"}`} onClick={() => set({ allVehicles: false })}>
            {t("scripts.forVehicle", { vehicle: t(`scripts.vehicles.${vehicle}`) })}
          </button>
          <button className={`px-1.5 rounded-sm ${allVehicles ? "bg-primary-soft text-primary" : "text-muted hover:text-fg"}`} onClick={() => set({ allVehicles: true })}>
            {t("scripts.allApplets")}
          </button>
        </div>
      )}
      <div className="flex-1 overflow-y-auto">
        {loading && <p className="px-3 py-2 text-[11.5px] text-dim">{t("scripts.appletsLoading")}</p>}
        {error && (
          <div className="px-3 py-2 text-[11.5px]">
            <p className="text-bad">{t("scripts.appletsFailed", { error })}</p>
            <button className="btn h-6 mt-1.5 text-[11px]" onClick={() => void loadApplets(true)}>
              {t("scripts.retry")}
            </button>
          </div>
        )}
        {list.map((a) => (
          <button key={a.file} onClick={() => set({ applet: a.file })} className={`w-full text-start px-3 py-1.5 border-s-2 ${selected === a.file ? "border-primary bg-raised" : "border-transparent hover:bg-raised/50"}`}>
            <div className="text-[12px] flex items-center gap-2">
              <LibraryBig size={12} className="text-dim shrink-0" />
              <span className="truncate flex-1">{a.title}</span>
              {have.has(a.file) && <span className="text-[10px] text-ok shrink-0">{t("scripts.installed")}</span>}
            </div>
            {a.summary && <div className="ps-5 text-[10.5px] text-dim truncate">{a.summary}</div>}
          </button>
        ))}
        {index && list.length === 0 && <p className="px-3 py-2 text-[11.5px] text-dim">{t("scripts.noApplets")}</p>}
      </div>
      {index && (
        <p className="px-3 py-2 text-[10.5px] text-dim border-t border-line">
          {t("scripts.appletsFrom", { ref: index.git_ref, count: index.applets.length })}
          {index.stale && <span className="text-warn"> · {t("scripts.appletsStale")}</span>}
        </p>
      )}
    </>
  );
}

function AppletView() {
  const { t } = useTranslation();
  const index = useScripts((s) => s.applets);
  const file = useScripts((s) => s.applet);
  const applet: Applet | undefined = index?.applets.find((a) => a.file === file);
  const listing = useScripts((s) => s.listing);
  const busy = useScripts((s) => s.busy);
  const [source, setSource] = useState<{ file: string; text: string } | null>(null);
  const [view, setView] = useState<"doc" | "source">("doc");
  useEffect(() => setView("doc"), [file]);
  if (!index || !applet) return <div className="flex-1 flex items-center justify-center text-[12px] text-dim">{t("scripts.pickApplet")}</div>;
  const installed = listing?.scripts.some((s) => s.name === applet.file);

  const showSource = async () => {
    setView("source");
    if (source?.file === applet.file) return;
    const text = await run(scripting.appletSource(index.git_ref, applet.file));
    if (text !== undefined) setSource({ file: applet.file, text });
  };

  return (
    <div className="flex-1 min-h-0 flex flex-col">
      <div className="flex items-start gap-3 px-6 pt-5 pb-3 border-b border-line">
        <div className="min-w-0">
          <h1 className="text-[17px] font-semibold">{applet.title}</h1>
          <p className="num text-[11px] text-dim mt-0.5">
            {applet.file} · ArduPilot {index.git_ref} · {fmtBytes(applet.size)}
            {applet.vehicles.length > 0 && <> · {applet.vehicles.map((v) => t(`scripts.vehicles.${v}`)).join(", ")}</>}
          </p>
        </div>
        <div className="ms-auto flex gap-1.5 shrink-0 items-center">
          <div className="seg">
            <button data-on={view === "doc"} onClick={() => setView("doc")}>
              {t("scripts.description")}
            </button>
            <button data-on={view === "source"} onClick={() => void showSource()}>
              {t("scripts.source")}
            </button>
          </div>
          <button className="btn btn-ghost" title={t("scripts.onGithub")} onClick={() => void openExternal(appletPage(index.git_ref, applet.file))}>
            <Globe size={13} />
          </button>
          <button
            className="btn btn-primary"
            disabled={!listing || busy === "install"}
            onClick={async () => {
              if (!listing) return;
              const own = scriptsOwner();
              patchScripts(own, () => ({ busy: "install" }));
              const at = await run(scripting.install(index.git_ref, applet.file, listing.dir), "scripts.installedToast", { name: applet.file });
              patchScripts(own, () => ({ busy: null }));
              if (at) {
                markChanged(applet.file, own);
                if (own === scriptsOwner()) void reload();
              }
            }}
          >
            <Download size={13} />
            {installed ? t("scripts.reinstall") : t("scripts.install")}
          </button>
        </div>
      </div>
      {view === "doc" ? (
        <div className="flex-1 overflow-y-auto">
          <div className="max-w-[780px] px-6 py-4">
            {applet.doc ? <Markdown text={applet.doc} skipTitle /> : <p className="text-[12px] text-dim">{t("scripts.noDoc")}</p>}
            <p className="mt-6 text-[11px] text-dim">{t("scripts.appletNote")}</p>
          </div>
        </div>
      ) : (
        <div className="flex-1 min-h-0">
          {source?.file === applet.file ? <LuaEditor value={source.text} onChange={() => {}} readOnly label={applet.file} /> : <p className="p-4 text-[12px] text-dim">{t("scripts.loading")}</p>}
        </div>
      )}
    </div>
  );
}

// ------------------------------------------------------------------ settings

/** What ArduPilot adds once scripting is on. */
const SCR_PARAMS = ["SCR_HEAP_SIZE", "SCR_VM_I_COUNT", "SCR_DEBUG_OPTS"];

function SettingsPanel() {
  const { t } = useTranslation();
  const [touched, setTouched] = useState(false);
  const enable = useParam("SCR_ENABLE");
  const heap = useParam("SCR_HEAP_SIZE");
  const dbg = useParam("SCR_DEBUG_OPTS");
  useAdded(!!enable, SCR_PARAMS);
  const set = useScripts((s) => s.set);
  const firstEnable = useRef(enable);
  const firstHeap = useRef(heap);
  useEffect(() => {
    if (enable !== firstEnable.current || heap !== firstHeap.current) setTouched(true);
  }, [enable, heap]);
  const bits: { bit: number; key: string }[] = [
    { bit: 1, key: "runtimeMsgs" },
    { bit: 0, key: "noScriptsMsg" },
    { bit: 4, key: "noPrearm" },
  ];
  return (
    <aside className="w-[340px] border-s border-line bg-panel flex flex-col shrink-0">
      <div className="flex items-center gap-2 px-3 h-9 border-b border-line">
        <Cpu size={13} className="text-primary" />
        <span className="text-[12.5px] font-semibold flex-1">{t("scripts.settings.title")}</span>
        <button className="btn btn-ghost h-6 px-1.5" onClick={() => set({ settingsOpen: false })}>
          <X size={14} />
        </button>
      </div>
      <div className="flex-1 overflow-y-auto">
        {enable === undefined ? (
          <p className="p-3 text-[12px] text-dim">{t("scripts.noScripting")}</p>
        ) : (
          <>
            <ParamSeg
              name="SCR_ENABLE"
              label={t("scripts.settings.enable")}
              help={t("setup.rebootNeeded")}
              options={[
                { v: 0, label: t("scripts.off") },
                { v: 1, label: "Lua" },
              ]}
            />
            <ParamNumber name="SCR_HEAP_SIZE" label={t("scripts.settings.heap")} help={t("scripts.settings.heapHelp")} unit="KB" scale={1 / 1024} step={16} min={1} max={2048} />
            <ParamNumber name="SCR_VM_I_COUNT" label={t("scripts.settings.vmCount")} help={t("scripts.settings.vmCountHelp")} step={1000} min={1000} max={1000000} />
            {dbg !== undefined &&
              bits.map((b) => (
                <Row key={b.bit} label={t(`scripts.settings.debug.${b.key}`)} name="SCR_DEBUG_OPTS">
                  <input
                    type="checkbox"
                    className="accent-[var(--primary)]"
                    checked={(dbg & (1 << b.bit)) !== 0}
                    onChange={(e) => void setParamBit("SCR_DEBUG_OPTS", b.bit, e.target.checked, null)}
                  />
                </Row>
              ))}
            {touched && (
              <div className="m-3 p-2.5 rounded border border-primary/40 bg-primary-soft text-[11.5px] flex items-center gap-2">
                <span className="flex-1">{t("scripts.settings.rebootToApply")}</span>
                <RebootButton />
              </div>
            )}
            <p className="px-3 py-3 text-[11px] text-dim">{t("scripts.settings.note")}</p>
          </>
        )}
      </div>
    </aside>
  );
}
