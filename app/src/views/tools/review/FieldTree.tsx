// Pick what to graph: ready-made graphs (attitude, vibration, battery...) and
// every message and field in the log, searchable. Click a field to add or
// remove it, or, while a formula is being typed, to put its name in.
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { ChevronDown, ChevronRight, Search } from "lucide-react";
import { availablePresets, formulaRef, insertInFormula, presetFields, toggleField, useFormulaBar, useReview, withColors } from "../../../lib/review";

export function FieldTree() {
  const { t } = useTranslation();
  const info = useReview((s) => s.info);
  const plotted = useReview((s) => s.plotted);
  const set = useReview((s) => s.set);
  const typing = useFormulaBar((s) => s.open);
  const [q, setQ] = useState("");
  const [open, setOpen] = useState<Set<string>>(new Set());
  const presets = useMemo(() => (info ? availablePresets(info) : []), [info]);
  const query = q.trim().toLowerCase();
  const msgs = useMemo(() => {
    if (!info) return [];
    if (!query) return info.messages.map((m) => ({ m, fields: m.fields }));
    return info.messages
      .map((m) => ({ m, fields: m.key.toLowerCase().includes(query) ? m.fields : m.fields.filter((f) => `${m.key}.${f.name}`.toLowerCase().includes(query)) }))
      .filter((x) => x.fields.length);
  }, [info, query]);
  if (!info) return null;
  const color = (key: string, field: string) => plotted.find((p) => p.key === key && p.field === field)?.color;
  const count = (key: string) => plotted.filter((p) => p.key === key).length;

  return (
    <div className="flex-1 min-w-0 border-e border-line flex flex-col min-h-0">
      <div className="p-2 border-b border-line flex flex-col gap-1.5">
        <div className="flex flex-wrap gap-1">
          {presets.map((id) => (
            <button
              key={id}
              className="px-1.5 h-5 rounded border border-line text-[10.5px] text-muted hover:text-fg hover:border-primary/60"
              onClick={() => set({ plotted: withColors(presetFields(info, id)), yZoom: [] })}
            >
              {t(`review.presets.${id}`)}
            </button>
          ))}
          {plotted.length > 0 && (
            <button className="px-1.5 h-5 rounded text-[10.5px] text-dim hover:text-fg" onClick={() => set({ plotted: [], yZoom: [] })}>
              {t("review.graph.clear")}
            </button>
          )}
        </div>
        <label className="relative">
          <Search size={12} className="absolute start-2 top-1/2 -translate-y-1/2 text-dim" />
          <input className="input w-full h-6 ps-6 text-[11.5px]" placeholder={t("review.graph.search")} value={q} onChange={(e) => setQ(e.target.value)} />
        </label>
      </div>
      {typing && (
        <div className="px-2 py-1 border-b border-line bg-primary/10 text-[11px] text-fg" data-formula-pick>
          {t("review.formula.pick")}
        </div>
      )}
      <div className="flex-1 overflow-y-auto py-1 text-[11.5px]">
        {msgs.map(({ m, fields }) => {
          const isOpen = !!query || open.has(m.key);
          const n = count(m.key);
          return (
            <div key={m.key}>
              <button
                className="w-full flex items-center gap-1 px-2 py-[3px] text-start hover:bg-raised/60"
                onClick={() =>
                  setOpen((s) => {
                    const x = new Set(s);
                    if (x.has(m.key)) x.delete(m.key);
                    else x.add(m.key);
                    return x;
                  })
                }
                title={t("review.graph.msgTip", { count: m.count, hz: m.rate_hz ? m.rate_hz.toFixed(1) : "–" })}
              >
                {isOpen ? <ChevronDown size={11} className="text-dim" /> : <ChevronRight size={11} className="text-dim" />}
                <span className={`flex-1 truncate ${n ? "text-fg font-medium" : "text-muted"}`}>{m.key}</span>
                {n > 0 && <span className="text-[10px] text-primary num">{n}</span>}
              </button>
              {isOpen &&
                fields.map((f) => {
                  const c = color(m.key, f.name);
                  return (
                    <button key={f.name} className="w-full flex items-center gap-1.5 ps-6 pe-2 py-[2px] text-start hover:bg-raised/60" onClick={() => insertInFormula(formulaRef(m.key, f.name)) || toggleField(m.key, f.name)}>
                      <i className="w-2 h-2 rounded-sm shrink-0 border" style={{ background: c ?? "transparent", borderColor: c ?? "var(--line)" }} />
                      <span className={`flex-1 truncate ${c ? "text-fg" : "text-muted"}`}>{f.name}</span>
                      {f.unit && <span className="text-[10px] text-dim">{f.unit}</span>}
                    </button>
                  );
                })}
            </div>
          );
        })}
      </div>
    </div>
  );
}
