// Loiter radius popover of the Fly view's flight-controls strip: a slider
// and number for the radius, the direction (where the autopilot has one),
// and "only this flight". While it is open the map shows the new circle
// around each plane's loiter centre, with a handle that drags the radius
// (components/loiterLayer.ts). Sent as a fleet job to every selected plane.
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { RotateCcw, RotateCw } from "lucide-react";
import type { FleetVehicle } from "../lib/core";
import { mapCommand } from "../lib/mapTools";
import { useApp } from "../lib/store";
import { fmtUnit, fromDisplay, toDisplay, unitOf, useUnits } from "../lib/units";
import { lastBoardKey } from "../lib/boardKey";
import { useLogbook } from "../lib/logbook";
import { clampLoiter, currentRadius, loiterOf, loiterRange, loiterTargets, rememberOldRadius, restoreKey, signedRadius, useLoiterDraft, useLoiterPrefs } from "../lib/loiterRadius";

export function LoiterRadiusPanel({ targets, close }: { targets: FleetVehicle[]; close: () => void }) {
  const { t } = useTranslation();
  useUnits((u) => u.dist);
  const planes = loiterTargets(targets);
  const range = loiterRange(planes);
  // The active vehicle's loaded value, when it is one of the targets.
  const active = planes.find((v) => v.active) ?? null;
  const now = useApp((s) => (active ? currentRadius(s.params, loiterOf(active)) : null));
  const draft = useLoiterDraft((s) => s.draft);
  const onlyThisFlight = useLoiterPrefs((s) => s.onlyThisFlight);
  // Read again when the logbook hears who is on an id.
  useLogbook((s) => s.view);
  const restoring = useLoiterPrefs((s) => planes.some((v) => restoreKey(v.sysid, lastBoardKey(v.sysid)) in s.restore));
  const key = planes.map((v) => v.sysid).join(",");
  // What is being typed; null shows the draft. Applied on Enter, blur or Set,
  // so typing "150" isn't clamped to the minimum at its first digit.
  const [text, setText] = useState<string | null>(null);

  // Start from the vehicle's own value; the draft is the map's preview too.
  useEffect(() => {
    const start = now ?? 80;
    useLoiterDraft.getState().set({
      sysids: planes.map((v) => v.sysid),
      radius: clampLoiter(start, range.min, range.max),
      clockwise: !range.direction || start >= 0,
      min: range.min,
      max: range.max,
    });
    return () => useLoiterDraft.getState().set(null);
    // Only when the vehicles change, not on each telemetry update.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  if (!draft) return null;
  const unit = unitOf("dist");
  const shown = Math.round(toDisplay("dist", draft.radius));
  const signed = signedRadius(draft.radius, draft.clockwise);
  const same = now !== null && planes.length === 1 && Math.round(now) === signed;
  const hovering = planes.find((v) => loiterOf(v)?.hover_modes.includes(v.mode));
  const commitText = () => {
    if (text === null) return;
    const n = Number(text);
    if (text.trim() !== "" && Number.isFinite(n) && n > 0) useLoiterDraft.getState().setRadius(fromDisplay("dist", n));
    setText(null);
  };
  const go = () => {
    commitText();
    const d = useLoiterDraft.getState().draft;
    if (!d) return;
    // Only a flight in progress has an end to undo it at.
    if (onlyThisFlight) rememberOldRadius(planes.filter((v) => v.armed).map((v) => v.sysid));
    close();
    mapCommand("loiterRadius", { loiterRadius: signedRadius(d.radius, d.clockwise) });
  };

  return (
    <div className="flex w-[220px] flex-col gap-2 text-[12px]" data-loiter-panel>
      <div className="flex items-baseline justify-between">
        <b className="font-semibold">{t("flightStrip.loiterTitle")}</b>
        {now !== null && (
          <span className="text-[11px] text-dim num">
            {t("flightStrip.loiterNow", {
              r: fmtUnit("dist", Math.abs(now), 0) + (now < 0 ? " ↺" : ""),
            })}
          </span>
        )}
      </div>
      <div className="flex items-center gap-1.5">
        <input
          type="range"
          className="min-w-0 flex-1 accent-primary"
          min={range.min}
          max={range.sliderMax}
          step={5}
          value={Math.min(draft.radius, range.sliderMax)}
          aria-label={t("flightStrip.loiterTitle")}
          onChange={(e) => useLoiterDraft.getState().setRadius(Number(e.target.value))}
        />
        <input
          className="input h-7 w-[58px] num text-end"
          type="number"
          min={0}
          value={text ?? shown}
          aria-label={t("flightStrip.loiterInput", { unit })}
          onChange={(e) => setText(e.target.value)}
          onBlur={commitText}
          onKeyDown={(e) => e.key === "Enter" && go()}
        />
        <span className="w-5 text-[11px] text-dim">{unit}</span>
      </div>
      {range.direction ? (
        <div className="grid grid-cols-2 gap-1" role="radiogroup">
          {([true, false] as const).map((cw) => (
            <button
              key={String(cw)}
              role="radio"
              aria-checked={draft.clockwise === cw}
              className={`btn h-7 gap-1 px-1 text-[11px] ${draft.clockwise === cw ? "border-primary text-primary" : ""}`}
              onClick={() => useLoiterDraft.getState().set({ ...draft, clockwise: cw })}
            >
              {cw ? <RotateCw size={12} /> : <RotateCcw size={12} />}
              {t(cw ? "flightStrip.loiterCw" : "flightStrip.loiterCcw")}
            </button>
          ))}
        </div>
      ) : (
        <span className="text-[11px] text-dim">{t("flightStrip.loiterCwOnly")}</span>
      )}
      <label className="flex items-center gap-1.5" title={t("flightStrip.loiterOnlyFlightHelp")}>
        <input type="checkbox" checked={onlyThisFlight} onChange={(e) => useLoiterPrefs.getState().set({ onlyThisFlight: e.target.checked })} />
        {t("flightStrip.loiterOnlyFlight")}
      </label>
      {restoring && <span className="text-[11px] text-dim">{t("flightStrip.loiterRestoring")}</span>}
      {hovering && <span className="text-[11px] text-warn">{t("flightStrip.loiterHover", { mode: hovering.mode })}</span>}
      <span className="text-[11px] text-dim">{t("flightStrip.loiterDrag")}</span>
      <button className="btn btn-primary h-7" disabled={same || !planes.length} onClick={go}>
        {same
          ? t("flightStrip.loiterSame")
          : t("flightStrip.loiterApply", {
              r: `${shown} ${unit}${draft.clockwise ? "" : " ↺"}`,
            })}
      </button>
    </div>
  );
}
