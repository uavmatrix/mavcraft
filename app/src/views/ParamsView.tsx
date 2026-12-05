// Full parameter list: groups on the left, a filterable table on the right.
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { RefreshCw, RotateCcw, Save, Search } from "lucide-react";
import { core, type Param } from "../lib/core";
import { run } from "../lib/actions";
import { useApp } from "../lib/store";
import { bitsSet, checkValue, loadPx4Meta, unitLabel, usePx4Meta, type ParamMeta } from "../lib/px4";
import { ConfirmButton } from "../components/VehicleActions";
import { paramAlias } from "../lib/paramNames";

/** Equal within float32 rounding (values travel as f32). */
export const sameValue = (a: number, b: number) => Math.abs(a - b) <= 1e-6 * Math.max(1, Math.abs(a), Math.abs(b));

/** Group key for the "changed" filter in the group list. */
const MODIFIED = "\u0000modified";

export function groupOf(name: string) {
  const i = name.indexOf("_");
  return i > 0 ? name.slice(0, i) : name;
}

export function fmtParam(p: Param) {
  const isInt = p.ptype !== 9 && p.ptype !== 10;
  return isInt ? String(Math.round(p.value)) : String(+p.value.toPrecision(7));
}

export function ParamsView() {
  const { t } = useTranslation();
  const params = useApp((s) => s.params);
  const progress = useApp((s) => s.paramProgress);
  const vehicle = useApp((s) => s.vehicleSeen);
  const [group, setGroup] = useState<string | null>(null);
  const q = useApp((s) => s.paramFilter);
  const setQ = (v: string) => useApp.getState().set({ paramFilter: v });
  const [edits, setEdits] = useState<Record<string, string>>({});
  const defaults = useApp((s) => s.paramDefaults);
  const changed = useApp((s) => s.paramsChanged);
  const [selected, setSelected] = useState<Set<string>>(new Set());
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
  /** Differs from the firmware default; without a known default, written since connecting. */
  // Descriptions, units, ranges and value names (PX4 ships them; loaded on first use).
  const fw = useApp((s) => s.t?.firmware);
  useEffect(() => {
    if (fw === "px4") void loadPx4Meta();
  }, [fw]);
  const px4Meta = usePx4Meta((s) => s.params);
  const meta = fw === "px4" ? px4Meta : null;
  const isModified = (p: Param) => (defaults[p.name] !== undefined ? !sameValue(defaults[p.name], p.value) : !!changed[p.name]);

  const all = useMemo(() => Object.values(params).sort((a, b) => a.name.localeCompare(b.name)), [params]);
  const groups = useMemo(() => {
    const m = new Map<string, number>();
    for (const p of all) m.set(groupOf(p.name), (m.get(groupOf(p.name)) ?? 0) + 1);
    return [...m.entries()];
  }, [all]);
  const query = q.trim().toUpperCase().replace(/\s+/g, "_");
  const modifiedCount = all.filter(isModified).length;
  const words = q.trim().toLowerCase();
  const rows = all.filter(
    (p) =>
      (!group || (group === MODIFIED ? isModified(p) : groupOf(p.name) === group)) &&
      (!query || p.name.includes(query) || !!paramAlias(p.name)?.name.includes(query) || (words.length > 2 && !!meta?.[p.name]?.s?.toLowerCase().includes(words))),
  );
  /** Write one value after checking it against the metadata. */
  const write = async (name: string, v: number) => {
    const bad = checkValue(meta?.[name], v);
    if (bad) {
      const m = meta?.[name];
      useApp.getState().toast("warn", bad === "integer" ? t("params.notInteger") : t("params.outOfRange", { min: m?.min ?? "−∞", max: m?.max ?? "∞" }));
      return false;
    }
    return (await run(core.setParam(name, v), "params.saved", { name, value: v })) !== undefined;
  };
  const resettable = (n: string) => defaults[n] !== undefined && params[n] && !sameValue(defaults[n], params[n].value);
  const toReset = [...selected].filter(resettable);
  const allShownSelected = rows.length > 0 && rows.every((p) => selected.has(p.name));
  const toggle = (name: string) => {
    const next = new Set(selected);
    if (next.has(name)) next.delete(name);
    else next.add(name);
    setSelected(next);
  };
  const resetParams = async (names: string[]) => {
    let n = 0;
    for (const name of names) if ((await run(core.setParam(name, defaults[name]))) !== undefined) n++;
    setSelected(new Set());
    useApp.getState().toast("ok", t("params.resetCount", { count: n }));
  };
  const pending = Object.keys(edits).filter((k) => params[k] && Number(edits[k]) !== params[k].value && edits[k].trim() !== "");

  const writeAll = async () => {
    for (const name of pending) {
      const v = Number(edits[name]);
      if (!isFinite(v) || checkValue(meta?.[name], v)) continue;
      await run(core.setParam(name, v));
    }
    setEdits({});
    useApp.getState().toast("ok", t("params.writtenCount", { count: pending.length }));
  };

  return (
    <div className="absolute inset-0 flex bg-bg">
      <div className="w-[200px] border-r border-line overflow-y-auto py-2">
        <h5 className="px-3 pb-1 text-[10.5px] font-semibold text-dim uppercase tracking-wider">{t("params.groups")}</h5>
        <GroupItem label={t("params.all")} count={all.length} on={!group} onClick={() => setGroup(null)} />
        <GroupItem label={t("params.modified")} count={modifiedCount} on={group === MODIFIED} onClick={() => setGroup(MODIFIED)} tone="warn" />
        <div className="h-px bg-line/60 mx-3 my-1.5" />
        {groups.map(([g, n]) => (
          <GroupItem key={g} label={g} count={n} on={group === g} onClick={() => setGroup(g)} />
        ))}
      </div>
      <div className="flex-1 flex flex-col min-w-0">
        <div className="flex items-center gap-2 px-3 py-2 border-b border-line">
          <div className="relative w-[280px]">
            <Search size={13} className="absolute left-2 top-[7px] text-dim" />
            <input className="input w-full pl-7" placeholder={t("params.search")} value={q} onChange={(e) => setQ(e.target.value)} autoFocus />
          </div>
          <span className="text-xs text-dim num">{t("params.shown", { shown: rows.length, total: all.length })}</span>
          <span className="flex-1" />
          {progress && <span className="text-xs text-warn">{t("params.loading", { received: progress.received, total: progress.total || "?" })}</span>}
          {selected.size > 0 && (
            <>
              <span className="text-xs text-muted num">{t("params.selected", { count: selected.size })}</span>
              <ConfirmButton
                className="btn"
                disabled={!toReset.length || !vehicle}
                confirmText={t("params.resetConfirm", { count: toReset.length })}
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
          <button className="btn" disabled={!all.length} onClick={() => run(core.saveParams(), undefined)}>
            <Save size={13} /> {t("params.saveFile")}
          </button>
          <button className="btn btn-primary" disabled={!pending.length} onClick={writeAll}>
            {t("params.write", { count: pending.length })}
          </button>
        </div>
        {all.length === 0 ? (
          <p className="p-4 text-sm text-dim">{vehicle ? t("params.waiting") : t("params.notLoaded")}</p>
        ) : (
          <div className="flex-1 overflow-y-auto">
            <table className="w-full border-collapse text-[11.5px]">
              <thead className="sticky top-0 bg-bg z-10">
                <tr className="text-left text-[10.5px] text-dim">
                  <th className="font-medium pl-3 py-1.5 border-b border-line w-[30px]">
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
                {rows.map((p) => {
                  const edited = edits[p.name] !== undefined && Number(edits[p.name]) !== p.value;
                  const def = defaults[p.name];
                  const mod = isModified(p);
                  const canReset = def !== undefined && !sameValue(def, p.value);
                  const m = meta?.[p.name];
                  return (
                    <tr
                      key={p.name}
                      className={mod ? "bg-warn/13 hover:bg-warn/20" : selected.has(p.name) ? "bg-raised/70" : "hover:bg-raised/60"}
                      style={{ contentVisibility: "auto", containIntrinsicSize: "24px" }}
                    >
                      <td className={`pl-3 py-0.5 border-b border-line/40 ${mod ? "shadow-[inset_2px_0_0_var(--warn)]" : ""}`}>
                        <input type="checkbox" className="accent-(--primary) align-middle" checked={selected.has(p.name)} onChange={() => toggle(p.name)} />
                      </td>
                      <td className={`px-3 py-0.5 border-b border-line/40 num select-text ${mod ? "text-warn" : ""}`} title={changed[p.name] ? t("params.changedHint") : undefined}>
                        {p.name}
                      </td>
                      <td className="px-3 py-0.5 border-b border-line/40">
                        {m?.v ? (
                          <EnumCell meta={m} value={p.value} onPick={(v) => void write(p.name, v)} />
                        ) : (
                        <input
                          className={`input h-[22px] w-[130px] num text-right ${edited ? "border-warn text-warn" : ""}`}
                          value={edits[p.name] ?? fmtParam(p)}
                          onChange={(e) => setEdits({ ...edits, [p.name]: e.target.value })}
                          onKeyDown={async (e) => {
                            if (e.key === "Enter" && edited) {
                              const v = Number(edits[p.name]);
                              if (isFinite(v) && (await write(p.name, v))) {
                                const next = { ...edits };
                                delete next[p.name];
                                setEdits(next);
                              }
                            }
                            if (e.key === "Escape") {
                              const next = { ...edits };
                              delete next[p.name];
                              setEdits(next);
                            }
                          }}
                        />
                        )}
                      </td>
                      <td className="px-3 py-0.5 border-b border-line/40 num text-dim">
                        <span className="inline-flex items-center gap-1.5">
                          <span className="w-[86px] text-right">{def === undefined ? "—" : fmtParam({ ...p, value: def })}</span>
                          {canReset && (
                            <button
                              className="h-5 w-5 grid place-items-center rounded-sm text-muted hover:text-fg hover:bg-raised disabled:opacity-40"
                              disabled={!vehicle}
                              title={t("params.resetOne", { value: fmtParam({ ...p, value: def }) })}
                              onClick={() => run(core.setParam(p.name, def), "params.saved", { name: p.name, value: fmtParam({ ...p, value: def }) })}
                            >
                              <RotateCcw size={11} />
                            </button>
                          )}
                        </span>
                      </td>
                      {meta ? (
                        <>
                          <td className="px-3 py-0.5 border-b border-line/40 text-dim">{unitLabel(m?.u)}</td>
                          <td className="px-3 py-0.5 border-b border-line/40 text-muted max-w-0 truncate" title={describe(m)}>
                            {m?.s ?? ""}
                            {m?.b && p.value ? <span className="text-dim"> · {bitsSet(m, p.value).join(", ")}</span> : null}
                            {m?.r ? <span className="text-warn"> · {t("params.reboot")}</span> : null}
                          </td>
                        </>
                      ) : (
                        <td className="px-3 py-0.5 border-b border-line/40 text-dim">{t(`params.types.${p.ptype}`, { defaultValue: String(p.ptype) })}</td>
                      )}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}

/** Tooltip: long description, range and default. */
function describe(m?: ParamMeta): string | undefined {
  if (!m) return undefined;
  const range = m.min !== undefined || m.max !== undefined ? `\n[${m.min ?? "…"} … ${m.max ?? "…"}]` : "";
  return `${m.s ?? ""}${m.l ? `\n\n${m.l}` : ""}${range}`;
}

function EnumCell({ meta, value, onPick }: { meta: ParamMeta; value: number; onPick: (v: number) => void }) {
  const opts = Object.entries(meta.v ?? {});
  const known = opts.some(([k]) => Number(k) === value);
  return (
    <select className="input h-[22px] w-[130px] pr-5 text-[11.5px]" value={value} onChange={(e) => onPick(Number(e.target.value))}>
      {!known && <option value={value}>{value}</option>}
      {opts.map(([k, label]) => (
        <option key={k} value={k}>
          {label}
        </option>
      ))}
    </select>
  );
}

function GroupItem({ label, count, on, onClick, tone }: { label: string; count: number; on: boolean; onClick: () => void; tone?: "warn" }) {
  return (
    <button onClick={onClick} className={`w-[calc(100%-12px)] mx-1.5 flex justify-between px-2 py-[3px] rounded-sm text-[11.5px] ${on ? "bg-raised text-fg" : "text-muted hover:text-fg"}`}>
      <span className={tone === "warn" && count > 0 ? "text-warn" : ""}>{label}</span>
      <span className="text-dim num">{count}</span>
    </button>
  );
}
