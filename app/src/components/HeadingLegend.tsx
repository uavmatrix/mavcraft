// The direction lines' legend on the map, and their settings in the Map drawer.
// Clicking a legend entry turns that line on or off. The legend is off by
// default; the × or right-click > Hide legend hides it again (lines stay).
import { useEffect, useRef, useState } from "react";
import { X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { ResetSection } from "./ResetSection";
import { ORDER as PLACE, VERTICAL, anchorCss, useFloating } from "../lib/placement";
import { useApp, useVehicle, type Settings } from "../lib/store";
import { Row } from "./ParamControls";
import { Fold } from "./Fold";
import { LINES } from "./headingLines";
import { ICON_SIZES } from "../lib/iconSize";

// Heading first, the way people read them; LINES is in drawing order.
const ORDER = [...LINES].reverse();

function Swatch({ color, k }: { color: string; k: string }) {
  return (
    <i
      className="inline-block w-3 h-[3px] rounded-xs shrink-0"
      style={{ background: color, boxShadow: k === "cog" ? "0 0 0 1px rgba(255,255,255,.55)" : "0 0 0 1px rgba(0,0,0,.4)" }}
    />
  );
}

export function HeadingLegend() {
  const { t } = useTranslation();
  const s = useApp((x) => x.settings);
  const setSettings = useApp((x) => x.setSettings);
  const placed = useVehicle((v) => v.has_position, false);
  const any = LINES.some((l) => s[l.setting]);
  const box = useRef<HTMLDivElement>(null);
  const shown = s.hlLegendShow && placed && any;
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && close();
    window.addEventListener("pointerdown", close);
    window.addEventListener("keydown", onKey);
    window.addEventListener("blur", close);
    return () => {
      window.removeEventListener("pointerdown", close);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("blur", close);
    };
  }, [menu]);
  const hide = () => {
    setMenu(null);
    setSettings({ hlLegendShow: false });
  };
  // Bottom left; the layout manager stacks it above the telemetry strip when they meet.
  // Inside the small map in the HUD panel it just sits in its corner.
  const anchor = { left: 10, bottom: 28 };
  const spot = useFloating("headingLegend", box, { anchor, order: PLACE.headingLegend, bias: VERTICAL, off: !shown });
  if (!shown) return null;
  return (
    <div
      ref={box}
      data-testid="heading-legend"
      style={spot ? { left: spot.x, top: spot.y } : anchorCss(anchor)}
      className="group absolute z-500 panel flex items-center gap-0.5 px-1 h-6 text-[10.5px] select-none"
      onContextMenu={(e) => {
        e.preventDefault();
        e.stopPropagation();
        const r = box.current?.getBoundingClientRect();
        setMenu({ x: e.clientX - (r?.left ?? 0), y: e.clientY - (r?.top ?? 0) });
      }}
    >
      {ORDER.map((l) => (
        <button
          key={l.k}
          className={`flex items-center gap-1 px-1.5 h-5 rounded-sm hover:bg-raised ${s[l.setting] ? "text-fg" : "text-dim opacity-50"}`}
          title={t(`map.lines.${l.k}Help`)}
          onClick={() => setSettings({ [l.setting]: !s[l.setting] } as Partial<Settings>)}
        >
          <Swatch color={l.color} k={l.k} />
          {t(`map.lines.${l.k}`)}
        </button>
      ))}
      <button
        type="button"
        data-testid="heading-legend-hide"
        className="grid place-items-center w-4 h-5 rounded-sm text-dim opacity-40 group-hover:opacity-100 hover:bg-raised hover:text-fg"
        title={t("map.lines.hideLegendHint")}
        aria-label={t("map.lines.hideLegend")}
        onClick={hide}
      >
        <X size={11} strokeWidth={2} aria-hidden />
      </button>
      {menu && (
        <div
          className="absolute panel py-1 text-xs whitespace-nowrap shadow-lg"
          style={{ left: menu.x, top: menu.y, transform: "translateY(-100%)" }}
          onPointerDown={(e) => e.stopPropagation()}
        >
          <button type="button" className="flex items-center gap-2 w-full px-3 h-7 hover:bg-raised text-fg" onClick={hide}>
            <X size={12} aria-hidden />
            {t("map.lines.hideLegend")}
          </button>
        </div>
      )}
    </div>
  );
}

export function OnOff({ on, set }: { on: boolean; set: (v: boolean) => void }) {
  const { t } = useTranslation();
  return (
    <div className="seg">
      <button data-on={on} onClick={() => set(true)}>
        {t("common.on")}
      </button>
      <button data-on={!on} onClick={() => set(false)}>
        {t("common.off")}
      </button>
    </div>
  );
}

/** "Direction lines" section of the Map drawer. */
export function HeadingLinesSection() {
  const { t } = useTranslation();
  const s = useApp((x) => x.settings);
  const setSettings = useApp((x) => x.setSettings);
  return (
    <Fold id="lines" title={t("map.lines.title")} summary={t("map.summary.linesOn", { count: ORDER.filter((l) => s[l.setting]).length, total: ORDER.length })}>
      <Row label={t("map.lines.legend")} help={t("map.lines.legendHelp")}>
        <OnOff on={s.hlLegendShow} set={(v) => setSettings({ hlLegendShow: v })} />
      </Row>
      {ORDER.map((l) => (
        <Row
          key={l.k}
          label={
            <span className="flex items-center gap-2">
              <Swatch color={l.color} k={l.k} />
              {t(`map.lines.${l.k}`)}
            </span>
          }
          help={t(`map.lines.${l.k}Help`)}
        >
          <OnOff on={s[l.setting]} set={(v) => setSettings({ [l.setting]: v } as Partial<Settings>)} />
        </Row>
      ))}
      <Row label={t("map.lines.length")}>
        <input
          type="range"
          min={40}
          max={1000}
          step={10}
          value={s.hlLength}
          onChange={(e) => setSettings({ hlLength: Number(e.target.value) })}
          className="w-24 accent-(--primary)"
        />
        <span className="text-xs text-dim num w-12 text-end">{s.hlLength} px</span>
      </Row>
      <Row label={t("map.lines.fleet")} help={t("map.lines.fleetHelp")}>
        <div className="seg">
          {(["off", "selected", "all"] as const).map((m) => (
            <button key={m} data-on={s.hlFleet === m} onClick={() => setSettings({ hlFleet: m })}>
              {t(`map.lines.fleetModes.${m}`)}
            </button>
          ))}
        </div>
      </Row>
      <Row label={t("proximity.onMap")} help={t("proximity.onMapHelp")}>
        <OnOff on={s.proximityMap} set={(v) => setSettings({ proximityMap: v })} />
      </Row>
      <Row label={t("map.lines.wind")} help={t("map.lines.windHelp")}>
        <OnOff on={s.mapWind} set={(v) => setSettings({ mapWind: v })} />
      </Row>
      <Row label={t("map.lines.tooltip")} help={t("map.lines.tooltipHelp")}>
        <OnOff on={s.hlTooltip} set={(v) => setSettings({ hlTooltip: v })} />
      </Row>
      <Row label={t("map.lines.iconStyle")} help={t("map.lines.iconStyleHelp")}>
        <div className="seg">
          {(["outline", "solid"] as const).map((m) => (
            <button key={m} data-on={s.vehicleIconStyle === m} onClick={() => setSettings({ vehicleIconStyle: m })}>
              {t(`map.lines.iconStyles.${m}`)}
            </button>
          ))}
        </div>
      </Row>
      <Row label={t("map.lines.iconSize")} help={t("map.lines.iconSizeHelp")}>
        <div className="seg">
          {ICON_SIZES.map((m) => (
            <button key={m} data-on={s.vehicleIconSize === m} onClick={() => setSettings({ vehicleIconSize: m })}>
              {t(`map.lines.iconSizes.${m}`)}
            </button>
          ))}
        </div>
      </Row>
      <ResetSection app={["hlLegendShow", ...ORDER.map((l) => l.setting), "hlLength", "hlFleet", "proximityMap", "mapWind", "hlTooltip", "vehicleIconStyle", "vehicleIconSize"]} />
    </Fold>
  );
}
