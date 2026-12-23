// Control surfaces of a plane, checked on the bench with live outputs: first
// that FBWA works against a tilt of the airframe, then that the sticks read the
// right way, then trims and travel, and on a tiltrotor the tilt servos' ends.
// The vehicle is held and its flight mode put back when the page closes. The
// rules are in lib/surfaces.ts.
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { core } from "../../../lib/core";
import { run } from "../../../lib/actions";
import { changeMode } from "../../../lib/armFirst";
import { waitsForArming } from "../../../lib/armIntent";
import { SERVO_FUNCTIONS } from "../../../lib/apFunctions";
import { barPct } from "../../../lib/hardware";
import { useMessageRate } from "../../../lib/mavFields";
import { beginOnVehicle, stopThenRelease, useHold } from "../../../lib/setupVehicle";
import { shownSysid } from "../../../lib/fleet";
import { useApp, useVehicle } from "../../../lib/store";
import { tiltServoOutputs } from "../../../lib/planeSetup";
import {
  AXES,
  expectedMove,
  farTrims,
  hasTilt,
  isBicopter,
  levellingCommand,
  levellingMove,
  primaryOutputs,
  rudderStays,
  stickChannel,
  stickCommand,
  type Axis,
  type Command,
  type Move,
} from "../../../lib/surfaces";
import { ParamNumber, ParamSelect, SectionTitle } from "../../../components/ParamControls";
import { Lead, useLiveFrame } from "../common";
import { Notice } from "../hardware/common";
import { ServoTable } from "../hardware/ServosPage";

const STEPS = ["level", "sticks", "trim", "tilt"] as const;
type StepId = (typeof STEPS)[number];

/** The mode this page put each vehicle in and the one to go back to. */
interface Borrowed {
  sysid: number;
  from: string;
  now: string;
}

/** Switch modes for the check, and put the first one back when the page closes. */
function useBorrowedMode() {
  const borrowed = useRef<Borrowed | null>(null);
  const switchTo = async (mode: string) => {
    if (useApp.getState().t?.armed !== false) return;
    if (!useHold.getState().held?.kinds.includes("surfaces") && !(await beginOnVehicle("surfaces"))) return;
    const t = useApp.getState().t;
    const sysid = shownSysid();
    if (!t || sysid === null) return;
    const from = borrowed.current?.sysid === sysid ? borrowed.current.from : t.mode;
    if (await changeMode(mode)) borrowed.current = { sysid, from, now: mode };
    else if (!borrowed.current) stopThenRelease("surfaces", async () => {});
  };
  useEffect(
    () => () => {
      const b = borrowed.current;
      stopThenRelease("surfaces", async () => {
        const t = useApp.getState().t;
        // Only while it is still on the bench in the mode this page chose: the pilot's own change stays.
        if (!b || !t || t.armed || shownSysid() !== b.sysid || t.mode !== b.now || b.from === b.now) return;
        // AUTO and TAKEOFF would ask to arm the plane: it stays in MANUAL or FBWA instead.
        if (!waitsForArming(useApp.getState().profile?.commands, b.from)) await changeMode(b.from);
      });
    },
    [],
  );
  return switchTo;
}

export function SurfacesPage() {
  const { t } = useTranslation();
  const params = useApp((s) => s.params);
  const armed = useVehicle((v) => v.armed, false);
  const mode = useVehicle((v) => v.mode, "");
  const modes = useApp((s) => s.profile?.modes);
  const [step, setStep] = useState<StepId>("level");
  const switchTo = useBorrowedMode();
  useMessageRate(36, 10); // SERVO_OUTPUT_RAW
  useMessageRate(65, 10); // RC_CHANNELS
  const surfaces = primaryOutputs(params);
  const tilt = hasTilt(params);
  const steps = STEPS.filter((s) => s !== "tilt" || tilt);
  const cur = steps.includes(step) ? step : "level";
  const want = cur === "level" ? ["FBWA"] : cur === "tilt" ? ["MANUAL", "QSTABILIZE"] : ["MANUAL"];

  return (
    <div data-testid="plane-surfaces">
      <SectionTitle>{t("setup.pages.surfaces")}</SectionTitle>
      <Lead>{t("surfaces.lead")}</Lead>
      <Notice tone="warn">{armed ? t("surfaces.armed") : t("surfaces.props")}</Notice>
      {surfaces.length === 0 && !tilt ? (
        <Notice>
          {t("surfaces.none")}{" "}
          <button className="btn h-6 ms-1" onClick={() => useApp.getState().set({ setupPage: "servos" })}>
            {t("plane.frame.toServos")}
          </button>
        </Notice>
      ) : (
        <>
          <div className="px-3 pb-2">
            <div className="seg" role="tablist">
              {steps.map((s, i) => (
                <button key={s} role="tab" aria-selected={cur === s} data-on={cur === s} onClick={() => setStep(s)}>
                  {i + 1}. {t(`surfaces.step.${s}`)}
                </button>
              ))}
            </div>
          </div>
          <Lead>{t(cur === "tilt" && isBicopter(params) ? "surfaces.do.bicopter" : `surfaces.do.${cur}`)}</Lead>
          <div className="px-3 pb-2 flex flex-wrap items-center gap-2 text-[12px]">
            <span className="text-muted">{t("surfaces.mode")}</span>
            {want.map((m) => (
              <button
                key={m}
                className={`btn h-7 ${mode === m ? "btn-primary" : ""}`}
                aria-pressed={mode === m}
                disabled={armed || (!!modes?.length && !modes.some((x) => x.name === m))}
                onClick={() => mode !== m && void switchTo(m)}
              >
                {cur === "tilt" ? t(`surfaces.tiltMode.${m}`) : m}
              </button>
            ))}
            {!want.includes(mode) && <span className="text-dim">{t("surfaces.modeNow", { mode: mode || "–" })}</span>}
          </div>
          {cur === "level" && <LevelStep ready={mode === "FBWA"} disabled={armed} />}
          {cur === "sticks" && <SticksStep disabled={armed} />}
          {cur === "trim" && <TrimStep disabled={armed} />}
          {cur === "tilt" && <TiltStep disabled={armed} />}
          <Lead>{t("surfaces.still")}</Lead>
        </>
      )}
    </div>
  );
}

/** Follow a command from the live telemetry, re-rendering only when it changes. */
function useLiveCommand<T extends string | null>(read: (t: Parameters<Parameters<typeof useLiveFrame>[0]>[0]) => T): T | null {
  const [c, setC] = useState<T | null>(null);
  useLiveFrame((tel) => {
    const next = read(tel);
    setC((was) => (was === next ? was : next));
  });
  return c;
}

const ARROW: Record<Move, string> = { up: "↑", down: "↓", left: "←", right: "→", split: "⇅", splitBack: "⇅" };

/** What a surface should be doing now, in words with an arrow. */
function MoveText({ move }: { move: Move | null }) {
  const { t } = useTranslation();
  if (!move) return <span className="text-dim">–</span>;
  return (
    <b className="text-fg font-medium">
      <span dir="ltr" aria-hidden>
        {ARROW[move]}
      </span>{" "}
      {t(`surfaces.move.${move}`)}
    </b>
  );
}

/** Each surface: its live output, what it should do now, and its reverse switch. */
function SurfaceTable({ move, disabled }: { move: (fn: number) => Move | null; disabled: boolean }) {
  const { t } = useTranslation();
  const params = useApp((s) => s.params);
  const list = primaryOutputs(params);
  const needles = useRef<Record<number, HTMLElement | null>>({});
  const values = useRef<Record<number, HTMLElement | null>>({});
  useLiveFrame((tel) => {
    for (const { n } of list) {
      const v = tel.servo?.[n - 1] ?? 0;
      const el = needles.current[n];
      if (el) {
        el.style.left = `${barPct(v)}%`;
        el.style.opacity = v ? "1" : "0";
      }
      const tx = values.current[n];
      if (tx) tx.textContent = v ? String(v) : "–";
    }
  });
  const cols = "grid grid-cols-[minmax(130px,1fr)_minmax(100px,1fr)_40px_minmax(150px,1.3fr)_auto] gap-x-3 items-center px-3";
  return (
    <div className="mx-3 mb-2 rounded-lg border border-line overflow-hidden" data-testid="surface-table">
      <div className={`${cols} py-1 bg-panel text-[10px] text-dim uppercase tracking-wider`}>
        <span>{t("surfaces.col.surface")}</span>
        <span>{t("hardware.servos.output")}</span>
        <span className="text-end normal-case">µs</span>
        <span>{t("surfaces.col.should")}</span>
        <span>{t("hardware.servos.reverse")}</span>
      </div>
      {list.map(({ n, fn }) => {
        const rev = params[`SERVO${n}_REVERSED`]?.value;
        return (
          <div key={n} className={`${cols} py-1.5 border-t border-line/60 text-[12px]`}>
            <span className="min-w-0">
              {SERVO_FUNCTIONS[fn] ?? fn} <span className="num text-dim text-[10.5px]">SERVO{n}</span>
            </span>
            <span className="relative h-3 rounded-sm bg-raised">
              <i className="absolute top-0 bottom-0 w-px bg-dim" style={{ left: `${barPct(params[`SERVO${n}_TRIM`]?.value ?? 1500)}%` }} />
              <i
                ref={(el) => {
                  needles.current[n] = el;
                }}
                className="absolute -top-0.5 -bottom-0.5 w-[3px] -ms-px rounded-sm bg-primary opacity-0"
              />
            </span>
            <span
              ref={(el) => {
                values.current[n] = el;
              }}
              className="num text-[11px] text-end"
            >
              –
            </span>
            <MoveText move={move(fn)} />
            <input
              type="checkbox"
              className="justify-self-center"
              checked={!!rev}
              disabled={disabled || rev === undefined}
              aria-label={`${t("hardware.servos.reverse")} SERVO${n}`}
              onChange={(e) => void run(core.setParam(`SERVO${n}_REVERSED`, e.target.checked ? 1 : 0), "params.saved", { name: `SERVO${n}_REVERSED`, value: e.target.checked ? 1 : 0 })}
            />
          </div>
        );
      })}
    </div>
  );
}

/** What is asked of the plane right now, large enough to see from the wing. */
function Cue({ children, on }: { children: React.ReactNode; on: boolean }) {
  return (
    <div aria-live="polite" data-testid="surface-cue" className={`mx-3 mb-2 px-3 py-2.5 rounded-lg border text-[14px] ${on ? "border-primary/50 bg-primary-soft text-fg" : "border-line bg-panel text-muted"}`}>
      {children}
    </div>
  );
}

function LevelStep({ ready, disabled }: { ready: boolean; disabled: boolean }) {
  const { t } = useTranslation();
  const params = useApp((s) => s.params);
  const seen = useLiveCommand((tel) => levellingCommand(tel.roll, tel.pitch));
  const c = ready ? seen : null;
  const mix = params.KFF_RDDRMIX?.value ?? 0;
  return (
    <>
      <Cue on={!!c}>{c ? t(`surfaces.tilted.${c}`) : t(ready ? "surfaces.tiltIt" : "surfaces.switchFirst")}</Cue>
      <SurfaceTable move={(fn) => (c ? levellingMove(fn, c, mix) : null)} disabled={disabled} />
      {rudderStays(params) && <Notice>{t("surfaces.rudderStays")}</Notice>}
      <Lead>{t("surfaces.wrong.level")}</Lead>
    </>
  );
}

function SticksStep({ disabled }: { disabled: boolean }) {
  const { t } = useTranslation();
  const params = useApp((s) => s.params);
  const read = useLiveCommand((tel) => {
    const list = AXES.map((a) => stickCommand(useApp.getState().params, a, tel.rc?.[stickChannel(useApp.getState().params, a) - 1]) ?? "");
    return list.join(",");
  });
  const by = (read ?? "").split(",");
  const cmd = (a: Axis) => (by[AXES.indexOf(a)] || null) as Command | null;
  const c = AXES.map(cmd).find((x) => x) ?? null;
  return (
    <>
      <div className="mx-3 mb-2 rounded-lg border border-line overflow-hidden" data-testid="stick-table">
        {AXES.map((a) => {
          const ch = stickChannel(params, a);
          const rev = params[`RC${ch}_REVERSED`]?.value;
          const now = cmd(a);
          return (
            <div key={a} className="grid grid-cols-[minmax(130px,1fr)_minmax(180px,2fr)_auto] gap-x-3 items-center px-3 py-1.5 border-t first:border-t-0 border-line/60 text-[12px]">
              <span>
                {t(`surfaces.stick.${a}`)} <span className="num text-dim text-[10.5px]">RC{ch}</span>
              </span>
              <span className={now ? "text-fg font-medium" : "text-dim"}>{now ? t(`surfaces.reads.${now}`) : t("surfaces.reads.centre")}</span>
              <label className="flex items-center gap-1.5 text-muted">
                <input
                  type="checkbox"
                  checked={!!rev}
                  disabled={disabled || rev === undefined}
                  onChange={(e) => void run(core.setParam(`RC${ch}_REVERSED`, e.target.checked ? 1 : 0), "params.saved", { name: `RC${ch}_REVERSED`, value: e.target.checked ? 1 : 0 })}
                />
                {t("hardware.servos.reverse")}
              </label>
            </div>
          );
        })}
      </div>
      <Lead>{t("surfaces.wrong.sticks")}</Lead>
      <SurfaceTable move={(fn) => (c ? expectedMove(fn, c) : null)} disabled={disabled} />
    </>
  );
}

function TrimStep({ disabled }: { disabled: boolean }) {
  const { t } = useTranslation();
  const params = useApp((s) => s.params);
  return (
    <>
      {farTrims(params).map((f) => (
        <Notice key={f.n} tone="warn">
          {t("surfaces.farTrim", f)}
        </Notice>
      ))}
      <ServoTable chans={primaryOutputs(params).map((o) => o.n)} disabled={disabled} />
      <p className="px-3 pt-2 pb-2 text-[11.5px] text-muted leading-relaxed max-w-[560px]">{t("surfaces.wrong.trim")}</p>
    </>
  );
}

function TiltStep({ disabled }: { disabled: boolean }) {
  const { t } = useTranslation();
  const params = useApp((s) => s.params);
  const outs = tiltServoOutputs(params);
  return (
    <>
      <ParamSelect name="Q_TILT_TYPE" label={t("surfaces.tiltType")} help={t("setup.rebootNeeded")} options={[0, 1, 2, 3].map((v) => ({ v, label: t(`surfaces.tiltTypes.${v}`) }))} disabled={disabled} />
      {(params.Q_TILT_TYPE?.value ?? 0) >= 2 && (
        <ParamNumber name="Q_TILT_YAW_ANGLE" label={t("surfaces.yawAngle")} help={t("surfaces.yawAngleHelp")} unit="°" min={0} max={30} disabled={disabled} />
      )}
      {outs.length > 0 ? <ServoTable chans={outs} disabled={disabled} /> : <Notice tone="warn">{t("surfaces.noTiltServo")}</Notice>}
      <p className="px-3 pt-2 pb-2 text-[11.5px] text-muted leading-relaxed max-w-[560px]">{t("surfaces.wrong.tilt")}</p>
    </>
  );
}
