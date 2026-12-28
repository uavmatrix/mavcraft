// The first-run setup wizard's own pieces: the checklist that replaces the
// Setup sidebar, the Back/Skip/Next bar, the review page at the end and the
// quiet top bar chip. The pages themselves are the normal Setup pages.
import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { ArrowLeft, ArrowRight } from "lucide-react";
import { refreshLogbook, useLogbook } from "../../lib/logbook";
import { useApp } from "../../lib/store";
import {
  failsafeWarning,
  firstOpen,
  fleetKey,
  markHidden,
  markNext,
  markSkip,
  nextStep,
  openSteps,
  prevStep,
  progress,
  shouldRemind,
  stepState,
  identified,
  recordFor,
  updateRecord,
  useIdentified,
  useWizardRecord,
  useWizardUi,
  vehicleKey,
  wizardSteps,
  type StepState,
  type WizardStep,
} from "../../lib/setupWizard";

/** Everything the wizard needs about the active vehicle, read without following telemetry frames. */
export function useWizard() {
  const firmware = useApp((s) => s.t?.firmware ?? null);
  const cls = useApp((s) => s.t?.class ?? null);
  const sysid = useApp((s) => s.t?.sysid ?? 0);
  const vtol = useApp((s) => s.profile?.kind.vtol ?? null);
  const params = useApp((s) => s.params);
  const loading = useApp((s) => !!s.paramProgress);
  const v = { firmware, class: cls, vtol, sysid };
  const key = vehicleKey(v, useLogbook((s) => fleetKey(s.view, sysid)));
  const rec = useWizardRecord(key);
  const asked = useIdentified((s) => s.sysid);
  const asking = useLogbook((s) => s.view?.asking);
  const steps = Object.keys(params).length && !loading && identified(sysid, asked, asking) ? wizardSteps(v, params) : [];
  return { firmware, cls, params, key, rec, steps };
}

type Model = ReturnType<typeof useWizard>;

/** The same model read once, outside React (for the command palette). */
function modelNow(): Pick<Model, "firmware" | "params" | "rec" | "steps"> {
  const s = useApp.getState();
  const v = { firmware: s.t?.firmware ?? null, class: s.t?.class ?? null, vtol: s.profile?.kind.vtol ?? null, sysid: s.t?.sysid ?? 0 };
  const book = useLogbook.getState().view;
  const known = identified(v.sysid, useIdentified.getState().sysid, book?.asking);
  const steps = Object.keys(s.params).length && !s.paramProgress && known ? wizardSteps(v, s.params) : [];
  return { firmware: v.firmware, params: s.params, rec: recordFor(vehicleKey(v, fleetKey(book, v.sysid))), steps };
}

/** Find out which vehicle this is, on every connection. Mounted once, in the top bar. */
export function useIdentifyVehicle() {
  const sysid = useApp((s) => s.t?.sysid ?? 0);
  const loaded = useApp((s) => Object.keys(s.params).length > 0 && !s.paramProgress);
  useEffect(() => {
    useIdentified.setState({ sysid: null });
    if (!loaded) return;
    let stop = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ask = async () => {
      await refreshLogbook();
      if (stop) return;
      useIdentified.setState({ sysid });
      if (useLogbook.getState().view?.asking?.includes(sysid)) timer = setTimeout(() => void ask(), 500);
    };
    void ask();
    return () => {
      stop = true;
      clearTimeout(timer);
    };
  }, [loaded, sysid]);
}

/** Open the wizard on the first step that isn't done. */
export function openWizard(m: Pick<Model, "firmware" | "params" | "rec" | "steps"> = modelNow()) {
  const at = firstOpen(m.steps, m.firmware, m.params, m.rec);
  useWizardUi.setState({ on: true, review: at === "review" });
  useApp.getState().set({ view: "setup", ...(at !== "review" ? { setupPage: at } : {}) });
  useApp.getState().closeUnpinnedDrawers();
}

export function closeWizard() {
  useWizardUi.setState({ on: false, review: false });
}

function go(step: WizardStep | "review" | null) {
  if (step === "review" || step === null) useWizardUi.setState({ review: true });
  else {
    useWizardUi.setState({ review: false });
    useApp.getState().set({ setupPage: step });
  }
}

const DOT: Record<StepState | "now", string> = {
  done: "bg-ok/20 text-ok",
  needed: "bg-warn/20 text-warn",
  skipped: "border border-dashed border-dim text-dim",
  todo: "bg-raised text-dim",
  now: "bg-primary text-primary-fg",
};

function stepLabel(t: TFunction, fw: string | null, s: WizardStep) {
  return t(fw === "px4" ? `setup.px4.pages.${s}` : `setup.pages.${s}`, { defaultValue: t(`setup.pages.${s}`) });
}

/** The left column while the wizard runs: progress and every step with its state. */
export function WizardNav({ m, page }: { m: Model; page: string }) {
  const { t } = useTranslation();
  const review = useWizardUi((s) => s.review);
  const { done, total } = progress(m.steps, m.firmware, m.params, m.rec);
  return (
    <nav data-testid="wizard-nav" className="w-[200px] border-e border-line py-2 overflow-y-auto flex flex-col">
      <h5 className="px-3 pb-1 flex justify-between text-[10.5px] font-semibold text-dim uppercase tracking-wider">
        <span>{t("wizard.title")}</span>
        <span className="num text-primary" data-testid="wizard-progress">
          {done}/{total}
        </span>
      </h5>
      <div className="px-3 pb-2">
        <div className="h-1 rounded-sm bg-raised overflow-hidden">
          <i className="block h-full bg-primary transition-[width]" style={{ width: total ? `${(done / total) * 100}%` : 0 }} />
        </div>
      </div>
      {m.steps.map((s, i) => {
        const st = stepState(s, m.firmware, m.params, m.rec);
        const now = !review && page === s;
        return (
          <button
            key={s}
            data-step={s}
            data-state={st}
            onClick={() => go(s)}
            className={`mx-1.5 flex items-center gap-2 text-start px-2 py-1 rounded text-[12px] ${now ? "bg-raised text-fg" : "text-muted hover:text-fg"}`}
          >
            <span className={`w-4 h-4 shrink-0 rounded-full grid place-items-center text-[10px] font-semibold num ${DOT[now ? "now" : st]}`}>
              {st === "done" && !now ? "✓" : st === "needed" && !now ? "!" : st === "skipped" && !now ? "–" : i + 1}
            </span>
            <span className="flex-1 truncate">{stepLabel(t, m.firmware, s)}</span>
            {st !== "todo" && <span className={`text-[10.5px] ${st === "needed" ? "text-warn" : "text-dim"}`}>{t(`wizard.state.${st}`)}</span>}
          </button>
        );
      })}
      <button
        onClick={() => go("review")}
        className={`mx-1.5 mt-1.5 pt-1.5 border-t border-line flex items-center gap-2 text-start px-2 py-1 text-[12px] ${review ? "text-fg" : "text-muted hover:text-fg"}`}
      >
        <span className={`w-4 h-4 shrink-0 rounded-full grid place-items-center text-[10px] ${review ? DOT.now : DOT.todo}`}>★</span>
        {t("wizard.review")}
      </button>
      <span className="flex-1" />
      <button className="mx-3 mt-3 flex items-center gap-1 text-[11px] text-muted hover:text-fg" onClick={closeWizard}>
        <ArrowLeft size={12} /> {t("wizard.allPages")}
      </button>
    </nav>
  );
}

/** Back / Skip / Next under the page, with one line of guidance for the step. */
export function WizardFooter({ m, page }: { m: Model; page: WizardStep }) {
  const { t } = useTranslation();
  const armed = useApp((s) => !!s.t?.armed);
  const next = nextStep(m.steps, page);
  const prev = prevStep(m.steps, page);
  const st = stepState(page, m.firmware, m.params, m.rec);
  const warnFs = page === "failsafe" && failsafeWarning(m.firmware, m.params);
  const hint = warnFs ? t("wizard.hint.failsafeOff") : st === "needed" ? t(`wizard.needed.${page}`, { defaultValue: t(`wizard.hint.${page}`) }) : t(`wizard.hint.${page}`);
  return (
    <div data-testid="wizard-footer" className="min-h-[52px] py-2 shrink-0 border-t border-line bg-panel flex flex-wrap items-center justify-end gap-2 px-4 rail-pad-4 text-[12px]">
      {/* Never cut off: beside the 3D drone the page is narrow, and the hint gets lines of its own above the buttons. */}
      <span className={`grow basis-[240px] min-w-0 leading-snug ${warnFs || st === "needed" ? "text-warn" : "text-muted"}`}>{armed ? t("setup.disarmFirst") : hint}</span>
      <div className="flex items-center gap-2 shrink-0">
        <button className="btn btn-ghost" disabled={!prev} onClick={() => go(prev)}>
          {t("wizard.back")}
        </button>
        <button
          className="btn"
          onClick={() => {
            updateRecord(m.key, (r) => markSkip(r, page));
            go(next ?? "review");
          }}
        >
          {t("wizard.skip")}
        </button>
        <button
          className="btn btn-primary"
          data-testid="wizard-next"
          onClick={() => {
            updateRecord(m.key, (r) => markNext(r, page));
            go(next ?? "review");
          }}
        >
          {next ? t("wizard.nextTo", { step: stepLabel(t, m.firmware, next) }) : t("wizard.toReview")} <ArrowRight size={12} />
        </button>
      </div>
    </div>
  );
}

/** The last page: what is done, what was skipped, and Finish. */
export function WizardReview({ m }: { m: Model }) {
  const { t } = useTranslation();
  const { done, total } = progress(m.steps, m.firmware, m.params, m.rec);
  const open = openSteps(m.steps, m.firmware, m.params, m.rec);
  return (
    <div data-testid="wizard-review" className="max-w-[640px] py-2">
      <h4 className="px-3 pt-2 pb-1 text-[11px] font-semibold text-dim uppercase tracking-wider">{t("wizard.review")}</h4>
      <p className="px-3 pb-3 text-[12px] text-muted">{done === total ? t("wizard.allDone") : t("wizard.someLeft", { done, total })}</p>
      <div className="mx-3 rounded-lg border border-line bg-panel divide-y divide-line">
        {m.steps.map((s) => {
          const st = stepState(s, m.firmware, m.params, m.rec);
          return (
            <div key={s} className="flex items-center gap-2 px-3 py-1.5 text-[12px]">
              <span className={`w-4 h-4 rounded-full grid place-items-center text-[10px] font-semibold ${DOT[st]}`}>{st === "done" ? "✓" : st === "needed" ? "!" : st === "skipped" ? "–" : "·"}</span>
              <span className="flex-1">{stepLabel(t, m.firmware, s)}</span>
              {/* A step still to do says nothing ("todo" is empty, which i18next shows as its key). */}
              {st !== "todo" && <span className={`text-[11px] ${st === "needed" ? "text-warn" : "text-dim"}`}>{t(`wizard.state.${st}`)}</span>}
              {st !== "done" && (
                <button className="btn btn-ghost h-[22px] px-2 text-[11px]" onClick={() => go(s)}>
                  {t("wizard.open")}
                </button>
              )}
            </div>
          );
        })}
      </div>
      <p className="px-3 pt-3 text-[11.5px] text-dim leading-relaxed">{t("wizard.finishHelp")}</p>
      <div className="px-3 pt-2">
        <button
          className="btn btn-primary"
          data-testid="wizard-finish"
          onClick={() => {
            updateRecord(m.key, (r) => markHidden(r, open));
            closeWizard();
          }}
        >
          {t("wizard.finish")}
        </button>
      </div>
    </div>
  );
}

/** Top bar: "Setup 3 of 9" while the parameters show something isn't set up. Never a popup. */
export function SetupChip() {
  const { t } = useTranslation();
  const m = useWizard();
  const on = useWizardUi((s) => s.on);
  const view = useApp((s) => s.view);
  const armed = useApp((s) => !!s.t?.armed);
  if (armed || (on && view === "setup") || !shouldRemind(m.steps, m.firmware, m.params, m.rec)) return null;
  const { done, total } = progress(m.steps, m.firmware, m.params, m.rec);
  return (
    <button
      data-testid="setup-chip"
      className="inline-flex items-center gap-1.5 h-[22px] px-2 rounded-[5px] border border-warn/45 bg-warn/10 text-xs num hover:bg-warn/20"
      title={t("wizard.chipTitle")}
      onClick={() => openWizard(m)}
    >
      <i className="w-1.5 h-1.5 rounded-full bg-warn" />
      {t("wizard.chip", { done, total })}
    </button>
  );
}
