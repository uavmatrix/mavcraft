// The Plan toolbar's word on Write: progress while the plan goes to the
// vehicle, "Written to DF3 · 12 items" once it has it, the vehicle's reason
// when it refuses, and afterwards whether the plan on screen is still the one
// on the vehicle. Next to the Write button, so no pop-up is needed.
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { CircleAlert, CircleCheck, Loader2, TriangleAlert, X } from "lucide-react";
import { useApp } from "../../lib/store";
import { vehicleName } from "../../lib/fleet";
import { dismissFailure, syncView, usePlanOnVehicle, vehiclePlan } from "../../lib/planOnVehicle";
import { locale } from "../../lib/locale";

/** How long a fresh "Written" stays highlighted, ms. */
const FRESH_MS = 2500;

export function PlanSyncChip() {
  const { t } = useTranslation();
  const items = useApp((s) => s.mission);
  const dirty = useApp((s) => s.missionDirty);
  const sysid = useApp((s) => (s.vehicleSeen ? s.t?.sysid : null));
  const missionId = useApp((s) => s.t?.mission_id ?? 0);
  const total = useApp((s) => s.t?.mission_total ?? null);
  const missionState = useApp((s) => s.t?.mission_state);
  const firmware = useApp((s) => s.t?.firmware ?? null);
  const progress = useApp((s) => (s.missionProgress?.op === "upload" ? s.missionProgress : null));
  // Names follow "Name and colour" and link names; read when the chip draws.
  useApp((s) => s.settings.vehicleMeta);
  const st = usePlanOnVehicle();
  const view = syncView(items, sysid, vehiclePlan({ firmware, mission_id: missionId, mission_total: total, mission_state: missionState }), st);
  const at = view.kind === "onVehicle" && view.how === "written" ? view.at : 0;
  const [fresh, setFresh] = useState(false);
  useEffect(() => {
    if (!at || Date.now() - at > FRESH_MS) return;
    setFresh(true);
    const id = setTimeout(() => setFresh(false), FRESH_MS);
    return () => clearTimeout(id);
  }, [at]);

  if (sysid == null || view.kind === "unknown") {
    return dirty ? <span className="text-warn me-2">{t("plan.unsaved")}</span> : null;
  }
  const name = vehicleName(sysid);
  // min-w-0: on a crowded toolbar the chip shortens (…) before anything is pushed off the end.
  const base = "me-2 h-6 px-1.5 inline-flex items-center gap-1 rounded whitespace-nowrap min-w-0 max-w-[460px] transition-colors duration-700";

  switch (view.kind) {
    case "writing": {
      const pct = progress && progress.total ? Math.round((100 * progress.done) / progress.total) : 0;
      const text = progress ? t("plan.sync.writingN", { name, done: progress.done, total: progress.total }) : t("plan.sync.writing", { name });
      // The full text on hover, as the chip may be shortened on a crowded toolbar.
      return (
        <span className={`${base} relative text-warn`} title={text} data-testid="plan-sync" data-state="writing">
          <Loader2 size={13} className="animate-spin shrink-0" />
          <span className="truncate tabular-nums">{text}</span>
          <i className="absolute start-1.5 end-1.5 bottom-0 h-[2px] bg-line rounded overflow-hidden">
            <i className="block h-full bg-warn transition-[width] duration-200" style={{ width: `${pct}%` }} />
          </i>
        </span>
      );
    }
    case "failed": {
      const { text, item } = view.failure;
      return (
        <span className={`${base} text-bad bg-bad/10`} data-testid="plan-sync" data-state="failed">
          <CircleAlert size={13} className="shrink-0" />
          <button className="truncate text-start hover:underline" title={text} onClick={() => item != null && item < items.length && useApp.getState().set({ selectedWp: item })}>
            {text}
          </button>
          <button className="btn btn-ghost h-5 w-5 p-0 shrink-0" title={t("plan.sync.dismiss")} onClick={dismissFailure}>
            <X size={12} />
          </button>
        </span>
      );
    }
    case "onVehicle": {
      const time = new Date(view.at).toLocaleTimeString(locale(), { hour: "numeric", minute: "2-digit" });
      const text = view.how === "written" ? t("plan.sync.written", { name, count: view.count, time }) : t("plan.sync.read", { name, count: view.count });
      return (
        <span className={`${base} text-ok ${fresh ? "bg-ok/15" : ""}`} title={`${text}\n${t("plan.sync.onVehicleHint", { name })}`} data-testid="plan-sync" data-state="on-vehicle">
          <CircleCheck size={13} className="shrink-0" />
          <span className="truncate tabular-nums">{text}</span>
        </span>
      );
    }
    case "edited":
      return (
        <span className={`${base} text-warn`} title={`${t("plan.sync.edited", { name })}\n${t("plan.sync.editedHint", { name })}`} data-testid="plan-sync" data-state="edited">
          <i className="inline-block w-1.5 h-1.5 rounded-full bg-warn shrink-0" />
          <span className="truncate">{t("plan.sync.edited", { name })}</span>
        </span>
      );
    case "changedOnVehicle":
      return (
        <span className={`${base} text-warn`} title={`${t("plan.sync.changed", { name })}\n${t("plan.sync.changedHint", { name })}`} data-testid="plan-sync" data-state="changed">
          <TriangleAlert size={13} className="shrink-0" />
          <span className="truncate">{t("plan.sync.changed", { name })}</span>
        </span>
      );
  }
}
