// The package delivery card on the Plan map: how the package comes down
// (payload place, gripper, winch or a servo), the heights and holds, what
// happens after, the vehicle's setup checked against its parameters, and
// Insert/Update. The drop point is moved on the map (deliveryLayer.ts).
// Deliveries already in the plan can be stepped through and edited.
import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { Anchor, ArrowDownToLine, Check as CheckIcon, ChevronLeft, ChevronRight, Hand, Package, SlidersHorizontal, X, type LucideIcon } from "lucide-react";
import { useApp } from "../lib/store";
import { distanceM } from "../lib/geo";
import { isNavWithPosition } from "../lib/mission";
import { fmtDist, useUnits } from "../lib/units";
import { framesFor, planVehicleId, PLAN_VEHICLES } from "../lib/survey";
import { currentVehicle, useSurvey, useSurveyPrefs } from "../lib/surveyState";
import { pv, deliveryItems, deliveryWarnings, hoverSeconds, methodsFor, readiness, winchSeconds, winchTiming, METHODS, type Delivery, type DropMethod } from "../lib/delivery";
import { cancelDelivery, commitDelivery, deliveryInsertion, editDelivery, missionDeliveries, startDelivery, useDelivery, useDeliveryPrefs } from "../lib/deliveryState";
import { Check, Field, Line, NumBox, Stat } from "./SurveyPanel";
import { isolate } from "../lib/bidi";

const ICON: Record<DropMethod, LucideIcon> = { place: ArrowDownToLine, gripper: Hand, winch: Anchor, servo: SlidersHorizontal };

function useVehicle() {
  const vehicleSeen = useApp((s) => s.vehicleSeen);
  const profile = useApp((s) => s.profile);
  const planFor = useSurveyPrefs((s) => s.planFor);
  return useMemo(() => currentVehicle(), [vehicleSeen, profile, planFor]); // eslint-disable-line react-hooks/exhaustive-deps
}

/** The "Delivery" toolbar button. */
/** Start (or close) a package delivery: what the Add menu and any button use. */
export function useDeliveryAction() {
  const { v, connected } = useVehicle();
  const open = useDelivery((s) => s.delivery !== null);
  // Offline, any plan can get a delivery: the pick switches to an ArduPilot copter.
  const ok = !connected || methodsFor(v).length > 0;
  const start = () => {
    let veh = v;
    if (!connected && !methodsFor(v).length) {
      useSurveyPrefs.getState().set({ planFor: "ap-copter" });
      veh = currentVehicle().v;
    }
    // Start beside the last point of the plan, else in the middle of the map.
    const last = [...useApp.getState().mission].reverse().find(isNavWithPosition);
    const view = useSurvey.getState().view?.();
    const at = last ? { lat: last.x + 0.0003, lon: last.y } : (view?.center ?? { lat: 59.9118, lon: 10.7509 });
    startDelivery(veh, at);
  };
  return { ok, open, toggle: open ? cancelDelivery : start };
}

export function DeliveryButton() {
  const { t } = useTranslation();
  const { ok, open, toggle } = useDeliveryAction();
  return (
    <button className={`btn btn-ghost h-6 px-1.5 ${open ? "text-primary" : ""}`} disabled={!ok} onClick={toggle} title={ok ? t("delivery.buttonTitle") : t("delivery.copterOnly")} data-testid="plan-delivery">
      <Package size={13} />
      {t("delivery.button")}
    </button>
  );
}

const fmtS = (s: number) => (s >= 60 ? isolate(`${Math.floor(s / 60)} min ${s % 60} s`) : isolate(`${s} s`));

/** The delivery card, shown while a delivery is being edited. */
export function DeliveryPanel() {
  const { t } = useTranslation();
  const d = useDelivery((s) => s.delivery);
  const block = useDelivery((s) => s.block);
  const prefs = useDeliveryPrefs();
  const planFor = useSurveyPrefs((s) => s.planFor);
  const mission = useApp((a) => a.mission);
  const params = useApp((a) => a.params);
  useUnits((u) => `${u.dist}${u.alt}`);
  const { v, connected } = useVehicle();

  if (!d) return null;
  const methods = methodsFor(v);
  const set = (q: Partial<Delivery>) => useDelivery.getState().set({ delivery: { ...d, ...q } });
  const frames = v ? framesFor(v) : [3];
  const ins = deliveryInsertion(mission, block);
  const updating = block !== null && ins.remove > 0;
  const found = missionDeliveries();
  const idx = updating ? found.findIndex((f) => f.start === ins.at) : -1;
  const w = winchTiming(connected ? params : null);
  const ready = connected ? readiness(d.method, d, params) : null;
  const warnings = deliveryWarnings(d);
  const hover = hoverSeconds(d, w);
  const rows = v && methods.length ? deliveryItems(d, prefs, v, w).length : 0;
  const prev = [...mission.slice(0, ins.at)].reverse().find((it) => isNavWithPosition(it));
  const p = (n: string) => (connected ? pv(params, n) : undefined);

  const insert = () => {
    const r = commitDelivery();
    if (!r.ok) return;
    useApp.getState().toast("ok", t(r.updated ? "delivery.updated" : "delivery.inserted", { count: r.count }));
  };
  const step = (k: number) => editDelivery(k);

  return (
    <div
      className="absolute end-3 top-3 z-600 w-[300px] max-h-[calc(100%-24px)] overflow-y-auto rounded-lg border border-line bg-panel/95 backdrop-blur shadow-2xl text-xs"
      onMouseDown={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      onWheel={(e) => e.stopPropagation()}
      data-delivery-card
    >
      <div className="flex items-center gap-1 px-2 h-8 border-b border-line sticky top-0 bg-panel z-10">
        <Package size={13} className="text-primary me-0.5" />
        <b className="font-semibold">{idx >= 0 ? t("delivery.inMission", { n: idx + 1, count: found.length }) : found.length ? t("delivery.new") : t("delivery.title")}</b>
        <span className="flex-1" />
        {found.length > 0 && (
          <>
            <button className="btn btn-ghost h-6 w-6 p-0" disabled={idx === 0} onClick={() => step(idx < 0 ? found.length - 1 : idx - 1)} title={t("delivery.prev")}>
              <ChevronLeft size={14} />
            </button>
            <button className="btn btn-ghost h-6 w-6 p-0" disabled={idx < 0 || idx >= found.length - 1} onClick={() => step(idx + 1)} title={t("delivery.next")}>
              <ChevronRight size={14} />
            </button>
          </>
        )}
        <button className="text-dim hover:text-fg ms-1" onClick={cancelDelivery} title={t("delivery.close")}>
          <X size={14} />
        </button>
      </div>

      <div className="p-2 space-y-2">
        <Line label={t("delivery.vehicle")}>
          {connected ? (
            <span className={methods.length ? "text-fg" : "text-bad"}>{v && methods.length ? t(`survey.vehicles.${planVehicleId(v)}`) : t("delivery.copterOnly")}</span>
          ) : (
            <select className="input h-6 px-1 text-xs w-full" value={planFor} onChange={(e) => useSurveyPrefs.getState().set({ planFor: e.target.value })}>
              {PLAN_VEHICLES.filter((x) => methodsFor(x.v).length).map((x) => (
                <option key={x.id} value={x.id}>
                  {t(`survey.vehicles.${x.id}`)}
                </option>
              ))}
            </select>
          )}
        </Line>

        <div className="grid grid-cols-4 gap-1" role="radiogroup">
          {METHODS.map((m) => {
            const Icon = ICON[m];
            const on = d.method === m;
            return (
              <button
                key={m}
                role="radio"
                aria-checked={on}
                disabled={!methods.includes(m)}
                title={t(`delivery.methodHelp.${m}`)}
                className={`h-11 rounded-md border flex flex-col items-center justify-center gap-0.5 ${on ? "border-primary bg-primary/15 text-primary" : "border-line text-muted hover:text-fg"} disabled:opacity-35`}
                onClick={() => set({ method: m })}
                data-method={m}
              >
                <Icon size={15} />
                <span className="text-[10.5px] font-semibold">{t(`delivery.method.${m}`)}</span>
              </button>
            );
          })}
        </div>
        <p className="text-dim leading-snug">{t(`delivery.methodHelp.${d.method}`)}</p>

        <div className="grid grid-cols-2 gap-x-2 gap-y-1">
          <Field label={t("delivery.cruiseAlt")} dim="alt" value={d.cruiseAlt} digits={0} onCommit={(x) => x > 0 && set({ cruiseAlt: x, dropAlt: Math.min(d.dropAlt, x) })} />
          {d.method === "place" ? (
            <Field label={t("delivery.maxDescent")} dim="alt" value={d.maxDescent} digits={0} onCommit={(x) => x >= 0 && set({ maxDescent: x })} />
          ) : (
            <Field label={t(d.method === "winch" ? "delivery.hoverAlt" : "delivery.dropAlt")} dim="alt" value={d.dropAlt} digits={1} onCommit={(x) => x > 0 && x <= d.cruiseAlt && set({ dropAlt: x })} />
          )}
          {d.method !== "place" && (
            <>
              <Field label={t("delivery.settle")} unit="s" value={d.settle} digits={0} onCommit={(x) => x >= 0 && x <= 600 && set({ settle: Math.ceil(x) })} />
              <Field label={t("delivery.wait")} unit="s" value={d.wait} digits={0} onCommit={(x) => x >= 0 && x <= 600 && set({ wait: Math.ceil(x) })} />
            </>
          )}
          {d.method === "winch" && <Field label={t("delivery.line")} dim="alt" value={d.winch.length} digits={1} onCommit={(x) => x >= 0.5 && x <= 200 && set({ winch: { ...d.winch, length: x } })} />}
          {d.method === "servo" && (
            <>
              <label className="flex flex-col gap-0.5">
                <span className="text-dim">{t("delivery.output")}</span>
                <NumBox value={d.servo.channel} digits={0} onCommit={(x) => x >= 1 && x <= 32 && set({ servo: { ...d.servo, channel: Math.round(x) } })} />
              </label>
              <Field label={t("delivery.releasePwm")} unit="µs" value={d.servo.pwm} digits={0} onCommit={(x) => x >= 800 && x <= 2200 && set({ servo: { ...d.servo, pwm: Math.round(x) } })} />
            </>
          )}
        </div>

        {d.method === "winch" && <Check label={t("delivery.hookGripper")} title={t("delivery.hookGripperHelp")} value={d.winch.gripper} onChange={(x) => set({ winch: { ...d.winch, gripper: x } })} />}
        {d.method === "servo" && (
          <div className="flex items-center gap-2">
            <Check label={t("delivery.closeAfter")} value={d.servo.closePwm !== null} onChange={(x) => set({ servo: { ...d.servo, closePwm: x ? 1100 : null } })} />
            {d.servo.closePwm !== null && (
              <span className="w-16">
                <NumBox value={d.servo.closePwm} digits={0} onCommit={(x) => x >= 800 && x <= 2200 && set({ servo: { ...d.servo, closePwm: Math.round(x) } })} />
              </span>
            )}
          </div>
        )}

        <label className="flex items-center justify-between gap-2">
          <span className="text-dim">{t("delivery.after")}</span>
          <span className="flex gap-1">
            {(["continue", "rtl"] as const).map((a) => (
              <button key={a} className={`btn h-6 px-2 ${d.after === a ? "btn-primary" : ""}`} onClick={() => set({ after: a })}>
                {t(a === "rtl" ? "delivery.afterRtl" : "delivery.afterContinue")}
              </button>
            ))}
          </span>
        </label>
        {frames.length > 1 && (
          <label className="flex items-center justify-between gap-2">
            <span className="text-dim">{t("survey.frame")}</span>
            <select className="input h-6 px-1 text-xs" value={frames.includes(prefs.frame) ? prefs.frame : 3} onChange={(e) => prefs.set({ frame: Number(e.target.value) })}>
              {frames.map((f) => (
                <option key={f} value={f}>
                  {t(f === 10 ? "plan.frame.terrain" : "plan.frame.relative")}
                </option>
              ))}
            </select>
          </label>
        )}

        <div className="grid gap-y-0.5 rounded-md bg-bg/60 border border-line px-2 py-1.5 num">
          <Stat label={t("delivery.stats.hover")} value={hover === null ? t("delivery.stats.untilTouch") : fmtS(hover)} />
          <Stat label={t("delivery.stats.rows")} value={String(rows)} />
          {d.method === "winch" && <Stat label={t("delivery.stats.winchLeg")} value={fmtS(winchSeconds(d.winch.length, w))} />}
          {prev && <Stat label={t("delivery.stats.fromPrev")} value={fmtDist(distanceM(prev.x, prev.y, d.at.lat, d.at.lon))} />}
        </div>

        {d.method === "place" && connected && (
          <div className="rounded-md border border-line px-2 py-1.5 space-y-0.5 num">
            <div className="text-dim">{t("delivery.place.params")}</div>
            <Stat label={t("delivery.place.speed")} value={p("PLDP_SPEED_DN") ? isolate(`${p("PLDP_SPEED_DN")} m/s`) : t("delivery.place.speedLand")} title="PLDP_SPEED_DN" />
            <Stat label={t("delivery.place.delay")} value={p("PLDP_DELAY") !== undefined ? isolate(`${p("PLDP_DELAY")} s`) : "–"} title="PLDP_DELAY" />
            <Stat label={t("delivery.place.thresh")} value={p("PLDP_THRESH") !== undefined ? isolate(`${Math.round(p("PLDP_THRESH")! * 100)} %`) : "–"} title="PLDP_THRESH" />
            <Stat label={t("delivery.place.range")} value={p("PLDP_RNG_MAX") ? isolate(`${p("PLDP_RNG_MAX")} m`) : t("delivery.place.off")} title="PLDP_RNG_MAX" />
          </div>
        )}

        {ready &&
          (ready.ok ? (
            <p className="text-ok flex items-center gap-1">
              <CheckIcon size={12} /> {t("delivery.ready.ok")}
            </p>
          ) : (
            <p className={`leading-snug ${ready.why === "noParams" ? "text-dim" : "text-warn"}`}>{t(`delivery.ready.${ready.why}`, { n: ready.n, fn: ready.fn })}</p>
          ))}
        {warnings.map((x) => (
          <p key={x} className="text-warn leading-snug">
            {t(`delivery.warn.${x}`)}
          </p>
        ))}
        {d.method === "winch" && <p className="text-dim leading-snug">{t("delivery.winchTiming", { rate: w.rateMax, p: w.posP })}</p>}
        {!connected && <p className="text-dim leading-snug">{t("delivery.offlineNote")}</p>}

        <div className="flex gap-1.5">
          <button className="btn btn-primary h-7 px-3 flex-1" disabled={!methods.includes(d.method)} onClick={insert} data-testid="delivery-insert">
            {updating ? t("delivery.update") : t("delivery.insert")}
          </button>
          <button className="btn h-7 px-3" onClick={cancelDelivery}>
            {block ? t("delivery.done") : t("common.cancel")}
          </button>
        </div>
        <p className="text-dim leading-snug">{t("delivery.mapHelp")}</p>
      </div>
    </div>
  );
}
