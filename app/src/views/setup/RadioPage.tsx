// Radio calibration: live bars for every RC channel, then a guided capture of
// min, max and trim that is checked before anything is written.
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { core } from "../../lib/core";
import { run } from "../../lib/actions";
import { captureRc, px4RadioIgnored, rcResults, setTrims, throttleTrim, type RcRange } from "../../lib/calibration";
import { live, useApp, useVehicle } from "../../lib/store";
import { ParamSelect, SectionTitle } from "../../components/ParamControls";
import { Lead, pct, Step, useLiveFrame } from "./common";
import { beginOnVehicle, useHeldWhile, useHold } from "../../lib/setupVehicle";
import { shownSysid, useShownSysid } from "../../lib/fleet";
import { modeParams } from "../../lib/modeChannel";

type Phase = "idle" | "extremes" | "center" | "review";

const RC_MSG = 65; // RC_CHANNELS

export function RadioPage() {
  const { t } = useTranslation();
  const params = useApp((s) => s.params);
  const count = useVehicle((v) => v.rc_count, 0);
  const armed = useVehicle((v) => v.armed, false);
  const cls = useVehicle((v) => v.class, null);
  // PX4 names the same settings differently.
  const fw = useApp((s) => s.t?.firmware);
  const px4 = fw === "px4";
  const map = px4 ? "RC_MAP_" : "RCMAP_";
  const n = Math.max(8, Math.min(16, count || 8));
  const [phase, setPhase] = useState<Phase>("idle");
  const [ranges, setRanges] = useState<RcRange[]>([]);
  const capture = useRef<RcRange[]>([]);
  const [saving, setSaving] = useState(false);

  const roles: Record<number, string> = {};
  (["ROLL", "PITCH", "THROTTLE", "YAW"] as const).forEach((r) => {
    const ch = params[`${map}${r}`]?.value;
    if (ch) roles[ch] = t(`setup.radio.role.${r.toLowerCase()}`);
  });
  const modeCh = params[px4 ? "RC_MAP_FLTMODE" : modeParams(cls).chParam]?.value;
  if (modeCh && !roles[modeCh]) roles[modeCh] = t("setup.radio.role.mode");
  const throttleCh = params[`${map}THROTTLE`]?.value ?? 3;
  const throttle = throttleTrim(fw, cls, params, throttleCh);
  // PX4 ignores the radio until it is calibrated (RC_CHAN_CNT > 0) and at
  // least one stick has a channel (rc_update's "RC calibrated").
  const px4Ignored = px4 && params.RC_CHAN_CNT !== undefined ? px4RadioIgnored(params) : null;

  // Faster RC updates while this page is open; back to the normal rate after.
  useEffect(() => {
    void core.setMessageRate(RC_MSG, 20).catch(() => {});
    return () => void core.setMessageRate(RC_MSG, 5).catch(() => {});
  }, []);

  // Capture outside React; publish to state a few times a second.
  const rows = useRef<(HTMLDivElement | null)[]>([]);
  const vals = useRef<(HTMLSpanElement | null)[]>([]);
  const lastPublish = useRef(0);
  useLiveFrame((tel) => {
    for (let i = 0; i < n; i++) {
      const v = tel.rc?.[i] ?? 0;
      const bar = rows.current[i];
      if (bar) {
        bar.style.left = v ? pct(Math.min(v, 1500)) : "50%";
        bar.style.width = v ? `calc(${pct(Math.max(v, 1500))} - ${pct(Math.min(v, 1500))})` : "0";
      }
      const el = vals.current[i];
      if (el) el.textContent = v ? String(v) : "–";
    }
    if (phase === "extremes") {
      capture.current = captureRc(capture.current, tel.rc ?? [], n);
      const now = performance.now();
      if (now - lastPublish.current > 150) {
        lastPublish.current = now;
        setRanges(capture.current);
      }
    }
  });

  // The ranges are read from, and saved to, one drone: held until saved or left.
  // `target` is that drone; the session starts over if it is lost or the
  // drone shown changes, so one drone's sticks are never saved to another.
  useHeldWhile("radio", phase !== "idle");
  const target = useRef<number | null>(null);
  const shownId = useShownSysid();
  const lost = useHold((h) => h.lost);
  useEffect(() => {
    if (phase !== "idle" && (shownId !== target.current || lost?.sysid === target.current)) {
      capture.current = [];
      setRanges([]);
      setPhase("idle");
    }
  }, [shownId, lost, phase]);
  const begin = async () => {
    const sysid = shownSysid();
    if (!(await beginOnVehicle("radio"))) return;
    target.current = sysid;
    capture.current = [];
    setRanges([]);
    setPhase("extremes");
  };
  const toCenter = () => {
    setRanges(capture.current);
    setPhase("center");
  };
  const toReview = () => {
    const withTrims = setTrims(capture.current, live.t?.rc ?? [], throttleCh, throttle);
    capture.current = withTrims;
    setRanges(withTrims);
    setPhase("review");
  };
  const results = rcResults(ranges);
  const save = async () => {
    if (target.current === null) return;
    setSaving(true);
    const ok = await run(core.rcCalSave(results, target.current).then(() => true), "setup.radio.saved", { n: results.length });
    setSaving(false);
    if (ok) setPhase("idle");
  };

  const shown = phase === "idle" ? undefined : ranges;
  return (
    <div>
      <SectionTitle>{t("setup.radio.title")}</SectionTitle>
      <Lead>{t("setup.radio.lead")}</Lead>
      <div className="mx-3 rounded-lg border border-line bg-panel py-1.5">
        {count === 0 && <p className="px-3 py-1 text-[11.5px] text-warn">{t("setup.radio.noSignal")}</p>}
        {Array.from({ length: n }, (_, i) => {
          const ch = i + 1;
          const saved = params[`RC${ch}_MIN`] && {
            min: params[`RC${ch}_MIN`].value,
            max: params[`RC${ch}_MAX`]?.value ?? 0,
            trim: params[`RC${ch}_TRIM`]?.value ?? 0,
          };
          const r = shown?.[i] ?? (phase === "idle" ? saved : undefined);
          const fresh = shown?.[i] && shown[i].max - shown[i].min >= 200;
          return (
            <div key={ch} className="grid grid-cols-[34px_70px_1fr_40px] items-center gap-2 px-3 h-[22px]">
              <span className="text-[11px] text-dim num">CH{ch}</span>
              <span className="text-[11px] truncate">{roles[ch] ?? ""}</span>
              <div className="relative h-2.5 rounded-xs bg-raised">
                <div className="absolute top-0 bottom-0 w-px bg-line" style={{ left: pct(1500) }} />
                {r && r.min > 0 && (
                  <div
                    className={`absolute -top-0.5 -bottom-0.5 border-x ${fresh ? "border-ok" : "border-dim"}`}
                    style={{ left: pct(r.min), width: `calc(${pct(r.max)} - ${pct(r.min)})` }}
                  />
                )}
                {r && r.trim > 0 && phase !== "extremes" && (
                  <div className="absolute -top-1 -bottom-1 w-0.5 bg-fg/70" style={{ left: pct(r.trim) }} />
                )}
                <div
                  ref={(el) => {
                    rows.current[i] = el;
                  }}
                  className="absolute top-0.5 bottom-0.5 rounded-xs bg-primary"
                />
              </div>
              <span
                ref={(el) => {
                  vals.current[i] = el;
                }}
                className="text-[11px] num text-end"
              >
                –
              </span>
            </div>
          );
        })}
      </div>

      <div className="mx-3 mt-2 rounded-lg border border-line p-3">
        <ol>
          <Step n={1} state={phase === "idle" ? "todo" : "done"}>
            {t("setup.radio.step1")}
          </Step>
          <Step n={2} state={phase === "extremes" ? "now" : phase === "idle" ? "todo" : "done"}>
            {t("setup.radio.step2")}
          </Step>
          <Step n={3} state={phase === "center" ? "now" : phase === "review" ? "done" : "todo"}>
            {t(throttle === "stick" ? "setup.radio.step3Centered" : "setup.radio.step3")}
          </Step>
          <Step n={4} state={phase === "review" ? "now" : "todo"}>
            {t("setup.radio.step4")}
          </Step>
        </ol>
        <div className="flex gap-2 mt-2">
          {phase === "idle" && (
            <button className="btn btn-primary" disabled={armed || count === 0} onClick={begin}>
              {t("setup.radio.start")}
            </button>
          )}
          {phase === "extremes" && (
            <button className="btn btn-primary" onClick={toCenter}>
              {t("setup.radio.toCenter")}
            </button>
          )}
          {phase === "center" && (
            <button className="btn btn-primary" onClick={toReview}>
              {t("setup.radio.captureTrims")}
            </button>
          )}
          {phase === "review" && (
            <button className="btn btn-primary" disabled={saving || results.length === 0} onClick={save}>
              {saving ? t("setup.working") : t("setup.radio.save", { n: results.length })}
            </button>
          )}
          {phase !== "idle" && (
            <button className="btn btn-ghost" onClick={() => setPhase("idle")}>
              {t("common.cancel")}
            </button>
          )}
        </div>
        {armed && <p className="text-[11px] text-warn mt-2">{t("setup.disarmFirst")}</p>}
        {px4Ignored === "notCalibrated" && phase === "idle" && <p className="text-[11px] text-warn mt-2">{t("setup.radio.px4NotCalibrated")}</p>}
      </div>

      <SectionTitle>{t("setup.radio.mapping")}</SectionTitle>
      {px4Ignored === "noSticks" && <p className="px-3 pb-1 text-[11px] text-warn">{t("setup.radio.px4NoSticks")}</p>}
      {(["ROLL", "PITCH", "THROTTLE", "YAW"] as const).map((r) => (
        <ParamSelect
          key={r}
          name={`${map}${r}`}
          label={t(`setup.radio.role.${r.toLowerCase()}`)}
          // RCMAP_* and PX4's RC_MAP_* take channels 1-16, and 18 on PX4. PX4
          // starts with every stick unassigned (0), which it can be set back to.
          options={[
            ...(px4 ? [{ v: 0, label: t("setup.px4.unassigned") }] : []),
            ...Array.from({ length: px4 ? 18 : 16 }, (_, i) => ({ v: i + 1, label: t("setup.channel", { n: i + 1 }) })),
          ]}
          // Remapping or reversing a stick in flight swaps or flips the pilot's controls.
          disabled={armed}
        />
      ))}
      <SectionTitle>{t("setup.radio.reverse")}</SectionTitle>
      <div className="px-3 py-1 flex flex-wrap gap-1">
        {Array.from({ length: n }, (_, i) => {
          // ArduPilot: RCn_REVERSED 0/1. PX4: RCn_REV 1/-1.
          const name = px4 ? `RC${i + 1}_REV` : `RC${i + 1}_REVERSED`;
          const raw = params[name]?.value;
          if (raw === undefined) return null;
          const v = px4 ? raw < 0 : raw !== 0;
          const flip = px4 ? (v ? 1 : -1) : v ? 0 : 1;
          return (
            <button
              key={name}
              title={name}
              className={`btn h-6 px-2 text-[11px] ${v ? "btn-primary" : ""}`}
              disabled={armed}
              onClick={() => run(core.setParam(name, flip))}
            >
              CH{i + 1}
              {v ? " ⇄" : ""}
            </button>
          );
        })}
      </div>
      {armed && <p className="px-3 text-[11px] text-warn">{t("setup.disarmFirst")}</p>}
    </div>
  );
}
