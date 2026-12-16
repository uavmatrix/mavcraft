// A Setup page for a board that says PX4 but uses its own parameter names:
// says so, lists the board's own parameters that look like they belong here,
// and opens the full parameter list.
import { useTranslation } from "react-i18next";
import { useApp } from "../lib/store";
import { pageParams } from "../lib/foreignBoard";
import { ParamNumber, SectionTitle } from "./ParamControls";

export function ForeignBoardPage({ page, title }: { page: string; title: string }) {
  const { t } = useTranslation();
  const params = useApp((s) => s.params);
  const set = useApp((s) => s.set);
  const list = pageParams(page, Object.keys(params));
  return (
    <div>
      <SectionTitle>{title}</SectionTitle>
      <p className="mx-3 mb-2 px-2.5 py-2 rounded border border-line bg-raised/50 text-[11.5px] text-muted leading-relaxed max-w-[560px]">
        {t(list.length ? "foreignBoard.lead" : "foreignBoard.leadNone")}
      </p>
      {list.map((n) => (
        // MAV_PARAM_TYPE_REAL32 (9) is a float; the rest are whole numbers.
        <ParamNumber key={n} name={n} label={n} step={params[n]?.ptype === 9 ? 0.1 : 1} />
      ))}
      <div className="px-3 pt-3">
        <button className="btn" onClick={() => set({ view: "params" })}>
          {t("params.showAll")}
        </button>
      </div>
    </div>
  );
}
