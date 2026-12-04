// MAVLink inspector: every message the vehicle sends, its rate and its latest
// fields. Click a message to see its fields and ask for another rate.
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { ChevronDown, ChevronRight, Search } from "lucide-react";
import { run } from "../../lib/actions";
import { core } from "../../lib/core";
import { tools, type MsgStat } from "../../lib/tools";
import { Header, NeedVehicle, useHasVehicle } from "./common";

const RATES = [0, 1, 2, 5, 10, 25, 50];

export function InspectorPage() {
  const { t } = useTranslation();
  const has = useHasVehicle();
  const [stats, setStats] = useState<MsgStat[]>([]);
  const [open, setOpen] = useState<number[]>([]);
  const [q, setQ] = useState("");
  const [paused, setPaused] = useState(false);

  useEffect(() => {
    if (!has) return;
    void tools.inspectorStart();
    return () => void tools.inspectorStop();
  }, [has]);

  useEffect(() => {
    if (!has || paused) return;
    let alive = true;
    const tick = async () => {
      const s = await tools.inspectorSnapshot(open).catch(() => null);
      if (alive && s) setStats(s);
    };
    void tick();
    const id = setInterval(tick, 500);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, [has, paused, open]);

  const shown = useMemo(() => {
    const term = q.trim().toLowerCase();
    return term ? stats.filter((s) => s.name.toLowerCase().includes(term) || String(s.id) === term) : stats;
  }, [stats, q]);

  if (!has) return <NeedVehicle />;
  const total = stats.reduce((a, s) => a + s.hz, 0);

  return (
    <div>
      <Header title={t("tools.pages.inspector")}>
        <span className="text-[11px] text-dim num">{t("tools.inspector.total", { count: stats.length, hz: total.toFixed(0) })}</span>
        <div className="relative">
          <Search size={12} className="absolute left-2 top-2 text-dim" />
          <input className="input pl-6 w-40" placeholder={t("tools.inspector.filter")} value={q} onChange={(e) => setQ(e.target.value)} />
        </div>
        <button className="btn" onClick={() => setPaused(!paused)}>
          {paused ? t("tools.inspector.resume") : t("tools.inspector.pause")}
        </button>
      </Header>
      <table className="w-full text-[12px]">
        <thead>
          <tr className="text-[10.5px] text-dim text-left border-b border-line">
            <th className="font-normal px-3 py-1">{t("tools.inspector.message")}</th>
            <th className="font-normal py-1 w-14 text-right">{t("tools.inspector.id")}</th>
            <th className="font-normal py-1 w-20 text-right">{t("tools.inspector.rate")}</th>
            <th className="font-normal py-1 w-24 text-right pr-3">{t("tools.inspector.count")}</th>
          </tr>
        </thead>
        <tbody>
          {shown.map((s) => {
            const isOpen = open.includes(s.id);
            const stale = s.age_ms > 3000;
            return (
              <Row key={s.id} s={s} isOpen={isOpen} stale={stale} toggle={() => setOpen(isOpen ? open.filter((x) => x !== s.id) : [...open, s.id])} />
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function Row({ s, isOpen, stale, toggle }: { s: MsgStat; isOpen: boolean; stale: boolean; toggle: () => void }) {
  const { t } = useTranslation();
  return (
    <>
      <tr className={`border-b border-line/50 hover:bg-raised/50 cursor-default ${stale ? "text-dim" : ""}`} onClick={toggle}>
        <td className="px-3 py-0.5">
          <span className="flex items-center gap-1 num">
            {isOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} className="text-dim" />}
            {s.name}
          </span>
        </td>
        <td className="py-0.5 text-right num text-dim">{s.id}</td>
        <td className="py-0.5 text-right num">{s.hz >= 10 ? s.hz.toFixed(0) : s.hz.toFixed(1)} Hz</td>
        <td className="py-0.5 text-right num pr-3 text-muted">{s.count}</td>
      </tr>
      {isOpen && (
        <tr className="border-b border-line/50 bg-raised/30">
          <td colSpan={4} className="px-3 py-1.5">
            <div className="grid grid-cols-[repeat(auto-fill,minmax(220px,1fr))] gap-x-4 gap-y-0.5 text-[11.5px]">
              {s.fields &&
                Object.entries(flatten(s.fields)).map(([k, v]) => (
                  <div key={k} className="flex gap-2 min-w-0">
                    <span className="text-dim shrink-0">{k}</span>
                    <span className="num truncate" title={v}>
                      {v}
                    </span>
                  </div>
                ))}
            </div>
            <div className="flex items-center gap-2 pt-1.5 text-[11px]">
              <span className="text-dim">{t("tools.inspector.askRate")}</span>
              <div className="seg">
                {RATES.map((r) => (
                  <button key={r} onClick={() => run(core.setMessageRate(s.id, r), "tools.inspector.rateSet", { name: s.name })}>
                    {r === 0 ? t("tools.inspector.default") : `${r}`}
                  </button>
                ))}
              </div>
            </div>
          </td>
        </tr>
      )}
    </>
  );
}

/** Message fields as display strings; nested enums/arrays shortened. */
export function flatten(fields: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(fields)) {
    if (k === "type") continue;
    if (Array.isArray(v)) {
      const isText = v.length > 0 && v.every((x) => typeof x === "number" && x >= 0 && x < 256) && v.some((x) => x >= 32 && x < 127);
      const text = isText ? String.fromCharCode(...(v as number[]).filter((x) => x !== 0)) : "";
      out[k] = isText && /^[\x20-\x7e]+$/.test(text) ? text : `[${v.slice(0, 16).join(", ")}${v.length > 16 ? ", …" : ""}]`;
    } else if (v && typeof v === "object") {
      out[k] = "type" in (v as object) ? String((v as { type: unknown }).type) : JSON.stringify(v);
    } else if (typeof v === "number" && !Number.isInteger(v)) {
      out[k] = String(+v.toPrecision(6));
    } else {
      out[k] = String(v);
    }
  }
  return out;
}
