// Fleet overlays: the vehicle menu, the impact preview and progress of fleet
// commands, and the rename / disconnect / unpair dialogs.
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { PluginMenuItems } from "./PluginMenuItems";
import type { TFunction } from "i18next";
import {
  Check,
  ChevronRight,
  CircleSlash,
  Crosshair,
  Crown,
  Film,
  Shapes,
  Home,
  Loader2,
  OctagonX,
  Palette,
  PlaneLanding,
  Play,
  Radio,
  RotateCcw,
  Settings2,
  ShieldAlert,
  SlidersHorizontal,
  TriangleAlert,
  Unlink,
  UserMinus,
  X,
  LocateFixed,
  Tag,
  Pin,
  PinOff,
} from "lucide-react";
import { core } from "../lib/core";
import { run } from "../lib/actions";
import { goView } from "../lib/calCancel";
import { live, useApp } from "../lib/store";
import { lacksLanding } from "../lib/planOnVehicle";
import { planesOf, setTakeoffHeight, useTakeoffHeight } from "../lib/takeoffHeight";
import { jobLabel,
  PALETTE,
  jobCounts,
  openFor,
  openPreview,
  makeActive,
  pinHudTo,
  retryFailed,
  setHudPinned,
  confirmPlan,
  nameVehicle,
  setVehicleMeta,
  vehicleMetaOf,
  toggleInGroup,
  saveGroup,
  useFleet,
  vehicleColor,
  vehicleName,
  type Job,
  type JobRow,
} from "../lib/fleet";
import { ICON_SIZES } from "../lib/iconSize";
import { MAX_GAP, SPACED, allDrive, armFirstOffer, planAction, surfaces, type ActionKind, type Msg, type PlanOptions } from "../lib/fleetPlan";
import { HelpTip } from "./HelpTip";
import { SlideToConfirm } from "./SlideToConfirm";
import { SwarmAlphaNotice } from "./SwarmAlphaNotice";
import { LinkClashPrompt } from "./LinkClashPrompt";
import { POPOUT } from "../lib/popout";
import { FollowOverlays } from "./FollowPanel";
import { followingSysid, useFollow } from "../lib/follow";
import { HealthDot, fleetModes } from "./FleetPanel";
import { VehicleLabelMenu } from "./VehicleLabelSettings";
import { FormationOverlay } from "./FormationPanel";
import { formationOf, formationWingmen, openFormation, useFormation } from "../lib/formation";
import { firmwareKey } from "../lib/acfly";
import { linkLabel } from "../lib/linkLabel";
import { modeLabelOf } from "../lib/modeLabel";
import { isolate } from "../lib/bidi";

/** Translate a plan message; mode names in it are shown by their labels. */
export function useMsg() {
  const { t } = useTranslation();
  return (msg: Msg | { key: string; vars?: Record<string, string | number> }) => {
    const vars: Record<string, string | number> = { ...(msg.vars ?? {}) };
    for (const k of ["mode", "from", "to"]) {
      if (typeof vars[k] === "string") vars[k] = t(`mode.${vars[k]}`, { defaultValue: vars[k] as string });
    }
    if (typeof vars.other === "number") vars.other = vehicleName(vars.other);
    return t(msg.key, vars);
  };
}

export function FleetOverlays() {
  const dialog = useFleet((f) => f.dialog);
  const menu = useFleet((f) => f.menu);
  // Adding a vehicle next to one already connected is how multi-vehicle
  // (swarm) mode starts: say it is alpha.
  const adding = useFleet((f) => f.addDrone && f.vehicles.length >= 1);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      const f = useFleet.getState();
      if (f.menu) f.set({ menu: null });
      else if (f.dialog) f.set({ dialog: null });
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  return (
    <>
      {menu && <VehicleMenu key={`${menu.sysid}-${menu.x}-${menu.y}`} x={menu.x} y={menu.y} sysid={menu.sysid} />}
      <FollowOverlays />
      <FormationOverlay />
      {adding && !POPOUT && <SwarmAlphaNotice />}
      {/* Asked once, in the main window. */}
      {!POPOUT && <LinkClashPrompt />}
      {dialog?.kind === "preview" && <PreviewDialog key={`${dialog.action}-${dialog.targets.join()}`} action={dialog.action} targets={dialog.targets} opts={dialog.opts} />}
      {dialog?.kind === "job" && <JobDialog id={dialog.id} />}
      {dialog?.kind === "rename" && <RenameDialog sysid={dialog.sysid} />}
      {dialog?.kind === "forget" && <ForgetDialog sysid={dialog.sysid} />}
      {dialog?.kind === "unpair" && <UnpairDialog sysid={dialog.sysid} />}
    </>
  );
}

function Modal({ title, sub, onClose, children, width = 520, icon }: { title: React.ReactNode; sub?: React.ReactNode; onClose: () => void; children: React.ReactNode; width?: number; icon?: React.ReactNode }) {
  return (
    <div className="fixed inset-0 z-2000 bg-black/45 grid place-items-center p-4" onMouseDown={onClose}>
      <div role="dialog" aria-modal="true" className="panel bg-panel shadow-2xl flex flex-col max-h-[86vh] w-full" style={{ maxWidth: width }} onMouseDown={(e) => e.stopPropagation()}>
        <div className="flex items-start gap-2.5 px-4 pt-3.5 pb-2.5 border-b border-line/70">
          {icon && <span className="mt-0.5 text-primary">{icon}</span>}
          <div className="flex-1 min-w-0">
            <div className="text-[14px] font-semibold">{title}</div>
            {sub && <div className="text-[11.5px] text-dim mt-0.5">{sub}</div>}
          </div>
          <button className="text-dim hover:text-fg" onClick={onClose}>
            <X size={15} />
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}

const close = () => useFleet.getState().set({ dialog: null });

// ---------------------------------------------------------------- vehicle menu

// One shared empty list: a new [] from a store selector re-renders forever.
const NO_MODES: string[] = [];

// Menu rows live at module level. Declared inside VehicleMenu they were a new
// component type on every render, so each fleet telemetry update remounted
// every button and a click whose press and release straddled an update was
// lost (the Mode row "needed many clicks").
function Item({ icon, label, hint, onClick, disabled, danger, chevron, open }: { icon: React.ReactNode; label: string; hint?: string; onClick?: () => void; disabled?: boolean; danger?: boolean; chevron?: boolean; open?: boolean }) {
  return (
    <button
      className={`w-full text-start flex items-start gap-2.5 px-3 py-[5px] ${disabled ? "opacity-45 cursor-default" : "hover:bg-raised"} ${danger ? "text-bad" : ""}`}
      disabled={disabled}
      onClick={onClick}
    >
      <span className="mt-[2px] w-[14px] shrink-0 text-muted">{icon}</span>
      <span className="flex-1 min-w-0">
        <span className="block text-[12.5px]">{label}</span>
        {hint && <span className="block text-[10.5px] text-dim leading-tight truncate">{hint}</span>}
      </span>
      {chevron && <ChevronRight size={13} className={`mt-[3px] text-dim transition-transform ${open ? "rotate-90" : ""}`} />}
    </button>
  );
}

/** "Follow me": opens the follow-me popover for this vehicle (or shows it following). */
function FollowItem({ sysid, x, y, onDone }: { sysid: number; x: number; y: number; onDone: () => void }) {
  const { t } = useTranslation();
  const v = useFleet((f) => f.vehicles.find((x) => x.sysid === sysid));
  const following = useFollow((s) => followingSysid(s.o.follow) === sysid);
  if (!v) return null;
  const can = !!v.commands.follow;
  return (
    <Item
      icon={<LocateFixed size={13} />}
      label={following ? t("follow.menuFollowing") : t("follow.menu")}
      hint={can ? (following ? t("follow.menuFollowingHint") : t("follow.menuHint")) : t("follow.why.notForVehicle")}
      disabled={!can}
      onClick={() => {
        onDone();
        useFollow.getState().set({ pop: { sysid, x, y } });
      }}
    />
  );
}

/** "Lead a formation": opens the formation dialog with this vehicle as leader. */
function FormationItem({ sysid, onDone }: { sysid: number; onDone: () => void }) {
  const { t } = useTranslation();
  const all = useFleet((f) => f.vehicles);
  const selection = useFleet((f) => f.selection);
  const list = useFormation((f) => f.list);
  const inF = formationOf(list, sysid);
  // The selection when it includes this vehicle and others, else the whole fleet.
  const targets = selection.includes(sysid) && selection.length > 1 ? selection : all.map((v) => v.sysid);
  const hint =
    inF?.role === "leader"
      ? t("formation.menuLeading", { count: inF.status.wingmen.filter((w) => w.state !== "dropped").length })
      : inF?.role === "wingman"
        ? t("formation.menuWingman", { leader: vehicleName(inF.status.leader!) })
        : targets.length < 2
          ? t("formation.menuAlone")
          : t("formation.menuHint");
  return (
    <Item
      icon={<Shapes size={13} />}
      label={t("formation.menu")}
      hint={hint}
      disabled={targets.length < 2}
      onClick={() => {
        onDone();
        openFormation(targets, sysid);
      }}
    />
  );
}

function Sep() {
  return <div className="my-1 border-t border-line/70" />;
}

function VehicleMenu({ x, y, sysid }: { x: number; y: number; sysid: number }) {
  const { t } = useTranslation();
  const tm = useMsg();
  const v = useFleet((f) => f.vehicles.find((x) => x.sysid === sysid));
  const modes = useFleet((f) => f.modes[sysid] ?? NO_MODES);
  const groups = useApp((s) => s.settings.groups);
  const pinned = useApp((s) => s.settings.hudPinned);
  const set = useApp((s) => s.set);
  const openDrawer = useApp((s) => s.openDrawer);
  const [sub, setSub] = useState<"mode" | "group" | "icon" | "label" | null>(null);
  const iconStyle = useApp((x) => x.settings.vehicleIconStyle);
  const ownIconSize = useApp((x) => vehicleMetaOf(sysid, x.settings.vehicleMeta)?.iconSize);
  const iconSize = useApp((x) => x.settings.vehicleIconSize);
  const sizeNow = ownIconSize ?? iconSize;
  const labelShow = useApp((x) => x.settings.vehicleLabel);
  const [newGroup, setNewGroup] = useState<string | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ left: x, top: y });
  const closeMenu = () => useFleet.getState().set({ menu: null });

  // Keep the menu on screen.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    setPos({ left: Math.min(x, window.innerWidth - r.width - 8), top: Math.max(8, Math.min(y, window.innerHeight - r.height - 8)) });
  }, [x, y, sub]);

  if (!v) return null;
  const one = (kind: ActionKind, o: PlanOptions = {}) => planAction(kind, [v], { ...o, modes: { [sysid]: modes } }).rows[0];
  const act = (kind: ActionKind, o: PlanOptions = {}) => {
    closeMenu();
    openPreview(kind, [sysid], o, "menu");
  };
  const goto = (fn: () => void) => {
    closeMenu();
    void openFor(sysid, fn);
  };

  const actionItem = (kind: ActionKind, icon: React.ReactNode) => {
    const r = one(kind);
    return <Item icon={icon} label={t(kind === "rtl" && surfaces([v]) ? "sub.mode.SURFACE" : `fleet.action.${kind}`)} hint={r.impact ? tm(r.impact) : r.skip ? tm(r.skip) : undefined} disabled={!r.impact} onClick={() => act(kind)} />;
  };

  return (
    <div className="fixed inset-0 z-2100" onMouseDown={closeMenu} onContextMenu={(e) => (e.preventDefault(), closeMenu())}>
      <div ref={ref} className="absolute panel bg-panel py-1 w-[264px] shadow-2xl max-h-[92vh] overflow-y-auto" style={pos} onMouseDown={(e) => e.stopPropagation()} onContextMenu={(e) => e.preventDefault()}>
        <div className="flex items-center gap-2 px-3 pt-1.5 pb-2 border-b border-line/70 mb-1">
          <span className="w-3 h-3 rounded-full shrink-0" style={{ background: vehicleColor(sysid) }} />
          <div className="min-w-0 flex-1 leading-tight">
            <div className="text-[13px] font-semibold truncate flex items-center gap-1.5">
              {vehicleName(sysid)}
              {v.active && <Crown size={11} className="text-primary" />}
            </div>
            <div className="text-[10.5px] text-dim num truncate">
              {t("fleet.menuSub", { sysid, firmware: t(`firmware.${firmwareKey(v.firmware, v.flavor)}`), mode: modeLabelOf(v.mode, v.sysid) })}
            </div>
            <div className="text-[10px] text-dim num truncate" title={v.link}>
              {linkLabel(v.link)}
            </div>
          </div>
          <HealthDot v={v} />
        </div>

        <Item
          icon={<Crosshair size={13} />}
          label={t("fleet.menu.showOnMap")}
          hint={v.has_position ? t("fleet.menu.showOnMapHint") : t("fleet.menu.noPosition")}
          disabled={!v.has_position}
          onClick={() => {
            closeMenu();
            useFleet.getState().set({ follow: sysid });
            void goView("fly");
          }}
        />
        <Item
          icon={<Crown size={13} />}
          label={t("fleet.menu.makeActive")}
          hint={v.active ? t("fleet.menu.isActive") : t("fleet.menu.makeActiveHint")}
          disabled={v.active}
          onClick={() => {
            closeMenu();
            void makeActive(sysid);
          }}
        />
        {pinned && v.active ? (
          <Item
            icon={<PinOff size={13} />}
            label={t("fleet.menu.unpinHud")}
            onClick={() => {
              closeMenu();
              setHudPinned(false);
            }}
          />
        ) : (
          <Item
            icon={<Pin size={13} />}
            label={t("fleet.menu.pinHud")}
            hint={t("fleet.menu.pinHudHint")}
            onClick={() => {
              closeMenu();
              void pinHudTo(sysid);
            }}
          />
        )}
        <FollowItem sysid={sysid} x={x} y={y} onDone={closeMenu} />
        <FormationItem sysid={sysid} onDone={closeMenu} />
        <PluginMenuItems place="vehicle" ctx={{ vehicle: sysid }} onDone={closeMenu} />
        <Sep />
        <Item icon={<Settings2 size={13} />} label={t("fleet.menu.setup")} hint={v.active ? undefined : t("fleet.menu.becomesActive")} onClick={() => goto(() => set({ view: "setup" }))} />
        <Item icon={<SlidersHorizontal size={13} />} label={t("fleet.menu.params")} hint={v.active ? undefined : t("fleet.menu.becomesActive")} onClick={() => goto(() => void goView("params"))} />
        <Item
          icon={<Film size={13} />}
          label={t("fleet.menu.video")}
          hint={v.active ? undefined : t("fleet.menu.becomesActive")}
          onClick={() =>
            goto(async () => {
              if (!(await goView("fly"))) return;
              if (useApp.getState().drawer !== "video") openDrawer("video");
            })
          }
        />
        <Item
          icon={<Palette size={13} />}
          label={t("fleet.menu.rename")}
          onClick={() => {
            closeMenu();
            useFleet.getState().set({ dialog: { kind: "rename", sysid } });
          }}
        />
        <Item
          icon={<Shapes size={13} />}
          label={t("map.lines.iconStyle")}
          hint={`${t(`map.lines.iconStyles.${iconStyle}`)} · ${t(`map.lines.iconSizes.${sizeNow}`)}`}
          chevron
          open={sub === "icon"}
          onClick={() => setSub(sub === "icon" ? null : "icon")}
        />
        {sub === "icon" && (
          <div className="ps-8 pe-2 pb-1">
            {(["outline", "solid"] as const).map((m) => (
              <button
                key={m}
                className={`w-full text-start h-6 px-1.5 rounded-sm text-[12px] hover:bg-raised flex items-center gap-2 ${m === iconStyle ? "text-primary" : ""}`}
                onClick={() => useApp.getState().setSettings({ vehicleIconStyle: m })}
              >
                <span className="w-3">{m === iconStyle && <Check size={12} />}</span>
                {t(`map.lines.iconStyles.${m}`)}
              </button>
            ))}
            <div className="mt-1 px-1.5 text-[11px] text-dim">{t("map.lines.iconSize")}</div>
            {([undefined, ...ICON_SIZES] as const).map((m) => (
              <button
                key={m ?? "default"}
                className={`w-full text-start h-6 px-1.5 rounded-sm text-[12px] hover:bg-raised flex items-center gap-2 ${m === ownIconSize ? "text-primary" : ""}`}
                onClick={() => setVehicleMeta(sysid, { iconSize: m })}
              >
                <span className="w-3">{m === ownIconSize && <Check size={12} />}</span>
                {m ? t(`map.lines.iconSizes.${m}`) : t("map.lines.iconSizeDefault")}
              </button>
            ))}
          </div>
        )}
        <Item
          icon={<Tag size={13} />}
          label={t("vehicleLabel.title")}
          hint={t(`vehicleLabel.modes.${labelShow}`)}
          chevron
          open={sub === "label"}
          onClick={() => setSub(sub === "label" ? null : "label")}
        />
        {sub === "label" && <VehicleLabelMenu />}
        <Item icon={<Radio size={13} />} label={t("fleet.menu.group")} hint={groupHint(groups, sysid, t)} chevron open={sub === "group"} onClick={() => setSub(sub === "group" ? null : "group")} />
        {sub === "group" && (
          <div className="ps-8 pe-2 pb-1">
            {groups.map((g) => (
              <button key={g.id} className="w-full flex items-center gap-2 h-6 px-1.5 rounded-sm text-[12px] hover:bg-raised" onClick={() => toggleInGroup(g.id, sysid)}>
                <span className="w-3">{g.members.includes(sysid) && <Check size={12} className="text-primary" />}</span>
                {g.name}
              </button>
            ))}
            {newGroup === null ? (
              <button className="w-full text-start h-6 px-1.5 rounded-sm text-[12px] text-dim hover:text-fg hover:bg-raised" onClick={() => setNewGroup("")}>
                + {t("fleet.newGroup")}
              </button>
            ) : (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  if (newGroup.trim()) saveGroup(newGroup.trim(), [sysid]);
                  setNewGroup(null);
                }}
              >
                <input autoFocus className="input h-6 w-full text-[12px]" placeholder={t("fleet.groupName")} value={newGroup} onChange={(e) => setNewGroup(e.target.value)} />
              </form>
            )}
          </div>
        )}
        <Sep />
        <Item icon={<Play size={13} />} label={t("fleet.menu.mode")} hint={modeLabelOf(v.mode, v.sysid)} chevron open={sub === "mode"} onClick={() => setSub(sub === "mode" ? null : "mode")} />
        {sub === "mode" && (
          <div className="ps-8 pe-2 pb-1 max-h-[200px] overflow-y-auto">
            {modes.length === 0 && <div className="text-[11px] text-dim px-1.5 py-1">{t("fleet.noModes")}</div>}
            {modes.map((m) => (
              <button
                key={m}
                className={`w-full text-start h-6 px-1.5 rounded-sm text-[12px] hover:bg-raised flex items-center gap-2 ${m === v.mode ? "text-primary" : ""}`}
                disabled={m === v.mode}
                onClick={() => act("mode", { mode: m })}
              >
                <span className="w-3">{m === v.mode && <Check size={12} />}</span>
                {modeLabelOf(m, v.sysid)}
              </button>
            ))}
          </div>
        )}
        {actionItem("rtl", <Home size={13} />)}
        {actionItem("land", <PlaneLanding size={13} />)}
        {actionItem("hold", <OctagonX size={13} />)}
        <Sep />
        <Item
          icon={<Unlink size={13} />}
          label={t("fleet.menu.disconnect")}
          hint={t("fleet.menu.disconnectHint")}
          onClick={() => {
            closeMenu();
            useFleet.getState().set({ dialog: { kind: "forget", sysid } });
          }}
        />
        <Item
          icon={<UserMinus size={13} />}
          label={t("fleet.menu.unpair")}
          hint={t("fleet.menu.unpairHint")}
          danger
          onClick={() => {
            closeMenu();
            useFleet.getState().set({ dialog: { kind: "unpair", sysid } });
          }}
        />
      </div>
    </div>
  );
}

function groupHint(groups: { name: string; members: number[] }[], sysid: number, t: (k: string) => string) {
  const in_ = groups.filter((g) => g.members.includes(sysid)).map((g) => g.name);
  return in_.length ? in_.join(", ") : t("fleet.menu.noGroup");
}

// ---------------------------------------------------------------- impact preview

function PreviewDialog({ action, targets, opts }: { action: ActionKind; targets: number[]; opts: PlanOptions }) {
  const { t } = useTranslation();
  const tm = useMsg();
  const settings = useApp((s) => s.settings);
  const setSettings = useApp((s) => s.setSettings);
  const takeoffAlt = useTakeoffHeight(targets);
  const planeTakeoffAlt = useTakeoffHeight(planesOf(targets));
  const all = useFleet((f) => f.vehicles);
  const modes = useFleet((f) => f.modes);
  const [mode, setMode] = useState(opts.mode ?? "");
  const [stagger, setStagger] = useState(opts.stagger ?? true);
  const [flyAlt, setFlyAlt] = useState<number | null>(opts.flyAlt ?? null);
  const [formation, setFormation] = useState(opts.formation ?? true);
  const formations = useFormation((f) => f.list);
  const [busy, setBusy] = useState(false);
  const vehicles = all.filter((v) => targets.includes(v.sysid));
  const known = Object.fromEntries(Object.entries(modes).filter(([, l]) => l.length));
  const plan = planAction(action, vehicles, {
    wingmen: formationWingmen(vehicleName, formations),
    ...opts,
    flyAlt,
    formation,
    mode,
    stagger,
    takeoffAlt,
    planeTakeoffAlt,
    takeoffStep: vehicles.length > 1 ? settings.takeoffStep : 0,
    rtlBase: settings.rtlBase,
    rtlStep: settings.rtlStep,
    gap: settings.startGap,
    modes: known,
    noLanding: action === "land" && lacksLanding(live.t) ? [live.t!.sysid] : [],
  });
  const gone = targets.length - vehicles.length;
  // TAKEOFF / AUTO / Start mission on disarmed vehicles: offer "arm and …" instead.
  const offer = armFirstOffer(plan, vehicles, mode);
  const skipped = plan.rows.filter((r) => !r.impact).length;
  const warned = plan.rows.filter((r) => r.impact && r.warnings.length).length;
  const label = action === "mode" ? t("fleet.action.modeTo", { mode: mode ? t(`mode.${mode}`, { defaultValue: mode }) : "…" }) : action === "vtolTransition" ? jobLabel(plan.action) : t(action === "flyTo" && allDrive(vehicles) ? "mapMenu.driveHere" : action === "rtl" && surfaces(vehicles) ? "sub.mode.SURFACE" : `fleet.action.${action}`);
  const confirm = async () => {
    setBusy(true);
    await confirmPlan(plan);
    setBusy(false);
  };
  const { common, partial } = fleetModes(targets);
  const spaced = SPACED.includes(action) && vehicles.length > 1;
  const staggers = action === "rtl" && vehicles.length > 1;
  const num = (v: number, set: (n: number) => void, unit = "m", max?: number) => (
    <span className="inline-flex items-center gap-1">
      <input
        type="number"
        className="input h-6 w-16 num text-end text-[12px]"
        value={v}
        min={0}
        max={max}
        onChange={(e) => {
          const n = Number(e.target.value);
          if (Number.isFinite(n) && n >= 0) set(max === undefined ? n : Math.min(max, n));
        }}
      />
      <span className="text-[11px] text-dim">{unit}</span>
    </span>
  );

  return (
    <Modal
      title={t("fleet.preview.title", { label, count: vehicles.length })}
      sub={t("fleet.preview.sub")}
      onClose={close}
      width={560}
    >
      {opts.point && (
        <div className="px-4 pt-2.5 text-[11.5px] text-dim num">
          {t("fleet.preview.point")}: {opts.point.lat.toFixed(7)}, {opts.point.lon.toFixed(7)}
        </div>
      )}
      {/* A rover or boat drives there: no height to pick. */}
      {action === "flyTo" && (!allDrive(vehicles) || vehicles.length > 1) && (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-2.5 border-b border-line/70 text-[12px]">
          <label className="flex items-center gap-2" hidden={allDrive(vehicles)}>
            {t("fleet.preview.alt")}
            <span className="seg">
              <button data-on={flyAlt === null} onClick={() => setFlyAlt(null)}>
                {t("fleet.preview.keepAlt")}
              </button>
              <button data-on={flyAlt !== null} onClick={() => setFlyAlt(flyAlt ?? settings.defaultWpAlt)}>
                {t("fleet.preview.setAlt")}
              </button>
            </span>
            {flyAlt !== null && num(flyAlt, (n) => setFlyAlt(n))}
          </label>
          {vehicles.length > 1 && (
            <label className="flex items-center gap-2">
              {t("fleet.preview.formation")} <HelpTip text={t("fleet.preview.formationHelp")} />
              <span className="seg">
                <button data-on={formation} onClick={() => setFormation(true)}>
                  {t("common.on")}
                </button>
                <button data-on={!formation} onClick={() => setFormation(false)}>
                  {t("common.off")}
                </button>
              </span>
            </label>
          )}
        </div>
      )}
      {action === "changeAlt" && (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-2.5 border-b border-line/70 text-[12px]">
          <label className="flex items-center gap-2" data-change-alt>
            {t("fleet.preview.alt")} {num(flyAlt ?? 0, (n) => setFlyAlt(n))}
          </label>
        </div>
      )}
      {(action === "takeoff" || action === "flyMission" || staggers || action === "mode" || spaced) && (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-2.5 border-b border-line/70 text-[12px]">
          {(action === "takeoff" || action === "flyMission") && (
            <>
              <label className="flex items-center gap-2">
                {t("fleet.preview.alt")} {num(takeoffAlt, (n) => setTakeoffHeight(n, targets))}
              </label>
              {vehicles.length > 1 && (
                <label className="flex items-center gap-2">
                  {t("fleet.preview.step")} <HelpTip text={t("fleet.preview.stepHelp")} /> {num(settings.takeoffStep, (n) => setSettings({ takeoffStep: n }))}
                </label>
              )}
            </>
          )}
          {spaced && (
            <label className="flex items-center gap-2" data-start-gap>
              {t("fleet.preview.gap")} <HelpTip text={t("fleet.preview.gapHelp")} /> {num(settings.startGap, (n) => setSettings({ startGap: n }), t("fleet.preview.seconds"), MAX_GAP)}
              {settings.startGap > 0 && <span className="text-[11px] text-dim num">{t("fleet.preview.gapTotal", { s: Math.round(settings.startGap * (plan.sends - 1) * 10) / 10 })}</span>}
            </label>
          )}
          {staggers && (
            <>
              <label className="flex items-center gap-2">
                {t("fleet.preview.stagger")} <HelpTip text={t("fleet.preview.staggerHelp")} />
                <span className="seg">
                  <button data-on={stagger} onClick={() => setStagger(true)}>
                    {t("common.on")}
                  </button>
                  <button data-on={!stagger} onClick={() => setStagger(false)}>
                    {t("common.off")}
                  </button>
                </span>
              </label>
              {stagger && (
                <>
                  <label className="flex items-center gap-2">
                    {t("fleet.preview.base")} {num(settings.rtlBase, (n) => setSettings({ rtlBase: n }))}
                  </label>
                  <label className="flex items-center gap-2">
                    {t("fleet.preview.step")} {num(settings.rtlStep, (n) => setSettings({ rtlStep: n }))}
                  </label>
                </>
              )}
            </>
          )}
          {action === "mode" && (
            <label className="flex items-center gap-2">
              {t("fleet.preview.mode")}
              <select className="input h-6 text-[12px]" value={mode} onChange={(e) => setMode(e.target.value)}>
                {!mode && <option value="">…</option>}
                {[...common, ...partial].map((m) => (
                  <option key={m} value={m}>
                    {t(`mode.${m}`, { defaultValue: m })}
                    {partial.includes(m) ? ` (${t("fleet.modesSomeShort")})` : ""}
                  </option>
                ))}
              </select>
            </label>
          )}
        </div>
      )}

      {offer && (
        <div className="mx-4 mt-2.5 rounded-md border border-warn/50 bg-warn/10 px-3 py-2 text-[12px] flex items-center gap-3" data-arm-first-offer>
          <ShieldAlert size={15} className="text-warn shrink-0" aria-hidden />
          <div className="flex-1 min-w-0">
            <div className="font-semibold text-warn">{t("armFirst.title")}</div>
            <div className="text-muted">{t(`armFirst.fleet.${offer.intent}`, { count: offer.count, mode: mode ? t(`mode.${mode}`, { defaultValue: mode }) : "" })}</div>
          </div>
          <button
            className="btn btn-primary shrink-0"
            onClick={() => useFleet.getState().set({ dialog: { kind: "preview", action: offer.intent === "takeoff" ? "takeoff" : "flyMission", targets, opts } })}
          >
            {t(`armFirst.fleet.switch.${offer.intent}`)}
          </button>
        </div>
      )}

      <div className="overflow-y-auto flex-1 min-h-0">
        {plan.rows.map((r) => (
          <div key={r.sysid} className={`flex items-start gap-2.5 px-4 py-2 border-b border-line/50 ${r.impact ? "" : "opacity-60"}`}>
            <span className="w-2.5 h-2.5 rounded-full mt-[5px] shrink-0" style={{ background: vehicleColor(r.sysid) }} />
            <div className="w-[150px] shrink-0">
              <div className="text-[12.5px] font-semibold truncate">{vehicleName(r.sysid)}</div>
              <div className="text-[10.5px] text-dim num whitespace-nowrap truncate">{rowState(vehicles.find((v) => v.sysid === r.sysid)!, t)}</div>
            </div>
            <div className="flex-1 min-w-0 text-[12.5px]">
              {r.impact ? (
                <div className="flex items-center gap-1.5">
                  <ChevronRight size={12} className="text-primary shrink-0" />
                  <span>{tm(r.impact)}</span>
                  {plan.gap > 0 && <span className="ms-auto shrink-0 text-[11px] text-dim num">{r.delay ? t("fleet.preview.after", { s: r.delay }) : t("fleet.preview.first")}</span>}
                </div>
              ) : (
                <div className="flex items-center gap-1.5 text-muted">
                  <CircleSlash size={12} className="shrink-0" />
                  <span>
                    {t("fleet.preview.skipped")}: {r.skip ? tm(r.skip) : ""}
                  </span>
                </div>
              )}
              {r.warnings.map((w, i) => (
                <div key={i} className="flex items-start gap-1.5 text-warn text-[11.5px] mt-0.5">
                  <TriangleAlert size={11} className="mt-[2px] shrink-0" />
                  <span>{tm(w)}</span>
                </div>
              ))}
            </div>
          </div>
        ))}
        {gone > 0 && <div className="px-4 py-2 text-[11.5px] text-dim">{t("fleet.preview.gone", { count: gone })}</div>}
      </div>

      <div className="px-4 py-3 border-t border-line/70 flex flex-col gap-2.5">
        <div className="text-[12px] text-muted">
          {plan.sends === 0 ? (
            <span className="text-warn">{t("fleet.preview.nothing")}</span>
          ) : (
            <>
              {t("fleet.preview.sends", { count: plan.sends })}
              {skipped > 0 && <> · {t("fleet.preview.skips", { n: skipped })}</>}
              {warned > 0 && <span className="text-warn"> · {t("fleet.preview.warned", { count: warned })}</span>}
            </>
          )}
        </div>
        <div className="flex items-center gap-2">
          <button className="btn h-[38px] px-4" onClick={close}>
            {t("common.cancel")}
          </button>
          <div className="flex-1">
            {plan.risky ? (
              <SlideToConfirm
                label={t("fleet.preview.slide", { label, n: plan.sends })}
                releaseLabel={t("fleet.preview.release")}
                tone={action === "disarm" || action === "land" || warned > 0 ? "danger" : "primary"}
                disabled={plan.sends === 0 || busy || (action === "mode" && !mode)}
                busy={busy}
                onConfirm={() => void confirm()}
              />
            ) : (
              <button className="btn btn-primary w-full h-[38px]" disabled={plan.sends === 0 || busy} onClick={() => void confirm()}>
                {t("fleet.preview.send", { label, n: plan.sends })}
              </button>
            )}
          </div>
        </div>
      </div>
    </Modal>
  );
}

function rowState(v: { sysid: number; armed: boolean; airborne: boolean; mode: string; alt_rel: number } | undefined, t: TFunction) {
  if (!v) return "";
  const m = modeLabelOf(v.mode, v.sysid);
  if (v.airborne) return `${m} · ${isolate(`${v.alt_rel.toFixed(0)} m`)}`;
  return `${m} · ${t(v.armed ? "fleet.armedShort" : "fleet.disarmedShort")}`;
}

// ---------------------------------------------------------------- progress

const STATE_ICON: Record<JobRow["state"], React.ReactNode> = {
  pending: <Loader2 size={14} className="text-dim" />,
  sending: <Loader2 size={14} className="text-primary animate-spin" />,
  waiting: <Loader2 size={14} className="text-primary animate-spin" />,
  done: <Check size={14} className="text-ok" />,
  skipped: <CircleSlash size={14} className="text-dim" />,
  failed: <X size={14} className="text-bad" />,
};

export function JobRows({ job, nameOf = vehicleName }: { job: Job; nameOf?: (sysid: number) => string }) {
  const tm = useMsg();
  const { t } = useTranslation();
  const rows = Object.values(job.rows).sort((a, b) => a.sysid - b.sysid);
  return (
    <>
      {rows.map((r) => (
        <div key={r.sysid} className="flex items-start gap-2.5 px-4 py-2 border-b border-line/50">
          <span className="mt-[2px]">{STATE_ICON[r.state]}</span>
          {job.kind !== "reassign" && <span className="w-2.5 h-2.5 rounded-full mt-[5px] shrink-0" style={{ background: vehicleColor(r.sysid) }} />}
          <div className="w-[150px] shrink-0 text-[12.5px] font-semibold truncate">{nameOf(r.sysid)}</div>
          <div className="flex-1 min-w-0 text-[12.5px]">
            <div className={r.state === "failed" ? "text-bad" : r.state === "skipped" ? "text-muted" : r.state === "done" ? "text-ok" : ""}>
              {r.state === "failed" ? `${t("fleet.failed")}: ${tm(r.text)}` : tm(r.text)}
            </div>
            {r.goal && r.state !== "failed" && r.state !== "skipped" && <div className="text-[11px] text-dim">{tm(r.goal)}</div>}
            {r.notes.map((n, i) => (
              // "Disarmed: nothing happens until it is armed" must not read like a footnote.
              <div key={i} className={`text-[11px] ${n.key.startsWith("fleet.note.waitsForArming") ? "text-warn font-medium" : "text-dim"}`}>
                {tm(n)}
              </div>
            ))}
          </div>
        </div>
      ))}
    </>
  );
}

function JobDialog({ id }: { id: number }) {
  const { t } = useTranslation();
  const job = useFleet((f) => f.jobs[id]);
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const i = window.setInterval(() => setNow(Date.now()), 250);
    return () => window.clearInterval(i);
  }, []);
  if (!job) return null;
  const c = jobCounts(job);
  const finished = c.running === 0;
  const pct = c.total ? ((c.done + c.failed + c.skipped) / c.total) * 100 : 0;
  const secs = ((Math.max(...Object.values(job.rows).map((r) => r.ended ?? now)) - job.started) / 1000).toFixed(1);
  return (
    <Modal
      title={job.label}
      sub={finished ? t("fleet.job.finished", { s: secs }) : t("fleet.job.running", { s: secs })}
      onClose={close}
      width={560}
      icon={finished ? c.failed ? <TriangleAlert size={16} className="text-bad" /> : <Check size={16} className="text-ok" /> : <Loader2 size={16} className="animate-spin" />}
    >
      <div className="px-4 py-2.5 border-b border-line/70">
        <div className="h-1.5 rounded-full bg-raised overflow-hidden flex">
          <div className="bg-ok transition-all" style={{ width: `${(c.done / Math.max(1, c.total)) * 100}%` }} />
          <div className="bg-bad transition-all" style={{ width: `${(c.failed / Math.max(1, c.total)) * 100}%` }} />
          <div className="bg-dim/60 transition-all" style={{ width: `${(c.skipped / Math.max(1, c.total)) * 100}%` }} />
        </div>
        <div className="flex gap-3 mt-1.5 text-[11.5px] num">
          <span className="text-ok">{t("fleet.job.done", { n: c.done })}</span>
          {c.running > 0 && <span className="text-primary">{t("fleet.job.inProgress", { n: c.running })}</span>}
          {c.failed > 0 && <span className="text-bad">{t("fleet.job.failed", { n: c.failed })}</span>}
          {c.skipped > 0 && <span className="text-dim">{t("fleet.job.skipped", { n: c.skipped })}</span>}
          <span className="flex-1" />
          <span className="text-dim">{Math.round(pct)}%</span>
        </div>
      </div>
      <div className="overflow-y-auto flex-1 min-h-0">
        <JobRows job={job} />
      </div>
      <div className="px-4 py-3 border-t border-line/70 flex items-center gap-2">
        <span className="text-[11.5px] text-dim flex-1">{finished ? "" : t("fleet.job.closeHint")}</span>
        {finished && c.failed > 0 && job.action && (
          <button className="btn" onClick={() => void retryFailed(job)}>
            <RotateCcw size={13} /> {t("fleet.job.retry", { n: c.failed })}
          </button>
        )}
        <button className="btn btn-primary" onClick={close}>
          {finished ? t("common.close") : t("fleet.job.hide")}
        </button>
      </div>
    </Modal>
  );
}

// ---------------------------------------------------------------- rename, disconnect, unpair

function RenameDialog({ sysid }: { sysid: number }) {
  const { t } = useTranslation();
  const meta = vehicleMetaOf(sysid, useApp((s) => s.settings.vehicleMeta));
  const [name, setName] = useState(meta?.name ?? "");
  // Its colour now is marked, but only one picked here is saved: naming the active vehicle leaves its icon orange.
  const [picked, setPicked] = useState<string>();
  const color = picked ?? vehicleColor(sysid);
  const save = () => {
    nameVehicle(sysid, name, picked);
    close();
  };
  return (
    <Modal title={t("fleet.rename.title", { sysid })} onClose={close} width={380}>
      <form
        className="px-4 py-3 flex flex-col gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          save();
        }}
      >
        <label className="text-[12px] text-muted flex flex-col gap-1">
          {t("fleet.rename.name")}
          <input autoFocus className="input" placeholder={vehicleName(sysid)} value={name} onChange={(e) => setName(e.target.value)} />
        </label>
        <div className="text-[12px] text-muted">
          {t("fleet.rename.color")}
          <div className="flex gap-1.5 mt-1.5 flex-wrap">
            {PALETTE.map((c) => (
              <button
                type="button"
                key={c}
                className="w-6 h-6 rounded-full grid place-items-center"
                style={{ background: c, boxShadow: c === color ? "0 0 0 2px var(--panel), 0 0 0 4px var(--fg)" : undefined }}
                onClick={() => setPicked(c)}
              >
                {c === color && <Check size={12} className="text-black" />}
              </button>
            ))}
          </div>
        </div>
        <div className="flex gap-2 justify-end">
          <button type="button" className="btn" onClick={close}>
            {t("common.cancel")}
          </button>
          <button className="btn btn-primary">{t("common.save")}</button>
        </div>
      </form>
    </Modal>
  );
}

function ForgetDialog({ sysid }: { sysid: number }) {
  const { t } = useTranslation();
  const v = useFleet((f) => f.vehicles.find((x) => x.sysid === sysid));
  const shared = useFleet((f) => f.vehicles.some((x) => x.sysid !== sysid && x.link === v?.link));
  if (!v) return null;
  const go = async () => {
    close();
    await run(core.fleetForget(sysid), "fleet.forget.done", { name: vehicleName(sysid) });
  };
  return (
    <Modal title={t("fleet.forget.title", { name: vehicleName(sysid) })} onClose={close} width={440} icon={<Unlink size={16} />}>
      <div className="px-4 py-3 text-[12.5px] flex flex-col gap-2">
        <p title={v.link}>{shared ? t("fleet.forget.shared") : t("fleet.forget.ownLink", { url: linkLabel(v.link) })}</p>
        <p className="text-dim">{t("fleet.forget.staysPaired")}</p>
        {v.active && <p className="text-muted">{t("fleet.forget.active")}</p>}
        {v.armed && (
          <p className="text-warn flex gap-1.5">
            <TriangleAlert size={13} className="mt-[2px] shrink-0" />
            {t("fleet.forget.armed")}
          </p>
        )}
      </div>
      <div className="px-4 pb-3 flex gap-2 items-center">
        <button className="btn h-[38px]" onClick={close}>
          {t("common.cancel")}
        </button>
        <div className="flex-1">
          {v.armed ? (
            <SlideToConfirm local label={t("fleet.forget.slide")} releaseLabel={t("fleet.preview.release")} tone="danger" onConfirm={() => void go()} />
          ) : (
            <button className="btn btn-danger w-full h-[38px]" onClick={() => void go()}>
              {t("fleet.forget.confirm")}
            </button>
          )}
        </div>
      </div>
    </Modal>
  );
}

function UnpairDialog({ sysid }: { sysid: number }) {
  const { t } = useTranslation();
  const v = useFleet((f) => f.vehicles.find((x) => x.sysid === sysid));
  const go = async () => {
    close();
    await run(core.unpair(sysid), "fleet.unpair.done", { name: vehicleName(sysid) });
  };
  return (
    <Modal title={t("fleet.unpair.title", { name: vehicleName(sysid) })} onClose={close} width={440} icon={<UserMinus size={16} />}>
      <div className="px-4 py-3 text-[12.5px] flex flex-col gap-2">
        <p>{t("fleet.unpair.body")}</p>
        <p className="text-dim">{t("fleet.unpair.again")}</p>
        {v?.armed && (
          <p className="text-warn flex gap-1.5">
            <TriangleAlert size={13} className="mt-[2px] shrink-0" />
            {t("fleet.unpair.armed")}
          </p>
        )}
      </div>
      <div className="px-4 pb-3 flex gap-2 items-center">
        <button className="btn h-[38px]" onClick={close}>
          {t("common.cancel")}
        </button>
        <div className="flex-1">
          {v?.armed ? (
            <SlideToConfirm local label={t("fleet.unpair.slide")} releaseLabel={t("fleet.preview.release")} tone="danger" onConfirm={() => void go()} />
          ) : (
            <button className="btn btn-danger w-full h-[38px]" onClick={() => void go()}>
              {t("fleet.unpair.confirm")}
            </button>
          )}
        </div>
      </div>
    </Modal>
  );
}
