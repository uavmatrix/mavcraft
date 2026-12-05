// The flight card on the Fly view, for balloons and rockets: phase, the
// numbers that matter on the way up and down, the flight's events, and where
// it will land, with distance and bearing from you and buttons to copy the
// spot or open it in a map app. With the link gone (or after a restart) it
// keeps showing where to go. Settings for the prediction open from the gear.
import { ChevronDown, ChevronUp, Copy, ExternalLink, Maximize2, RotateCcw, Settings2, X } from "lucide-react";
import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { FlightView } from "../lib/core";
import { core } from "../lib/core";
import {
  cardShown,
  flightDrawing,
  flightExtent,
  compass,
  fmtAltitude,
  fmtDuration,
  fmtFlightTime,
  fmtLatLon,
  fromYou,
  mapsUrl,
  predictionNote,
  recoveryTarget,
  useFlight,
  useFlightPrefs,
  useLastFlight,
} from "../lib/flight";
import { useFollow } from "../lib/follow";
import { openExternal } from "../lib/help";
import { copyText } from "../lib/mapTools";
import { live as mapLive } from "../lib/store";
import { ORDER, VERTICAL, anchorCss, useFloating } from "../lib/placement";
import { fmtDist, fmtUnit, fromDisplay, toDisplay, unitOf, useUnits } from "../lib/units";

const PHASE_COLOR: Record<FlightView["phase"], string> = {
  ground: "text-dim",
  ascent: "text-ok",
  float: "text-primary",
  descent: "text-warn",
  landed: "text-fg",
};

function Cell({ k, v, hint }: { k: string; v: string; hint?: string }) {
  return (
    <div className="flex items-baseline justify-between gap-2 min-w-0" title={hint}>
      <span className="text-dim truncate">{k}</span>
      <b className="num font-semibold text-fg whitespace-nowrap">{v}</b>
    </div>
  );
}

export function FlightCard() {
  const { t } = useTranslation();
  useUnits((u) => `${u.dist}${u.alt}${u.speed}${u.vspeed}`);
  const view = useFlight((s) => s.view);
  const last = useLastFlight((s) => s.flight);
  const forget = useLastFlight((s) => s.set);
  const prefs = useFlightPrefs();
  const you = useFollow((s) => s.o.ground.fix);
  const box = useRef<HTMLDivElement>(null);
  const [gear, setGear] = useState(false);
  const [confirmReset, setConfirmReset] = useState(false);
  const [collapsed, setCollapsed] = useState(false);

  // A live flight when the card is on for this vehicle; otherwise the last remembered one.
  const live = view && cardShown(prefs.card, view.kind) ? view : null;
  const shown = prefs.card !== "off" && (!!live || !!last);
  const anchor = { right: 60, top: 60 };
  const spot = useFloating("flightCard", box, { anchor, order: ORDER.flightCard, bias: VERTICAL, off: !shown });
  if (!shown) return null;

  const v = live;
  const kind = v?.kind ?? last?.kind ?? "other";
  const target = recoveryTarget(v, last);
  const rel = fromYou(you, target);
  const p = v?.prediction ?? null;
  const stale = v?.last_age != null && v.last_age > 10;
  const rocket = kind === "rocket";
  const top = v?.events.find((e) => e.kind === "burst" || e.kind === "apogee");

  return (
    <div
      ref={box}
      data-flight-card
      style={spot ? { left: spot.x, top: spot.y } : anchorCss(anchor)}
      className="absolute z-600 panel w-[292px] text-[11.5px] select-none"
    >
      <div className="flex items-center gap-1.5 h-7 px-2 border-b border-line/60">
        <b className="text-fg whitespace-nowrap">{t(`flight.title.${kind}`)}</b>
        {v && <span className={`text-[10.5px] font-semibold uppercase ${PHASE_COLOR[v.phase]}`}>{t(`flight.phase.${v.phase}`)}</span>}
        {!v && <span className="text-[10.5px] text-dim">{t("flight.lastFlight")}</span>}
        <span className="flex-1" />
        {v?.flight_time != null && <span className="num text-muted">{fmtFlightTime(v.flight_time)}</span>}
        <button
          className="btn btn-ghost w-5 h-5 p-0"
          data-flight-fit
          title={t("flight.fit")}
          onClick={() => (mapLive.fitTo = flightExtent(mapLive.trail, flightDrawing(view, last, prefs.showPrediction), you))}
        >
          <Maximize2 size={12} />
        </button>
        <button className="btn btn-ghost w-5 h-5 p-0" data-flight-gear title={t("flight.settings")} onClick={() => setGear(!gear)}>
          <Settings2 size={12} />
        </button>
        <button className="btn btn-ghost w-5 h-5 p-0" title={t(collapsed ? "flight.expand" : "flight.collapse")} onClick={() => setCollapsed(!collapsed)}>
          {collapsed ? <ChevronDown size={12} /> : <ChevronUp size={12} />}
        </button>
      </div>

      {!collapsed && (
        <div className="p-2 flex flex-col gap-2">
          {stale && v?.last_age != null && <div className="text-warn">{t("flight.lastHeard", { time: fmtDuration(v.last_age) })}</div>}
          {v && v.last && (
            <div className="grid grid-cols-2 gap-x-3 gap-y-0.5">
              <Cell k={t("flight.alt")} v={fmtAltitude(v.last.alt)} />
              <Cell k={t("flight.maxAlt")} v={v.max_alt == null ? "—" : fmtAltitude(v.max_alt)} />
              <Cell k={t("flight.climb")} v={fmtUnit("vspeed", v.climb)} />
              {rocket ? (
                <Cell k={t("flight.maxSpeed")} v={fmtUnit("speed", v.max_speed, 0)} />
              ) : (
                <Cell k={t("flight.ascentRate")} v={v.ascent_rate == null ? "—" : fmtUnit("vspeed", v.ascent_rate)} hint={t("flight.ascentRateHelp")} />
              )}
              {rocket ? (
                <>
                  <Cell k={t("flight.mach")} v={`${v.mach.toFixed(2)} / ${v.max_mach.toFixed(2)}`} hint={t("flight.machHelp")} />
                  <Cell k={t("flight.maxG")} v={v.max_g == null ? "—" : `${v.max_g.toFixed(1)} g`} />
                </>
              ) : (
                <>
                  <Cell k={t("flight.maxSink")} v={fmtUnit("vspeed", v.max_sink)} />
                  <Cell k={t("flight.downrange")} v={v.downrange == null ? "—" : fmtDist(v.downrange)} />
                </>
              )}
            </div>
          )}

          {v && v.events.length > 0 && (
            <div className="flex flex-col gap-0.5 border-t border-line/50 pt-1.5">
              {v.events.map((e, i) => (
                <div key={i} className="flex items-center gap-2" data-flight-event-row={e.kind}>
                  <span className="text-muted w-16">{t(`flight.event.${e.kind}`)}</span>
                  <span className="num text-fg flex-1">{fmtAltitude(e.at.alt)}</span>
                  <span className="num text-dim">{fmtFlightTime(e.at.t)}</span>
                </div>
              ))}
              {top && v.ascent_rate != null && !rocket && <div className="text-dim">{t("flight.burstSummary", { alt: fmtAltitude(top.at.alt), rate: fmtUnit("vspeed", v.ascent_rate) })}</div>}
            </div>
          )}

          {target && (
            <div className="border-t border-line/50 pt-1.5 flex flex-col gap-1" data-flight-target-row={target.what}>
              <div className="flex items-baseline gap-2">
                <span className="text-muted">{t(`flight.target.${target.what}`)}</span>
                {target.what === "predicted" && p && <b className="num text-fg">{t("flight.in", { time: fmtDuration(p.time_to_land) })}</b>}
                {target.what === "predicted" && (p || last?.prediction) && <span className="num text-dim">±{fmtDist(p?.radius ?? last?.prediction?.radius ?? 0)}</span>}
              </div>
              {rel ? (
                <div className="num text-fg">{t("flight.fromYou", { dist: fmtDist(rel.dist), bearing: Math.round(rel.bearing), dir: compass(rel.bearing) })}</div>
              ) : (
                <div className="text-dim">{t("flight.noYou")}</div>
              )}
              {p && target.what === "predicted" && <div className="text-dim">{predictionNote(p)}</div>}
              <div className="flex items-center gap-1">
                <span className="num text-muted flex-1 truncate">{fmtLatLon(target.lat, target.lon)}</span>
                <button className="btn btn-ghost w-6 h-6 p-0" title={t("flight.copy")} onClick={() => void copyText(fmtLatLon(target.lat, target.lon))}>
                  <Copy size={12} />
                </button>
                <button className="btn btn-ghost w-6 h-6 p-0" title={t("flight.openMap")} onClick={() => void openExternal(mapsUrl(target.lat, target.lon))}>
                  <ExternalLink size={12} />
                </button>
                {!v && (
                  <button className="btn btn-ghost w-6 h-6 p-0" title={t("flight.forget")} onClick={() => forget({ flight: null })}>
                    <X size={12} />
                  </button>
                )}
              </div>
            </div>
          )}

          {gear && (
            <div className="border-t border-line/50 pt-1.5 flex flex-col gap-1.5" data-flight-settings>
              <NumberRow label={t("flight.set.burstAlt")} unit={unitOf("alt")} value={toDisplay("alt", prefs.burst_alt)} onChange={(x) => x !== null && prefs.set({ burst_alt: fromDisplay("alt", x) })} />
              <NumberRow label={t("flight.set.descentRate")} unit={unitOf("vspeed")} value={toDisplay("vspeed", prefs.descent_rate)} onChange={(x) => x !== null && x > 0 && prefs.set({ descent_rate: fromDisplay("vspeed", x) })} help={t("flight.set.descentRateHelp")} />
              <NumberRow
                label={t("flight.set.groundAlt")}
                unit={unitOf("alt")}
                value={prefs.ground_alt === null ? null : toDisplay("alt", prefs.ground_alt)}
                placeholder={t("flight.set.groundAltAuto")}
                onChange={(x) => prefs.set({ ground_alt: x === null ? null : fromDisplay("alt", x) })}
              />
              <label className="flex items-center gap-2">
                <input type="checkbox" checked={prefs.showPrediction} onChange={(e) => prefs.set({ showPrediction: e.target.checked })} />
                {t("flight.set.showPrediction")}
              </label>
              <div className="flex items-center gap-2">
                <span className="text-muted flex-1">{t("flight.set.card")}</span>
                <div className="seg">
                  {(["auto", "on", "off"] as const).map((c) => (
                    <button key={c} data-on={prefs.card === c} onClick={() => prefs.set({ card: c })}>
                      {t(`flight.set.card_${c}`)}
                    </button>
                  ))}
                </div>
              </div>
              {v && (
                <button
                  className="btn h-6 justify-center"
                  onClick={() => {
                    if (!confirmReset) return setConfirmReset(true);
                    setConfirmReset(false);
                    void core.flightReset();
                  }}
                  onBlur={() => setConfirmReset(false)}
                >
                  <RotateCcw size={12} />
                  {t(confirmReset ? "flight.resetConfirm" : "flight.reset")}
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function NumberRow({
  label,
  unit,
  value,
  onChange,
  placeholder,
  help,
}: {
  label: string;
  unit: string;
  value: number | null;
  onChange: (v: number | null) => void;
  placeholder?: string;
  help?: string;
}) {
  const [text, setText] = useState<string | null>(null);
  const shownText = text ?? (value === null ? "" : String(Math.round(value * 10) / 10));
  const commit = () => {
    if (text === null) return;
    const n = text.trim() === "" ? null : Number(text);
    if (n === null || Number.isFinite(n)) onChange(n);
    setText(null);
  };
  return (
    <label className="flex items-center gap-2" title={help}>
      <span className="text-muted flex-1">{label}</span>
      <input
        className="input h-6 w-20 text-right num"
        value={shownText}
        placeholder={placeholder}
        onChange={(e) => setText(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => e.key === "Enter" && commit()}
      />
      <span className="text-dim w-9">{unit}</span>
    </label>
  );
}
