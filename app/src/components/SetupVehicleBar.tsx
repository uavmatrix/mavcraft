// The common selector at the top of Setup, Parameters and Tools: every page
// below acts on the drone it names. Shown with two or more drones connected
// (one drone needs no picking). While a calibration or motor test holds the
// drone, the selector is locked and says why. See lib/setupVehicle.ts.
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ChevronDown, Lock, X } from "lucide-react";
import type { FleetVehicle } from "../lib/core";
import { activeVehicleColor, makeActive, useFleet, vehicleColor, vehicleName } from "../lib/fleet";
import { useHold } from "../lib/setupVehicle";
import { autopilotLabel } from "../lib/acfly";
import { linkLabel } from "../lib/linkLabel";
import { frameIcon, vehicleIconSvg } from "./vehicleIcon";

/** A drone's frame icon in its colour. */
export function VehicleGlyph({ v, color, size }: { v: FleetVehicle; color: string; size: number }) {
  const html = vehicleIconSvg(frameIcon(v.class, v.mav_type, v.vtol), color, size);
  return <span className="shrink-0 inline-grid place-items-center" style={{ width: size, height: size }} dangerouslySetInnerHTML={{ __html: html }} aria-hidden />;
}

/** "ArduPilot · Copter · Hexa": what kind of drone it is. */
export function useVehicleKind(v: FleetVehicle) {
  const { t } = useTranslation();
  const frame = frameIcon(v.class, v.mav_type, v.vtol);
  return [autopilotLabel(v.firmware, v.flavor), t(`vehicleClass.${v.class}`), t(`setupVehicle.frame.${frame}`, { defaultValue: "" })].filter((x) => x && x !== "—").join(" · ");
}

/** Name, id, kind and link of one drone: in the bar, its menu and the confirm dialog. */
export function VehicleIdentity({ v, color, size = 26, big = false }: { v: FleetVehicle; color: string; size?: number; big?: boolean }) {
  const { t } = useTranslation();
  const kind = useVehicleKind(v);
  return (
    <span className="flex items-center gap-2.5 min-w-0">
      <VehicleGlyph v={v} color={color} size={size} />
      <span className="min-w-0 text-start">
        <span className="flex items-baseline gap-1.5">
          <b className={big ? "text-[15px]" : "text-[12.5px]"} data-vehicle-name>
            {vehicleName(v.sysid)}
          </b>
          <span className="num text-[11px] text-muted">{t("setupVehicle.id", { id: v.sysid })}</span>
        </span>
        <span className="block text-[11px] text-dim truncate">
          {kind}
          {v.link ? ` · ${linkLabel(v.link)}` : ""}
        </span>
      </span>
    </span>
  );
}

const CHIP = "inline-flex items-center gap-1 h-[22px] px-2 rounded-md border text-[11px] whitespace-nowrap shrink-0";

export function ArmedChip({ armed }: { armed: boolean }) {
  const { t } = useTranslation();
  return <span className={`${CHIP} ${armed ? "text-bad border-bad/40" : "text-ok border-ok/40"}`}>{armed ? t("setupVehicle.armed") : t("setupVehicle.disarmed")}</span>;
}

export function SetupVehicleBar() {
  const { t } = useTranslation();
  const vehicles = useFleet((f) => f.vehicles);
  const switching = useFleet((f) => f.switching);
  const held = useHold((h) => h.held);
  const lost = useHold((h) => h.lost);
  const [open, setOpen] = useState(false);
  const menu = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => {
      if (!menu.current?.contains(e.target as Node)) setOpen(false);
    };
    const esc = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    window.addEventListener("mousedown", close);
    window.addEventListener("keydown", esc);
    return () => {
      window.removeEventListener("mousedown", close);
      window.removeEventListener("keydown", esc);
    };
  }, [open]);

  const lostBanner = lost && (
    <div className="shrink-0 flex items-center gap-2 px-3 py-1.5 border-b border-line bg-bad/10 text-[12px]" role="alert" data-vehicle-lost>
      <span className="flex-1">{t("setupVehicle.lost", { name: lost.name, what: t(`setupVehicle.what.${lost.kind}`) })}</span>
      <button className="btn btn-ghost h-6 px-1.5" onClick={() => useHold.getState().set({ lost: null })} aria-label={t("common.close")}>
        <X size={13} />
      </button>
    </div>
  );
  // One drone: nothing to pick.
  if (vehicles.length < 2) return lostBanner || null;
  const cur = vehicles.find((v) => v.active);
  const color = cur ? activeVehicleColor(cur.sysid) : "var(--dim)";
  const locked = !!held;

  return (
    <>
      {lostBanner}
      <div
        className="shrink-0 h-[46px] flex items-center gap-3 px-3 border-b border-line relative"
        style={{ borderInlineStart: `3px solid ${color}`, background: cur ? `linear-gradient(90deg, color-mix(in oklab, ${color} 10%, transparent), transparent 60%)` : undefined }}
        data-setup-vehicle={cur?.sysid ?? ""}
      >
        {cur ? (
          <>
            <span className="text-[10.5px] text-dim uppercase tracking-wider hidden md:inline">{t("setupVehicle.settingUp")}</span>
            <VehicleIdentity v={cur} color={color} big />
            <ArmedChip armed={cur.armed} />
          </>
        ) : (
          <span className="text-[12px] text-muted">{t("setupVehicle.none")}</span>
        )}
        <span className="flex-1" />
        {locked ? (
          <span className={`${CHIP} text-warn border-warn/40`} title={t("setupVehicle.lockedHelp")} data-vehicle-locked>
            <Lock size={11} aria-hidden />
            {t("setupVehicle.locked", { name: vehicleName(held.sysid), what: t(`setupVehicle.what.${held.kinds[0]}`) })}
          </span>
        ) : (
          <div ref={menu} className="relative">
            <button className="btn h-7" onClick={() => setOpen((o) => !o)} aria-haspopup="menu" aria-expanded={open} data-vehicle-picker>
              {switching !== null ? t("setupVehicle.switching") : t("setupVehicle.change")}
              <ChevronDown size={13} aria-hidden />
            </button>
            {open && (
              <div role="menu" className="absolute end-0 top-[calc(100%+4px)] z-50 w-[340px] max-h-[60vh] overflow-y-auto panel bg-panel shadow-2xl p-1">
                {vehicles.map((v) => (
                  <button
                    key={v.sysid}
                    role="menuitemradio"
                    aria-checked={v.active}
                    className={`w-full flex items-center gap-2 px-2 py-1.5 rounded text-start ${v.active ? "bg-primary-soft" : "hover:bg-raised"}`}
                    onClick={() => {
                      setOpen(false);
                      if (!v.active) void makeActive(v.sysid);
                    }}
                  >
                    {/* The colours the map draws them in. */}
                    <VehicleIdentity v={v} color={v.active ? activeVehicleColor(v.sysid) : vehicleColor(v.sysid)} size={22} />
                    <span className="flex-1" />
                    <span className={`text-[11px] ${v.armed ? "text-bad" : "text-dim"}`}>{v.armed ? t("setupVehicle.armed") : t("setupVehicle.disarmed")}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </>
  );
}
