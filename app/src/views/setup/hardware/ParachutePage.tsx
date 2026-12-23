// Setup › Optional hardware › Parachute. ArduPilot: CHUTE_* with the release
// output picked here (SERVOn_FUNCTION 27 or RELAYn_FUNCTION 3), when it
// releases, an RC switch, and a ground test while disarmed. PX4: the parachute
// output (function 401) and what triggers flight termination.
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { AlertTriangle, CheckCircle2, CircleSlash, Info } from "lucide-react";
import { core } from "../../../lib/core";
import { errorText, readNewParams, run } from "../../../lib/actions";
import { channelWith, moveAssignment, servoChannels } from "../../../lib/hardware";
import {
  AUX_3POS,
  AUX_ENABLE,
  AUX_RELEASE,
  artState,
  blocking,
  mechanismOf,
  OPT_HOLD_OPEN,
  OPT_SKIP_DISARM,
  outputReleased,
  problems,
  px4ChuteOutputs,
  relayFunctions,
  relays,
  releaseOutput,
  RELAY_FN,
  SERVO_FN,
  TYPE_SERVO,
  type Problem,
} from "../../../lib/parachute";
import { channelInUse, outputInUse } from "../../../lib/inUse";
import { useApp, useVehicle } from "../../../lib/store";
import { useMessageRate } from "../../../lib/mavFields";
import { ParamNumber, Row, SectionTitle, useParam } from "../../../components/ParamControls";
import { ParachuteArt } from "../../../components/ParachuteArt";
import { SlideToConfirm } from "../../../components/SlideToConfirm";
import { Lead } from "../common";
import { MetaParam, usePx4MetaLoaded } from "../px4/MetaParam";
import { ChannelSelect, Notice } from "./common";
import { ParamsFetching } from "../../../components/VehicleParamsLoading";

export function ParachutePage() {
  const px4 = useApp((s) => s.t?.firmware === "px4");
  return px4 ? <Px4ParachutePage /> : <ApParachutePage />;
}

const RC_CHANNELS = Array.from({ length: 16 }, (_, i) => i + 1);
const HOLDS = [1000, 2000, 3000];
/** What ArduPilot adds once CHUTE_ENABLED is on. */
const CHUTE_PARAMS = ["CHUTE_TYPE", "CHUTE_SERVO_ON", "CHUTE_SERVO_OFF", "CHUTE_ALT_MIN", "CHUTE_DELAY_MS", "CHUTE_CRT_SINK", "CHUTE_OPTIONS"];

/** Read `names` (the ones a switch just added); the whole list again only if `need` didn't come. */
async function fetchAdded(names: string[], need: string[]) {
  // Only for the drone it was asked of: after a switch, a refresh would hit the next one.
  if ((await readNewParams(names, need)) === "missing") await core.refreshParams().catch(() => undefined);
}

function ApParachutePage() {
  const { t } = useTranslation();
  const params = useApp((s) => s.params);
  const armed = useVehicle((v) => v.armed, false);
  const released = useVehicle((v) => !!v.chute?.released, false);
  const relayOn = useVehicle((v) => v.relay_on, 0);
  const servo = useVehicle((v) => v.servo, [] as number[]);
  const cls = useApp((s) => s.t?.class);
  const enabled = useParam("CHUTE_ENABLED");
  const type = useParam("CHUTE_TYPE");
  const opts = useParam("CHUTE_OPTIONS") ?? 0;
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{ ok: boolean; text: string } | null>(null);
  const [hold, setHold] = useState(2000);
  const [safe, setSafe] = useState(false);
  // Settings that appear once it is switched on are on their way.
  const [fetching, setFetching] = useState(false);
  const fetchSettings = async (names: string[], need: string[]) => {
    setFetching(true);
    try {
      await fetchAdded(names, need);
    } finally {
      setFetching(false);
    }
  };

  const list = problems(params);
  const stops = blocking(list);
  const state = artState(params, { chute: released ? { released, released_ms: 0, released_age_ms: 0, refused: null, refused_ms: 0 } : undefined }, testing);
  const out = releaseOutput(params);
  const mech = mechanismOf(type);
  const live = outputReleased(params, { servo, relay_on: relayOn });
  const outputs = servoChannels(params);
  const rcChannels = RC_CHANNELS.filter((n) => params[`RC${n}_OPTION`] !== undefined);
  const relayList = relays(params);
  // ArduPilot sends RELAY_STATUS only when asked: for the live relay state.
  useMessageRate(376, 2, mech === "relay");

  const write = async (writes: [string, number][], okKey = "hardware.chute.saved") => {
    if (!writes.length) return;
    await run(core.setParams(writes), okKey);
    // A relay's pin (RELAYn_PIN) only shows up once the relay has a function.
    const relays = writes.filter(([n, v]) => /^RELAY\d+_FUNCTION$/.test(n) && v !== 0).map(([n]) => n.replace(/_FUNCTION$/, ""));
    if (relays.length) await fetchSettings(relays.flatMap((r) => [`${r}_PIN`, `${r}_DEFAULT`, `${r}_INVERTED`]), relays.map((r) => `${r}_PIN`));
  };
  const enable = async (on: boolean) => {
    if ((await run(core.setParam("CHUTE_ENABLED", on ? 1 : 0))) === undefined) return;
    // The rest of CHUTE_* only shows up once it is on: read just those.
    if (on && params.CHUTE_TYPE === undefined) await fetchSettings(CHUTE_PARAMS, ["CHUTE_TYPE"]);
  };
  const setMech = (m: "servo" | "relay") => void write([["CHUTE_TYPE", m === "servo" ? TYPE_SERVO : 0]]);
  const setOpt = (bit: number, on: boolean) => void write([["CHUTE_OPTIONS", on ? opts | bit : opts & ~bit]]);

  const test = async () => {
    setTesting(true);
    setTestResult(null);
    try {
      const o = await core.parachuteTest(hold);
      setTestResult({ ok: true, text: o.kind === "servo" ? t("hardware.chute.testDoneServo", { n: o.channel, on: o.on, off: o.off }) : t("hardware.chute.testDoneRelay", { n: o.instance + 1 }) });
    } catch (e) {
      setTestResult({ ok: false, text: errorText(e) });
    } finally {
      setTesting(false);
      setSafe(false);
    }
  };

  if (enabled === undefined) return <Notice>{t("hardware.notOnVehicle")}</Notice>;

  return (
    <div data-chute-page>
      <SectionTitle>{t("setup.pages.parachute")}</SectionTitle>
      <Lead>{t("hardware.chute.lead")}</Lead>

      {/* The picture and where things stand. */}
      <div className="mx-3 mb-3 rounded-lg border border-line bg-panel flex items-stretch overflow-hidden">
        <div className={`w-[290px] flex-none px-3 pt-3 pb-1 flex items-center bg-bg/40 ${state === "off" ? "text-dim" : "text-fg"}`}>
          <ParachuteArt state={state} className="w-full h-auto" />
        </div>
        <div className="flex-1 min-w-0 border-s border-line/60 px-3 py-2.5 flex flex-col gap-2">
          <StateLine state={state} t={t} />
          <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-[11.5px]">
            <dt className="text-dim">{t("hardware.chute.releasesOn")}</dt>
            <dd className="num" data-chute-output>
              {out.n === 0 ? <span className="text-warn">{t("hardware.chute.noOutputShort")}</span> : t(out.kind === "servo" ? "hardware.outputN" : "hardware.chute.relayN", { n: out.n })}
            </dd>
            {out.n > 0 && (
              <>
                <dt className="text-dim">{t("hardware.chute.now")}</dt>
                <dd className="num">
                  {out.kind === "servo" && servo[out.n - 1] ? `${servo[out.n - 1]} µs · ` : ""}
                  {live === null ? "–" : live ? <span className="text-primary font-semibold">{t("hardware.chute.atRelease")}</span> : t("hardware.chute.atRest")}
                </dd>
              </>
            )}
            {cls === "copter" && enabled === 1 && (
              <>
                <dt className="text-dim">{t("hardware.chute.auto")}</dt>
                <dd>{t("hardware.chute.autoCopter")}</dd>
              </>
            )}
          </dl>
          {list.length > 0 && (
            <ul className="flex flex-col gap-1 text-[11.5px]" data-chute-problems>
              {list.map((p) => (
                <ProblemLine key={p} p={p} hard={stops.includes(p)} t={t} />
              ))}
            </ul>
          )}
        </div>
      </div>

      <Row label={t("hardware.chute.enabled")} help={t("hardware.chute.enabledHelp")} name="CHUTE_ENABLED">
        <div className="seg">
          <button data-on={enabled !== 1} disabled={armed} onClick={() => enabled === 1 && void enable(false)}>
            {t("hardware.chute.off")}
          </button>
          <button data-on={enabled === 1} disabled={armed} onClick={() => enabled !== 1 && void enable(true)}>
            {t("hardware.chute.on")}
          </button>
        </div>
      </Row>

      {enabled === 1 && type === undefined && (fetching ? (
        <ParamsFetching what={t("hardware.chute.settingsWhat")} />
      ) : (
        <div className="mx-3 my-2 flex items-center gap-2 text-[12px] text-dim" data-chute-settings-missing>
          <span className="flex-1">{t("hardware.chute.settingsMissing")}</span>
          <button className="btn h-7" onClick={() => void fetchSettings(CHUTE_PARAMS, ["CHUTE_TYPE"])}>
            {t("hardware.chute.loadSettings")}
          </button>
        </div>
      ))}

      {type !== undefined && (
        <>
          <SectionTitle>{t("hardware.chute.mechanism")}</SectionTitle>
          <Row label={t("hardware.chute.type")} help={t(mech === "servo" ? "hardware.chute.typeServoHelp" : "hardware.chute.typeRelayHelp")} name="CHUTE_TYPE">
            <div className="seg">
              {(["servo", "relay"] as const).map((m) => (
                <button key={m} data-on={mech === m} disabled={armed} onClick={() => mech !== m && setMech(m)}>
                  {t(`hardware.chute.${m}`)}
                </button>
              ))}
            </div>
          </Row>
          {mech === "servo" ? (
            <>
              <Row label={t("hardware.chute.servoOutput")} help={t("hardware.chute.servoOutputHelp")}>
                <ChannelSelect
                  value={channelWith(params, "SERVO", "_FUNCTION", SERVO_FN)}
                  channels={outputs}
                  disabled={armed}
                  label="hardware.outputN"
                  inUse={(n) => outputInUse(params, n, SERVO_FN)}
                  onChange={(n) => void write(moveAssignment(params, "SERVO", "_FUNCTION", SERVO_FN, n, 32))}
                />
              </Row>
              <PwmBar params={params} />
              <ParamNumber name="CHUTE_SERVO_OFF" label={t("hardware.chute.restPwm")} help={t("hardware.chute.restPwmHelp")} unit="µs" step={10} min={500} max={2500} />
              <ParamNumber name="CHUTE_SERVO_ON" label={t("hardware.chute.releasePwm")} help={t("hardware.chute.releasePwmHelp")} unit="µs" step={10} min={500} max={2500} />
            </>
          ) : relayFunctions(params) ? (
            <Row label={t("hardware.chute.relay")} help={t("hardware.chute.relayHelp")}>
              <ChannelSelect
                value={channelWith(params, "RELAY", "_FUNCTION", RELAY_FN, 16)}
                channels={relayList}
                disabled={armed}
                label="hardware.chute.relayN"
                onChange={(n) => void write(moveAssignment(params, "RELAY", "_FUNCTION", RELAY_FN, n, 16))}
              />
            </Row>
          ) : (
            <Row label={t("hardware.chute.relay")} help={t("hardware.chute.relayOldHelp")} name="CHUTE_TYPE">
              <select className="input pe-6" value={type} disabled={armed} onChange={(e) => void write([["CHUTE_TYPE", Number(e.target.value)]])}>
                {[0, 1, 2, 3].map((n) => (
                  <option key={n} value={n}>
                    {t("hardware.chute.relayN", { n: n + 1 })}
                  </option>
                ))}
              </select>
            </Row>
          )}

          <SectionTitle>{t("hardware.chute.when")}</SectionTitle>
          <ParamNumber name="CHUTE_ALT_MIN" label={t("hardware.chute.altMin")} help={t("hardware.chute.altMinHelp")} unit="m" min={0} max={32000} />
          <ParamNumber name="CHUTE_DELAY_MS" label={t("hardware.chute.delay")} help={t("hardware.chute.delayHelp")} unit="ms" step={100} min={0} max={5000} />
          <ParamNumber name="CHUTE_CRT_SINK" label={t("hardware.chute.sink")} help={t("hardware.chute.sinkHelp")} unit="m/s" min={0} max={15} />
          {params.CHUTE_OPTIONS !== undefined && (
            <>
              <OptionRow label={t("hardware.chute.holdOpen")} help={t("hardware.chute.holdOpenHelp")} on={(opts & OPT_HOLD_OPEN) !== 0} disabled={armed} onChange={(v) => setOpt(OPT_HOLD_OPEN, v)} />
              <OptionRow label={t("hardware.chute.skipDisarm")} help={t("hardware.chute.skipDisarmHelp")} on={(opts & OPT_SKIP_DISARM) !== 0} disabled={armed} onChange={(v) => setOpt(OPT_SKIP_DISARM, v)} warn />
            </>
          )}

          <SectionTitle>{t("hardware.chute.switch")}</SectionTitle>
          <Lead>{t("hardware.chute.switchLead")}</Lead>
          {(
            [
              [AUX_RELEASE, "switchRelease"],
              [AUX_ENABLE, "switchEnable"],
              [AUX_3POS, "switch3pos"],
            ] as const
          ).map(([fn, key]) => (
            <Row key={fn} label={t(`hardware.chute.${key}`)} help={t(`hardware.chute.${key}Help`)}>
              <ChannelSelect
                value={channelWith(params, "RC", "_OPTION", fn, 16)}
                channels={rcChannels}
                disabled={armed}
                inUse={(n) => channelInUse(params, cls, n, fn)}
                onChange={(n) => void write(moveAssignment(params, "RC", "_OPTION", fn, n, 16))}
              />
            </Row>
          ))}

          <SectionTitle>{t("hardware.chute.test")}</SectionTitle>
          <Lead>{t("hardware.chute.testLead")}</Lead>
          <div className="mx-3 mb-3 rounded-lg border border-bad/40 bg-bad/5 px-3 py-2.5 flex flex-col gap-2" data-chute-test>
            <div className="flex items-center gap-2 text-[11.5px]">
              <span className="text-muted flex-1">{t("hardware.chute.hold")}</span>
              <div className="seg">
                {HOLDS.map((h) => (
                  <button key={h} data-on={hold === h} onClick={() => setHold(h)}>
                    {t("hardware.chute.seconds", { n: h / 1000 })}
                  </button>
                ))}
              </div>
            </div>
            <label className="flex items-start gap-2 text-[11.5px] cursor-pointer">
              <input type="checkbox" className="mt-0.5" checked={safe} disabled={armed || testing} onChange={(e) => setSafe(e.target.checked)} data-chute-safe />
              <span>{t("hardware.chute.safeCheck")}</span>
            </label>
            <SlideToConfirm
              label={t(armed ? "hardware.chute.testArmed" : out.n === 0 ? "hardware.chute.testNoOutput" : "hardware.chute.testSlide")}
              releaseLabel={t("hardware.chute.testRelease")}
              tone="danger"
              busy={testing}
              disabled={armed || !safe || testing || out.n === 0}
              onConfirm={() => void test()}
            />
            {testResult && (
              <div className={`text-[11.5px] ${testResult.ok ? "text-ok" : "text-bad"}`} data-chute-test-result={testResult.ok ? "ok" : "error"}>
                {testResult.text}
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
}

function StateLine({ state, t }: { state: ReturnType<typeof artState>; t: (k: string) => string }) {
  const cls = state === "released" ? "text-bad" : state === "packed" ? "text-ok" : state === "testing" ? "text-primary" : "text-muted";
  return (
    <div className={`text-[13px] font-semibold ${cls}`} data-chute-state={state}>
      {t(`hardware.chute.state.${state}`)}
    </div>
  );
}

function ProblemLine({ p, hard, t }: { p: Problem; hard: boolean; t: (k: string) => string }) {
  const Icon = p === "off" ? CircleSlash : hard ? AlertTriangle : Info;
  return (
    <li className={`flex items-start gap-1.5 ${hard && p !== "off" ? "text-warn" : "text-muted"}`} data-chute-problem={p}>
      <Icon size={12} className="mt-[2px] flex-none" />
      <span>{t(`hardware.chute.problem.${p}`)}</span>
    </li>
  );
}

function OptionRow({ label, help, on, onChange, disabled, warn }: { label: string; help: string; on: boolean; onChange: (v: boolean) => void; disabled?: boolean; warn?: boolean }) {
  return (
    <Row label={label} help={help}>
      {warn && on && <AlertTriangle size={12} className="text-warn" />}
      <input type="checkbox" checked={on} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
    </Row>
  );
}

/** Rest and release positions on one bar, so a reversed or tiny throw shows at a glance. */
function PwmBar({ params }: { params: Record<string, { value: number } | undefined> }) {
  const { t } = useTranslation();
  const on = params.CHUTE_SERVO_ON?.value;
  const off = params.CHUTE_SERVO_OFF?.value;
  if (on === undefined || off === undefined) return null;
  const pct = (v: number) => Math.max(0, Math.min(100, ((v - 800) / 1400) * 100));
  const lo = Math.min(pct(on), pct(off));
  const hi = Math.max(pct(on), pct(off));
  return (
    <div className="px-3 py-2 border-b border-line/60">
      <div className="relative h-5">
        <div className="absolute inset-x-0 top-2 h-1 rounded bg-line" />
        <div className="absolute top-2 h-1 rounded bg-primary/50" style={{ left: `${lo}%`, width: `${hi - lo}%` }} />
        <Mark at={pct(off)} label={t("hardware.chute.rest")} muted />
        <Mark at={pct(on)} label={t("hardware.chute.release")} />
      </div>
      <div className="flex justify-between text-[10px] text-dim num">
        <span>800</span>
        <span>1500</span>
        <span>2200 µs</span>
      </div>
    </div>
  );
}

function Mark({ at, label, muted }: { at: number; label: string; muted?: boolean }) {
  return (
    <div className="absolute top-0 -translate-x-1/2 flex flex-col items-center" style={{ left: `${at}%` }}>
      <div className={`w-2.5 h-2.5 rounded-full border-2 mt-[3px] ${muted ? "border-muted bg-bg" : "border-primary bg-primary"}`} />
      <span className={`absolute top-3.5 text-[9.5px] whitespace-nowrap ${muted ? "text-dim" : "text-primary"}`}>{label}</span>
    </div>
  );
}

/** PX4: the parachute fires on flight termination, from an output or a MAVLink parachute. */
function Px4ParachutePage() {
  const { t } = useTranslation();
  usePx4MetaLoaded();
  const params = useApp((s) => s.params);
  const outs = px4ChuteOutputs(params);
  const mavlink = useParam("COM_PARACHUTE") ?? 0;
  const state = outs.length || mavlink > 0 ? "packed" : "off";
  return (
    <div data-chute-page>
      <SectionTitle>{t("setup.pages.parachute")}</SectionTitle>
      <Lead>{t("hardware.chute.px4Lead")}</Lead>
      <div className="mx-3 mb-3 rounded-lg border border-line bg-panel flex items-stretch overflow-hidden">
        <div className={`w-[290px] flex-none px-3 pt-3 pb-1 flex items-center bg-bg/40 ${state === "off" ? "text-dim" : "text-fg"}`}>
          <ParachuteArt state={state} className="w-full h-auto" />
        </div>
        <div className="flex-1 min-w-0 border-s border-line/60 px-3 py-2.5 flex flex-col gap-2 text-[11.5px]">
          <StateLine state={state} t={t} />
          <div>
            <span className="text-dim">{t("hardware.chute.px4Outputs")} </span>
            {outs.length ? outs.map((o) => o.replace(/^PWM_/, "").replace(/_FUNC(\d+)$/, " $1")).join(", ") : <span className="text-warn">{t("hardware.chute.px4NoOutput")}</span>}
          </div>
          <div className="text-dim flex items-start gap-1.5">
            <CheckCircle2 size={12} className="mt-[2px] flex-none" />
            {t("hardware.chute.px4TestHow")}
          </div>
        </div>
      </div>
      <SectionTitle>{t("hardware.chute.px4Mavlink")}</SectionTitle>
      <MetaParam name="COM_PARACHUTE" label={t("hardware.chute.px4ComParachute")} />
      <SectionTitle>{t("hardware.chute.px4Triggers")}</SectionTitle>
      <Lead>{t("hardware.chute.px4TriggersLead")}</Lead>
      <MetaParam name="CBRK_FLIGHTTERM" label={t("hardware.chute.px4Cbrk")} />
      <MetaParam name="FD_FAIL_P" label={t("hardware.chute.px4FailP")} />
      <MetaParam name="FD_FAIL_R" label={t("hardware.chute.px4FailR")} />
      <MetaParam name="FD_FAIL_P_TTRI" label={t("hardware.chute.px4FailPT")} />
      <MetaParam name="FD_FAIL_R_TTRI" label={t("hardware.chute.px4FailRT")} />
      <MetaParam name="FD_ALT_LOSS" label={t("hardware.chute.px4AltLoss")} />
      <MetaParam name="FD_EXT_ATS_EN" label={t("hardware.chute.px4Ats")} />
    </div>
  );
}
