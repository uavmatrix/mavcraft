// The Fly map's right-click menu: fly to, point the camera, take a picture,
// the gimbal, home and EKF origin, takeoff, jump to a mission item, points of
// interest, measuring, copying coordinates, camera footprints and the fence
// ring. Commands go to the selected vehicles (or the active one); anything that
// moves an armed vehicle opens the per-vehicle preview with its slide.
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  Camera,
  ChevronRight,
  ClipboardCopy,
  Crosshair,
  Eye,
  Flag,
  Home,
  ListOrdered,
  MapPin,
  Navigation,
  PlaneTakeoff,
  Ruler,
  ScanLine,
  ShieldAlert,
  Video,
  X,
} from "lucide-react";
import { useFleet, vehicleColor, vehicleName } from "../lib/fleet";
import { commandDef } from "../lib/missionCommands";
import { isNavWithPosition } from "../lib/mission";
import {
  addPoi,
  copyText,
  deletePoi,
  distBearing,
  fenceRadius,
  fmtDms,
  fmtLatLon,
  loadPois,
  mapCommand,
  mapTargets,
  nearestPoi,
  parseLatLon,
  savePois,
  useMapTools,
  type CoordsFor,
} from "../lib/mapTools";
import { fmtDist } from "../lib/fleetPlan";
import { live, useApp } from "../lib/store";

const JUMP_TAG = 600;

type Sub = "poi" | "home" | "gimbal" | "jump" | "copy" | "camera" | null;

export function MapOverlays() {
  const menu = useMapTools((s) => s.menu);
  const coords = useMapTools((s) => s.coords);
  const poiAt = useMapTools((s) => s.poiAt);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      const s = useMapTools.getState();
      if (s.menu) s.set({ menu: null });
      else if (s.coords) s.set({ coords: null });
      else if (s.poiAt) s.set({ poiAt: null });
      else if (s.measureFrom) s.set({ measureFrom: null });
      else if (s.roiPick) s.set({ roiPick: false });
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  return (
    <>
      {menu && <MapMenu key={`${menu.x}-${menu.y}`} {...menu} />}
      {coords && <CoordsDialog key={coords.kind} kind={coords.kind} lat={coords.lat} lon={coords.lon} />}
      {poiAt && <PoiDialog lat={poiAt.lat} lon={poiAt.lon} />}
    </>
  );
}

// Menu rows live at module level: declared inside MapMenu they were a new
// component type on every render, so telemetry updates remounted the buttons
// and swallowed clicks.
function Item({ icon, label, hint, onClick, disabled, chevron, open, on }: { icon: React.ReactNode; label: string; hint?: string; onClick?: () => void; disabled?: boolean; chevron?: boolean; open?: boolean; on?: boolean }) {
  const { t } = useTranslation();
  return (
    <button className={`w-full text-left flex items-start gap-2.5 px-3 py-[4px] ${disabled ? "opacity-45 cursor-default" : "hover:bg-raised"}`} disabled={disabled} onClick={onClick}>
      <span className={`mt-[2px] w-[14px] shrink-0 ${on ? "text-primary" : "text-muted"}`}>{icon}</span>
      <span className="flex-1 min-w-0">
        <span className="block text-[12.5px]">{label}</span>
        {hint && <span className="block text-[10.5px] text-dim leading-tight truncate">{hint}</span>}
      </span>
      {on !== undefined && <span className={`mt-[3px] text-[10px] font-semibold ${on ? "text-primary" : "text-dim"}`}>{on ? t("common.on") : t("common.off")}</span>}
      {chevron && <ChevronRight size={13} className={`mt-[3px] text-dim transition-transform ${open ? "rotate-90" : ""}`} />}
    </button>
  );
}

function SubItem({ label, hint, onClick, disabled, danger }: { label: string; hint?: string; onClick: () => void; disabled?: boolean; danger?: boolean }) {
  return (
    <button className={`w-full text-left px-1.5 py-[3px] rounded-sm text-[12px] ${disabled ? "opacity-45 cursor-default" : "hover:bg-raised"} ${danger ? "text-bad" : ""}`} disabled={disabled} onClick={onClick}>
      <span className="block">{label}</span>
      {hint && <span className="block text-[10.5px] text-dim leading-tight truncate">{hint}</span>}
    </button>
  );
}

function Sep() {
  return <div className="my-1 border-t border-line/70" />;
}

function Group({ children }: { children: React.ReactNode }) {
  return <div className="pl-8 pr-2 pb-1 max-h-[220px] overflow-y-auto">{children}</div>;
}

function MapMenu({ x, y, lat, lon }: { x: number; y: number; lat: number; lon: number }) {
  const { t } = useTranslation();
  const [sub, setSub] = useState<Sub>(null);
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ left: x, top: y });
  const set = useMapTools((s) => s.set);
  const footprintOn = useMapTools((s) => s.footprint);
  const fenceOn = useMapTools((s) => s.fence);
  const pois = useMapTools((s) => s.pois);
  const hfov = useMapTools((s) => s.hfov);
  const vfov = useMapTools((s) => s.vfov);
  const vehicles = useFleet((f) => f.vehicles);
  useFleet((f) => f.selection);
  const mission = useApp((s) => s.mission);
  const params = useApp((s) => s.params);
  const defaultAlt = useApp((s) => s.settings.defaultWpAlt);
  const openDrawer = useApp((s) => s.openDrawer);
  const targets = mapTargets();
  const tv = vehicles.filter((v) => targets.includes(v.sysid));
  const none = tv.length === 0;
  const fence = fenceRadius(params);
  const near = nearestPoi(lat, lon, 200);
  const flying = tv.some((v) => v.airborne);
  const tel = live.t;
  const from = tel?.has_position ? distBearing([tel.lat, tel.lon], [lat, lon]) : null;

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    setPos({ left: Math.min(x, window.innerWidth - r.width - 8), top: Math.max(8, Math.min(y, window.innerHeight - r.height - 8)) });
  }, [x, y, sub]);

  const close = () => set({ menu: null });
  const point = { lat, lon };
  const cmd = (fn: () => void) => () => {
    close();
    fn();
  };
  const toggle = (s: Sub) => setSub(sub === s ? null : s);
  const noVehicle = none ? t("mapMenu.noVehicle") : undefined;

  // Mission items to jump to: everything after home, and JUMP_TAG items by tag.
  const jumpItems = mission.map((it, i) => ({ it, i })).filter(({ it, i }) => i > 0 && (isNavWithPosition(it) || it.command === JUMP_TAG));
  const itemName = (cmd: number) => {
    const def = commandDef(cmd);
    return def ? t(`plan.cmdName.${def.name}`, { defaultValue: def.name }) : `CMD ${cmd}`;
  };
  const who = none ? t("mapMenu.noVehicle") : tv.length === 1 ? vehicleName(tv[0].sysid) : t("mapMenu.toSelected", { n: tv.length });

  return (
    <div className="fixed inset-0 z-2100" onMouseDown={close} onContextMenu={(e) => (e.preventDefault(), close())}>
      <div ref={ref} role="menu" className="absolute panel bg-panel py-1 w-[268px] shadow-2xl max-h-[92vh] overflow-y-auto" style={pos} onMouseDown={(e) => e.stopPropagation()} onContextMenu={(e) => e.preventDefault()}>
        <div className="px-3 pt-1 pb-1.5 border-b border-line/70 mb-1 leading-tight">
          <div className="text-[11.5px] num font-semibold">{fmtLatLon(lat, lon).replace(/(\.\d{6})\d/g, "$1")}</div>
          <div className="text-[10.5px] text-dim num truncate flex items-center gap-1.5">
            {tv.length === 1 && <span className="w-2 h-2 rounded-full shrink-0" style={{ background: vehicleColor(tv[0].sysid) }} />}
            <span className="truncate">
              {who}
              {from && ` · ${fmtDist(from.dist)} ${Math.round(from.brg)}°`}
            </span>
          </div>
        </div>

        {/* Move the vehicle */}
        <Item icon={<Navigation size={13} />} label={t("mapMenu.flyHere")} hint={noVehicle ?? (flying ? t("mapMenu.flyHereHint") : t("mapMenu.needsFlying"))} disabled={none} onClick={cmd(() => mapCommand("flyTo", { point, flyAlt: null }, true))} />
        <Item icon={<Navigation size={13} />} label={t("mapMenu.flyHereAlt")} hint={noVehicle} disabled={none} onClick={cmd(() => mapCommand("flyTo", { point, flyAlt: Math.round(tv[0]?.alt_rel || defaultAlt) || defaultAlt }, true))} />
        <Item icon={<Crosshair size={13} />} label={t("mapMenu.flyCoords")} hint={noVehicle} disabled={none} onClick={cmd(() => set({ coords: { kind: "flyTo", lat, lon } }))} />
        <Item icon={<PlaneTakeoff size={13} />} label={t("mapMenu.takeoff")} hint={noVehicle ?? t("mapMenu.takeoffHint")} disabled={none} onClick={cmd(() => mapCommand("takeoff", {}, true))} />
        <Sep />

        {/* Camera and gimbal */}
        <Item icon={<Eye size={13} />} label={t("mapMenu.pointHere")} hint={noVehicle ?? t("mapMenu.pointHereHint")} disabled={none} onClick={cmd(() => mapCommand("roi", { point }))} />
        <Item icon={<Crosshair size={13} />} label={t("mapMenu.pointCoords")} hint={noVehicle} disabled={none} onClick={cmd(() => set({ coords: { kind: "roi", lat, lon } }))} />
        <Item icon={<Camera size={13} />} label={t("mapMenu.trigger")} hint={noVehicle} disabled={none} onClick={cmd(() => mapCommand("triggerCamera", {}))} />
        <Item icon={<Video size={13} />} label={t("mapMenu.gimbal")} chevron open={sub === "gimbal"} onClick={() => toggle("gimbal")} />
        {sub === "gimbal" && (
          <Group>
            <SubItem label={t("mapMenu.gimbalDown")} disabled={none} onClick={cmd(() => mapCommand("gimbal", { pitch: -90, yaw: 0 }))} />
            <SubItem label={t("mapMenu.gimbalForward")} disabled={none} onClick={cmd(() => mapCommand("gimbal", { pitch: 0, yaw: 0 }))} />
            <SubItem label={t("mapMenu.roiNone")} hint={t("mapMenu.roiNoneHint")} disabled={none} onClick={cmd(() => mapCommand("roiNone", {}))} />
            <SubItem
              label={t("mapMenu.showVideo")}
              onClick={cmd(() => {
                if (useApp.getState().drawer !== "video") openDrawer("video");
              })}
            />
          </Group>
        )}
        <Item icon={<ScanLine size={13} />} label={t("mapMenu.footprint")} hint={t("mapMenu.footprintHint")} on={footprintOn} chevron open={sub === "camera"} onClick={() => toggle("camera")} />
        {sub === "camera" && (
          <Group>
            <SubItem label={footprintOn ? t("mapMenu.footprintOff") : t("mapMenu.footprintOn")} onClick={() => set({ footprint: !footprintOn })} />
            <div className="flex items-center gap-1.5 px-1.5 py-1 text-[11.5px] text-muted">
              {t("mapMenu.fov")}
              <input type="number" className="input h-6 w-14 num text-right text-[12px]" value={hfov} min={1} max={179} onChange={(e) => Number(e.target.value) > 0 && set({ hfov: Number(e.target.value) })} />
              ×
              <input type="number" className="input h-6 w-14 num text-right text-[12px]" value={vfov} min={1} max={179} onChange={(e) => Number(e.target.value) > 0 && set({ vfov: Number(e.target.value) })} />°
            </div>
            <SubItem label={t("mapMenu.footprintClear")} disabled={useMapTools.getState().footprints.length === 0} onClick={() => set({ footprints: [] })} />
          </Group>
        )}
        <Sep />

        {/* Home and mission */}
        <Item icon={<Home size={13} />} label={t("mapMenu.setHome")} chevron open={sub === "home"} disabled={none} hint={noVehicle} onClick={() => toggle("home")} />
        {sub === "home" && (
          <Group>
            <SubItem label={t("mapMenu.setHomeHere")} hint={t("mapMenu.setHomeHint")} onClick={cmd(() => mapCommand("setHome", { point }))} />
            <SubItem label={t("mapMenu.setOrigin")} hint={t("mapMenu.setOriginHint")} onClick={cmd(() => mapCommand("setOrigin", { point }))} />
          </Group>
        )}
        <Item icon={<ListOrdered size={13} />} label={t("mapMenu.jump")} hint={noVehicle ?? (tv.length > 1 ? t("mapMenu.jumpOne") : jumpItems.length ? t("mapMenu.jumpHint") : t("mapMenu.noMission"))} chevron open={sub === "jump"} disabled={none || !jumpItems.length || tv.length > 1} onClick={() => toggle("jump")} />
        {sub === "jump" && (
          <Group>
            {jumpItems.map(({ it, i }) =>
              it.command === JUMP_TAG ? (
                <SubItem key={i} label={t("mapMenu.jumpTag", { tag: it.param1, n: i })} onClick={cmd(() => mapCommand("jumpTag", { tag: it.param1 }))} />
              ) : (
                <SubItem key={i} label={`${i} · ${itemName(it.command)} · ${Math.round(it.z)} m`} onClick={cmd(() => mapCommand("missionCurrent", { seq: i }))} />
              ),
            )}
          </Group>
        )}
        <Sep />

        {/* Map tools */}
        <Item icon={<MapPin size={13} />} label={t("mapMenu.poi.title")} hint={pois.length ? t("mapMenu.poi.count", { count: pois.length }) : undefined} chevron open={sub === "poi"} onClick={() => toggle("poi")} />
        {sub === "poi" && (
          <Group>
            <SubItem label={t("mapMenu.poi.add")} onClick={cmd(() => set({ poiAt: { lat, lon } }))} />
            <SubItem label={near ? t("mapMenu.poi.delete", { name: near.name }) : t("mapMenu.poi.deleteNone")} disabled={!near} onClick={cmd(() => near && deletePoi(near.id))} />
            <SubItem label={t("mapMenu.poi.save")} disabled={!pois.length} onClick={cmd(() => void savePois())} />
            <SubItem label={t("mapMenu.poi.load")} onClick={cmd(() => void loadPois())} />
            <SubItem label={t("mapMenu.poi.clear")} danger disabled={!pois.length} onClick={cmd(() => set({ pois: [] }))} />
          </Group>
        )}
        <Item icon={<Ruler size={13} />} label={t("mapMenu.measure")} hint={t("mapMenu.measureHint")} onClick={cmd(() => set({ measureFrom: [lat, lon] }))} />
        <Item icon={<ClipboardCopy size={13} />} label={t("mapMenu.copy")} chevron open={sub === "copy"} onClick={() => toggle("copy")} />
        {sub === "copy" && (
          <Group>
            <SubItem label={fmtLatLon(lat, lon)} onClick={cmd(() => void copyText(fmtLatLon(lat, lon)))} />
            <SubItem label={fmtDms(lat, lon)} onClick={cmd(() => void copyText(fmtDms(lat, lon)))} />
          </Group>
        )}
        <Item
          icon={<ShieldAlert size={13} />}
          label={t("mapMenu.fence")}
          hint={fence ? t("mapMenu.fenceHint", { r: fmtDist(fence) }) : t("mapMenu.noFence")}
          on={fenceOn}
          disabled={!fence}
          onClick={cmd(() => set({ fence: !fenceOn }))}
        />
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- coordinates dialog

function CoordsDialog({ kind, lat, lon }: { kind: CoordsFor; lat: number; lon: number }) {
  const { t } = useTranslation();
  const set = useMapTools((s) => s.set);
  const defaultAlt = useApp((s) => s.settings.defaultWpAlt);
  const [text, setText] = useState(fmtLatLon(lat, lon));
  const [alt, setAlt] = useState(String(Math.round(live.t?.alt_rel || defaultAlt)));
  const p = parseLatLon(text);
  const a = Number(alt);
  const ok = p && (kind !== "flyTo" || (alt.trim() !== "" && Number.isFinite(a) && a >= 0));
  const close = () => set({ coords: null });
  const go = () => {
    if (!ok) return;
    close();
    if (kind === "flyTo") mapCommand("flyTo", { point: p, flyAlt: a }, true);
    else mapCommand("roi", { point: p });
  };
  return (
    <div className="fixed inset-0 z-2000 bg-black/45 grid place-items-center p-4" onMouseDown={close}>
      <form
        role="dialog"
        className="panel bg-panel shadow-2xl w-full max-w-[400px]"
        onMouseDown={(e) => e.stopPropagation()}
        onSubmit={(e) => {
          e.preventDefault();
          go();
        }}
      >
        <div className="flex items-center gap-2.5 px-4 pt-3.5 pb-2.5 border-b border-line/70">
          <span className="text-primary">{kind === "flyTo" ? <Navigation size={15} /> : <Eye size={15} />}</span>
          <div className="flex-1 text-[14px] font-semibold">{kind === "flyTo" ? t("mapMenu.flyCoords") : t("mapMenu.pointCoords")}</div>
          <button type="button" className="text-dim hover:text-fg" onClick={close}>
            <X size={15} />
          </button>
        </div>
        <div className="px-4 py-3 flex flex-col gap-2.5 text-[12px]">
          <label className="flex flex-col gap-1">
            <span className="text-muted">{t("mapMenu.coords")}</span>
            <input autoFocus className="input h-7 num" value={text} onChange={(e) => setText(e.target.value)} onFocus={(e) => e.target.select()} />
            <span className={`text-[10.5px] ${p || !text.trim() ? "text-dim" : "text-bad"}`}>{p ? fmtDms(p.lat, p.lon) : t("mapMenu.coordsHelp")}</span>
          </label>
          {kind === "flyTo" && (
            <label className="flex items-center gap-2">
              <span className="text-muted">{t("fleet.preview.alt")}</span>
              <input type="number" className="input h-7 w-20 num text-right" value={alt} min={0} onChange={(e) => setAlt(e.target.value)} />
              <span className="text-dim">{t("mapMenu.aboveHome")}</span>
            </label>
          )}
        </div>
        <div className="px-4 pb-3.5 flex justify-end gap-2">
          <button type="button" className="btn h-8 px-3" onClick={close}>
            {t("common.cancel")}
          </button>
          <button className="btn btn-primary h-8 px-4" disabled={!ok}>
            {kind === "flyTo" ? t("mapMenu.next") : t("mapMenu.point")}
          </button>
        </div>
      </form>
    </div>
  );
}

// ---------------------------------------------------------------- POI name dialog

function PoiDialog({ lat, lon }: { lat: number; lon: number }) {
  const { t } = useTranslation();
  const set = useMapTools((s) => s.set);
  const n = useMapTools((s) => s.pois.length);
  const [name, setName] = useState("");
  const close = () => set({ poiAt: null });
  return (
    <div className="fixed inset-0 z-2000 bg-black/45 grid place-items-center p-4" onMouseDown={close}>
      <form
        role="dialog"
        className="panel bg-panel shadow-2xl w-full max-w-[340px]"
        onMouseDown={(e) => e.stopPropagation()}
        onSubmit={(e) => {
          e.preventDefault();
          addPoi(lat, lon, name);
          close();
        }}
      >
        <div className="flex items-center gap-2.5 px-4 pt-3.5 pb-2.5 border-b border-line/70">
          <Flag size={15} className="text-primary" />
          <div className="flex-1 text-[14px] font-semibold">{t("mapMenu.poi.add")}</div>
          <span className="text-[10.5px] text-dim num">{fmtLatLon(lat, lon).replace(/(\.\d{6})\d/g, "$1")}</span>
        </div>
        <div className="px-4 py-3">
          <input autoFocus className="input h-7 w-full" placeholder={t("mapMenu.poi.default", { n: n + 1 })} value={name} onChange={(e) => setName(e.target.value)} />
        </div>
        <div className="px-4 pb-3.5 flex justify-end gap-2">
          <button type="button" className="btn h-8 px-3" onClick={close}>
            {t("common.cancel")}
          </button>
          <button className="btn btn-primary h-8 px-4">{t("mapMenu.poi.addShort")}</button>
        </div>
      </form>
    </div>
  );
}
