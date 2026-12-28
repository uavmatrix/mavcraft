// Package delivery gadget: the active vehicle's gripper and winch, with the
// same controls as the flight controls' Delivery popover (DeliveryFly.tsx),
// where they can stay on screen. Without a gripper or winch it says which
// parameters turn one on. Lives in a gadget frame, so the layout manager
// places it and it can be locked, styled and moved to another window.
import { useEffect, useLayoutEffect, useRef, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Lock, LockOpen, Package, Palette, Trash2 } from "lucide-react";
import { goParams } from "../lib/calCancel";
import { pv } from "../lib/delivery";
import { deliveryView } from "../lib/deliveryFly";
import { useFleet, vehicleName } from "../lib/fleet";
import { SURFACE } from "../lib/gadgetBoard";
import { useApp, type GadgetCfg } from "../lib/store";
import { DeliveryControls } from "./DeliveryFly";
import { Item, MenuBox, MoveItems, Sep, type MoveTo } from "./GadgetMenu";

export type DeliveryMenuAt = { x: number; y: number };

export interface DeliveryFrame {
  appearance: () => void;
  moves?: MoveTo[];
  toggleLock: () => void;
  remove: () => void;
  /** The height the panel needs for what it shows. */
  fit: (h: number) => void;
}

/** The heading line, with the vehicle's name while several are connected. */
export function DeliveryHead({ vehicle }: { vehicle?: string }) {
  const { t } = useTranslation();
  return (
    <div className="flex items-center gap-1.5 min-h-7 px-2.5">
      <Package size={12} className="text-primary shrink-0" />
      <span className="text-[10px] font-semibold uppercase tracking-[0.08em] text-dim truncate" data-gl="title">
        {t("delivery.gadget.title")}
      </span>
      {vehicle && (
        <span className="ms-auto text-[11px] font-semibold truncate" data-gl="detail">
          {vehicle}
        </span>
      )}
    </div>
  );
}

export function DeliveryGadget({ g, frame, menu, setMenu, returnFocus }: { g: GadgetCfg; frame: DeliveryFrame; menu: DeliveryMenuAt | null; setMenu: (m: DeliveryMenuAt | null) => void; returnFocus: () => void }) {
  const active = useFleet((f) => f.vehicles.find((v) => v.active)?.sysid ?? null);
  const name = useFleet((f) => (active !== null && f.vehicles.length > 1 ? vehicleName(active) : undefined));
  const firmware = useApp((s) => s.profile?.kind.firmware);
  const cls = useApp((s) => s.profile?.kind.class);
  const params = useApp((s) => s.params);
  const loaded = useApp((s) => active !== null && s.paramsOf === active);
  const view = deliveryView({ sysid: active, firmware, cls, params, loaded });

  // The frame takes the height of what is shown.
  const content = useRef<HTMLDivElement>(null);
  const fit = useRef(frame.fit);
  useEffect(() => {
    fit.current = frame.fit;
  });
  useLayoutEffect(() => {
    const el = content.current;
    if (!el) return;
    const ro = new ResizeObserver(() => fit.current(Math.ceil(el.offsetHeight) + 2));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  return (
    <div ref={content} className="flex flex-col text-[12px]" data-delivery-gadget={view} onContextMenu={(e) => (e.preventDefault(), e.stopPropagation(), setMenu({ x: e.clientX, y: e.clientY }))}>
      <DeliveryHead vehicle={name} />
      <div className="px-2.5 pb-2.5 pt-0.5">{view === "ready" ? <DeliveryControls key={active} sysid={active ?? undefined} /> : <Why view={view} copter={cls === "copter"} />}</div>
      {menu && <DeliveryMenu g={g} at={menu} frame={frame} onClose={() => setMenu(null)} returnFocus={returnFocus} />}
    </div>
  );
}

/** Why there are no controls, and what turns them on. */
function Why({ view, copter }: { view: "noVehicle" | "waiting" | "unsupported" | "nothing"; copter: boolean }) {
  const { t } = useTranslation();
  // On already: its type is what is missing.
  const grip = useApp((s) => (pv(s.params, "GRIP_ENABLE") === 1 ? "GRIP_TYPE" : "GRIP_ENABLE"));
  if (view !== "nothing") {
    const text = view === "noVehicle" ? t("payload.noVehicle") : view === "waiting" ? t("delivery.ready.noParams") : t("delivery.copterOnly");
    return (
      <p className="min-h-[72px] grid place-items-center px-3 text-center leading-snug text-dim" data-gl="detail">
        {text}
      </p>
    );
  }
  return (
    <div className="flex flex-col gap-2 leading-snug">
      <Off param={grip}>{t("delivery.ready.gripperOff")}</Off>
      {/* The winch library is ArduCopter's. */}
      {copter && <Off param="WINCH_TYPE">{t("delivery.ready.winchOff")}</Off>}
    </div>
  );
}

function Off({ param, children }: { param: string; children: ReactNode }) {
  return (
    <div>
      <p className="text-muted" data-gl="detail">
        {children}
      </p>
      {/* The Parameters page is in the main window. */}
      {!SURFACE && (
        <button className="btn num mt-1 h-6 px-1.5 text-[11px]" onClick={() => void goParams(param)}>
          {param}
        </button>
      )}
    </div>
  );
}

function DeliveryMenu({ g, at, frame, onClose, returnFocus }: { g: GadgetCfg; at: DeliveryMenuAt; frame: DeliveryFrame; onClose: () => void; returnFocus: () => void }) {
  const { t } = useTranslation();
  const run = (f: () => void) => () => {
    onClose();
    f();
  };
  return (
    <MenuBox at={at} label={t("delivery.gadget.title")} onClose={onClose} returnFocus={returnFocus}>
      <Item icon={Palette} onClick={run(frame.appearance)}>
        {t("gadgetLook.open")}
      </Item>
      <MoveItems moves={frame.moves} run={run} />
      <Item icon={g.locked ? LockOpen : Lock} onClick={run(frame.toggleLock)}>
        {g.locked ? t("gadget.unlock") : t("gadget.lock")}
      </Item>
      <Sep />
      <Item icon={Trash2} danger onClick={run(frame.remove)}>
        {t("payload.remove")}
        <span className="kbd ms-auto">Del</span>
      </Item>
    </MenuBox>
  );
}
