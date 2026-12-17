// The one confirmation dialog for commands sent from places without their own
// confirm control (⌘K, mode menus while armed, link changes). See lib/safety.ts.
import { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { AlertTriangle } from "lucide-react";
import { answer, useConfirm } from "../lib/safety";
import { activeVehicleColor, useFleet } from "../lib/fleet";
import { ArmedChip, VehicleIdentity } from "./SetupVehicleBar";
import { modeLabelOf } from "../lib/modeLabel";

export function ConfirmDialog() {
  const { t } = useTranslation();
  const q = useConfirm((c) => c.pending);
  const vehicle = useFleet((f) => (q?.vehicle === undefined ? undefined : f.vehicles.find((v) => v.sysid === q.vehicle)));
  const yes = useRef<HTMLButtonElement>(null);
  const no = useRef<HTMLButtonElement>(null);

  const openedAt = useRef(0);

  useEffect(() => {
    if (!q) return;
    openedAt.current = performance.now();
    // Focus a moment later: the Enter that chose a ⌘K item is still going
    // (keypress, keyup) and must not press the button it lands on.
    // A dangerous action never sits on the default button: Enter cancels it.
    const focus = window.setTimeout(() => (q.danger ? no : yes).current?.focus(), 250);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        answer(false);
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.clearTimeout(focus);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [q]);

  // A confirm in the first moments can only be the key or click that opened the dialog.
  const confirm = () => {
    if (performance.now() - openedAt.current > 250) answer(true);
  };

  if (!q) return null;
  const vars = { ...q.vars, mode: q.vars?.mode ? modeLabelOf(String(q.vars.mode), q.vehicle) : undefined };
  return (
    <div className="fixed inset-0 z-3000 bg-black/45 grid place-items-center p-4" onMouseDown={() => answer(false)}>
      <div
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="confirm-title"
        aria-describedby="confirm-body"
        className="panel bg-panel shadow-2xl w-full max-w-[400px]"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="flex items-start gap-2.5 px-4 pt-3.5 pb-3">
          <AlertTriangle size={16} className={`mt-0.5 shrink-0 ${q.danger ? "text-bad" : "text-primary"}`} aria-hidden />
          <div className="min-w-0">
            <div id="confirm-title" className="text-[14px] font-semibold">
              {t(`safety.${q.key}.title`, vars)}
            </div>
            <p id="confirm-body" className="text-[12px] text-muted mt-1">
              {t(`safety.${q.key}.body`, vars)}
            </p>
            {vehicle && (
              <div
                className="mt-2.5 flex items-center gap-2 px-2.5 py-2 rounded-md border"
                style={{ borderColor: `color-mix(in oklab, ${activeVehicleColor(vehicle.sysid)} 45%, transparent)`, background: `color-mix(in oklab, ${activeVehicleColor(vehicle.sysid)} 9%, transparent)` }}
                data-confirm-vehicle={vehicle.sysid}
              >
                <VehicleIdentity v={vehicle} color={activeVehicleColor(vehicle.sysid)} size={28} />
                <span className="flex-1" />
                <ArmedChip armed={vehicle.armed} />
              </div>
            )}
            {q.satellite && q.key !== "satellite" && (
              <p className="text-[12px] text-warn mt-1.5" data-satellite>
                {t("safety.satelliteNote")}
              </p>
            )}
          </div>
        </div>
        <div className="flex justify-end gap-2 px-4 pb-3.5">
          <button ref={no} className="btn" onClick={() => answer(false)}>
            {t(`safety.${q.no ?? "cancel"}`)}
          </button>
          <button ref={yes} className={`btn ${q.danger ? "btn-danger" : "btn-primary"}`} onClick={confirm}>
            {t(`safety.${q.key}.ok`, vars)}
          </button>
        </div>
      </div>
    </div>
  );
}
