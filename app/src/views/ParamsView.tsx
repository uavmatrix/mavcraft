// Full parameter list: groups on the left, a filterable table on the right.
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { RefreshCw, Save, Search } from "lucide-react";
import { core, type Param } from "../lib/core";
import { run } from "../lib/actions";
import { useApp } from "../lib/store";
import { bitsSet, checkValue, loadPx4Meta, unitLabel, usePx4Meta, type ParamMeta } from "../lib/px4";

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
  // Descriptions, units, ranges and value names (PX4 ships them; loaded on first use).
  const fw = useApp((s) => s.t?.firmware);
  useEffect(() => {
    if (fw === "px4") void loadPx4Meta();
  }, [fw]);
  const px4Meta = usePx4Meta((s) => s.params);
  const meta = fw === "px4" ? px4Meta : null;

  const all = useMemo(() => Object.values(params).sort((a, b) => a.name.localeCompare(b.name)), [params]);
  const groups = useMemo(() => {
    const m = new Map<string, number>();
    for (const p of all) m.set(groupOf(p.name), (m.get(groupOf(p.name)) ?? 0) + 1);
    return [...m.entries()];
  }, [all]);
  const query = q.trim().toUpperCase().replace(/\s+/g, "_");
  const words = q.trim().toLowerCase();
  const rows = all.filter(
    (p) => (!group || groupOf(p.name) === group) && (!query || p.name.includes(query) || (words.length > 2 && meta?.[p.name]?.s?.toLowerCase().includes(words))),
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
          <button className="btn" disabled={!vehicle} onClick={() => run(core.refreshParams())}>
            <RefreshCw size={13} /> {t("params.refresh")}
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
                  <th className="font-medium px-3 py-1.5 border-b border-line w-[240px]">{t("params.name")}</th>
                  <th className="font-medium px-3 py-1.5 border-b border-line w-[160px]">{t("params.value")}</th>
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
                  const m = meta?.[p.name];
                  return (
                    <tr key={p.name} className="hover:bg-raised/60" style={{ contentVisibility: "auto", containIntrinsicSize: "24px" }}>
                      <td className="px-3 py-0.5 border-b border-line/40 num select-text">{p.name}</td>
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
  const dflt = m.d !== undefined ? `  default ${m.d}` : "";
  return `${m.s ?? ""}${m.l ? `\n\n${m.l}` : ""}${range}${dflt}`;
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

function GroupItem({ label, count, on, onClick }: { label: string; count: number; on: boolean; onClick: () => void }) {
  return (
    <button onClick={onClick} className={`w-[calc(100%-12px)] mx-1.5 flex justify-between px-2 py-[3px] rounded text-[11.5px] ${on ? "bg-raised text-fg" : "text-muted hover:text-fg"}`}>
      <span>{label}</span>
      <span className="text-dim num">{count}</span>
    </button>
  );
}
