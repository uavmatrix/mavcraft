// Setup pages for ACFLY flight controllers. ACFLY says PX4 in its heartbeat
// but has its own parameters, so the PX4 pages find nothing there. Meanings,
// units and limits come from ACFLY's source; the core checks every write
// against the same limits and reads the value back (crates/mavcraft-core/src/acfly.rs).
import { AcflyDirPicker } from "../../../components/BoardOrientation";
import { useTranslation } from "react-i18next";
import { useSyncExternalStore } from "react";
import { core } from "../../../lib/core";
import { run } from "../../../lib/actions";
import { useApp, useVehicle } from "../../../lib/store";
import { ACFLY_CONFIG_BITS, ACFLY_SWITCH_MODES, acflyVoltOff, setBit } from "../../../lib/acfly";
import { ParamNumber, ParamSelect, Row, SectionTitle, useParam } from "../../../components/ParamControls";
import { Fold } from "../../../components/Fold";
import { Lead } from "../common";
import { isolate } from "../../../lib/bidi";

function write(name: string, value: number) {
  return run(core.setParam(name, value), "params.saved", { name, value });
}

// Bit edits still on their way to the vehicle, by parameter. Each bit row
// builds on these, so quick clicks on several bits of one mask add up instead
// of each starting from the last value the vehicle reported.
const pendingBits = new Map<string, number>();
const pendingSubs = new Set<() => void>();
function subscribePending(cb: () => void) {
  pendingSubs.add(cb);
  return () => pendingSubs.delete(cb);
}
function setPending(name: string, value: number | undefined) {
  if (value === undefined) pendingBits.delete(name);
  else pendingBits.set(name, value);
  pendingSubs.forEach((cb) => cb());
}

// One write per mask at a time: the core reads each write back, and a second
// write of the same parameter in flight would look like the first one failed.
const writing = new Set<string>();
async function sendBits(name: string) {
  writing.add(name);
  let sent: number | undefined;
  try {
    for (let v = pendingBits.get(name); v !== undefined && v !== sent; v = pendingBits.get(name)) {
      sent = v;
      if ((await write(name, v)) === undefined) break; // refused: show the vehicle's value again
    }
  } finally {
    writing.delete(name);
    setPending(name, undefined);
  }
}

/** A bitmask parameter and a setter that switches one bit on top of edits still being written. */
function useBits(name: string): [number | undefined, (bit: number, on: boolean) => void] {
  const stored = useParam(name);
  const pending = useSyncExternalStore(subscribePending, () => pendingBits.get(name));
  const value = pending ?? stored;
  const flip = (bit: number, on: boolean) => {
    const base = pendingBits.get(name) ?? stored;
    if (base === undefined) return;
    setPending(name, setBit(base, bit, on));
    if (!writing.has(name)) void sendBits(name);
  };
  return [value, flip];
}

/** Chips that each switch one bit of an integer parameter. */
export function BitChips({ name, label, help, bits }: { name: string; label: string; help?: string; bits: { bit: number; label: string }[] }) {
  const [value, flip] = useBits(name);
  if (value === undefined) return null;
  return (
    <Row label={label} help={help} name={name}>
      <div className="flex flex-wrap gap-1 justify-end max-w-[360px]">
        {bits.map((b) => {
          const on = ((value >>> b.bit) & 1) === 1;
          return (
            <button key={b.bit} className={`btn h-5 px-1.5 text-[10.5px] ${on ? "btn-primary" : ""}`} onClick={() => flip(b.bit, !on)}>
              {b.label}
            </button>
          );
        })}
      </div>
    </Row>
  );
}

/** Two choices for one bit of an integer parameter, leaving its other bits alone. */
function BitSeg({ name, label, help, bit, off, on }: { name: string; label: string; help?: string; bit: number; off: string; on: string }) {
  const [value, flip] = useBits(name);
  if (value === undefined) return null;
  const set = ((value >>> bit) & 1) === 1;
  return (
    <Row label={label} help={help} name={name}>
      <div className="seg">
        <button data-on={!set} onClick={() => set && flip(bit, false)}>
          {off}
        </button>
        <button data-on={set} onClick={() => !set && flip(bit, true)}>
          {on}
        </button>
      </div>
    </Row>
  );
}

/** Which autopilot this is, and its firmware version (Init_Firmware_V). */
export function AcflyBanner() {
  const { t } = useTranslation();
  const v = useParam("Init_Firmware_V");
  return <Lead>{t("acfly.banner", { version: v === undefined ? "?" : +v.toFixed(2) })}</Lead>;
}

/** Failsafe, return, low battery and fence (Safety drawer and Setup > Failsafe). */
export function AcflyFailsafe() {
  const { t } = useTranslation();
  const rtMode = useParam("Sf_SfRtMode");
  const speed = useParam("Sf_RtSpeed");
  const alarm = useParam("Sf_AlarmVolt");
  const rtl = useParam("Sf_FcRTLVolt");
  const land = useParam("Sf_FcLandVolt");
  const fence = useParam("FENCE_ENABLE");
  const battOff = [alarm, rtl, land].every((v) => v === undefined || acflyVoltOff(v));
  return (
    <div>
      <AcflyBanner />
      <Fold id="acflyRc" defaultOpen title={t("failsafe.radio")} summary={rtMode === undefined ? undefined : t(rtMode & 1 ? "acfly.rcRtl" : "acfly.rcHover")}>
        <BitSeg name="Sf_SfRtMode" label={t("failsafe.rcAction")} bit={0} off={t("acfly.rcHover")} on={t("acfly.rcRtl")} />
      </Fold>

      <Fold id="acflyReturn" title={t("failsafe.return")} summary={speed === undefined ? undefined : isolate(`${+(speed / 100).toFixed(1)} m/s`)}>
        <ParamNumber name="Sf_RtSpeed" label={t("failsafe.rtlSpeed")} unit="m/s" scale={0.01} step={1} min={1} max={20} />
        <ParamNumber name="Sf_GbRtHeight" label={t("failsafe.rtlAlt")} help={t("acfly.rtHeightHelp")} unit="m" scale={0.01} step={5} min={0} max={500} />
        <ParamNumber name="Sf_GbRtHRange" label={t("acfly.rtRange")} help={t("acfly.rtRangeHelp")} unit="m" scale={0.01} step={5} min={0} max={1000} />
      </Fold>

      <Fold id="acflyBattery" title={t("failsafe.battery")} summary={battOff ? t("common.off") : undefined}>
        <Lead>{t("acfly.voltLead")}</Lead>
        <ParamNumber name="Sf_AlarmVolt" label={t("acfly.alarmVolt")} unit="V" step={0.1} min={0} max={100} />
        <ParamNumber name="Sf_FcRTLVolt" label={t("acfly.rtlVolt")} unit="V" step={0.1} min={0} max={100} />
        <ParamNumber name="Sf_FcLandVolt" label={t("acfly.landVolt")} unit="V" step={0.1} min={0} max={100} />
        <ParamNumber name="Bat_STVoltage" label={t("acfly.stVolt")} help={t("acfly.stVoltHelp")} unit="V" step={0.1} min={0} max={100} />
        <ParamNumber name="Bat_Capacity" label={t("failsafe.capacity")} unit="Wh" step={10} min={0} max={100000} />
      </Fold>

      <Fold id="acflyFence" title={t("failsafe.fence")} summary={fence === undefined ? undefined : t(fence ? "common.on" : "common.off")}>
        <Lead>{t("acfly.fenceLead")}</Lead>
        <BitChips
          name="FENCE_ENABLE"
          label={t("failsafe.fenceEnable")}
          bits={[
            { bit: 0, label: t("acfly.fenceSimple") },
            { bit: 1, label: t("acfly.fencePolygons") },
          ]}
        />
        <ParamNumber name="FENCE_RADIUS" label={t("failsafe.fenceRadius")} unit="m" step={10} min={0} max={10000} />
        <ParamNumber name="FENCE_ALT_MIN" label={t("acfly.fenceAltMin")} unit="m" step={5} min={-1000} max={10000} />
        <ParamNumber name="FENCE_ALT_MAX" label={t("failsafe.fenceAlt")} unit="m" step={10} min={0} max={10000} />
      </Fold>
    </div>
  );
}

/** The six-position mode switch (Setup > Flight modes). */
export function AcflyModesPage() {
  const { t } = useTranslation();
  const mode = useVehicle((v) => v.mode, "");
  const opts = ACFLY_SWITCH_MODES.map((m) => ({ v: m.v, label: m.mode ? t(`mode.${m.mode}`, { defaultValue: m.mode }) : t(`acfly.afunc.${m.v}`) }));
  return (
    <div>
      <AcflyBanner />
      <SectionTitle>{t("setup.modeSwitch")}</SectionTitle>
      <div className="px-3 pb-1 text-[11px] text-dim">
        {t("setup.modes.current")} <b className="text-fg">{mode ? t(`mode.${mode}`, { defaultValue: mode }) : "–"}</b>
      </div>
      <Lead>{t("acfly.switchLead")}</Lead>
      {[1, 2, 3, 4, 5, 6].map((n) => (
        <ParamSelect key={n} name={`MFunc_Bt1AF${n}`} label={t("setup.px4.modes.slot", { n })} options={opts} />
      ))}
    </div>
  );
}

/** Arming rules and automatic-mode options (MFunc_Configs bits). */
export function AcflyArmingPage() {
  const { t } = useTranslation();
  const has = useApp((s) => "MFunc_Configs" in s.params);
  return (
    <div>
      <AcflyBanner />
      <SectionTitle>{t("setup.pages.arming")}</SectionTitle>
      {!has && <p className="px-3 py-2 text-sm text-dim">{t("params.notLoaded")}</p>}
      {ACFLY_CONFIG_BITS.map((b) => (
        <BitSeg key={b.bit} name="MFunc_Configs" label={t(`acfly.cfg.${b.key}`)} bit={b.bit} off={t("common.off")} on={t("common.on")} />
      ))}
    </div>
  );
}

/** ACFLY board and compass directions (POfs_*_Dir, degrees of yaw) as pictures. */
export function AcflyFramePage() {
  const { t } = useTranslation();
  const has = useApp((s) => "POfs_Fc_Dir" in s.params);
  return (
    <div>
      <AcflyBanner />
      <SectionTitle>{t("setup.boardOrient.board")}</SectionTitle>
      {!has && <p className="px-3 py-2 text-sm text-dim">{t("params.notLoaded")}</p>}
      <AcflyDirPicker name="POfs_Fc_Dir" label={t("setup.px4.boardRotation")} live />
      <AcflyDirPicker name="POfs_Mag0_Dir" label={t("setup.compass.orientN", { n: 1 })} defaultOpen={false} />
      <AcflyDirPicker name="POfs_Mag1_Dir" label={t("setup.compass.orientN", { n: 2 })} defaultOpen={false} />
    </div>
  );
}
