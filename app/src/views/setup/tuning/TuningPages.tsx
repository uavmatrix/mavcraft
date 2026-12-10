// Tuning: basic (how the vehicle feels), extended (every controller term and
// the filters) and the live graph. Edits are staged and written together
// after a review, so a half-typed gain never reaches the vehicle.
import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { AudioWaveform, LineChart } from "lucide-react";
import { SectionTitle } from "../../../components/ParamControls";
import { TuneGraph } from "../../../components/TuneGraph";
import { definePrefs } from "../../../lib/prefs";
import { useApp } from "../../../lib/store";
import { resetTune } from "../../../lib/tuneStore";
import {
  BASIC,
  cellDef,
  cellName,
  EXTRA,
  PID_TABLES,
  present,
  presentRows,
  TERMS,
  type Term,
} from "../../../lib/tuning";
import { Lead } from "../common";
import { PendingBar, ReviewDialog, TuneCell, TuneRow } from "./TuneControls";

export const TUNING_PAGES = ["tuningInitial", "tuning", "tuningExt", "tuningGraph", "tuningNotch"] as const;
export type TuningPage = (typeof TUNING_PAGES)[number];

const usePagePrefs = definePrefs("tuningPages", {
  graphOnBasic: false,
  graphOnExt: true,
});

let editsFor: number | undefined;

/** Drop staged edits when another vehicle becomes active (not when switching pages). */
function useVehicleReset() {
  const sysid = useApp((s) => s.t?.sysid);
  useEffect(() => {
    if (editsFor !== undefined && editsFor !== sysid) resetTune();
    editsFor = sysid;
  }, [sysid]);
}

function GraphToggle({ on, set }: { on: boolean; set: (v: boolean) => void }) {
  const { t } = useTranslation();
  return (
    <button
      className={`btn h-6 px-2 flex items-center gap-1 text-[12px] ${on ? "btn-primary" : ""}`}
      onClick={() => set(!on)}
      aria-pressed={on}
    >
      <LineChart size={12} aria-hidden /> {t("tuning.showGraph")}
    </button>
  );
}

function Header({
  title,
  lead,
  graph,
}: {
  title: string;
  lead: string;
  graph?: React.ReactNode;
}) {
  return (
    <div className="flex items-start gap-2 pe-3">
      <div className="flex-1 min-w-0">
        <SectionTitle>{title}</SectionTitle>
        <Lead>{lead}</Lead>
      </div>
      <div className="pt-3">{graph}</div>
    </div>
  );
}

export function BasicTuningPage() {
  const { t } = useTranslation();
  useVehicleReset();
  const params = useApp((s) => s.params);
  const fw = useApp((s) => s.t?.firmware);
  const pp = usePagePrefs();
  const sections = present(BASIC, params, fw);
  return (
    <div>
      <Header
        title={t("setup.pages.tuning")}
        lead={t("tuning.basicLead")}
        graph={
          <GraphToggle
            on={pp.graphOnBasic}
            set={(v) => pp.set({ graphOnBasic: v })}
          />
        }
      />
      {pp.graphOnBasic && (
        <div className="px-3 pb-2">
          <TuneGraph height={180} compact />
        </div>
      )}
      {sections.length === 0 && <Lead>{t("tuning.nothing")}</Lead>}
      {sections.map((s) => (
        <section key={s.id}>
          <SectionTitle>{t(`tuning.section.${s.id}`)}</SectionTitle>
          {s.defs.map((d) => (
            <TuneRow key={d.name} def={d} />
          ))}
        </section>
      ))}
      <PendingBar />
      <ReviewDialog />
    </div>
  );
}

export function ExtendedTuningPage() {
  const { t } = useTranslation();
  useVehicleReset();
  const params = useApp((s) => s.params);
  const fw = useApp((s) => s.t?.firmware);
  const pp = usePagePrefs();
  const tables = PID_TABLES.map((tb) => ({
    ...tb,
    rows: presentRows(tb, params, fw),
  })).filter((tb) => tb.rows.length);
  const extra = present(EXTRA, params, fw);
  return (
    <div>
      <Header
        title={t("setup.pages.tuningExt")}
        lead={t("tuning.extLead")}
        graph={
          <GraphToggle
            on={pp.graphOnExt}
            set={(v) => pp.set({ graphOnExt: v })}
          />
        }
      />
      {pp.graphOnExt && (
        <div className="px-3 pb-2">
          <TuneGraph height={200} compact />
        </div>
      )}
      {tables.length === 0 && extra.length === 0 && (
        <Lead>{t("tuning.nothing")}</Lead>
      )}
      {tables.map((tb) => {
        // Only the columns some row has, so a Copter table isn't full of empty cells.
        const terms = TERMS.filter((term) =>
          tb.rows.some((row) => row.terms.includes(term)),
        );
        return (
          <section key={tb.id} className="px-3">
            <h4 className="pt-3 pb-1 text-[10.5px] font-semibold uppercase tracking-wider text-dim">
              {t(`tuning.table.${tb.id}`)}
            </h4>
            <div className="overflow-x-auto">
              <table className="text-[12px] border-separate border-spacing-x-1 border-spacing-y-0.5">
                <thead>
                  <tr className="text-[10px] text-dim">
                    <th className="text-start font-semibold w-[150px]" />
                    {terms.map((term) => (
                      <th
                        key={term}
                        className="font-semibold text-center"
                        title={t(`tuning.term.${term}`)}
                      >
                        {term}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {tb.rows.map((row) => (
                    <tr key={`${row.prefix}${row.key}`}>
                      <td className="text-start pe-2 whitespace-nowrap">
                        <span className="text-[12px]">
                          {t(`tuning.row.${row.key}`)}
                        </span>
                        {row.prefix && (
                          <span className="ms-1.5 text-[10px] text-dim font-mono">
                            {row.prefix}
                          </span>
                        )}
                      </td>
                      {terms.map((term) => (
                        <td key={term} className="w-[84px] min-w-[72px]">
                          <Cell name={cellName(row, term)} term={term} />
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        );
      })}
      {extra.map((s) => (
        <section key={s.id}>
          <div className="flex items-center gap-2 pe-3">
            <div className="flex-1">
              <SectionTitle>{t(`tuning.section.${s.id}`)}</SectionTitle>
            </div>
            {s.id === "notch" && (
              <button
                className="btn h-6 px-2 text-[12px] mt-2"
                onClick={() => useApp.getState().set({ setupPage: "tuningNotch" })}
              >
                <AudioWaveform size={12} aria-hidden /> {t("notch.fromLog")}
              </button>
            )}
          </div>
          {s.defs.map((d) => (
            <TuneRow key={d.name} def={d} />
          ))}
        </section>
      ))}
      <PendingBar />
      <ReviewDialog />
    </div>
  );
}

function Cell({ name, term }: { name: string | undefined; term: Term }) {
  if (!name) return <span className="block text-center text-dim">·</span>;
  return <TuneCell def={cellDef(name, term)} />;
}

export function TuningGraphPage() {
  const { t } = useTranslation();
  return (
    <div className="pe-3">
      <SectionTitle>{t("setup.pages.tuningGraph")}</SectionTitle>
      <Lead>{t("tuning.graphLead")}</Lead>
      <div className="px-3">
        <TuneGraph height={420} />
      </div>
    </div>
  );
}
