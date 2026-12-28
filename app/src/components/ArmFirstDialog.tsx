// "Needs arming first": shown when Takeoff, or TAKEOFF / AUTO / MISSION, is
// picked for a disarmed vehicle. One slide arms and takes off (or starts the
// mission); the arming checks are in view before the slide, and a refusal
// stays on screen in the vehicle's own words. Logic in lib/armFirst.ts.
import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { CircleAlert, CircleCheck, ShieldAlert, X } from "lucide-react";
import { armFirstGo, armFirstOnlyMode, closeArmFirst, useArmFirst } from "../lib/armFirst";
import { useAutopilotChecks } from "../lib/autopilotChecks";
import { useChecklist } from "../lib/preflight";
import { useFleet, vehicleName } from "../lib/fleet";
import { useApp } from "../lib/store";
import { setTakeoffHeight, useTakeoffHeight } from "../lib/takeoffHeight";
import { fmtAlt, fromDisplay, toDisplay, unitOf, useUnits } from "../lib/units";
import { missionBlocks } from "../lib/missionReady";
import { SlideToConfirm } from "./SlideToConfirm";
import { modeLabelOf } from "../lib/modeLabel";
import { armsAndTakesOffInOneStep } from "../lib/heli";
import { NumField } from "./settings/NumField";

/** At most this many arming check lines; the rest are counted. */
const MAX_CHECKS = 6;

export function ArmFirstDialog() {
  const { t } = useTranslation();
  const ask = useArmFirst((a) => a.ask);
  const busy = useArmFirst((a) => a.busy);
  const error = useArmFirst((a) => a.error);
  const activeSysid = useApp((s) => s.t?.sysid ?? null);
  const activeArmed = useApp((s) => s.t?.armed ?? false);
  // Asked for the active vehicle when it was active; otherwise a fleet vehicle.
  const forActive = useArmFirst((a) => a.forActive);
  const fleetV = useFleet((f) => (ask ? f.vehicles.find((v) => v.sysid === ask.sysid) : undefined));
  const usual = useTakeoffHeight(ask ? [ask.sysid] : undefined);
  // The height is kept in metres and shown in the user's altitude unit.
  const u = useUnits();
  // Start mission on the active vehicle: what ArduPilot would refuse once
  // armed (no position yet, no mission) holds the slide until it clears.
  const block = useApp((s) => (ask?.intent === "mission" && forActive ? (missionBlocks(s.t)[0] ?? null) : null));
  // A traditional helicopter: arming and the rotor run-up go through the pilot's RC interlock switch, so no slide.
  // For a fleet vehicle that isn't active yet only its HEARTBEAT is known here; armFirstGo checks again once it is active.
  const runup = useApp((s) => (forActive ? !armsAndTakesOffInOneStep(s.t?.firmware, s.t?.mav_type, s.params) : !!fleetV && !armsAndTakesOffInOneStep(fleetV.firmware, fleetV.mav_type, {})));

  // Another vehicle became active, or this one was armed some other way: the
  // question is moot. Not while a refusal is shown: arming may have worked and
  // the takeoff been refused, and that must stay on screen.
  useEffect(() => {
    if (!ask || busy) return;
    const gone = forActive ? activeSysid !== ask.sysid : !fleetV;
    const armed = forActive ? activeArmed : !!fleetV?.armed;
    if (gone || (armed && !error)) closeArmFirst();
  }, [ask, busy, forActive, activeSysid, activeArmed, fleetV, error]);

  useEffect(() => {
    if (!ask) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !useArmFirst.getState().busy) {
        e.preventDefault();
        e.stopPropagation();
        closeArmFirst();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [ask]);

  if (!ask) return null;
  const alt = ask.alt ?? usual;
  const mode = ask.mode ? modeLabelOf(ask.mode, ask.sysid) : "";
  const name = vehicleName(ask.sysid);
  const vars = { mode, name, alt: fmtAlt(alt, u) };
  const body = ask.mode ? `armFirst.body.${ask.intent}Mode` : `armFirst.body.${ask.intent}`;
  return (
    <div className="fixed inset-0 z-3000 bg-black/45 grid place-items-center p-4" onMouseDown={() => !busy && closeArmFirst()}>
      <div role="alertdialog" aria-modal="true" aria-labelledby="armfirst-title" className="panel bg-panel shadow-2xl w-full max-w-[420px]" onMouseDown={(e) => e.stopPropagation()} data-arm-first>
        <div className="flex items-start gap-2.5 px-4 pt-3.5 pb-2">
          <ShieldAlert size={16} className="mt-0.5 shrink-0 text-warn" aria-hidden />
          <div className="min-w-0 flex-1">
            <div id="armfirst-title" className="text-[14px] font-semibold">
              {t("armFirst.title")}
            </div>
            {/* "Arm it and ... in one slide" doesn't hold on a helicopter: its note below says what does. */}
            {!runup && <p className="text-[12px] text-muted mt-1">{t(body, vars)}</p>}
          </div>
          <button className="btn btn-ghost h-6 w-6 p-0 grid place-items-center shrink-0" aria-label={t("common.close")} disabled={busy} onClick={closeArmFirst}>
            <X size={13} />
          </button>
        </div>

        {ask.intent === "takeoff" && (
          <label className="flex items-center gap-2 px-4 pb-2 text-[12px]">
            {t("actions.takeoffAlt")}
            {/* Commits on Enter or blur, at least 1 m, like the Vehicle drawer's box. */}
            <NumField
              value={toDisplay("alt", alt, u)}
              digits={1}
              min={+toDisplay("alt", 1, u).toFixed(1)}
              disabled={busy}
              unit={unitOf("alt", u)}
              onCommit={(v) => {
                const n = Math.max(1, fromDisplay("alt", v, u));
                useArmFirst.setState({ ask: { ...ask, alt: n } });
                setTakeoffHeight(n, [ask.sysid]);
              }}
            />
          </label>
        )}

        {forActive ? <ArmingChecks /> : <FleetArmingChecks warning={fleetV?.warning} />}

        {block && (
          <div className="mx-4 mb-2 rounded-md border border-warn/50 bg-warn/10 px-2.5 py-2 text-[12px]" role="status" data-arm-first-wait={block}>
            <div className="font-semibold text-warn">{t(`armFirst.wait.${block}.title`)}</div>
            <div className="mt-0.5 text-muted">{t(`armFirst.wait.${block}.body`)}</div>
          </div>
        )}

        {runup && (
          <div className="mx-4 mb-2 rounded-md border border-warn/50 bg-warn/10 px-2.5 py-2 text-[12px]" role="status" data-arm-first-heli>
            <div className="font-semibold text-warn">{t("armFirst.heli.title")}</div>
            <div className="mt-0.5 text-muted">{t("armFirst.heli.body")}</div>
          </div>
        )}

        {error && (
          <div className="mx-4 mb-2 rounded-md border border-bad/50 bg-bad/10 px-2.5 py-2 text-[12px]" role="alert" data-arm-first-error>
            <div className="font-semibold text-bad">{t("armFirst.refused")}</div>
            <div className="mt-0.5">{error}</div>
          </div>
        )}

        <div className="px-4 pb-3.5 pt-1 flex flex-col gap-2">
          {!runup && (
            <SlideToConfirm
              label={t(ask.intent === "takeoff" ? "armFirst.slide.takeoff" : "armFirst.slide.mission", vars)}
              releaseLabel={t("armFirst.release")}
              tone="primary"
              busy={busy}
              disabled={busy || !!block || (ask.intent === "takeoff" && !(alt >= 1))}
              onConfirm={() => void armFirstGo()}
            />
          )}
          <div className="flex justify-end gap-2">
            {ask.mode && (
              <button className="btn" disabled={busy} onClick={() => void armFirstOnlyMode()} title={t("armFirst.onlyModeTip")}>
                {t("armFirst.onlyMode", { mode })}
              </button>
            )}
            <button className="btn" disabled={busy} onClick={closeArmFirst}>
              {t("common.cancel")}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

/** What the autopilot and the preflight checklist say about arming right now. */
function ArmingChecks() {
  const { t } = useTranslation();
  const v = useAutopilotChecks();
  const list = useChecklist();
  // Errors first; warnings too (PX4 reports some refusals, "GPS fix too low", as warnings).
  const all = v ? v.groups.flatMap((g) => g.items) : [];
  const items = [...all.filter((i) => i.level === "error"), ...all.filter((i) => i.level !== "error")];
  const errors = all.filter((i) => i.level === "error").length;
  const blocked = v?.canArm === false || errors > 0;
  return (
    <div className="mx-4 mb-2 rounded-md border border-line bg-raised/60 px-2.5 py-2 text-[12px]" data-arm-checks>
      <div className={`flex items-center gap-1.5 font-semibold ${blocked ? "text-bad" : items.length ? "text-warn" : "text-ok"}`}>
        {blocked ? <CircleAlert size={13} /> : <CircleCheck size={13} />}
        {blocked ? t("armFirst.checks.failing", { count: errors }) : t(v ? (items.length ? "armFirst.checks.warnings" : "armFirst.checks.ok") : "armFirst.checks.unknown", { count: items.length })}
      </div>
      {items.length > 0 && (
        <ul className="mt-1 space-y-0.5">
          {items.slice(0, MAX_CHECKS).map((i, n) => (
            <li key={n} className={`text-[11.5px] ${i.level === "error" ? "text-muted" : "text-warn"}`}>
              {i.text}
            </li>
          ))}
          {items.length > MAX_CHECKS && <li className="text-[11px] text-dim">{t("armFirst.checks.more", { count: items.length - MAX_CHECKS })}</li>}
        </ul>
      )}
      {list.failing.length > 0 && (
        <div className="mt-1.5 text-[11.5px] text-warn line-clamp-2" title={list.failing.join("\n")}>
          {t("armFirst.checks.preflight", { count: list.failing.length })}: {list.failing.join(" · ")}
        </div>
      )}
    </div>
  );
}

/** Another vehicle of the fleet: its latest PreArm/warning text, if any. */
function FleetArmingChecks({ warning }: { warning?: string | null }) {
  const { t } = useTranslation();
  return (
    <div className="mx-4 mb-2 rounded-md border border-line bg-raised/60 px-2.5 py-2 text-[12px]" data-arm-checks>
      <div className={`flex items-center gap-1.5 font-semibold ${warning ? "text-warn" : "text-muted"}`}>
        {warning ? <CircleAlert size={13} /> : <CircleCheck size={13} />}
        {t(warning ? "armFirst.checks.fleetWarning" : "armFirst.checks.unknown")}
      </div>
      {warning && <div className="mt-1 text-[11.5px] text-warn">{warning}</div>}
    </div>
  );
}
