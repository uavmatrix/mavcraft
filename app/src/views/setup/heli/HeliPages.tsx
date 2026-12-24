// Traditional helicopter setup (ArduCopter heli firmware): swashplate and
// collective, rotor speed controller, and tail. Shown only on heli frames.
// The rules (mixers, outputs, checks) live in lib/heli.ts.
import { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { core } from "../../../lib/core";
import { run } from "../../../lib/actions";
import { parseNumberText } from "../../../lib/numberText";
import { useFieldText } from "../../../lib/useFieldText";
import {
  bladePitch,
  collectivePwm,
  FN,
  heliFrame,
  heliIssues,
  RSC_MODES,
  SERVO_MODES,
  SWASH_TYPES,
  swashServos,
  TAIL_TYPES,
  tailFunctions,
  THRCRV,
  throttleCurve,
  type HeliPage,
  type SwashServo,
} from "../../../lib/heli";
import { channelWith } from "../../../lib/hardware";
import { useApp, useVehicle } from "../../../lib/store";
import { ParamNumber, ParamSeg, ParamSelect, SectionTitle, useParam } from "../../../components/ParamControls";
import { Lead, useLiveFrame } from "../common";
import { namedOptions, Notice } from "../hardware/common";
import { ServoTable } from "../hardware/ServosPage";
import { isolate } from "../../../lib/bidi";

// ------------------------------------------------------------ shared

/** What the vehicle will refuse (arming checks) and what is missing, for one page. */
function Checks({ page }: { page: HeliPage }) {
  const { t } = useTranslation();
  const fw = useApp((s) => s.t?.firmware);
  const params = useApp((s) => s.params);
  const issues = heliIssues(fw, params).filter((i) => i.page === page);
  if (!issues.length) return null;
  return (
    <div className="mx-3 mb-2 rounded-lg border border-line overflow-hidden" data-testid="heli-checks">
      {issues.map((i) => (
        <div key={i.key + JSON.stringify(i.vars ?? {})} className="flex items-start gap-2 px-2.5 py-1.5 border-t border-line/60 first:border-t-0 text-[11.5px]">
          <span className={`mt-[3px] shrink-0 w-1.5 h-1.5 rounded-full ${i.blocks ? "bg-bad" : "bg-warn"}`} />
          <span className="flex-1 leading-snug">{t(`heli.issue.${i.key}`, i.vars ?? {})}</span>
          <span className={`shrink-0 text-[10px] uppercase tracking-wider ${i.blocks ? "text-bad" : "text-dim"}`}>
            {t(i.blocks ? "heli.blocksArming" : "heli.advice")}
          </span>
        </div>
      ))}
    </div>
  );
}

/** Output channels holding the given SERVOn_FUNCTION values, in that order, with labels. */
function useOutputs(fns: number[], names: (fn: number) => string) {
  const params = useApp((s) => s.params);
  const labels: Record<number, string> = {};
  const chans: number[] = [];
  for (const fn of fns) {
    const ch = channelWith(params, "SERVO", "_FUNCTION", fn);
    if (ch && !chans.includes(ch)) {
      chans.push(ch);
      labels[ch] = names(fn);
    }
  }
  return { chans, labels };
}

const motorName = (fn: number) => (fn === FN.rsc ? "HeliRSC" : fn === FN.tailRsc ? "HeliTailRSC" : `Motor${fn - 32}`);

// ------------------------------------------------------------ swashplate

export function HeliSwashPage() {
  const { t } = useTranslation();
  const fw = useApp((s) => s.t?.firmware);
  const params = useApp((s) => s.params);
  const armed = useVehicle((v) => v.armed, false);
  const frame = heliFrame(fw, params);
  const plates: (1 | 2)[] = frame === "dual" ? [1, 2] : frame === "single" ? [1] : [];
  const servos = frame ? plates.flatMap((pl) => swashServos(params, frame, pl)) : [];
  const { chans, labels } = useOutputs(
    servos.map((s) => s.fn),
    motorName,
  );
  if (!frame) return null;
  return (
    <div>
      <SectionTitle>{t("setup.pages.heliSwash")}</SectionTitle>
      <Lead>{t(frame === "quad" ? "heli.swash.leadQuad" : "heli.swash.lead")}</Lead>
      <Checks page="heliSwash" />
      {frame === "dual" && (
        <ParamSelect name="H_DUAL_MODE" label={t("heli.swash.dualMode")} options={[0, 1, 2].map((v) => ({ v, label: t(`heli.swash.dual.${v}`) }))} />
      )}
      {plates.map((pl) => (
        <Plate key={pl} plate={pl} dual={frame === "dual"} />
      ))}

      <ServoTest />

      <SectionTitle>{t("heli.col.title")}</SectionTitle>
      <Lead>{t("heli.col.lead")}</Lead>
      <CollectiveGauge />
      <ParamNumber name="H_COL_MIN" label={t("heli.col.min")} unit="µs" min={1000} max={2000} />
      <ParamNumber name="H_COL_MAX" label={t("heli.col.max")} unit="µs" min={1000} max={2000} />
      <ParamNumber name="H_COL_ANG_MIN" label={t("heli.col.angMin")} help={t("heli.col.angHelp")} unit="°" step={0.1} min={-20} max={0} />
      <ParamNumber name="H_COL_ANG_MAX" label={t("heli.col.angMax")} help={t("heli.col.angHelp")} unit="°" step={0.1} min={5} max={20} />
      <ParamNumber name="H_COL_ZERO_THRST" label={t("heli.col.zero")} help={t("heli.col.zeroHelp")} unit="°" step={0.1} min={-5} max={0} />
      <ParamNumber name="H_COL_LAND_MIN" label={t("heli.col.landMin")} help={t("heli.col.landMinHelp")} unit="°" step={0.1} min={-5} max={0} />
      {frame === "dual" && (
        <>
          <ParamNumber name="H_COL2_MIN" label={t("heli.col.min2")} unit="µs" min={1000} max={2000} />
          <ParamNumber name="H_COL2_MAX" label={t("heli.col.max2")} unit="µs" min={1000} max={2000} />
        </>
      )}
      <ParamNumber name="H_COL_HOVER" label={t("heli.col.hover")} help={t("heli.col.hoverHelp")} step={0.01} min={0.3} max={0.8} />
      <ParamSelect name="H_HOVER_LEARN" label={t("heli.col.learn")} options={[0, 1, 2].map((v) => ({ v, label: t(`heli.col.learnMode.${v}`) }))} />
      {frame !== "quad" && <ParamNumber name="H_CYC_MAX" label={t("heli.col.cyclic")} help={t("heli.col.cyclicHelp")} step={100} min={0} max={4500} />}
      <ParamNumber name="H_SV_TEST" label={t("heli.col.bootTest")} help={t("heli.col.bootTestHelp")} min={0} max={10} />

      {chans.length > 0 && (
        <>
          <SectionTitle>{t("heli.outputs")}</SectionTitle>
          {armed && <Notice tone="warn">{t("hardware.servos.armed")}</Notice>}
          <ServoTable chans={chans} disabled={armed} labels={labels} />
        </>
      )}
    </div>
  );
}

function Plate({ plate, dual }: { plate: 1 | 2; dual: boolean }) {
  const { t } = useTranslation();
  const pre = plate === 1 ? "H_SW_" : "H_SW2_";
  const type = useParam(`${pre}TYPE`);
  const params = useApp((s) => s.params);
  const fw = useApp((s) => s.t?.firmware);
  const frame = heliFrame(fw, params);
  // H3 generic's own settings exist only once that type is picked: fetch
  // them when it is chosen (ArduPilot adds them without a reboot).
  const h3Missing = type === 0 && params[`${pre}H3_SV1_POS`] === undefined;
  useEffect(() => {
    if (h3Missing) void core.refreshParams().catch(() => undefined);
  }, [h3Missing]);
  if (type === undefined || !frame) return null;
  const servos = swashServos(params, frame, plate);
  return (
    <>
      {dual && <SectionTitle>{t("heli.swash.plate", { n: plate })}</SectionTitle>}
      <div className="flex gap-3 items-start">
        <SwashDiagram servos={servos} />
        <div className="flex-1 min-w-0">
          <ParamSelect name={`${pre}TYPE`} label={t("heli.swash.type")} options={namedOptions(SWASH_TYPES)} />
          <ParamSeg
            name={`${pre}COL_DIR`}
            label={t("heli.swash.colDir")}
            help={t("heli.swash.colDirHelp")}
            options={[
              { v: 0, label: t("heli.normal") },
              { v: 1, label: t("heli.reversed") },
            ]}
          />
          <ParamSeg
            name={`${pre}LIN_SVO`}
            label={t("heli.swash.linear")}
            help={t("heli.swash.linearHelp")}
            options={[
              { v: 0, label: t("heli.off") },
              { v: 1, label: t("heli.on") },
            ]}
          />
          {!dual && (
            <ParamSeg
              name="H_FLYBAR_MODE"
              label={t("heli.swash.flybar")}
              options={[
                { v: 0, label: t("heli.swash.noFlybar") },
                { v: 1, label: t("heli.swash.hasFlybar") },
              ]}
            />
          )}
        </div>
      </div>
      {type === 0 && (
        <>
          {[1, 2, 3].map((n) => (
            <ParamNumber key={n} name={`${pre}H3_SV${n}_POS`} label={t("heli.swash.servoPos", { n })} help={n === 1 ? t("heli.swash.posHelp") : undefined} unit="°" step={5} min={-180} max={180} />
          ))}
          <ParamNumber name={`${pre}H3_PHANG`} label={t("heli.swash.phase")} help={t("heli.swash.phaseHelp")} unit="°" min={-30} max={30} />
        </>
      )}
    </>
  );
}

/**
 * The swashplate seen from above, nose up: where each servo sits and its live
 * output, written straight to the DOM.
 */
function SwashDiagram({ servos }: { servos: SwashServo[] }) {
  const { t } = useTranslation();
  const params = useApp((s) => s.params);
  const chans = servos.map((s) => channelWith(params, "SERVO", "_FUNCTION", s.fn));
  const labels = useRef<(SVGTextElement | null)[]>([]);
  useLiveFrame((tel) => {
    chans.forEach((ch, i) => {
      const el = labels.current[i];
      if (el) el.textContent = ch && tel.servo?.[ch - 1] ? String(tel.servo[ch - 1]) : "";
    });
  });
  const R = 46;
  return (
    <svg viewBox="-80 -80 160 160" className="w-[150px] h-[150px] shrink-0 ms-3 mt-1" role="img" aria-label={t("heli.swash.diagram")}>
      <path d="M0 -76 L6 -66 L-6 -66 Z" className="fill-primary" />
      <text y={-56} textAnchor="middle" className="fill-dim text-[9px]">
        {t("heli.swash.nose")}
      </text>
      <circle r={R} className="fill-panel stroke-line" strokeWidth={2} />
      <circle r={6} className="fill-raised stroke-line" />
      {servos.map((s, i) => {
        if (s.angle === null) {
          return (
            <g key={s.n} transform="translate(0 66)">
              <rect x={-24} y={-8} width={48} height={14} rx={3} className="fill-raised stroke-line" />
              <text y={3} textAnchor="middle" className="fill-fg text-[9px]">
                {t("heli.swash.colServo", { n: s.n })}
              </text>
            </g>
          );
        }
        const a = (s.angle * Math.PI) / 180;
        const x = R * Math.sin(a);
        const y = -R * Math.cos(a);
        return (
          <g key={s.n}>
            <line x1={0} y1={0} x2={x} y2={y} className="stroke-line" strokeDasharray="2 3" />
            <circle cx={x} cy={y} r={9} className={chans[i] ? "fill-primary" : "fill-raised stroke-warn"} />
            <text x={x} y={y + 3.5} textAnchor="middle" className={`text-[10px] font-semibold ${chans[i] ? "fill-primary-fg" : "fill-warn"}`}>
              {s.n}
            </text>
            <text
              ref={(el) => {
                labels.current[i] = el;
              }}
              x={x * 1.42}
              y={y * 1.42 + 3}
              textAnchor="middle"
              className="fill-muted text-[8.5px] num"
            />
          </g>
        );
      })}
    </svg>
  );
}

/**
 * H_SV_MAN: hold the swashplate at min, zero-thrust or max collective, or pass
 * the sticks through, to level the plate and measure blade pitch. Arming turns
 * it off; leaving the page does too, so the plate never stays pinned.
 */
function ServoTest() {
  const { t } = useTranslation();
  const mode = useParam("H_SV_MAN");
  const armed = useVehicle((v) => v.armed, false);
  const live = useRef(mode);
  live.current = mode;
  useEffect(
    () => () => {
      if (live.current) void core.setParam("H_SV_MAN", 0);
    },
    [],
  );
  if (mode === undefined) return null;
  return (
    <>
      <SectionTitle>{t("heli.test.title")}</SectionTitle>
      <Lead>{t("heli.test.lead")}</Lead>
      <div className="px-3 pb-2 flex items-center gap-2 flex-wrap">
        <div className="seg" data-testid="heli-servo-test">
          {SERVO_MODES.map((v) => (
            <button key={v} data-on={mode === v} disabled={armed && v !== 0} onClick={() => mode !== v && void run(core.setParam("H_SV_MAN", v), "heli.test.set")}>
              {t(`heli.test.mode.${v}`)}
            </button>
          ))}
        </div>
        {armed && <span className="text-[11px] text-warn">{t("setup.disarmFirst")}</span>}
      </div>
      {!!mode && <Notice tone="warn">{t("heli.test.on")}</Notice>}
    </>
  );
}

/** Collective range as blade pitch: min, zero thrust, landed min, hover and max on one scale. */
function CollectiveGauge() {
  const { t } = useTranslation();
  const params = useApp((s) => s.params);
  const lo = useParam("H_COL_MIN");
  const hi = useParam("H_COL_MAX");
  const a0 = useParam("H_COL_ANG_MIN");
  const a1 = useParam("H_COL_ANG_MAX");
  if (lo === undefined || hi === undefined || a0 === undefined || a1 === undefined || hi <= lo || a1 <= a0 || a0 <= -90 || a1 >= 90) return null;
  const at = (pwm: number) => `${Math.max(0, Math.min(100, ((pwm - lo) / (hi - lo)) * 100))}%`;
  const marks: { key: string; pwm: number | null; tone: string }[] = [
    { key: "landMin", pwm: params.H_COL_LAND_MIN ? collectivePwm(params, params.H_COL_LAND_MIN.value) : null, tone: "bg-dim" },
    { key: "zero", pwm: params.H_COL_ZERO_THRST ? collectivePwm(params, params.H_COL_ZERO_THRST.value) : null, tone: "bg-fg" },
    { key: "hover", pwm: params.H_COL_HOVER ? lo + params.H_COL_HOVER.value * (hi - lo) : null, tone: "bg-primary" },
  ];
  return (
    <div className="mx-3 mb-2 rounded-lg border border-line bg-panel px-3 pt-2 pb-1.5">
      <div className="relative h-2.5 rounded-sm bg-raised">
        <i className="absolute inset-y-0 start-0 end-0 rounded-sm bg-gradient-to-r from-primary/5 to-primary/30" />
        {marks.map((m) =>
          m.pwm === null ? null : (
            <i key={m.key} className={`absolute -top-1 -bottom-1 w-[2px] -ms-px ${m.tone}`} style={{ left: at(m.pwm) }} title={t(`heli.col.mark.${m.key}`)} />
          ),
        )}
      </div>
      <div className="relative h-4 mt-1 text-[10px] num text-dim">
        <span className="absolute start-0">
          {a0.toFixed(1)}° · {Math.round(lo)}
        </span>
        <span className="absolute end-0">
          {a1.toFixed(1)}° · {Math.round(hi)}
        </span>
      </div>
      <div className="flex gap-3 text-[10.5px] text-muted pb-0.5">
        {marks.map((m) =>
          m.pwm === null ? null : (
            <span key={m.key} className="flex items-center gap-1">
              <i className={`inline-block w-2 h-[2px] ${m.tone}`} />
              {t(`heli.col.mark.${m.key}`)} <span className="num text-fg">{(bladePitch(params, m.pwm) ?? 0).toFixed(1)}°</span>
            </span>
          ),
        )}
      </div>
    </div>
  );
}

// ------------------------------------------------------------ rotor speed

export function HeliRotorPage() {
  const { t } = useTranslation();
  const mode = useParam("H_RSC_MODE");
  const armed = useVehicle((v) => v.armed, false);
  const { chans, labels } = useOutputs([FN.rsc], motorName);
  return (
    <div>
      <SectionTitle>{t("setup.pages.heliRotor")}</SectionTitle>
      <Lead>{t("heli.rsc.lead")}</Lead>
      <Checks page="heliRotor" />
      <ParamSelect name="H_RSC_MODE" label={t("heli.rsc.mode")} options={RSC_MODES.map((v) => ({ v, label: t(`heli.rsc.modes.${v}`) }))} />
      {mode !== undefined && <p className="px-3 py-1.5 text-[11px] text-dim leading-snug border-b border-line/60">{t(`heli.rsc.modeHelp.${mode}`, { defaultValue: "" })}</p>}
      {mode === 2 && <ParamNumber name="H_RSC_SETPOINT" label={t("heli.rsc.setpoint")} help={t("heli.rsc.setpointHelp")} unit="%" min={10} max={100} />}
      {(mode === 3 || mode === 4) && <ThrottleCurve />}
      {mode === 4 && (
        <>
          <SectionTitle>{t("heli.rsc.governor")}</SectionTitle>
          <ParamNumber name="H_RSC_GOV_RPM" label={t("heli.rsc.govRpm")} unit="rpm" step={10} min={800} max={3500} />
          <ParamNumber name="H_RSC_GOV_RANGE" label={t("heli.rsc.govRange")} help={t("heli.rsc.govRangeHelp")} unit="rpm" step={10} min={50} max={200} />
          <ParamNumber name="H_RSC_GOV_TORQUE" label={t("heli.rsc.govTorque")} unit="%" min={10} max={60} />
          <ParamNumber name="H_RSC_GOV_COMP" label={t("heli.rsc.govComp")} unit="%" min={0} max={70} />
          <ParamNumber name="H_RSC_GOV_DROOP" label={t("heli.rsc.govDroop")} unit="%" min={0} max={100} />
          <ParamNumber name="H_RSC_GOV_FF" label={t("heli.rsc.govFf")} unit="%" min={0} max={100} />
          <Notice>{t("heli.rsc.rpmNeeded")}</Notice>
        </>
      )}
      <SectionTitle>{t("heli.rsc.timing")}</SectionTitle>
      <ParamNumber name="H_RSC_RAMP_TIME" label={t("heli.rsc.ramp")} help={t("heli.rsc.rampHelp")} unit="s" min={0} max={60} />
      <ParamNumber name="H_RSC_RUNUP_TIME" label={t("heli.rsc.runup")} help={t("heli.rsc.runupHelp")} unit="s" min={0} max={60} />
      <ParamNumber name="H_RSC_CRITICAL" label={t("heli.rsc.critical")} help={t("heli.rsc.criticalHelp")} unit="%" min={0} max={100} />
      <ParamNumber name="H_RSC_IDLE" label={t("heli.rsc.idle")} help={t("heli.rsc.idleHelp")} unit="%" min={0} max={50} />
      <ParamNumber name="H_RSC_SLEWRATE" label={t("heli.rsc.slew")} help={t("heli.rsc.slewHelp")} unit="%/s" min={0} max={500} />
      <ParamNumber name="H_RSC_CLDWN_TIME" label={t("heli.rsc.cooldown")} help={t("heli.rsc.cooldownHelp")} unit="s" min={0} max={120} />
      {chans.length > 0 && (
        <>
          <SectionTitle>{t("heli.outputs")}</SectionTitle>
          <ServoTable chans={chans} disabled={armed} labels={labels} />
        </>
      )}
      <div className="h-2" />
      <Notice>{t("heli.rsc.interlock")}</Notice>
    </div>
  );
}

/** The five-point throttle curve: a small chart, and one field per point. */
function ThrottleCurve() {
  const { t } = useTranslation();
  const params = useApp((s) => s.params);
  const curve = throttleCurve(params);
  if (!curve) return null;
  const W = 260;
  const H = 110;
  const pts = curve.map((v, i) => [(i / 4) * W, H - (Math.max(0, Math.min(100, v)) / 100) * H] as const);
  return (
    <>
      <SectionTitle>{t("heli.rsc.curve")}</SectionTitle>
      <Lead>{t("heli.rsc.curveLead")}</Lead>
      <div className="mx-3 mb-2 flex gap-4 items-end">
        <svg viewBox={`-6 -6 ${W + 12} ${H + 12}`} className="w-[272px] h-[122px] rounded border border-line bg-panel" role="img" aria-label={t("heli.rsc.curve")}>
          {[25, 50, 75].map((g) => (
            <line key={g} x1={0} x2={W} y1={H - (g / 100) * H} y2={H - (g / 100) * H} className="stroke-line/60" strokeDasharray="2 3" />
          ))}
          <polyline points={pts.map((p) => p.join(",")).join(" ")} fill="none" className="stroke-primary" strokeWidth={2} />
          {pts.map(([x, y], i) => (
            <circle key={i} cx={x} cy={y} r={3.5} className="fill-primary" />
          ))}
        </svg>
        <div className="grid grid-cols-5 gap-1.5">
          {THRCRV.map((name, i) => (
            <CurvePoint key={name} name={name} label={isolate(`${i * 25}%`)} />
          ))}
        </div>
      </div>
    </>
  );
}

const curveText = (v: number) => String(+v.toFixed(1));

function CurvePoint({ name, label }: { name: string; label: string }) {
  const { t } = useTranslation();
  const value = useParam(name);
  const shown = value === undefined ? "" : curveText(value);
  const { text, setText, settle } = useFieldText(name, shown, curveText);
  const commit = () => {
    if (text === shown) return;
    const v = parseNumberText(text);
    if (v === null) return setText(shown);
    if (v < 0 || v > 100) {
      useApp.getState().toast("warn", t("params.outOfRange", { min: 0, max: 100 }));
      return setText(shown);
    }
    settle(text, run(core.setParam(name, v), "params.saved", { name, value: v }));
  };
  return (
    <label className="flex flex-col items-center gap-0.5" title={name}>
      <span className="text-[10px] text-dim">{t("heli.rsc.atCollective", { pct: label })}</span>
      <input
        className="input h-6 w-[52px] text-end num"
        value={text}
        onChange={(e) => setText(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
      />
    </label>
  );
}

// ------------------------------------------------------------ tail

export function HeliTailPage() {
  const { t } = useTranslation();
  const tail = useParam("H_TAIL_TYPE");
  const armed = useVehicle((v) => v.armed, false);
  const { chans, labels } = useOutputs(tailFunctions(tail ?? 0), motorName);
  if (tail === undefined) return null;
  const ddfp = tail === 3 || tail === 4;
  return (
    <div>
      <SectionTitle>{t("setup.pages.heliTail")}</SectionTitle>
      <Lead>{t("heli.tail.lead")}</Lead>
      <Checks page="heliTail" />
      <ParamSelect name="H_TAIL_TYPE" label={t("heli.tail.type")} help={t("setup.rebootNeeded")} options={namedOptions(TAIL_TYPES)} />
      {tail === 1 && (
        <>
          <ParamNumber name="H_GYR_GAIN" label={t("heli.tail.gyrGain")} help={t("heli.tail.gyrGainHelp")} unit="µs" step={10} min={0} max={1000} />
          <ParamNumber name="H_GYR_GAIN_ACRO" label={t("heli.tail.gyrGainAcro")} help={t("heli.tail.gyrGainAcroHelp")} unit="µs" step={10} min={0} max={1000} />
        </>
      )}
      {(tail === 2 || tail === 5) && <ParamNumber name="H_TAIL_SPEED" label={t("heli.tail.speed")} help={t("heli.tail.speedHelp")} unit="%" min={0} max={100} />}
      {!ddfp && <ParamNumber name="H_COL2YAW" label={t("heli.tail.col2yaw")} help={t("heli.tail.col2yawHelp")} step={0.1} min={-2} max={2} />}
      {ddfp && (
        <>
          <ParamNumber name="H_YAW_TRIM" label={t("heli.tail.yawTrim")} help={t("heli.tail.yawTrimHelp")} step={0.01} min={-1} max={1} />
          <ParamNumber name="H_COL2YAW" label={t("heli.tail.col2yaw")} help={t("heli.tail.col2yawHelp")} step={0.1} min={-2} max={2} />
          <SectionTitle>{t("heli.tail.ddfp")}</SectionTitle>
          <ParamNumber name="H_DDFP_SPIN_MIN" label={t("heli.tail.spinMin")} step={0.01} min={0} max={1} />
          <ParamNumber name="H_DDFP_SPIN_MAX" label={t("heli.tail.spinMax")} step={0.01} min={0} max={1} />
          <ParamNumber name="H_DDFP_THST_EXPO" label={t("heli.tail.expo")} step={0.05} min={-1} max={1} />
          <ParamNumber name="H_DDFP_BAT_V_MAX" label={t("heli.tail.batMax")} help={t("heli.tail.batHelp")} unit="V" step={0.1} min={0} max={53} />
          <ParamNumber name="H_DDFP_BAT_V_MIN" label={t("heli.tail.batMin")} unit="V" step={0.1} min={0} max={42} />
        </>
      )}
      {chans.length > 0 && (
        <>
          <SectionTitle>{t("heli.outputs")}</SectionTitle>
          <ServoTable chans={chans} disabled={armed} labels={labels} />
        </>
      )}
    </div>
  );
}
