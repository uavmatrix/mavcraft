// Right-click on a mission item's marker, on every map (2D and 3D, Fly and
// Plan, the map's own window): edit it, change its height or kind, put a new
// waypoint before or after it, move it in the order, fly it, copy where it is,
// delete it. Changes go to the plan (Write sends them); only "Fly the mission
// from here" and "Fly to here" reach the vehicle, through the same commands
// and preview as the map menu.
import { useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ArrowDown, ArrowUp, ClipboardCopy, ListOrdered, MountainSnow, Navigation, Pencil, Plus, Shapes, Trash2 } from "lucide-react";
import { useFleet, vehicleColor, vehicleName } from "../lib/fleet";
import { allDrive } from "../lib/fleetPlan";
import { goView } from "../lib/calCancel";
import { copyText, fmtDms, fmtLatLon, mapCommand, mapTargets, useMapTools, type MapMenuAt } from "../lib/mapTools";
import { commandDef } from "../lib/missionCommands";
import { deleteItem, insertNear, moveItem, setItemAlt, setItemCommand, typeChoices } from "../lib/missionEdit";
import { holdsPlan, saysNoMission, usePlanOnVehicle } from "../lib/planOnVehicle";
import { POPOUT } from "../lib/popout";
import { useApp } from "../lib/store";
import { fmtNum, fromDisplay, toDisplay, unitOf } from "../lib/units";
import { Group, Item, Sep, SubItem } from "./menuRows";
import { blockAt, deliveryBlocks } from "../lib/delivery";
import { editDeliveryAt } from "../lib/deliveryState";
import { deliveryMarkerHtml } from "./deliveryMarker";

type Sub = "type" | "copy" | null;

export function WaypointMenu({ x, y, wp }: MapMenuAt & { wp: number }) {
  const { t } = useTranslation();
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ left: x, top: y });
  const [sub, setSub] = useState<Sub>(null);
  const set = useMapTools((s) => s.set);
  const it = useApp((s) => s.mission[wp]);
  const count = useApp((s) => s.mission.length);
  const firmware = useApp((s) => s.t?.firmware);
  const view = useApp((s) => s.view);
  const vehicles = useFleet((f) => f.vehicles);
  useFleet((f) => f.selection);
  const synced = usePlanOnVehicle((p) => p.synced);
  const mission = useApp((s) => s.mission);
  const [alt, setAlt] = useState(() => (it ? String(Math.round(toDisplay("alt", it.z) * 10) / 10) : ""));

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    setPos({ left: Math.min(x, window.innerWidth - r.width - 8), top: Math.max(8, Math.min(y, window.innerHeight - r.height - 8)) });
  }, [x, y, sub]);

  if (!it || wp <= 0) return null;
  // A package delivery: one item. Its card changes heights and the drop; no single-row height or type here.
  const blk = blockAt(deliveryBlocks(mission), wp);
  const close = () => set({ menu: null });
  const cmd = (fn: () => void) => () => {
    close();
    fn();
  };
  const toggle = (s: Sub) => setSub(sub === s ? null : s);
  const name = (c: number) => {
    const def = commandDef(c, firmware) ?? commandDef(c);
    return def ? t(`plan.cmdName.${def.name}`, { defaultValue: def.name }) : `CMD ${c}`;
  };
  const targets = mapTargets();
  const tv = vehicles.filter((v) => targets.includes(v.sysid));
  const noVehicle = tv.length === 0 ? t("mapMenu.noVehicle") : undefined;
  const point = { lat: it.x, lon: it.y };
  const sameOnVehicle = tv.length === 1 && holdsPlan(synced, tv[0].sysid, mission, saysNoMission(tv[0]));
  const a = Number(alt);
  const altOk = alt.trim() !== "" && Number.isFinite(a);
  const applyAlt = () => {
    if (!altOk) return;
    close();
    void setItemAlt(wp, Math.round(fromDisplay("alt", a) * 10) / 10);
  };
  const inPlan = view === "plan" && !POPOUT;

  return (
    <div className="fixed inset-0 z-2100" onMouseDown={close} onContextMenu={(e) => (e.preventDefault(), close())}>
      <div ref={ref} role="menu" data-wp-menu className="absolute panel bg-panel py-1 w-[256px] shadow-2xl max-h-[92vh] overflow-y-auto" style={pos} onMouseDown={(e) => e.stopPropagation()} onContextMenu={(e) => e.preventDefault()}>
        <div className="px-3 pt-1 pb-1.5 border-b border-line/70 mb-1 leading-tight">
          <div className="text-[11.5px] font-semibold flex items-center gap-1.5">
            {blk ? (
              <span className="scale-75 -m-1" dangerouslySetInnerHTML={{ __html: deliveryMarkerHtml(blk.start, false) }} />
            ) : (
              <span className="grid place-items-center min-w-[18px] h-[18px] px-1 rounded-full bg-[#e040fb] text-white text-[10.5px] num">{wp}</span>
            )}
            <span className="truncate">{blk ? t("delivery.table.name", { method: t(`delivery.method.${blk.delivery.method}`) }) : name(it.command)}</span>
            <span className="ms-auto text-dim num font-normal">
              {fmtNum("alt", it.z, 0)} {unitOf("alt")}
            </span>
          </div>
          <div className="text-[10.5px] text-dim num mt-0.5">{fmtLatLon(it.x, it.y).replace(/(\.\d{6})\d/g, "$1")}</div>
        </div>

        {/* The plan */}
        {!inPlan && !POPOUT && (
          <Item
            icon={<Pencil size={13} />}
            label={t("wpMenu.editInPlan")}
            onClick={cmd(() => {
              void goView("plan");
              useApp.getState().setSettings({ planOpen: true });
              useApp.getState().set({ selectedWp: wp });
            })}
          />
        )}
        {inPlan && (
          <Item
            icon={<Pencil size={13} />}
            label={t("wpMenu.edit")}
            hint={t("wpMenu.editHint")}
            onClick={cmd(() => {
              useApp.getState().setSettings({ planOpen: true });
              useApp.getState().set({ selectedWp: wp });
              if (blk) editDeliveryAt(wp);
            })}
          />
        )}
        {!blk && (
          <>
        <div className="flex items-center gap-2.5 px-3 py-[4px]">
          <span className="w-[14px] shrink-0 text-muted">
            <MountainSnow size={13} />
          </span>
          <span className="text-[12.5px] flex-1">{t("wpMenu.altitude")}</span>
          <input
            type="number"
            data-wp-alt
            className="input h-6 w-16 num text-end text-[12px]"
            value={alt}
            onChange={(e) => setAlt(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && applyAlt()}
          />
          <span className="text-[11px] text-dim w-4">{unitOf("alt")}</span>
          <button className="btn h-6 px-2 text-[11.5px]" disabled={!altOk} onClick={applyAlt}>
            {t("wpMenu.set")}
          </button>
        </div>
        <Item icon={<Shapes size={13} />} label={t("wpMenu.type")} hint={name(it.command)} chevron open={sub === "type"} onClick={() => toggle("type")} />
        {sub === "type" && (
          <Group>
            {typeChoices(firmware).map((c) => (
              <SubItem key={c} label={name(c)} disabled={c === it.command} onClick={cmd(() => void setItemCommand(wp, c))} />
            ))}
          </Group>
        )}
          </>
        )}
        <Item icon={<Plus size={13} />} label={t("wpMenu.insertBefore")} onClick={cmd(() => void insertNear(wp, "before"))} />
        <Item icon={<Plus size={13} />} label={t("wpMenu.insertAfter")} onClick={cmd(() => void insertNear(wp, "after"))} />
        <Item icon={<ArrowUp size={13} />} label={t("wpMenu.moveEarlier")} disabled={(blk ? blk.start : wp) <= 1} onClick={cmd(() => void moveItem(wp, -1))} />
        <Item icon={<ArrowDown size={13} />} label={t("wpMenu.moveLater")} disabled={(blk ? blk.start + blk.count : wp + 1) >= count} onClick={cmd(() => void moveItem(wp, 1))} />
        <Sep />

        {/* The vehicle */}
        <Item
          icon={<ListOrdered size={13} />}
          label={t("wpMenu.flyFromHere")}
          hint={noVehicle ?? (tv.length > 1 ? t("mapMenu.jumpOne") : sameOnVehicle ? t("wpMenu.flyFromHereHint") : t("wpMenu.writeFirst"))}
          disabled={tv.length !== 1 || !sameOnVehicle}
          onClick={cmd(() => mapCommand("missionCurrent", { seq: wp }))}
        />
        <Item icon={<Navigation size={13} />} label={t(allDrive(tv) ? "mapMenu.driveHere" : "mapMenu.flyHere")} hint={noVehicle ?? (allDrive(tv) ? undefined : t("mapMenu.flyHereHint"))} disabled={!tv.length} onClick={cmd(() => mapCommand("flyTo", { point, flyAlt: null }, true))} />
        {tv.length === 1 && (
          <div className="px-3 ps-[38px] -mt-0.5 mb-0.5 text-[10.5px] text-dim flex items-center gap-1.5">
            <span className="w-2 h-2 rounded-full shrink-0" style={{ background: vehicleColor(tv[0].sysid) }} />
            {vehicleName(tv[0].sysid)}
          </div>
        )}
        <Item icon={<ClipboardCopy size={13} />} label={t("mapMenu.copy")} chevron open={sub === "copy"} onClick={() => toggle("copy")} />
        {sub === "copy" && (
          <Group>
            <SubItem label={fmtLatLon(it.x, it.y)} onClick={cmd(() => void copyText(fmtLatLon(it.x, it.y)))} />
            <SubItem label={fmtDms(it.x, it.y)} onClick={cmd(() => void copyText(fmtDms(it.x, it.y)))} />
          </Group>
        )}
        <Sep />
        <button className="w-full text-start flex items-center gap-2.5 px-3 py-[5px] text-bad hover:bg-bad/10" data-wp-delete onClick={cmd(() => void deleteItem(wp))}>
          <Trash2 size={13} className="w-[14px] shrink-0" />
          <span className="flex-1 text-[12.5px]">{blk ? t("delivery.table.delete") : t("wpMenu.delete")}</span>
        </button>
      </div>
    </div>
  );
}
