// The parameters the vehicle logged, searchable (last value of each).
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Search } from "lucide-react";
import { api, useReview } from "../../../lib/review";

export function ParamsPanel() {
  const { t } = useTranslation();
  const info = useReview((s) => s.info);
  const [params, setParams] = useState<[string, number][] | null>(null);
  const [q, setQ] = useState("");
  useEffect(() => {
    let dead = false;
    void api.params().then((p) => !dead && setParams(p), () => !dead && setParams([]));
    return () => {
      dead = true;
    };
  }, [info]);
  const list = useMemo(() => {
    const s = q.trim().toUpperCase();
    return (params ?? []).filter(([n]) => !s || n.toUpperCase().includes(s));
  }, [params, q]);
  return (
    <div className="flex-1 flex flex-col min-h-0">
      <div className="p-2 border-b border-line flex items-center gap-3">
        <label className="relative w-[260px]">
          <Search size={12} className="absolute start-2 top-1/2 -translate-y-1/2 text-dim" />
          <input className="input w-full h-6 ps-6 text-[11.5px]" placeholder={t("review.params.search")} value={q} onChange={(e) => setQ(e.target.value)} />
        </label>
        <span className="text-[11px] text-dim">{t("review.params.count", { count: list.length })}</span>
      </div>
      <div className="flex-1 overflow-y-auto">
        <div className="grid grid-cols-[repeat(auto-fill,minmax(260px,1fr))] text-[11.5px]">
          {list.map(([n, v]) => (
            <div key={n} className="flex justify-between gap-2 px-3 py-[3px] border-b border-line/40">
              <span className="truncate text-muted">{n}</span>
              <span className="num">{Number.isInteger(v) ? v : Number(v.toPrecision(7))}</span>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
