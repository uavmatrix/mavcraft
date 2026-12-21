// Hover tooltip for a vehicle on the map, like Mission Planner's aircraft
// tooltip: name, mode, armed, altitude, speed, battery and GPS. The text is only
// rebuilt while the tooltip is open, at a few Hz.
import L from "leaflet";
import i18n from "../i18n";
import { vehicleName } from "../lib/fleet";
import { fmtUnit } from "../lib/units";
import { isolate } from "../lib/bidi";

export interface TipSource {
  sysid: number;
  mode: string;
  armed: boolean;
  alt_rel: number;
  groundspeed: number;
  battery_voltage: number;
  battery_remaining: number;
  gps_fix: number;
  gps_sats: number;
}

function esc(s: string) {
  return s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
}

export function vehicleTipHtml(v: TipSource): string {
  const t = i18n.t.bind(i18n);
  const bat = `${v.battery_voltage.toFixed(1)} V${v.battery_remaining >= 0 ? ` · ${isolate(`${v.battery_remaining}%`)}` : ""}`;
  const fix = t(`map.tip.fix.${Math.min(Math.max(v.gps_fix, 0), 6)}`);
  const rows: [string, string][] = [
    [t("map.tip.alt"), fmtUnit("alt", v.alt_rel, 0)],
    [t("map.tip.speed"), fmtUnit("speed", v.groundspeed, 1)],
    [t("map.tip.battery"), bat],
    [t("map.tip.gps"), `${fix} · ${t("map.tip.sats", { n: v.gps_sats })}`],
  ];
  return (
    `<b>${esc(vehicleName(v.sysid))}</b> · ${esc(v.mode || "—")} · ${t(v.armed ? "map.tip.armed" : "map.tip.disarmed")}<br>` +
    rows.map(([k, x]) => `${esc(k)} <span class="num">${esc(x)}</span>`).join("<br>")
  );
}

const lastAt = new WeakMap<L.Marker, number>();
const latest = new WeakMap<L.Marker, TipSource>();

/** Bind or unbind the tooltip to match the setting, and refresh it while open (every 250 ms). */
export function syncTip(m: L.Marker, on: boolean, v: TipSource | null | undefined) {
  const bound = !!m.getTooltip();
  if (!on || !v) {
    if (bound) m.unbindTooltip();
    return;
  }
  latest.set(m, v);
  if (!bound) {
    m.bindTooltip(() => vehicleTipHtml(latest.get(m)!), { direction: "top", offset: [0, -20], className: "mvx-vtip", opacity: 0.95 });
    return;
  }
  if (!m.isTooltipOpen()) return;
  const now = performance.now();
  if (now - (lastAt.get(m) ?? 0) < 250) return;
  lastAt.set(m, now);
  m.getTooltip()?.update();
}
