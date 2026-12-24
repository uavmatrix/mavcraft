// Full parameter list: groups on the left, a filterable table on the right.
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { rowWindow } from "../lib/rowWindow";
import { useTranslation } from "react-i18next";
import { SetupVehicleBar } from "../components/SetupVehicleBar";
import { VehicleParamsGate } from "../components/VehicleParamsLoading";
import { FrameRebootNotice } from "../components/FrameRebootNotice";
import { shownSysid, useShownSysid } from "../lib/fleet";
import { BookOpen, FileDiff, RefreshCw, RotateCcw, Save, Puzzle, Search, Sparkles, X } from "lucide-react";
import { forgetStaged, takeStaged, useParamStage } from "../lib/ai/stage";
import { vehicleKey } from "../lib/ai/context";
import { core, type Param } from "../lib/core";
import { run } from "../lib/actions";
import { isMobile } from "../lib/platform";
import { useApp } from "../lib/store";
import { guard } from "../lib/safety";
import { mayWrite, okOutsideRange } from "../lib/paramRange";
import { checkWrite, loadPx4Meta, unitLabel, usePx4Meta } from "../lib/px4";
import { typedParam } from "../lib/paramTyped";
import { ConfirmButton } from "../components/VehicleActions";
import { paramAlias } from "../lib/paramNames";
import { devIdClass as devCls, describeDevId } from "../lib/devId";
import { bitList, docFor, enumOption, hasBit, loadArduPilotDocs, searchText, useParamDocs, valueLabel, valueList, type Doc, type Docs } from "../lib/paramDocs";
import { holdFor, idLast, parseParamFile, sameValue as sameF32, type ParamFile } from "../lib/paramFile";
import { useParamEdits, withoutWritten } from "../lib/paramDraft";
import { CHANGE_KINDS, changedWhen, changeKind, holds, type ChangeKind } from "../lib/paramEdits";
import { ParamDetails } from "../components/params/ParamDetails";
import { NeedVehicle } from "./tools/common";
import { ParamCompare } from "../components/params/ParamCompare";

/** Equal within float32 rounding (values travel as f32). */
export const sameValue = sameF32;

/** Group key for the "changed" filter in the group list. */
const MODIFIED = "\u0000modified";
/** Group keys for its three parts. */
const CHANGED_BY: Record<ChangeKind, string> = { byYou: "\u0000byYou", sensors: "\u0000sensors", other: "\u0000other" };

export function groupOf(name: string) {
  const i = name.indexOf("_");
  return i > 0 ? name.slice(0, i) : name;
}

export function fmtParam(p: Param) {
  const isInt = p.ptype !== 9 && p.ptype !== 10;
  return isInt ? String(Math.round(p.value)) : String(+p.value.toPrecision(7));
}

/**
 * `windowed`: in a page window (lib/pageWindows.ts), where the filter is this window's own.
 * `filter`: a filter a link in that window asked for (lib/pageNav.ts), applied again on each new `filterSeq`.
 */
/**
 * The search matches this name (or its alias). Case is ignored, since some
 * autopilots (ACFLY: "Lk_SysId") use mixed case; "A|B" matches either.
 */
export function nameMatches(name: string, query: string): boolean {
  const names = [name, paramAlias(name)?.name].filter((n): n is string => !!n).map((n) => n.toUpperCase());
  return query
    .split("|")
    .filter(Boolean)
    .some((q) => names.some((n) => n.includes(q)));
}

/** Height of one parameter row, px: the same for editable, drop-down and read-only rows. */
const ROW_H = 27;

type ParamsViewProps = { windowed?: boolean; filter?: string; filterSeq?: number };

export function ParamsView(props: ParamsViewProps = {}) {
  return (
    <div className="absolute inset-0 flex flex-col bg-bg">
      <SetupVehicleBar />
      {/* The whole body mounts per drone: its scroller, observers and edits start afresh. */}
      <VehicleParamsGate>
        <FrameRebootNotice className="mx-3 mt-2 shrink-0" />
        <ParamsBody {...props} />
      </VehicleParamsGate>
    </div>
  );
}

function ParamsBody({ windowed = false, filter, filterSeq }: ParamsViewProps) {
  const { t } = useTranslation();
  const params = useApp((s) => s.params);
  const progress = useApp((s) => s.paramProgress);
  const vehicle = useApp((s) => s.vehicleSeen);
  const [group, setGroup] = useState<string | null>(null);
  // The main window's filter is shared with the palette ("Find parameter"); a pop-out's copy of it
  // is sent to the main window (lib/windowBridge.ts), so a page window keeps its own.
  const sharedQ = useApp((s) => s.paramFilter);
  const [ownQ, setOwnQ] = useState(filter ?? "");
  // A link's filter searches every parameter, not only the group picked before.
  useEffect(() => {
    if (filter === undefined) return;
    setOwnQ(filter);
    setGroup(null);
  }, [filter, filterSeq]);

  const q = windowed ? ownQ : sharedQ;
  const setQ = (v: string) => (windowed ? setOwnQ(v) : useApp.getState().set({ paramFilter: v }));
  // Values typed for one drone never carry over to another: a switch drops them
  // (the assistant's staged values come back below if they were checked for this one).
  // Either the drone the bar names or the one whose values are listed.
  const shown = useShownSysid();
  const listed = useApp((s) => s.t?.sysid);
  const shownId = `${shown}:${listed}`;
  // Kept while another view is open, until they are written or discarded.
  const [edits, setEdits] = useParamEdits(shownId);
  // Values the user staged from an assistant card arrive as unsaved edits;
  // only Write sends them, like a typed edit.
  const staged = useParamStage((s) => s.pending);
  const fromAssistant = useParamStage((s) => s.fromAssistant);
  const stagedBy = useParamStage((s) => s.sources);
  const vkey = useApp((s) => vehicleKey(s));
  useEffect(() => {
    // Only values checked against this vehicle; takeStaged drops the rest.
    const got = takeStaged(vkey);
    if (!Object.keys(got).length) return;
    setEdits((e) => ({ ...e, ...Object.fromEntries(Object.entries(got).map(([k, v]) => [k, String(v)])) }));
    // Another group would hide the staged rows that Write still includes.
    setGroup(null);
  }, [staged, vkey]);
  // A suggestion was checked against one vehicle: it leaves the edits when that vehicle goes.
  useEffect(() => {
    const other = Object.entries(useParamStage.getState().fromAssistant).filter(([, v]) => v !== vkey);
    if (!other.length) return;
    setEdits((e) => {
      const next = { ...e };
      for (const [name] of other) delete next[name];
      return next;
    });
    for (const [name] of other) forgetStaged(name);
  }, [vkey]);
  // Drop the "from assistant" mark once its edit is written or discarded.
  // Only names already seen in edits count: the staged value lands one
  // render after it is taken.
  const seenStaged = useRef(new Set<string>());
  useEffect(() => {
    for (const name of Object.keys(fromAssistant)) {
      if (edits[name] !== undefined) seenStaged.current.add(name);
      else if (seenStaged.current.delete(name)) forgetStaged(name);
    }
  }, [edits, fromAssistant]);
  const defaults = useApp((s) => s.paramDefaults);
  const changed = useApp((s) => s.paramsChanged);
  const paramEdits = useApp((s) => s.paramEdits);
  /** Forget what was typed for `name`: the field shows the vehicle's value again. After a write (`sent`), only if nothing else was typed since. */
  const dropEdit = (name: string, sent?: string) => {
    setEdits((e) => Object.fromEntries(Object.entries(e).filter(([k, v]) => k !== name || (sent !== undefined && v !== sent))));
    setTyping((now) => (now === name ? null : now));
  };
  const [selected, setSelected] = useState<Set<string>>(new Set());
  /** The drop-down whose value is being typed instead: the docs don't name every value it takes. */
  const [typing, setTyping] = useState<string | null>(null);
  /** A refresh requested from this button is still running. */
  const [refreshing, setRefreshing] = useState(false);
  /** Any full download is running: ours, or the one started on connect. */
  const busy = refreshing || !!progress;
  const refresh = async () => {
    setRefreshing(true);
    try {
      await run(core.refreshParams());
    } finally {
      setRefreshing(false);
    }
  };
  const hasDefaults = Object.keys(defaults).length > 0;
  // Descriptions, units, ranges, value names and bits: PX4 ships them (loaded
  // on first use); ArduPilot's come per vehicle type and release from the core.
  const fw = useApp((s) => s.t?.firmware);
  const sysid = useApp((s) => s.t?.sysid);
  const haveParams = Object.keys(params).length > 0;
  useEffect(() => {
    if (fw === "px4") void loadPx4Meta();
    if (fw === "ardupilot" && sysid && haveParams) void loadArduPilotDocs(`${sysid}:${fw}`);
  }, [fw, sysid, haveParams]);
  const px4Meta = usePx4Meta((s) => s.params);
  const apDocs = useParamDocs();
  const docs: Docs | null = fw === "px4" ? px4Meta : fw === "ardupilot" ? apDocs.params : null;
  const docsLabel =
    fw === "px4"
      ? px4Meta
        ? "PX4"
        : undefined
      : apDocs.key
        ? t(`paramDocs.source.${apDocs.source}`, {
            release: apDocs.key.replace("-", " "),
          })
        : undefined;
  const [focus, setFocus] = useState<string | null>(null);
  const [compare, setCompare] = useState<{
    name: string;
    file: ParamFile;
  } | null>(null);

  const all = useMemo(() => Object.values(params).sort((a, b) => a.name.localeCompare(b.name)), [params]);
  /** Docs per parameter, including ones found under a renamed parameter's other name. */
  const docOf = useMemo(() => {
    const cache = new Map<string, Doc | undefined>();
    return (name: string) => {
      if (!cache.has(name)) cache.set(name, docFor(docs, name));
      return cache.get(name);
    };
  }, [docs]);
  const meta = docs;
  const groups = useMemo(() => {
    const m = new Map<string, number>();
    for (const p of all) m.set(groupOf(p.name), (m.get(groupOf(p.name)) ?? 0) + 1);
    return [...m.entries()];
  }, [all]);
  const query = q.trim().toUpperCase().replace(/\s+/g, "_");
  /** The changed parameters, and whether the user, a calibration or something else changed them. */
  const kinds = useMemo(() => {
    const m = new Map<string, ChangeKind>();
    for (const p of all) {
      const kind = changeKind(p, { def: defaults[p.name], written: changed[p.name], edit: paramEdits[p.name], doc: docOf(p.name) });
      if (kind) m.set(p.name, kind);
    }
    return m;
  }, [all, defaults, changed, paramEdits, docOf]);
  const countOf = (kind: ChangeKind) => [...kinds.values()].filter((k) => k === kind).length;
  const inGroup = (p: Param) => {
    if (!group) return true;
    const kind = kinds.get(p.name);
    if (group === MODIFIED) return !!kind;
    return CHANGE_KINDS.some((k) => CHANGED_BY[k] === group) ? !!kind && CHANGED_BY[kind] === group : groupOf(p.name) === group;
  };
  const words = q.trim().toLowerCase();
  const rows = all.filter((p) => inGroup(p) && (!query || nameMatches(p.name, query) || (words.length > 2 && searchText(docOf(p.name)).includes(words))));
  // The user's own changes, newest first.
  if (group === CHANGED_BY.byYou) rows.sort((a, b) => paramEdits[b.name].atMs - paramEdits[a.name].atMs);
  // "Changed" lists its three parts one after the other, each under its heading.
  const sections = group === MODIFIED ? CHANGE_KINDS.map((kind) => ({ kind, of: rows.filter((p) => kinds.get(p.name) === kind) })).filter((s) => s.of.length || s.kind === "byYou") : null;
  sections?.[0]?.of.sort((a, b) => paramEdits[b.name].atMs - paramEdits[a.name].atMs);
  const lines: (Param | { kind: ChangeKind; count: number })[] = sections ? sections.flatMap((s) => [{ kind: s.kind, count: s.of.length }, ...s.of]) : rows;
  /** The column with the value from before the user's change. */
  const showBefore = (group === MODIFIED || group === CHANGED_BY.byYou) && countOf("byYou") > 0;
  const ptypeOf = (name: string) => params[name]?.ptype;
  /** Write one value after checking it against the metadata. */
  const write = async (name: string, v: number) => {
    const m = docOf(name);
    const target = shownSysid();
    if (!(await mayWrite(name, v, fw, m, ptypeOf(name)))) return false;
    const ok =
      (await run(core.setParam(name, v, target), "params.saved", {
        name,
        value: v,
      })) !== undefined;
    if (ok && m?.r) useApp.getState().toast("warn", t("paramDocs.rebootAfter"));
    return ok;
  };
  /** What a batch did: how many were stored, and whether one of them waits for a reboot. */
  const report = (done: string[], key: string) => {
    if (!done.length) return;
    useApp.getState().toast("ok", t(key, { count: done.length }));
    if (done.some((n) => docOf(n)?.r)) useApp.getState().toast("warn", t("paramDocs.rebootAfter"));
  };
  const loadFile = async () => {
    const r = await run(core.paramFileOpen());
    if (!r) return;
    const file = parseParamFile(r[1]);
    if (!file.values.size) useApp.getState().toast("warn", t("paramDocs.fileEmpty", { name: r[0] }));
    else setCompare({ name: r[0], file });
  };
  // Only the rows in view (and some either side) are rendered: all of them at
  // once made the page slow to open.
  const scroller = useRef<HTMLDivElement>(null);
  const [view, setView] = useState({ top: 0, h: 0 });
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    let raf = 0;
    const measure = () => {
      raf = 0;
      setView((v) => (v.top === el.scrollTop && v.h === el.clientHeight ? v : { top: el.scrollTop, h: el.clientHeight }));
    };
    const onScroll = () => {
      if (!raf) raf = requestAnimationFrame(measure);
    };
    measure();
    el.addEventListener("scroll", onScroll, { passive: true });
    const ro = new ResizeObserver(onScroll);
    ro.observe(el);
    return () => {
      cancelAnimationFrame(raf);
      el.removeEventListener("scroll", onScroll);
      ro.disconnect();
    };
  }, [all.length > 0, compare]);
  // Every row is ROW_H tall (set on the row), so the spacers stand in for exactly the rows left out.
  const rowH = ROW_H;
  const win = rowWindow(view.top, view.h, rowH, lines.length);
  // Never the stored fence and rally counts: their default of 0 deletes the points.
  // Nor what only the drone writes, such as sensor ids: it refuses the write.
  const resettable = (n: string) => defaults[n] !== undefined && params[n] && holdFor(n, docOf(n)) !== "readOnly" && !holds(params[n].value, defaults[n]);
  const toReset = [...selected].filter(resettable);
  const allShownSelected = rows.length > 0 && rows.every((p) => selected.has(p.name));
  const toggle = (name: string) => {
    const next = new Set(selected);
    if (next.has(name)) next.delete(name);
    else next.add(name);
    setSelected(next);
  };
  const resetOne = async (p: Param, def: number) => {
    const ok = await run(core.setParam(p.name, def, shownSysid()), "params.saved", { name: p.name, value: fmtParam({ ...p, value: def }) });
    if (ok !== undefined && docOf(p.name)?.r) useApp.getState().toast("warn", t("paramDocs.rebootAfter"));
  };
  const resetParams = async (names: string[]) => {
    // The whole batch goes to the drone it started on; it stops if that changes.
    const target = shownSysid();
    // Many values at once while armed: asked first, as a parameter file is.
    if (names.length > 1 && !(await guard({ kind: "params", count: names.length }, () => {}))) return;
    const done: string[] = [];
    for (const name of names) {
      if (shownSysid() !== target) break;
      if ((await run(core.setParam(name, defaults[name], target))) !== undefined) done.push(name);
    }
    setSelected(new Set());
    report(done, "params.resetCount");
  };
  /** The number typed for `name`; NaN when it is none. */
  const typed = (name: string) => typedParam(edits[name], ptypeOf(name));
  const pending = idLast(
    Object.keys(edits).filter((k) => params[k] && typed(k) !== params[k].value && edits[k].trim() !== ""),
    (k) => k,
  );

  const writeAll = async () => {
    // The whole batch goes to the drone it started on; it stops if that changes.
    const target = shownSysid();
    const list = pending.map((name) => ({ name, value: typed(name) }));
    if (!(await okOutsideRange(list, fw, docOf, ptypeOf))) return;
    // Many values at once while armed: asked first, as a parameter file is.
    if (pending.length > 1 && !(await guard({ kind: "params", count: pending.length }, () => {}))) return;
    const done: string[] = [];
    // Edits that were refused (bad value) or failed stay staged and are named,
    // so a value the user typed is never dropped without a word. If the shown
    // drone changes mid-batch this page is remounted for the new drone, so the
    // rest can't stay staged; the warning still names them.
    const kept: Record<string, string> = {};
    for (const name of pending) {
      if (shownSysid() !== target) {
        kept[name] = edits[name];
        continue;
      }
      const v = typed(name);
      const bad = checkWrite(fw, docOf(name), v, params[name]?.ptype);
      if (!isFinite(v) || (bad && bad !== "unusual")) {
        kept[name] = edits[name];
        continue;
      }
      if ((await run(core.setParam(name, v, target))) !== undefined) done.push(name);
      else kept[name] = edits[name];
    }
    // Also when the page was left meanwhile, and without touching what was typed since.
    setEdits((now) => withoutWritten(now, edits, kept));
    report(done, "params.writtenCount");
    const left = Object.keys(kept);
    const noNumber = left.filter((n) => isNaN(typedParam(kept[n], ptypeOf(n))));
    if (noNumber.length) useApp.getState().toast("warn", `${noNumber.join(", ")}: ${t("params.notNumber")}`);
    if (left.length) useApp.getState().toast("warn", t("params.notWritten", { names: left.join(", ") }));
  };

  return (
      <div className="flex-1 min-h-0 flex relative">
      {compare ? (
        <ParamCompare
          fileName={compare.name}
          file={compare.file}
          params={params}
          docs={docs}
          docOf={docOf}
          firmware={fw}
          canWrite={vehicle}
          fmt={(v, name) =>
            fmtParam({
              ...(params[name] ?? { name, ptype: 9, index: 0 }),
              value: v,
            })
          }
          onClose={() => setCompare(null)}
        />
      ) : (
        <>
          <div data-side-nav className="w-[200px] border-e border-line overflow-y-auto py-2">
            <h5 className="px-3 pb-1 text-[10.5px] font-semibold text-dim uppercase tracking-wider">{t("params.groups")}</h5>
            <GroupItem label={t("params.all")} count={all.length} on={!group} onClick={() => setGroup(null)} />
            <GroupItem label={t("params.modified")} count={kinds.size} on={group === MODIFIED} onClick={() => setGroup(MODIFIED)} tone="warn" />
            {CHANGE_KINDS.map((k) => (
              <GroupItem
                key={k}
                sub
                label={t(`params.${k}`)}
                title={t(`params.${k}Hint`)}
                count={countOf(k)}
                on={group === CHANGED_BY[k]}
                onClick={() => setGroup(CHANGED_BY[k])}
                tone={k === "byYou" ? "warn" : undefined}
              />
            ))}
            <div className="h-px bg-line/60 mx-3 my-1.5" />
            {groups.map(([g, n]) => (
              <GroupItem key={g} label={g} count={n} on={group === g} onClick={() => setGroup(g)} />
            ))}
          </div>
          <div className="flex-1 flex flex-col min-w-0">
            {/* The search box gives way first, then a second line starts: Write is always in view. */}
            <div className="flex flex-wrap justify-end items-center gap-2 px-3 rail-pad-3 py-2 border-b border-line whitespace-nowrap [&_.btn]:shrink-0" data-toolbar>
              <div className="relative basis-[150px] min-w-[150px] grow-9999 max-w-[280px]">
                <Search size={13} className="absolute start-2 top-[7px] text-dim" />
                <input className="input w-full ps-7" placeholder={t("params.search")} value={q} onChange={(e) => setQ(e.target.value)} autoFocus={!isMobile} />
              </div>
              <span className="text-xs text-dim num">{t("params.shown", { shown: rows.length, total: all.length })}</span>
              {docsLabel && (
                <span className="inline-flex items-center gap-1 text-[11px] text-dim basis-0 grow-99 max-w-max overflow-hidden" title={t("paramDocs.docsHint")}>
                  <BookOpen size={12} className="shrink-0" /> <span className="truncate">{docsLabel}</span>
                </span>
              )}
              {fw === "ardupilot" && apDocs.loading && <span className="text-[11px] text-dim">{t("paramDocs.loadingDocs")}</span>}
              <span className="flex-1" />
              {progress && (
                <span className="text-xs text-warn">
                  {t("params.loading", {
                    received: progress.received,
                    total: progress.total || "?",
                  })}
                </span>
              )}
              {selected.size > 0 && (
                <>
                  <span className="text-xs text-muted num">{t("params.selected", { count: selected.size })}</span>
                  <ConfirmButton
                    className="btn"
                    disabled={!toReset.length || !vehicle}
                    confirmText={t("params.resetConfirm", {
                      count: toReset.length,
                    })}
                    onConfirm={() => void resetParams(toReset)}
                  >
                    <RotateCcw size={13} /> {t("params.resetSelected", { count: toReset.length })}
                  </ConfirmButton>
                  <button className="btn btn-ghost" onClick={() => setSelected(new Set())}>
                    {t("params.clearSelection")}
                  </button>
                </>
              )}
              <button className="btn" disabled={!vehicle || busy} onClick={() => void refresh()}>
                <RefreshCw size={13} className={busy ? "animate-spin" : ""} /> {t("params.refresh")}
              </button>
              <button className="btn" disabled={!all.length} title={t("paramDocs.compareHint")} onClick={() => void loadFile()}>
                <FileDiff size={13} /> {t("paramDocs.loadFile")}
              </button>
              <button className="btn" disabled={!all.length} onClick={() => run(core.saveParams(selected.size ? [...selected] : undefined), undefined)}>
                <Save size={13} /> {selected.size ? t("paramDocs.saveSelected", { count: selected.size }) : t("params.saveFile")}
              </button>
              <button className="btn btn-primary" disabled={!pending.length} onClick={writeAll}>
                {t("params.write", { count: pending.length })}
              </button>
            </div>
            {all.length === 0 ? (
              vehicle ? <p className="p-4 text-sm text-dim">{t("params.waiting")}</p> : <NeedVehicle text={t("params.notLoaded")} />
            ) : (
              <div ref={scroller} className="flex-1 overflow-y-auto">
                <table className="rail-table w-full border-collapse text-[11.5px]">
                  <thead className="sticky top-0 bg-bg z-10">
                    <tr className="text-start text-[10.5px] text-dim">
                      <th className="font-medium ps-3 py-1.5 border-b border-line w-[30px]">
                        <input
                          type="checkbox"
                          className="accent-(--primary) align-middle"
                          title={t("params.selectShown")}
                          checked={allShownSelected}
                          onChange={() => {
                            const next = new Set(selected);
                            for (const p of rows) allShownSelected ? next.delete(p.name) : next.add(p.name);
                            setSelected(next);
                          }}
                        />
                      </th>
                      <th className="font-medium px-3 py-1.5 border-b border-line w-[240px]">{t("params.name")}</th>
                      <th className="font-medium px-3 py-1.5 border-b border-line w-[160px]">{t("params.value")}</th>
                      <th className="font-medium px-3 py-1.5 border-b border-line w-[150px]" title={hasDefaults ? undefined : t("params.noDefaults")}>
                        {t("params.default")}
                      </th>
                      {showBefore && <th className="font-medium px-3 py-1.5 border-b border-line w-[230px]">{t("params.before")}</th>}
                      {meta ? (
                        <>
                          <th className="font-medium px-3 py-1.5 border-b border-line w-[60px]">{t("params.unit")}</th>
                          <th className="font-medium px-3 py-1.5 border-b border-line">{t("params.description")}</th>
                        </>
                      ) : (
                        <th className="font-medium px-3 py-1.5 border-b border-line">{t("params.type")}</th>
                      )}
                    </tr>
                  </thead>
                  <tbody>
                    {win.start > 0 && <tr aria-hidden style={{ height: win.start * rowH }} />}
                    {lines.slice(win.start, win.end).map((p) => {
                      if ("kind" in p)
                        return (
                          <tr key={p.kind} style={{ height: ROW_H }} data-section={p.kind}>
                            <td colSpan={(meta ? 6 : 5) + (showBefore ? 1 : 0)} className="px-3 py-0.5 border-b border-line bg-panel max-w-0 truncate">
                              <span className={`font-semibold ${p.kind === "byYou" ? "text-warn" : ""}`}>{t(`params.${p.kind}`)}</span>
                              <span className="num text-dim mx-2">{p.count}</span>
                              <span className="text-dim">{t(p.count ? `params.${p.kind}Hint` : "params.byYouEmpty")}</span>
                            </td>
                          </tr>
                        );
                      const edited = edits[p.name] !== undefined && typed(p.name) !== p.value;
                      const def = defaults[p.name];
                      const kind = kinds.get(p.name);
                      const mine = kind === "byYou" ? paramEdits[p.name] : undefined;
                      const canReset = resettable(p.name);
                      const m = docOf(p.name);
                      return (
                        <tr
                          key={p.name}
                          data-row
                          style={{ height: ROW_H }}
                          className={`${focus === p.name ? "bg-primary/15" : mine ? "bg-warn/13 hover:bg-warn/20" : selected.has(p.name) ? "bg-raised/70" : "hover:bg-raised/60"} cursor-default`}
                          onClick={(e) => {
                            if (!(e.target as HTMLElement).closest("input,select,button")) setFocus(focus === p.name ? null : p.name);
                          }}
                        >
                          <td className={`ps-3 py-0.5 border-b border-line/40 ${mine ? "shadow-[inset_2px_0_0_var(--warn)]" : kind ? "shadow-[inset_2px_0_0_var(--line)]" : ""}`}>
                            <input type="checkbox" className="accent-(--primary) align-middle" checked={selected.has(p.name)} onChange={() => toggle(p.name)} />
                          </td>
                          <td
                            className={`px-3 py-0.5 border-b border-line/40 num select-text ${mine ? "text-warn" : ""}`}
                            title={mine ? t("params.wasBefore", { value: fmtParam({ ...p, value: mine.old }), when: changedWhen(mine.atMs) }) : changed[p.name] ? t("params.changedHint") : undefined}
                          >
                            {p.name}
                          </td>
                          <td className="px-3 py-0.5 border-b border-line/40">
                            {m?.ro ? (
                              <span className="num text-muted inline-block w-[130px] text-end pe-2">{fmtParam(p)}</span>
                            ) : m?.v && !m.b && edited && typing !== p.name ? (
                              <span className="inline-flex items-center gap-1 h-[22px] w-[130px] rounded-[5px] border border-warn text-warn num px-2 justify-end" data-staged>
                                {edits[p.name]}
                                {valueLabel(m, Number(edits[p.name])) && <span className="text-[10.5px] text-dim truncate">· {valueLabel(m, Number(edits[p.name]))}</span>}
                                <button
                                  className="ms-auto h-4 w-4 grid place-items-center text-dim hover:text-fg"
                                  title={t("ai.unstage")}
                                  onClick={() => dropEdit(p.name)}
                                >
                                  <X size={11} />
                                </button>
                              </span>
                            ) : m?.v && !m.b && typing !== p.name ? (
                              <EnumCell meta={m} value={p.value} fmt={(v) => fmtParam({ ...p, value: v })} onPick={(v) => void write(p.name, v)} onType={() => setTyping(p.name)} />
                            ) : (
                              <input
                                className={`input h-[22px] w-[130px] num text-end ${edited ? "border-warn text-warn" : ""}`}
                                value={edits[p.name] ?? fmtParam(p)}
                                autoFocus={typing === p.name}
                                onFocus={(e) => typing === p.name && e.currentTarget.select()}
                                onBlur={() => {
                                  if (typing !== p.name) return;
                                  setTyping(null);
                                  if (edits[p.name]?.trim() === "") dropEdit(p.name);
                                }}
                                onChange={(e) =>
                                  setEdits({
                                    ...edits,
                                    [p.name]: e.target.value,
                                  })
                                }
                                onKeyDown={async (e) => {
                                  // An emptied field means "no change", never 0: Number("") is 0.
                                  if (e.key === "Enter" && edits[p.name]?.trim() === "") {
                                    dropEdit(p.name);
                                    return;
                                  }
                                  if (e.key === "Enter" && edited) {
                                    const v = typed(p.name);
                                    if (isNaN(v)) useApp.getState().toast("warn", t("params.notNumber"));
                                    else if (await write(p.name, v)) dropEdit(p.name, edits[p.name]);
                                  }
                                  if (e.key === "Escape") dropEdit(p.name);
                                }}
                              />
                            )}
                          </td>
                          <td className="px-3 py-0.5 border-b border-line/40 num text-dim">
                            <span className="inline-flex items-center gap-1.5">
                              {edited && fromAssistant[p.name] && (
                                <span
                                  className="inline-flex items-center gap-1 whitespace-nowrap rounded-[4px] border border-primary/50 text-primary px-1.5 text-[10.5px] font-sans"
                                  title={stagedBy[p.name] ? t("plugins.proposal.stagedHint", { plugin: stagedBy[p.name] }) : t("ai.stagedHint")}
                                  data-from-assistant
                                >
                                  {stagedBy[p.name] ? <Puzzle size={10} /> : <Sparkles size={10} />}
                                  {stagedBy[p.name] ?? t("ai.staged")}
                                </span>
                              )}
                              <span className="w-[86px] text-end">{def === undefined ? "—" : fmtParam({ ...p, value: def })}</span>
                              {canReset && (
                                <button
                                  className="h-5 w-5 grid place-items-center rounded-sm text-muted hover:text-fg hover:bg-raised disabled:opacity-40"
                                  disabled={!vehicle}
                                  title={t("params.resetOne", {
                                    value: fmtParam({ ...p, value: def }),
                                  })}
                                  onClick={() => void resetOne(p, def)}
                                >
                                  <RotateCcw size={11} />
                                </button>
                              )}
                            </span>
                          </td>
                          {showBefore && (
                            <td className="px-3 py-0.5 border-b border-line/40 max-w-0" data-before>
                              {mine && (
                                <div className="flex gap-1 whitespace-nowrap">
                                  <span className="num truncate">{(m?.v && !m.b && valueLabel(m, mine.old)) || fmtParam({ ...p, value: mine.old })}</span>
                                  <span className="text-dim shrink-0">· {changedWhen(mine.atMs)}</span>
                                </div>
                              )}
                            </td>
                          )}
                          {meta ? (
                            <>
                              <td className="px-3 py-0.5 border-b border-line/40 text-dim">{unitLabel(m?.u)}</td>
                              <td className="px-3 py-0.5 border-b border-line/40 text-muted max-w-0 truncate" title={describe(m)}>
                                {m?.s ?? ""}
                                {m?.b && p.value ? <span className="text-dim"> · {bitNames(m, p.value)}</span> : null}
                                {devCls(p.name) && p.value ? <span className="text-dim"> · {describeDevId(p.value, devCls(p.name)!, t)}</span> : null}
                                {m?.r ? <span className="text-warn"> · {t("params.reboot")}</span> : null}
                              </td>
                            </>
                          ) : (
                            <td className="px-3 py-0.5 border-b border-line/40 text-dim">
                              {t(`params.types.${p.ptype}`, {
                                defaultValue: String(p.ptype),
                              })}
                            </td>
                          )}
                        </tr>
                      );
                    })}
                    {win.end < lines.length && <tr aria-hidden style={{ height: (lines.length - win.end) * rowH }} />}
                  </tbody>
                </table>
                {group === CHANGED_BY.byYou && countOf("byYou") === 0 && <p className="p-4 text-sm text-dim">{t("params.byYouEmpty")}</p>}
              </div>
            )}
          </div>
          {focus && params[focus] && (
            <ParamDetails
              key={focus}
              param={params[focus]}
              doc={docOf(focus)}
              def={defaults[focus]}
              docsLabel={docsLabel}
              canWrite={vehicle}
              fmt={(v) => fmtParam({ ...params[focus], value: v })}
              onWrite={(v) => void write(focus, v)}
              onClose={() => setFocus(null)}
            />
          )}
        </>
      )}
      </div>
  );
}

/** Names of the bits set in a bitmask value. */
function bitNames(m: Doc, v: number): string {
  return bitList(m)
    .filter((b) => hasBit(v, b.bit))
    .map((b) => b.label)
    .join(", ");
}

/** Tooltip: long description, range and default. */
function describe(m?: Doc): string | undefined {
  if (!m) return undefined;
  const range = m.min !== undefined || m.max !== undefined ? `\n[${m.min ?? "…"} … ${m.max ?? "…"}]` : "";
  return `${m.s ?? ""}${m.l ? `\n\n${m.l}` : ""}${range}`;
}

/** The option that opens a text field for a value the docs don't name. */
const TYPE_IT = "type";

function EnumCell({ meta, value, fmt, onPick, onType }: { meta: Doc; value: number; fmt: (v: number) => string; onPick: (v: number) => void; onType: () => void }) {
  const { t } = useTranslation();
  const list = valueList(meta);
  const opts = list.map((o) => [String(o.v), o.label] as const);
  const known = enumOption(list, value);
  return (
    <select
      className="input h-[22px] w-[130px] pe-5 text-[11.5px]"
      value={known ? String(known.v) : value}
      onChange={(e) => (e.target.value === TYPE_IT ? onType() : onPick(Number(e.target.value)))}
    >
      {!known && <option value={value}>{fmt(value)}</option>}
      {opts.map(([k, label]) => (
        <option key={k} value={k}>
          {label}
        </option>
      ))}
      <option value={TYPE_IT}>{t("params.typeValue")}</option>
    </select>
  );
}

function GroupItem({ label, title, count, on, onClick, tone, sub }: { label: string; title?: string; count: number; on: boolean; onClick: () => void; tone?: "warn"; sub?: boolean }) {
  return (
    <button
      onClick={onClick}
      title={title}
      className={`w-[calc(100%-12px)] mx-1.5 flex justify-between gap-2 text-start ${sub ? "ps-5 pe-2" : "px-2"} py-[3px] rounded-sm text-[11.5px] ${on ? "bg-raised text-fg" : "text-muted hover:text-fg"}`}
    >
      <span className={tone === "warn" && count > 0 ? "text-warn" : ""}>{label}</span>
      <span className="text-dim num">{count}</span>
    </button>
  );
}
