// Pictures of gadgets for the + Gadget menu: the gadget itself drawn small,
// with the drone's own values, or example values where there are none. A
// picture only shows: it is inert, control panels, the flight controls and the
// package delivery panel are drawn as faces without their press or keyboard handling, and a plugin's
// gadget is its icon (no plugin code runs for a picture).
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { ArrowDown, ArrowUp, ArrowUpDown, Ban, Compass, Gauge, Hand, Pause, Plug, Plus, Square, type LucideIcon } from "lucide-react";
import { btnSizes, btnStyle, boxAttrs, boxStyle, contentStyle, ownSizeStyle, packRows } from "../lib/gadgetLook";
import { field, isMav } from "../lib/fields";
import { EXAMPLE_T, ExampleValues } from "../lib/gadgetExample";
import { gridOf } from "../lib/actionButtons";
import { hasData, useProximity, watchProximity } from "../lib/proximity";
import { isInst } from "../lib/instruments";
import { useApp, type GadgetCfg, type GadgetKind } from "../lib/store";
import { PAYLOAD_SIZE } from "../lib/payload";
import { isolate } from "../lib/bidi";
import { useBatteries, watchBatteries } from "../lib/battery";
import { fmtUnit, unitsSig, useUnits } from "../lib/units";
import { watchPictureKey } from "../lib/mavFields";
import { BatteryGadget } from "./BatteryPanel";
import { DeliveryHead } from "./DeliveryGadget";
import { DiveCard } from "./DiveCard";
import { Instrument } from "./Instruments";
import { PanelButton, buttonLabel } from "./ButtonPanel";
import { PayloadPanel } from "./PayloadPanel";
import { ProximityRadar } from "./ProximityRadar";
import { WeatherGadget } from "./WeatherBrief";
import { Bar, Dial, Readout, SIZES, Spark } from "./Gadgets";

/** What a picture shows: a gadget as it would be added, less its place. */
export type PictureCfg = Partial<GadgetCfg> & { kind: GadgetKind };

const nop = () => {};
/** The panels' callbacks; nothing in a picture calls them. */
const FRAME = { appearance: nop, toggleLock: nop, remove: nop, update: nop, fit: nop };
const ACTIONS = { edit: nop, appearance: nop, changeValue: nop, setKind: nop, duplicate: nop, resetRange: nop, toggleLock: nop, remove: nop };

function Values({ g }: { g: GadgetCfg }) {
  const f = field(g.field);
  return (
    <div className="h-full" style={contentStyle(g.look)}>
      {g.kind === "dial" ? <Dial g={g} f={f} /> : g.kind === "readout" ? <Readout g={g} f={f} /> : g.kind === "bar" ? <Bar g={g} f={f} /> : <Spark g={g} f={f} />}
    </div>
  );
}

/** A control panel's buttons, without anything that could press them. */
function ButtonFaces({ g }: { g: GadgetCfg }) {
  const { t } = useTranslation();
  const buttons = g.buttons ?? [];
  const { cols } = gridOf(buttons.length, g.cols);
  const rows = Math.max(1, packRows(buttons.map((b) => b.size ?? {}), cols));
  const bs = btnSizes(g.look, "buttons");
  const cellH = (g.h - 12 - (g.title ? 18 : 0) - (rows - 1) * 6) / rows;
  const cellW = (g.w - 12 - (cols - 1) * 6) / cols;
  return (
    <div className="h-full flex flex-col p-1.5">
      {g.title && <div className="min-h-[18px] px-1 -mt-0.5 text-[10px] font-semibold uppercase tracking-wider text-dim truncate">{g.title}</div>}
      <div className="flex-1 grid gap-1.5 min-h-0" style={{ gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))`, gridTemplateRows: `repeat(${rows}, minmax(0, 1fr))`, gridAutoFlow: "row dense" }}>
        {buttons.map((b) => {
          const face = b.size?.face ?? bs.face;
          return (
            <PanelButton
              key={b.id}
              b={{ ...b, key: undefined }}
              ref={nop}
              label={buttonLabel(t, b)}
              tip=""
              ok
              remap={false}
              active={false}
              pending={false}
              holding={false}
              progress={null}
              layout={face !== "auto" ? face : cellW < 54 ? "icon" : cellH < 46 ? "row" : "stack"}
              iconSize={b.size?.icon ?? bs.icon ?? undefined}
              style={{ ...btnStyle(g.look, "buttons"), ...ownSizeStyle(b.size, g.look, "buttons") }}
              onPress={nop}
              onHold={nop}
              onMenu={nop}
            />
          );
        })}
      </div>
    </div>
  );
}

/** The Flight controls row as it starts: Pause, Altitude and Speed. */
function FlightFaces() {
  const { t } = useTranslation();
  const alt = useApp((s) => Math.round((s.t ?? EXAMPLE_T).alt_rel));
  const speed = useApp((s) => Math.round((s.t ?? EXAMPLE_T).groundspeed * 10) / 10);
  const face = (Icon: LucideIcon, text: string, c: string, wide = false) => (
    <span
      className={`inline-flex items-center gap-1.5 h-[26px] px-2 rounded-[7px] border text-[11px] font-semibold whitespace-nowrap ${wide ? "flex-1 justify-between num" : ""}`}
      style={{ borderColor: `color-mix(in oklch, ${c} 34%, var(--line))`, background: `linear-gradient(180deg, color-mix(in oklch, ${c} 16%, var(--raised)), color-mix(in oklch, ${c} 8%, var(--raised)))` }}
    >
      <Icon size={13} style={{ color: c }} /> {text}
    </span>
  );
  return (
    <div className="h-full flex items-center gap-1 px-1">
      {face(Pause, t("flightStrip.pause"), "var(--primary)")}
      {face(ArrowUpDown, fmtUnit("alt", alt, 0), "#3b9eff", true)}
      {face(Gauge, fmtUnit("speed", speed, 1), "#3b9eff", true)}
    </div>
  );
}

/** The Package delivery panel with a package on the line, on example values. */
function DeliveryFaces() {
  const { t } = useTranslation();
  const face = (Icon: LucideIcon | null, text: string, tone = "") => (
    <span className={`btn h-7 px-1 ${tone}`}>
      {Icon && <Icon size={12} />} {text}
    </span>
  );
  return (
    <div className="text-[12px]">
      <DeliveryHead />
      <div className="flex flex-col gap-2.5 px-2.5 pt-0.5">
        <div className="flex flex-col gap-1.5">
          <div className="flex items-baseline justify-between">
            <b className="font-semibold">{t("delivery.fly.gripper")}</b>
            <span className="text-dim">{t("delivery.fly.state.grabbed")}</span>
          </div>
          <div className="grid grid-cols-[1.4fr_1fr] gap-1.5">
            {face(Hand, t("delivery.fly.holdRelease"), "border-bad/50 text-bad")}
            {face(null, t("delivery.fly.grab"))}
          </div>
        </div>
        <div className="flex flex-col gap-1.5">
          <b className="font-semibold">{t("delivery.fly.winch")}</b>
          <div className="grid grid-cols-2 gap-x-3 rounded-md bg-bg/60 border border-line px-2 py-1 num">
            <span className="text-dim">{t("delivery.fly.line")}</span>
            <b className="text-end">{isolate("4.2 m")}</b>
            <span className="text-dim">{t("delivery.fly.speed")}</span>
            <b className="text-end">{isolate("0.50 m/s")}</b>
          </div>
          <div className="grid grid-cols-3 gap-1.5">
            {face(ArrowDown, t("delivery.fly.lower"))}
            {face(Square, t("delivery.fly.stop"))}
            {face(ArrowUp, t("delivery.fly.windIn"))}
          </div>
        </div>
        {face(Ban, t("delivery.fly.abort"), "border-warn/60 text-warn")}
      </div>
    </div>
  );
}

function Content({ g }: { g: GadgetCfg }) {
  if (isInst(g.kind)) return <Instrument g={g} actions={ACTIONS} menu={null} setMenu={nop} onSettings={nop} returnFocus={nop} />;
  switch (g.kind) {
    case "buttons":
      return <ButtonFaces g={g} />;
    case "flight":
      return <FlightFaces />;
    case "payload":
      return <PayloadPanel g={g} frame={FRAME} menu={null} setMenu={nop} returnFocus={nop} />;
    case "delivery":
      return <DeliveryFaces />;
    case "proximity":
      return <ProximityRadar g={g} frame={FRAME} menu={null} setMenu={nop} returnFocus={nop} />;
    case "battery":
      return <BatteryGadget g={g} frame={FRAME} menu={null} setMenu={nop} returnFocus={nop} />;
    case "weather":
      return <WeatherGadget g={g} frame={FRAME} menu={null} setMenu={nop} returnFocus={nop} />;
    case "dive":
      return <DiveCard g={g} frame={FRAME} menu={null} setMenu={nop} returnFocus={nop} />;
    default:
      return <Values g={g} />;
  }
}

/** Sizes that show better in a picture than the size a new gadget starts with. */
const PICTURE_SIZE: Partial<Record<GadgetKind, [number, number]>> = { flight: [250, 36], payload: [PAYLOAD_SIZE.w, 336], delivery: [264, 236] };

/** `children` drawn at `w` × `h` and scaled down to fit the box it is in. */
function Fitted({ w, h, max = 1, children }: { w: number; h: number; max?: number; children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  const [scale, setScale] = useState(0);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const fit = () => setScale(Math.min(max, el.clientWidth / w, el.clientHeight / h));
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(el);
    return () => ro.disconnect();
  }, [w, h, max]);
  return (
    <div ref={box} className="relative w-full h-full overflow-hidden">
      {/* Placed from the left in every language: the scaling starts at the top left. */}
      <div className="absolute left-1/2 top-1/2" style={{ width: w * scale, height: h * scale, transform: "translate(-50%, -50%)" }}>
        <div className="absolute left-0 top-0 text-[13px]" style={{ width: w, height: h, transform: `scale(${scale})`, transformOrigin: "0 0", visibility: scale ? undefined : "hidden" }}>
          {children}
        </div>
      </div>
    </div>
  );
}

/** A gadget drawn small. `example` shows example values instead of the drone's. */
export function GadgetPicture({ cfg, example, max }: { cfg: PictureCfg; example: boolean; max?: number }) {
  useUnits(unitsSig);
  const look = useApp((s) => s.settings.gadgetLook);
  const [w, h] = PICTURE_SIZE[cfg.kind] ?? [cfg.w ?? SIZES[cfg.kind][0], cfg.h ?? SIZES[cfg.kind][1]];
  const g: GadgetCfg = { id: "picture", field: "", x: 0, y: 0, ...(look ? { look } : {}), ...cfg, w, h };
  // A raw MAVLink value is only read from the vehicle while something shows it.
  const raw = !example && isMav(g.field) ? g.field : "";
  useEffect(() => (raw ? watchPictureKey(raw) : undefined), [raw]);
  return (
    <div className="w-full h-full pointer-events-none select-none" inert aria-hidden data-picture={cfg.kind}>
      <ExampleValues.Provider value={example}>
        <Fitted w={w} h={h} max={max}>
          <div className="gl absolute inset-0 rounded-xl border border-line/70 overflow-hidden" style={boxStyle(g.look)} {...boxAttrs(g.look, g.kind)}>
            <Content g={g} />
          </div>
        </Fitted>
      </ExampleValues.Provider>
    </div>
  );
}

/** Whether the picture of this gadget has to show example values. */
export function useNeedsExample(kind: GadgetKind | undefined): boolean {
  const none = useApp((s) => !s.t);
  const noBattery = useBatteries((s) => !s.view?.sysid || !s.view.batteries.length);
  const noProximity = useProximity((s) => !hasData(s.view));
  useEffect(() => (kind === "battery" ? watchBatteries() : kind === "proximity" ? watchProximity() : undefined), [kind]);
  if (none) return true;
  if (kind === "battery") return noBattery;
  if (kind === "proximity") return noProximity;
  // A graph would start empty, the payload has to be searched for and the weather asked for; the delivery panel is only drawn.
  return kind === "spark" || kind === "payload" || kind === "delivery" || kind === "weather";
}

/** An empty group: a titled box with room for gadgets. */
export function GroupPicture({ title }: { title: string }) {
  const slot = "flex-1 rounded-lg border border-dashed border-fg/25 grid place-items-center text-dim";
  return (
    <div className="w-full h-full pointer-events-none select-none" inert aria-hidden>
      <Fitted w={240} h={132}>
        <div className="absolute inset-0 rounded-xl border border-line/70 bg-panel/90 p-2 flex flex-col">
          <div className="text-[10px] font-semibold uppercase tracking-[0.08em] text-primary mb-1.5 truncate">{title}</div>
          <div className="flex gap-1.5 flex-1">
            <div className={slot}>
              <Gauge size={22} />
            </div>
            <div className={slot}>
              <Compass size={22} />
            </div>
            <div className={slot}>
              <Plus size={18} />
            </div>
          </div>
        </div>
      </Fitted>
    </div>
  );
}

/** A plugin's gadget: which plugin it is from. Its own page only runs once it is added. */
export function PluginPicture({ from }: { from: string }) {
  return (
    <div className="w-full h-full grid place-items-center pointer-events-none select-none" inert aria-hidden>
      <span className="grid justify-items-center gap-1.5 text-[11px] text-dim max-w-full px-2">
        <Plug size={26} className="text-primary" />
        <span className="truncate max-w-full">{from}</span>
      </span>
    </div>
  );
}
