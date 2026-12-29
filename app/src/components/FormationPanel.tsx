// Formation flight in the Fly view: the start dialog (leader, shape, spacing,
// who joins and why not), and the bar in the Fleet panel while it flies
// (live shape and spacing, each wingman's state, Stop).
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { ChevronRight, Crown, Shapes, Square, X } from "lucide-react";
import type { FleetVehicle, FormationShape, FormationStatus, FormationWing } from "../lib/core";
import { select, useFleet, vehicleColor, vehicleName } from "../lib/fleet";
import {
  ALT_STEP,
  GAP,
  SHAPES,
  changeFormation,
  dismissFormation,
  formationOf,
  isRunning,
  leaveText,
  removeWingman,
  settingsFrom,
  slot,
  startFormation,
  stopFormation,
  useFormation,
  useFormationPrefs,
  watchFormations,
  wingPlace,
} from "../lib/formation";
import { SlideToConfirm } from "./SlideToConfirm";
import { HelpTip } from "./HelpTip";

/** A small top-down picture of a shape: the leader orange, wingmen grey. */
export function ShapeIcon({ shape, n = 4, size = 34 }: { shape: FormationShape; n?: number; size?: number }) {
  const pts = Array.from({ length: n }, (_, i) => slot(shape, i, n, 1));
  const all: [number, number][] = [[0, 0], ...pts];
  const xs = all.map((p) => p[1]);
  const ys = all.map((p) => -p[0]);
  const [x0, x1, y0, y1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
  const span = Math.max(x1 - x0, y1 - y0, 1);
  const pad = 4;
  const k = (size - 2 * pad) / span;
  const cx = (x: number) => pad + (x - x0) * k + ((size - 2 * pad) - (x1 - x0) * k) / 2;
  const cy = (y: number) => pad + (y - y0) * k + ((size - 2 * pad) - (y1 - y0) * k) / 2;
  return (
    <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} aria-hidden>
      {pts.map((p, i) => (
        <circle key={i} cx={cx(p[1])} cy={cy(-p[0])} r={2.4} fill="currentColor" opacity={0.75} />
      ))}
      <path d={`M${cx(0)} ${cy(0) - 4} l3.4 6.5 h-6.8 z`} fill="#f97316" />
    </svg>
  );
}

function ShapePicker({ value, n, onPick, compact }: { value: FormationShape; n: number; onPick: (s: FormationShape) => void; compact?: boolean }) {
  const { t } = useTranslation();
  return (
    <div className={`grid ${compact ? "grid-cols-8 gap-0.5" : "grid-cols-4 gap-1.5"}`} role="radiogroup" aria-label={t("formation.shape")}>
      {SHAPES.map((s) => (
        <button
          key={s}
          role="radio"
          aria-checked={value === s}
          title={t(`formation.shapes.${s}`)}
          className={`flex flex-col items-center rounded-md border ${compact ? "py-0.5" : "py-1.5 gap-0.5"} ${
            value === s ? "border-primary bg-primary-soft text-fg" : "border-line text-muted hover:bg-raised hover:text-fg"
          }`}
          onClick={() => onPick(s)}
        >
          <ShapeIcon shape={s} n={Math.max(3, Math.min(n, 6))} size={compact ? 22 : 34} />
          {!compact && <span className="text-[10.5px] leading-tight">{t(`formation.shapes.${s}`)}</span>}
        </button>
      ))}
    </div>
  );
}

function NumberField({ label, help, value, range, onChange }: { label: string; help: string; value: number; range: { min: number; max: number }; onChange: (v: number) => void }) {
  const [draft, setDraft] = useState(String(value));
  const commit = () => {
    const n = Math.round(Number(draft));
    const v = Number.isFinite(n) ? Math.min(range.max, Math.max(range.min, n)) : value;
    setDraft(String(v));
    if (v !== value) onChange(v);
  };
  return (
    <label className="flex items-center gap-1.5 text-[11.5px] text-muted">
      <span>{label}</span>
      <HelpTip text={help} />
      <span className="flex-1" />
      <input
        className="input w-16 h-7 num text-end"
        type="number"
        min={range.min}
        max={range.max}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => e.key === "Enter" && commit()}
      />
      <span className="text-dim w-3">m</span>
    </label>
  );
}

/** Why a vehicle would be left out, before starting: the same checks the core makes. */
function notReady(v: FleetVehicle | undefined): string | null {
  if (!v) return "vehicleLost";
  if (!v.commands.follow) return "cantFollow";
  if (!v.armed || !v.airborne) return "notFlying";
  if (!v.has_position) return "noPosition";
  return null;
}

/** The start dialog, fresh each time it opens. */
export function FormationOverlay() {
  const dialog = useFormation((f) => f.dialog);
  return dialog ? <FormationDialog key={`${dialog.leader}-${dialog.targets.join()}`} targets={dialog.targets} leader0={dialog.leader} /> : null;
}

function FormationDialog({ targets, leader0 }: { targets: number[]; leader0: number | null }) {
  const { t } = useTranslation();
  const vehicles = useFleet((f) => f.vehicles);
  const prefs = useFormationPrefs();
  const activeSys = vehicles.find((v) => v.active)?.sysid;
  const [leader, setLeader] = useState<number>(() => leader0 ?? (activeSys !== undefined && targets.includes(activeSys) ? activeSys : targets[0]));
  const [busy, setBusy] = useState(false);
  // Every vehicle can be ticked in or out; the ones it was opened for start ticked.
  const pool = [...new Set([...targets, ...vehicles.map((v) => v.sysid)])];
  const [picked, setPicked] = useState<Set<number>>(() => new Set(targets));
  const close = () => useFormation.getState().set({ dialog: null });
  const byId = (s: number) => vehicles.find((v) => v.sysid === s);
  const candidates = pool.filter((s) => s !== leader);
  const wingmen = candidates.filter((s) => picked.has(s));
  const toggle = (s: number) =>
    setPicked((p) => {
      const n = new Set(p);
      if (n.has(s)) n.delete(s);
      else n.add(s);
      return n;
    });
  const lv = byId(leader);
  const leaderWhy = lv ? (lv.armed && (lv.airborne || lv.class === "rover" || lv.class === "boat") ? null : "notFlying") : "vehicleLost";
  const list = useFormation((f) => f.list);
  // Leaders of other running formations can't be wingmen here.
  const leads = (s: number) => list.some((f) => isRunning(f) && f.leader === s && s !== leader);
  const why = (s: number) => (leads(s) ? "leadsFormation" : notReady(byId(s)));
  const ready = wingmen.filter((s) => why(s) === null);
  const settings = settingsFrom(prefs);
  const own = list.find((f) => isRunning(f) && f.leader === leader);
  const leaderIn = formationOf(list, leader);
  // Notes for vehicles that fly in another formation now.
  const elsewhere = (s: number) => {
    const f = formationOf(list, s);
    return f && f.role === "wingman" && f.status.leader !== leader ? f.status.leader : null;
  };
  return (
    <div className="fixed inset-0 z-2000 bg-black/45 grid place-items-center p-4" onMouseDown={close}>
      <div role="dialog" aria-modal="true" className="panel bg-panel shadow-2xl flex flex-col max-h-[86vh] w-full max-w-[480px]" onMouseDown={(e) => e.stopPropagation()}>
        <div className="flex items-start gap-2.5 px-4 pt-3.5 pb-2.5 border-b border-line/70">
          <Shapes size={16} className="mt-0.5 text-primary" />
          <div className="flex-1 min-w-0">
            <div className="text-[14px] font-semibold">{t("formation.title")}</div>
            <div className="text-[11.5px] text-dim mt-0.5">{t("formation.sub")}</div>
          </div>
          <button className="text-dim hover:text-fg" onClick={close} title={t("common.close")}>
            <X size={15} />
          </button>
        </div>
        <div className="overflow-y-auto px-4 py-3 flex flex-col gap-3">
          <label className="flex items-center gap-2 text-[12px]">
            <Crown size={13} className="text-primary" />
            <span className="text-muted">{t("formation.leader")}</span>
            <HelpTip text={t("formation.leaderHelp")} />
            <span className="flex-1" />
            <select
              className="input h-7 w-44"
              value={leader}
              onChange={(e) => {
                const l = Number(e.target.value);
                // The old leader becomes a ticked wingman, like the others it was opened with.
                setPicked((p) => new Set([...p, leader]));
                setLeader(l);
              }}
            >
              {pool.map((s) => (
                <option key={s} value={s}>
                  {vehicleName(s)}
                </option>
              ))}
            </select>
          </label>
          {leaderWhy && <p className="text-[11px] text-warn -mt-1.5">{t(`formation.leaderWhy.${leaderWhy}`)}</p>}
          {!leaderWhy && own && <p className="text-[11px] text-dim -mt-1.5">{t("formation.replaces")}</p>}
          {!leaderWhy && leaderIn?.role === "wingman" && <p className="text-[11px] text-dim -mt-1.5">{t("formation.leaderLeaves", { leader: vehicleName(leaderIn.status.leader!) })}</p>}

          <ShapePicker value={prefs.shape} n={wingmen.length} onPick={(shape) => useFormationPrefs.getState().set({ shape })} />
          <div className="grid grid-cols-2 gap-x-4">
            <NumberField label={t("formation.gap")} help={t("formation.gapHelp")} value={settings.gap} range={GAP} onChange={(gap) => useFormationPrefs.getState().set({ gap })} />
            <NumberField label={t("formation.altStep")} help={t("formation.altStepHelp")} value={settings.altStep} range={ALT_STEP} onChange={(altStep) => useFormationPrefs.getState().set({ altStep })} />
          </div>

          <div className="rounded-md border border-line/70">
            <div className="px-2.5 h-7 flex items-center gap-1.5 text-[10.5px] uppercase tracking-wider font-semibold text-dim border-b border-line/60">
              {t("formation.wingmen", { n: ready.length, total: wingmen.length })}
              <HelpTip text={t("formation.pickHelp")} />
            </div>
            {candidates.map((s) => {
              const on = picked.has(s);
              const no = why(s);
              const n = ready.indexOf(s) + 1;
              const from = elsewhere(s);
              return (
                <label key={s} className="flex items-center gap-2 px-2.5 h-7 text-[12px] border-b border-line/40 last:border-0 cursor-pointer hover:bg-raised/60" data-wingman={s}>
                  <input type="checkbox" className="accent-primary" checked={on} onChange={() => toggle(s)} />
                  <i className="w-2 h-2 rounded-full shrink-0" style={{ background: vehicleColor(s) }} />
                  <span className={`flex-1 truncate ${no || !on ? "text-dim" : ""}`}>{vehicleName(s)}</span>
                  {!on ? null : no ? (
                    <span className="text-[11px] text-warn">{t(no === "vehicleLost" ? "formation.notHeard" : `formation.leave.${no}`)}</span>
                  ) : (
                    <span className="text-[11px] text-dim num">
                      {from !== null && <span className="text-muted">{t("formation.movesFrom", { leader: vehicleName(from) })} · </span>}
                      {t("formation.layer", { n, m: Math.min(100, settings.altStep * n) })}
                    </span>
                  )}
                </label>
              );
            })}
          </div>
          {ready.some((s) => byId(s)?.class === "plane") && <p className="text-[11px] text-muted">{t("formation.planes")}</p>}
          <p className="text-[11px] text-dim">{t("formation.how")}</p>
        </div>
        <div className="px-4 pb-4 pt-1">
          <SlideToConfirm
            label={t("formation.slide", { count: ready.length })}
            releaseLabel={t("formation.release")}
            disabled={busy || !!leaderWhy || ready.length === 0}
            busy={busy}
            onConfirm={() => {
              setBusy(true);
              void startFormation(leader, wingmen, settings).then((st) => {
                setBusy(false);
                if (!st) return;
                close();
                // From now on the group's commands go to the leader: pick it,
                // so the next Fly to plainly goes to it.
                if (isRunning(st)) {
                  const sel = useFleet.getState().selection;
                  if (!(sel.length === 1 && sel[0] === leader)) select(leader, false);
                }
              });
            }}
          />
        </div>
      </div>
    </div>
  );
}

function wingText(w: FormationWing, plane: boolean, t: TFunction) {
  if (w.state !== "dropped") {
    const place = wingPlace(w, plane);
    if (place === "moving") return t("formation.state.moving", { m: Math.round(w.offBy ?? 0) });
    return t(place === "inPlace" ? "formation.state.inSlot" : "formation.state.joining");
  }
  const l = leaveText(w);
  const vars = { ...(l.vars ?? {}) };
  if (typeof vars.command === "string") vars.command = t(`fleet.action.${vars.command}`, { defaultValue: vars.command });
  if (typeof vars.mode === "string") vars.mode = t(`mode.${vars.mode}`, { defaultValue: vars.mode });
  if (w.reason === "joinedOther") vars.n = vehicleName(w.leader);
  return t(l.key, { ...vars });
}

/** In the Fleet panel: one bar per formation while it flies, and after it ended by itself until dismissed. */
export function FormationBars() {
  const list = useFormation((f) => f.list);
  useEffect(() => watchFormations(), []);
  // A stop by the user needs no explanation.
  const shown = list.filter((s) => s.leader !== null && s.state !== "off" && !(s.state === "stopped" && s.reason === "user"));
  return (
    <>
      {shown.map((s) => (
        <FormationBar key={s.leader!} status={s} many={shown.length > 1} />
      ))}
    </>
  );
}

function FormationBar({ status, many }: { status: FormationStatus; many: boolean }) {
  const { t } = useTranslation();
  // With several formations the shape and spacing controls fold away, so
  // the bars stay short; one click on the title opens them.
  const [open, setOpen] = useState<boolean | null>(null);
  const editing = open ?? !many;
  const prefs = useFormationPrefs();
  const leader = status.leader!;
  const running = isRunning(status);
  // The planes among the vehicles, as text: it only changes when one comes or goes.
  const planes = useFleet((f) =>
    f.vehicles
      .filter((v) => v.class === "plane")
      .map((v) => v.sysid)
      .join(","),
  ).split(",");
  const isPlane = (sysid: number) => planes.includes(String(sysid));
  const inSlot = status.wingmen.filter((w) => wingPlace(w, isPlane(w.sysid)) === "inPlace").length;
  const flying = status.wingmen.filter((w) => w.state !== "dropped").length;
  const shape = status.settings?.shape ?? prefs.shape;
  return (
    <div className="border-t border-line/70 px-2 py-1.5 flex flex-col gap-1 bg-primary-soft/40" data-formation-bar={leader}>
      <div className="flex items-center gap-1.5 text-[11.5px]">
        <Shapes size={13} className="text-primary shrink-0" />
        <i className="w-2 h-2 rounded-full shrink-0" style={{ background: vehicleColor(leader) }} />
        <button className="flex items-center gap-1 min-w-0 text-start" aria-expanded={editing} title={t("formation.editHelp")} onClick={() => setOpen(!editing)}>
          <b className="truncate">{t("formation.barTitle", { shape: t(`formation.shapes.${shape}`), leader: vehicleName(leader) })}</b>
          {running && <ChevronRight size={12} className={`shrink-0 text-dim transition-transform ${editing ? "rotate-90" : ""}`} />}
        </button>
        <span className="flex-1" />
        {running ? (
          <button className="btn h-[22px] px-2 text-[11px] gap-1" title={t("formation.stopHelp")} onClick={() => void stopFormation(leader)}>
            <Square size={10} />
            {t("formation.stop")}
          </button>
        ) : (
          <button className="text-dim hover:text-fg" title={t("common.close")} onClick={() => void dismissFormation(leader)}>
            <X size={12} />
          </button>
        )}
      </div>
      <div className="text-[10.5px] text-dim">
        {status.state === "running"
          ? status.waiting
            ? t("formation.waiting")
            : t("formation.inSlot", { n: inSlot, total: flying })
          : status.state === "stopped"
            ? t(`formation.stopped.${status.reason}`)
            : null}
      </div>
      {running && !status.waiting && <div className="text-[10.5px] text-dim">{t("formation.routed", { leader: vehicleName(leader) })}</div>}
      {running && editing && (
        <>
          <ShapePicker compact value={shape} n={status.wingmen.length} onPick={(s) => changeFormation(leader, { shape: s })} />
          <div className="grid grid-cols-2 gap-x-3">
            <NumberField key={`g${status.settings?.gap}`} label={t("formation.gapShort")} help={t("formation.gapHelp")} value={status.settings?.gap ?? prefs.gap} range={GAP} onChange={(gap) => changeFormation(leader, { gap })} />
            <NumberField key={`a${status.settings?.altStep}`} label={t("formation.altStepShort")} help={t("formation.altStepHelp")} value={status.settings?.altStep ?? prefs.altStep} range={ALT_STEP} onChange={(altStep) => changeFormation(leader, { altStep })} />
          </div>
        </>
      )}
      {status.wingmen.map((w) => (
        <div key={w.sysid} className="flex items-center gap-1.5 h-5 text-[11px]">
          <i className="w-1.5 h-1.5 rounded-full shrink-0" style={{ background: vehicleColor(w.sysid) }} />
          <span className={`truncate ${w.state === "dropped" ? "text-dim" : ""}`}>{vehicleName(w.sysid)}</span>
          <span className={`flex-1 truncate text-end ${w.state === "dropped" ? "text-warn" : "text-dim"}`}>{wingText(w, isPlane(w.sysid), t)}</span>
          {running && w.state !== "dropped" && (
            <button className="text-dim hover:text-fg" title={t("formation.remove")} onClick={() => removeWingman(leader, w.sysid)}>
              <X size={11} />
            </button>
          )}
        </div>
      ))}
    </div>
  );
}
