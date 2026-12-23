// Map drawer › Synthetic vision: the terrain behind the HUD, and the terrain
// camera view's field of view and tilt (fixed, from a servo output or from the
// gimbal).
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { ResetSection } from "../ResetSection";
import { Mountain } from "lucide-react";
import { Row } from "../ParamControls";
import { Fold } from "../Fold";
import { NumField } from "./NumField";
import { live, useApp } from "../../lib/store";
import { servoTilt, SYNTH_VIEW, TILT_SOURCES, useSynth } from "../../lib/synthView";
import { addVideoTile, shownStreams } from "../../lib/video";

function OnOff({ on, set }: { on: boolean; set: (v: boolean) => void }) {
  const { t } = useTranslation();
  return (
    <div className="seg">
      {[false, true].map((v) => (
        <button key={String(v)} data-on={on === v} onClick={() => set(v)}>
          {t(v ? "common.on" : "common.off")}
        </button>
      ))}
    </div>
  );
}

/** The tilt servo's PWM and the tilt it gives, now. */
function ServoNow() {
  const { t } = useTranslation();
  const p = useSynth();
  const [pwm, setPwm] = useState<number | undefined>(undefined);
  useEffect(() => {
    const id = window.setInterval(() => setPwm(live.t?.servo[p.servo - 1]), 250);
    return () => window.clearInterval(id);
  }, [p.servo]);
  const tilt = servoTilt(pwm, p);
  return <span className="num text-xs text-dim">{tilt === null ? t("synth.servoNone") : t("synth.servoNow", { pwm, tilt: Math.round(tilt) })}</span>;
}

export function SynthSection() {
  const { t } = useTranslation();
  const p = useSynth();
  // Re-read when streams come and go.
  useApp((s) => s.settings.videoTiles);
  useApp((s) => s.settings.videoUrl + s.settings.videoAutoStart);
  const shown = shownStreams().includes(SYNTH_VIEW);
  return (
    <Fold id="synth" title={t("synth.title")} summary={t(p.behindHud ? "map.summary.behindHudOn" : "map.summary.behindHudOff")}>
      <p className="px-3 -mt-0.5 pb-1 text-[10.5px] text-dim">{t("synth.help")}</p>
      <Row label={t("synth.behindHud")} help={t("synth.behindHudHelp")}>
        <OnOff on={p.behindHud} set={(v) => p.set({ behindHud: v })} />
      </Row>
      <Row label={t("synth.camera")} help={t("synth.cameraHelp")}>
        <button className="btn h-7 text-xs" disabled={shown} onClick={() => addVideoTile(SYNTH_VIEW)}>
          <Mountain size={12} />
          {t(shown ? "synth.shown" : "synth.show")}
        </button>
      </Row>
      <Row label={t("synth.fov")} help={t("synth.fovHelp")}>
        <div className="seg">
          <button data-on={p.fov <= 0} onClick={() => p.set({ fov: 0 })}>
            {t("synth.matchHud")}
          </button>
          <button data-on={p.fov > 0} onClick={() => p.fov <= 0 && p.set({ fov: 80 })}>
            {t("synth.custom")}
          </button>
        </div>
        {p.fov > 0 && <NumField value={p.fov} min={10} max={160} digits={0} unit="°" onCommit={(v) => p.set({ fov: v })} />}
      </Row>
      <Row label={t("synth.tiltFrom")} help={t(`synth.tiltHelp.${p.tiltSource}`)}>
        <div className="seg">
          {TILT_SOURCES.map((s) => (
            <button key={s} data-on={p.tiltSource === s} onClick={() => p.set({ tiltSource: s })}>
              {t(`synth.tiltSource.${s}`)}
            </button>
          ))}
        </div>
      </Row>
      {p.tiltSource === "fixed" && (
        <Row label={t("synth.tilt")}>
          <NumField value={p.tilt} min={-90} max={45} digits={0} unit="°" onCommit={(v) => p.set({ tilt: v })} />
        </Row>
      )}
      {p.tiltSource === "servo" && (
        <>
          <Row label={t("synth.servo")}>
            <ServoNow />
            <NumField value={p.servo} min={1} max={32} digits={0} onCommit={(v) => p.set({ servo: Math.round(v) })} />
          </Row>
          <Row label={t("synth.low")}>
            <NumField value={p.pwmLow} min={800} max={2200} digits={0} unit="µs" onCommit={(v) => p.set({ pwmLow: v })} />
            <NumField value={p.tiltAtLow} min={-180} max={180} digits={0} unit="°" onCommit={(v) => p.set({ tiltAtLow: v })} />
          </Row>
          <Row label={t("synth.high")} help={t("synth.servoFallback")}>
            <NumField value={p.pwmHigh} min={800} max={2200} digits={0} unit="µs" onCommit={(v) => p.set({ pwmHigh: v })} />
            <NumField value={p.tiltAtHigh} min={-180} max={180} digits={0} unit="°" onCommit={(v) => p.set({ tiltAtHigh: v })} />
          </Row>
        </>
      )}
      <Row label={t("synth.mission")}>
        <OnOff on={p.mission} set={(v) => p.set({ mission: v })} />
      </Row>
      <Row label={t("synth.traffic")}>
        <OnOff on={p.traffic} set={(v) => p.set({ traffic: v })} />
      </Row>
      <ResetSection prefs={useSynth} />
    </Fold>
  );
}
