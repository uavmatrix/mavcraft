// Plane and QuadPlane setup pages: the "does it take off vertically?" question,
// the VTOL loop rate, the first hover, VTOL Quicktune, the RTL altitude, and
// the plane helper above Servo outputs (motor on two outputs, safe travel for
// the first power-up, tilt rotors, tailsitter or bicopter). The rules and the
// ArduPilot sources they come from are in lib/planeSetup.ts. Every button
// writes only the values that differ from the vehicle's.
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { core } from "../../../lib/core";
import { run } from "../../../lib/actions";
import { hasBit } from "../../../lib/paramDocs";
import { useApp, useVehicle } from "../../../lib/store";
import { useWizardUi } from "../../../lib/setupWizard";
import { AUX_FUNCTIONS, SERVO_FUNCTIONS } from "../../../lib/apFunctions";
import { ParamNumber, ParamSelect, SectionTitle, setParamBit } from "../../../components/ParamControls";
import { ConfirmButton } from "../../../components/VehicleActions";
import { Lead } from "../common";
import { Notice } from "../hardware/common";
import {
  DEFAULT_TRAVEL,
  duplicateMotors,
  firstHoverWrites,
  FIRST_HOVER,
  LOOP_RATE_MIN,
  LOOP_RATE_VTOL,
  liftMotors,
  QUICKTUNE_OPTION,
  quicktuneChannels,
  rtlParam,
  SAFE_TRAVEL,
  SINGLE_DUAL,
  singleDualWrites,
  surfaceOutputs,
  tiltMotors,
  tiltServoOutputs,
  travelWrites,
  vtolIssue,
  needsTiltTypeAfterRead,
} from "../../../lib/planeSetup";

type Params = Record<string, { value: number } | undefined>;

/** Write several parameters at once, only when there is something to write. */
async function writeAll(values: [string, number][], okKey = "plane.written") {
  if (values.length === 0) return;
  await run(core.setParams(values), okKey, { n: values.length });
}

/** Setup values are not changed in flight: the controls lock while armed. */
function ArmedNote({ armed }: { armed: boolean }) {
  const { t } = useTranslation();
  return armed ? <p className="mx-3 mb-2 text-[11px] text-warn">{t("setup.disarmFirst")}</p> : null;
}

function Bullets({ prefix, n }: { prefix: string; n: number }) {
  const { t } = useTranslation();
  return (
    <ol className="mx-3 mb-2 list-decimal ps-5 text-[11.5px] leading-relaxed text-fg max-w-[560px]">
      {Array.from({ length: n }, (_, i) => (
        <li key={i}>{t(`${prefix}.${i + 1}`)}</li>
      ))}
    </ol>
  );
}

// ------------------------------------------------------------------ VTOL ask

/** Does the plane take off vertically? Yes turns Q_ENABLE on; the Q_ parameters appear after a reboot. */
export function VtolPage() {
  const { t } = useTranslation();
  const q = useApp((s) => s.params.Q_ENABLE?.value);
  const armed = useVehicle((v) => v.armed, false);
  const wizard = useWizardUi((s) => s.on);
  return (
    <div data-testid="plane-vtol">
      <SectionTitle>{t("setup.pages.vtol")}</SectionTitle>
      {q === undefined ? (
        <Lead>{t("plane.vtol.noParam")}</Lead>
      ) : q > 0 ? (
        <>
          <Lead>{t("plane.vtol.on")}</Lead>
          <div className="px-3 flex flex-wrap gap-2 items-center">
            <button className="btn h-7" onClick={() => useApp.getState().set({ setupPage: "frame" })}>
              {t("plane.vtol.toFrame")}
            </button>
            <VtolOffButton />
          </div>
          <p className="px-3 pt-2 text-[11px] text-dim max-w-[560px]">{t("plane.vtol.offAfter")}</p>
        </>
      ) : (
        <>
          <Lead>{t("plane.vtol.ask")}</Lead>
          <div className="px-3 flex flex-wrap gap-2 items-center">
            <ConfirmButton className="btn btn-primary h-7" disabled={armed} confirmText={t("plane.vtol.yesConfirm")} onConfirm={() => void run(core.setParam("Q_ENABLE", 1), "plane.vtol.enabled")}>
              {t("plane.vtol.yes")}
            </ConfirmButton>
            {/* "press Next": only the wizard has that button. */}
            {wizard && <span className="text-[11.5px] text-dim">{t("plane.vtol.no")}</span>}
          </div>
          <p className="px-3 pt-2 text-[11px] text-dim max-w-[560px]">{t("plane.vtol.after")}</p>
        </>
      )}
    </div>
  );
}

/** Turns VTOL off again (Q_ENABLE 0): for a plain fixed-wing that got Q_ENABLE by mistake or
 *  from an earlier build. The frame reboot notice then offers the restart. */
export function VtolOffButton() {
  const { t } = useTranslation();
  const armed = useVehicle((v) => v.armed, false);
  return (
    <ConfirmButton className="btn h-7" disabled={armed} confirmText={t("plane.vtol.offConfirm")} onConfirm={() => void run(core.setParam("Q_ENABLE", 0), "plane.vtol.disabled")}>
      {t("plane.vtol.off")}
    </ConfirmButton>
  );
}

/** Above Setup › Frame on a plane: says whether the frame below is the VTOL lift motors'
 *  (Q_FRAME_CLASS, only while Q_ENABLE is on) or that a fixed-wing has no motor frame. */
export function PlaneFrameNotice({ vtol }: { vtol: boolean }) {
  const { t } = useTranslation();
  const go = (page: "vtol" | "servos") => useApp.getState().set({ setupPage: page });
  if (vtol) {
    return (
      <div data-testid="plane-frame-vtol" className="mx-3 mb-2 px-2.5 py-2 rounded border border-primary/40 bg-primary-soft text-[11.5px] text-fg leading-relaxed max-w-[560px]">
        <p>{t("plane.frame.vtolOn")}</p>
        <div className="pt-1.5 flex flex-wrap gap-2 items-center">
          <VtolOffButton />
          <span className="text-[11px] text-dim">{t("plane.frame.vtolOffHint")}</span>
        </div>
      </div>
    );
  }
  return (
    <div data-testid="plane-frame-fixed">
      <Lead>{t("plane.frame.fixedWing")}</Lead>
      <div className="px-3 pb-2 flex flex-wrap gap-2">
        <button className="btn h-7" onClick={() => go("servos")}>
          {t("plane.frame.toServos")}
        </button>
        <button className="btn h-7" onClick={() => go("vtol")}>
          {t("plane.frame.toVtol")}
        </button>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- loop rate

export function LoopRatePage() {
  const { t } = useTranslation();
  const rate = useApp((s) => s.params.SCHED_LOOP_RATE?.value);
  const armed = useVehicle((v) => v.armed, false);
  return (
    <div data-testid="plane-loop-rate">
      <SectionTitle>{t("setup.pages.loopRate")}</SectionTitle>
      <Lead>{t("plane.loop.lead")}</Lead>
      <ArmedNote armed={armed} />
      {rate !== undefined && rate < LOOP_RATE_MIN && (
        <Notice tone="warn">
          {t("plane.loop.tooLow", { rate })}{" "}
          <button className="btn h-6 ms-1" disabled={armed} onClick={() => void writeAll([["SCHED_LOOP_RATE", LOOP_RATE_VTOL]])}>
            {t("plane.loop.set", { rate: LOOP_RATE_VTOL })}
          </button>
        </Notice>
      )}
      <ParamNumber name="SCHED_LOOP_RATE" label={t("plane.loop.param")} help={t("setup.rebootNeeded")} unit="Hz" min={50} max={400} step={10} disabled={armed} />
      <Lead>{t("plane.loop.sizes")}</Lead>
    </div>
  );
}

// -------------------------------------------------------------- first hover

export function FirstHoverPage() {
  const { t } = useTranslation();
  const writes = firstHoverWrites(useApp((s) => s.params));
  const armed = useVehicle((v) => v.armed, false);
  return (
    <div data-testid="plane-first-hover">
      <SectionTitle>{t("setup.pages.firstHover")}</SectionTitle>
      <Lead>{t("plane.hover.lead")}</Lead>
      <ArmedNote armed={armed} />
      <ParamNumber name="Q_A_THR_MIX_MAN" label={t("plane.hover.mixMan")} help={t("plane.hover.mixManHelp")} step={0.05} min={0.1} max={0.9} disabled={armed} />
      <ParamNumber name="Q_M_THST_HOVER" label={t("plane.hover.thstHover")} help={t("plane.hover.thstHoverHelp")} step={0.01} min={0.125} max={0.6875} disabled={armed} />
      <div className="px-3 pb-3">
        <button className="btn h-7" disabled={armed || writes.length === 0} onClick={() => void writeAll(writes)}>
          {writes.length === 0 ? t("plane.hover.alreadySet") : t("plane.hover.use", { values: FIRST_HOVER.map(([n, v]) => `${n} ${v}`).join(", ") })}
        </button>
      </div>
      <SectionTitle>{t("plane.hover.before")}</SectionTitle>
      <Bullets prefix="plane.hover.prep" n={4} />
      <SectionTitle>{t("plane.hover.flight")}</SectionTitle>
      <Bullets prefix="plane.hover.steps" n={7} />
      <Lead>{t("plane.hover.source")}</Lead>
    </div>
  );
}

// ---------------------------------------------------------------- Quicktune

const AXES = [
  { bit: 0, key: "roll" },
  { bit: 1, key: "pitch" },
  { bit: 2, key: "yaw" },
];

export function QuicktunePage() {
  const { t } = useTranslation();
  const params = useApp((s) => s.params);
  const on = (params.QWIK_ENABLE?.value ?? 0) > 0;
  const axes = params.QWIK_AXES?.value;
  const chans = quicktuneChannels(params);
  const armed = useVehicle((v) => v.armed, false);
  const [busy, setBusy] = useState(false);

  const enable = async () => {
    setBusy(true);
    // QWIK_ENABLE is a group switch: the other QWIK_ parameters show once it is on and the list is read again (no reboot).
    if ((await run(core.setParam("QWIK_ENABLE", 1))) !== undefined) await run(core.refreshParams());
    setBusy(false);
  };

  return (
    <div data-testid="plane-quicktune">
      <SectionTitle>{t("setup.pages.quicktune")}</SectionTitle>
      <Lead>{t("plane.qwik.lead")}</Lead>
      <ArmedNote armed={armed} />
      {!on ? (
        <div className="px-3 pb-2">
          <button className="btn btn-primary h-7" disabled={busy || armed} onClick={() => void enable()}>
            {t("plane.qwik.enable")}
          </button>
        </div>
      ) : (
        <>
          {axes !== undefined && (
            <div className="px-3 pb-2 flex items-center gap-3 text-[12px]">
              <span className="text-muted w-[150px]">{t("plane.qwik.axes")}</span>
              {AXES.map((a) => (
                <label key={a.key} className="flex items-center gap-1">
                  <input type="checkbox" disabled={armed} checked={hasBit(axes, a.bit)} onChange={(e) => void setParamBit("QWIK_AXES", a.bit, e.target.checked, null)} />
                  {t(`plane.qwik.axis.${a.key}`)}
                </label>
              ))}
            </div>
          )}
          <QuicktuneSwitch params={params} chans={chans} disabled={armed} />
          <ParamNumber name="QWIK_AUTO_SAVE" label={t("plane.qwik.autoSave")} help={t("plane.qwik.autoSaveHelp")} unit="s" min={0} max={60} disabled={armed} />
        </>
      )}
      <SectionTitle>{t("plane.qwik.flight")}</SectionTitle>
      <Bullets prefix="plane.qwik.steps" n={6} />
      <Lead>{t("plane.qwik.source")}</Lead>
    </div>
  );
}

const auxName = (v: number | undefined) => (v === undefined ? "–" : (AUX_FUNCTIONS.find(([n]) => n === v)?.[1] ?? String(v)));

/** The RC switch that starts, saves and stops Quicktune (RCx_OPTION 181). */
function QuicktuneSwitch({ params, chans, disabled }: { params: Params; chans: number[]; disabled: boolean }) {
  const { t } = useTranslation();
  const [pick, setPick] = useState(0);
  const opts = params.QWIK_OPTIONS?.value;
  const twoPos = ((opts ?? 0) & 1) !== 0;
  // AP_Quicktune: with QWIK_OPTIONS bit 0 off only the middle position tunes;
  // with it on, high tunes and low stops, and only QWIK_AUTO_SAVE saves.
  const kind =
    opts === undefined ? null : (
      <span className="flex items-center gap-2 pt-1.5" data-testid="qwik-switch-kind">
        <span className="text-muted">{t("plane.qwik.switchKind")}</span>
        <span className="seg">
          {([false, true] as const).map((two) => (
            <button
              key={String(two)}
              disabled={disabled}
              data-on={twoPos === two}
              onClick={() => twoPos !== two && void setParamBit("QWIK_OPTIONS", 0, two, "plane.written")}
            >
              {t(two ? "plane.qwik.kind2" : "plane.qwik.kind3")}
            </button>
          ))}
        </span>
      </span>
    );
  const noAutoSave = twoPos && (params.QWIK_AUTO_SAVE?.value ?? 0) <= 0;
  if (chans.length > 0) {
    return (
      <div className="px-3 pb-2 text-[12px]">
        <span className="text-muted">{t("plane.qwik.switch")}</span> <b data-testid="qwik-switch">{chans.map((c) => `RC${c}`).join(", ")}</b>{" "}
        <span className="text-dim">{t(twoPos ? "plane.qwik.twoPos" : "plane.qwik.threePos")}</span>
        {kind}
        {noAutoSave && (
          <p className="pt-1.5 text-warn" data-testid="qwik-no-autosave">
            {t("plane.qwik.noAutoSave")}
          </p>
        )}
      </div>
    );
  }
  const options = Array.from({ length: 12 }, (_, i) => i + 5).filter((n) => params[`RC${n}_OPTION`] !== undefined);
  return (
    <Notice tone="warn">
      {t("plane.qwik.noSwitch")}
      <span className="flex items-center gap-2 pt-1.5">
        <select className="input h-6 text-[11.5px]" disabled={disabled} value={pick} onChange={(e) => setPick(Number(e.target.value))}>
          <option value={0}>{t("plane.qwik.pick")}</option>
          {options.map((n) => (
            <option key={n} value={n}>
              {t("plane.qwik.channel", { n, now: auxName(params[`RC${n}_OPTION`]?.value) })}
            </option>
          ))}
        </select>
        <button className="btn h-6" disabled={disabled || !pick} onClick={() => void run(core.setParam(`RC${pick}_OPTION`, QUICKTUNE_OPTION), "plane.written", { n: 1 })}>
          {t("plane.qwik.useChannel")}
        </button>
      </span>
    </Notice>
  );
}

// --------------------------------------------------------------------- RTL

export function RtlPage() {
  const { t } = useTranslation();
  const rtl = rtlParam(useApp((s) => s.params));
  const quad = useApp((s) => (s.params.Q_ENABLE?.value ?? 0) > 0);
  const armed = useVehicle((v) => v.armed, false);
  return (
    <div data-testid="plane-rtl">
      <SectionTitle>{t("setup.pages.rtl")}</SectionTitle>
      <Lead>{t("plane.rtl.lead")}</Lead>
      <ArmedNote armed={armed} />
      {rtl && <ParamNumber name={rtl.name} label={t("plane.rtl.alt")} help={t("plane.rtl.altHelp")} unit="m" scale={rtl.scale} step={5} min={-1} max={1000} disabled={armed} />}
      {quad && (
        <>
          <SectionTitle>{t("plane.rtl.vtol")}</SectionTitle>
          <ParamSelect name="Q_RTL_MODE" label={t("plane.rtl.qMode")} help={t("plane.rtl.qModeHelp")} options={[0, 1, 2, 3].map((v) => ({ v, label: t(`plane.rtl.qModes.${v}`) }))} disabled={armed} />
          <ParamNumber name="Q_RTL_ALT" label={t("plane.rtl.qAlt")} help={t("plane.rtl.qAltHelp")} unit="m" step={1} min={1} max={200} disabled={armed} />
        </>
      )}
    </div>
  );
}

// ---------------------------------------------------------- servo outputs

const fnName = (fn: number) => SERVO_FUNCTIONS[fn] ?? String(fn);

/** Above Servo outputs on a plane: what to fix before the first power-up. */
export function PlaneServoHelper() {
  const { t } = useTranslation();
  const params = useApp((s) => s.params);
  const armed = useVehicle((v) => v.armed, false);
  const dups = duplicateMotors(params);
  const surfaces = surfaceOutputs(params);
  const toSafe = travelWrites(params, SAFE_TRAVEL);
  const toDefault = travelWrites(params, DEFAULT_TRAVEL);
  const quad = (params.Q_ENABLE?.value ?? 0) > 0;
  return (
    <div data-testid="plane-servo-helper" className="pb-2">
      <Lead>{t("plane.servos.lead")}</Lead>
      {dups.map((d) => (
        <Notice key={d.fn} tone="warn">
          <span data-testid="servo-dup">{t("plane.servos.duplicate", { fn: `${fnName(d.fn)} (${d.fn})`, outs: d.outs.map((n) => `SERVO${n}`).join(", ") })}</span>
        </Notice>
      ))}
      {surfaces.length > 0 && (
        <div className="mx-3 mb-2 rounded border border-line bg-panel px-2.5 py-2 text-[11.5px] leading-relaxed max-w-[640px]">
          <div className="text-muted">{t("plane.servos.travelLead", { n: surfaces.length })}</div>
          <div className="flex flex-wrap gap-2 pt-1.5">
            <ConfirmButton
              className="btn h-6"
              disabled={armed || toSafe.length === 0}
              confirmText={t("plane.servos.confirm", { n: toSafe.length })}
              onConfirm={() => void writeAll(toSafe)}
            >
              {toSafe.length === 0 ? t("plane.servos.safeDone") : t("plane.servos.safe", SAFE_TRAVEL)}
            </ConfirmButton>
            <ConfirmButton
              className="btn h-6"
              disabled={armed || toDefault.length === 0}
              confirmText={t("plane.servos.confirm", { n: toDefault.length })}
              onConfirm={() => void writeAll(toDefault)}
            >
              {toDefault.length === 0 ? t("plane.servos.defaultDone") : t("plane.servos.default", DEFAULT_TRAVEL)}
            </ConfirmButton>
          </div>
        </div>
      )}
      {quad && <VtolOutputs params={params} disabled={armed} />}
    </div>
  );
}

/** Tilt rotors, tailsitters and bicopters: which switch is on, and the motors that tilt. */
/** Tailsitter or bicopter on a Single/Dual frame. A bicopter's Q_TILT_TYPE only
 *  shows once tilt is on and the list is read again, so it is written after
 *  that read, before the user is told to reboot (checked on Plane-4.6.2 SITL). */
async function pickSingleDual(params: Params, kind: "tailsitter" | "bicopter") {
  const first = singleDualWrites(params, kind);
  const readAgain = needsTiltTypeAfterRead(params, kind);
  if (first.length > 0 && (await run(core.setParams(first), readAgain ? undefined : "plane.written", { n: first.length })) === undefined) return;
  if (!readAgain) return;
  if ((await run(core.refreshParams())) === undefined) return;
  // The store takes the new list on its own event; read it straight from the core.
  const ps = await run(core.params());
  if (!ps) return;
  await writeAll(singleDualWrites(Object.fromEntries(ps.map((p) => [p.name, p])), kind));
}

function VtolOutputs({ params, disabled }: { params: Params; disabled: boolean }) {
  const { t } = useTranslation();
  const issue = vtolIssue(params);
  const singleDual = params.Q_FRAME_CLASS?.value === SINGLE_DUAL;
  const tiltOn = (params.Q_TILT_ENABLE?.value ?? 0) > 0;
  const tailsitOn = (params.Q_TAILSIT_ENABLE?.value ?? 0) > 0;
  const mask = params.Q_TILT_MASK?.value;
  const motors = liftMotors(params);
  const tiltServos = tiltServoOutputs(params);
  const kind = tailsitOn && !tiltOn ? "tailsitter" : tiltOn && !tailsitOn && params.Q_TILT_TYPE?.value === 3 ? "bicopter" : null;
  if (!issue && !singleDual && !tiltOn && tiltServos.length === 0) return null;
  return (
    <div data-testid="plane-vtol-outputs">
      <SectionTitle>{t("plane.servos.vtolTitle")}</SectionTitle>
      {issue === "bothOn" && (
        <Notice tone="warn">
          <span data-testid="vtol-issue">{t("plane.servos.bothOn")}</span>
          <span className="flex gap-2 pt-1.5">
            <button className="btn h-6" disabled={disabled} onClick={() => void writeAll([["Q_TAILSIT_ENABLE", 0]])}>
              {t("plane.servos.keepTilt")}
            </button>
            <button className="btn h-6" disabled={disabled} onClick={() => void writeAll([["Q_TILT_ENABLE", 0]])}>
              {t("plane.servos.keepTailsitter")}
            </button>
          </span>
        </Notice>
      )}
      {singleDual && issue !== "bothOn" && (
        <div className="mx-3 mb-2 rounded border border-line bg-panel px-2.5 py-2 text-[11.5px] leading-relaxed max-w-[640px]">
          <div className={issue === "singleDualChoose" ? "text-warn" : "text-muted"} data-testid={issue === "singleDualChoose" ? "vtol-issue" : undefined}>
            {t("plane.servos.singleDual")}
          </div>
          <div className="flex gap-2 pt-1.5">
            {(["tailsitter", "bicopter"] as const).map((k) => (
              <button
                key={k}
                className={`btn h-6 ${kind === k ? "btn-primary" : ""}`}
                disabled={disabled}
                onClick={() => void pickSingleDual(params, k)}
              >
                {t(`plane.servos.${k}`)}
              </button>
            ))}
          </div>
          {kind === null && tiltOn && params.Q_TILT_TYPE === undefined && <div className="pt-1.5 text-dim">{t("plane.servos.bicopterReadAgain")}</div>}
        </div>
      )}
      {issue === "tiltOff" && (
        <Notice tone="warn">
          <span data-testid="vtol-issue">{t("plane.servos.tiltOff", { outs: tiltServos.map((n) => `SERVO${n}`).join(", ") })}</span>{" "}
          <button className="btn h-6 ms-1" disabled={disabled} onClick={() => void writeAll([["Q_TILT_ENABLE", 1]])}>
            {t("plane.servos.tiltOn")}
          </button>
        </Notice>
      )}
      {tiltOn && mask !== undefined && kind !== "bicopter" && (
        <div className="mx-3 mb-2 text-[11.5px] max-w-[640px]">
          <div className={issue === "tiltMaskEmpty" ? "text-warn" : "text-muted"} data-testid={issue === "tiltMaskEmpty" ? "vtol-issue" : undefined}>
            {t(issue === "tiltMaskEmpty" ? "plane.servos.maskEmpty" : "plane.servos.mask")}
          </div>
          <div className="flex flex-wrap gap-3 pt-1">
            {(motors.length ? motors : [1, 2, 3, 4]).map((m) => (
              <label key={m} className="flex items-center gap-1">
                <input type="checkbox" disabled={disabled} checked={tiltMotors(mask).includes(m)} onChange={(e) => void setParamBit("Q_TILT_MASK", m - 1, e.target.checked, null)} />
                {t("plane.servos.motor", { n: m })}
              </label>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
