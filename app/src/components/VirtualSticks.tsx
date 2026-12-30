// On-screen joystick: two translucent thumbsticks over the Fly view (left:
// throttle and yaw, right: pitch and roll), for mouse and touch. They are a
// device in the core's joystick engine, so every safety rule applies: nothing
// is sent until "Take control", the throttle must be at centre or below, an
// armed vehicle needs a slide to confirm, and if the sticks stop being fed
// (hidden, window in the background, app frozen) output stops within half a
// second and control returns to the RC transmitter.
//
// Right-click a stick or the bar (or tap the bar's settings button on a touch
// screen) for the menu: stick mode, throttle spring or hold, size, opacity,
// Configure in Setup › Joystick, and Hide. Holding a stick still is normal
// flying, so a long press on a stick never opens the menu.
import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { EyeOff, Gamepad2, Settings2, X } from "lucide-react";
import { inTauri } from "../lib/core";
import { run } from "../lib/actions";
import { rollSteers } from "../lib/stickName";
import { useApp } from "../lib/store";
import { joy, joyEnable, joyWaitText, stickAxisUse, stickMode, STICK_MODES, throttleStick, useJoy, useStickRoles, VIRTUAL_KEY, withStickMode, type Profile, type Roles, type StickMode } from "../lib/joystick";
import { openSetup } from "../views/SetupView";
import { SlideToConfirm } from "./SlideToConfirm";
import { Item, MenuBox, Sep } from "./GadgetMenu";
import { isMobile, isPhone } from "../lib/platform";
import { ORDER, VERTICAL, anchorCss, useFloating } from "../lib/placement";

type Vals = [number, number, number, number];

const BASE_SIZE = 148;
const KNOB = 26;
export const STICK_SCALES = [0.8, 1, 1.25] as const;
export const STICK_OPACITIES = [0.35, 0.65, 1] as const;
// On a phone they fit under the small view, in the corner where the thumbs are.
const STICK_BOTTOM = isPhone ? 10 : 24;
const STICK_INSET_L = isPhone ? 10 : 24;
const STICK_INSET_R = isMobile ? 76 : 64; // clear of the map and flight buttons on the right
const BAR_BOTTOM = 20;

export function VirtualSticks({ bottom }: { bottom: number }) {
  const { t } = useTranslation();
  const throttleCentre = useApp((s) => s.settings.virtualThrottleCentre);
  const scale = useApp((s) => s.settings.virtualStickScale ?? 1);
  const opacity = useApp((s) => s.settings.virtualStickOpacity ?? 1);
  const setSettings = useApp((s) => s.setSettings);
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const closeMenu = useCallback(() => setMenu(null), []);
  // The on-screen profile: which stick is the throttle and what each one does.
  const [profile, setProfile] = useState<Profile | null>(null);
  const loadProfile = useCallback(() => {
    if (inTauri) void joy.profile(VIRTUAL_KEY).then(setProfile).catch(() => {});
  }, []);
  useEffect(loadProfile, [loadProfile]);
  const roles = useStickRoles(profile?.output);
  const steers = useApp((s) => rollSteers(s.t?.firmware, s.t?.class));
  const thrStick = profile ? throttleStick(profile, roles) : "left";
  const openMenu = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    loadProfile();
    setMenu({ x: e.clientX, y: e.clientY });
  };
  const status = useJoy((s) => s.status);
  const confirm = useJoy((s) => s.confirmArmed === "virtual");
  const vals = useRef<Vals>([0, 0, 0, 0]);
  const sending = !!status?.enabled && status.device === VIRTUAL_KEY;
  const otherSending = !!status?.enabled && status.device !== VIRTUAL_KEY;
  // On, but the vehicle isn't driven yet: say why.
  const waiting = sending ? status.waiting : null;

  // The layout manager steps them around the readouts at the bottom of the
  // view (telemetry strip, heading-line legend, update card, toasts): anything
  // that would cover one moves up to sit just above it, at every window size.
  const leftRef = useRef<HTMLDivElement>(null);
  const rightRef = useRef<HTMLDivElement>(null);
  const barRef = useRef<HTMLDivElement>(null);
  const common = { bias: VERTICAL, dodgeTransient: true };
  const SIZE = Math.round(BASE_SIZE * (STICK_SCALES.includes(scale as never) ? scale : 1));
  const size = { w: SIZE, h: SIZE };
  const leftA = { left: STICK_INSET_L, bottom: STICK_BOTTOM };
  const rightA = { right: STICK_INSET_R, bottom: STICK_BOTTOM };
  const barA = { cx: true, bottom: BAR_BOTTOM };
  const leftAt = useFloating("stickLeft", leftRef, { anchor: leftA, size, order: ORDER.stickLeft, ...common });
  const rightAt = useFloating("stickRight", rightRef, { anchor: rightA, size, order: ORDER.stickRight, ...common });
  const barAt = useFloating("stickBar", barRef, { anchor: barA, order: ORDER.stickBar, ...common });

  // Feed the engine while shown. Background windows throttle timers to about
  // once a second, which the engine treats as the sticks going away.
  useEffect(() => {
    if (!inTauri) return;
    const send = () => void joy.virtual([...vals.current]).catch(() => {});
    send();
    const id = window.setInterval(send, 40);
    return () => {
      window.clearInterval(id);
      void joy.virtual(null).catch(() => {});
      const st = useJoy.getState().status;
      if (st?.enabled && st.device === VIRTUAL_KEY) void joy.disable();
      useJoy.setState({ confirmArmed: false });
    };
  }, []);

  return (
    <div className="absolute inset-x-0 top-0 z-650 pointer-events-none" style={{ bottom }}>
      <Stick
        boxRef={leftRef}
        style={leftAt ? { left: leftAt.x, top: leftAt.y } : anchorCss(leftA)}
        size={SIZE}
        opacity={opacity}
        help={profile ? stickHelp(t, profile, "left", roles, steers) : t("vjoy.leftHelp")}
        onMenu={openMenu}
        active={sending}
        holdY={!throttleCentre && thrStick === "left"}
        onMove={(x, y) => {
          vals.current[0] = x;
          vals.current[1] = y;
        }}
      />
      <Stick
        boxRef={rightRef}
        style={rightAt ? { left: rightAt.x, top: rightAt.y } : anchorCss(rightA)}
        size={SIZE}
        opacity={opacity}
        help={profile ? stickHelp(t, profile, "right", roles, steers) : t("vjoy.rightHelp")}
        onMenu={openMenu}
        active={sending}
        holdY={!throttleCentre && thrStick === "right"}
        onMove={(x, y) => {
          vals.current[2] = x;
          vals.current[3] = y;
        }}
      />
      <div
        ref={barRef}
        className={`absolute pointer-events-auto flex flex-col items-center gap-1.5 ${barAt?.h ? "transition-[left,top] duration-150" : ""}`}
        style={barAt ? { left: barAt.x, top: barAt.y } : anchorCss(barA)}
        onContextMenu={openMenu}
      >
        {confirm && !sending && (
          <div className="w-[250px] rounded-lg bg-black/55 backdrop-blur-xs p-1.5">
            <p className="text-[10.5px] text-warn px-1 pb-1">{t("vjoy.armedWarn")}</p>
            <SlideToConfirm
              label={t("joystick.slideTakeControl")}
              releaseLabel={t("joystick.releaseTakeControl")}
              tone="danger"
              onConfirm={() => void joyEnable(true, true)}
            />
          </div>
        )}
        <div className={`flex items-center gap-1 rounded-full bg-black/45 backdrop-blur-xs border border-white/15 p-0.5 ${isPhone && !sending && !otherSending ? "" : "ps-2.5"}`}>
          {/* A phone's sticks leave no room for the name; who else has control still shows. */}
          <span hidden={isPhone && !sending && !otherSending} className={`text-[11px] font-semibold ${waiting ? "text-warn" : sending ? "text-primary" : "text-white/75"}`}>
            {waiting ? joyWaitText(waiting, status?.vehicle) : sending ? t("vjoy.inControl") : otherSending ? t("vjoy.otherInUse") : t("vjoy.title")}
          </span>
          {sending ? (
            <button className="h-6 px-3 rounded-full bg-bad text-white text-[11px] font-semibold hover:brightness-110" onClick={() => void run(joy.disable())}>
              {t("vjoy.release")}
            </button>
          ) : (
            <button
              data-action
              data-touch
              className="h-6 px-3 rounded-full bg-primary text-primary-fg text-[11px] font-semibold hover:brightness-110 disabled:opacity-40"
              disabled={otherSending}
              title={t("vjoy.takeHelp")}
              onClick={() => void joyEnable(false, true)}
            >
              {t("vjoy.take")}
            </button>
          )}
          <button
            data-touch
            className="h-6 w-6 grid place-items-center rounded-full text-white/70 hover:text-white"
            title={t("vjoy.menu")}
            aria-label={t("vjoy.menu")}
            aria-haspopup="menu"
            onClick={(e) => {
              const r = e.currentTarget.getBoundingClientRect();
              loadProfile();
              setMenu({ x: r.left, y: r.bottom + 4 });
            }}
          >
            <Settings2 size={13} />
          </button>
          <button className="h-6 w-6 grid place-items-center rounded-full text-white/70 hover:text-white" title={t("vjoy.hide")} onClick={() => setSettings({ virtualSticks: false })}>
            <X size={13} />
          </button>
        </div>
      </div>
      {menu && (
        <SticksMenu
          at={menu}
          onClose={closeMenu}
          profile={profile}
          setProfile={(p) => {
            setProfile(p);
            void run(joy.setProfile(VIRTUAL_KEY, p));
          }}
          roles={roles}
          sending={sending}
          otherSending={otherSending}
        />
      )}
    </div>
  );
}


/** "Throttle (up and down) and yaw (left and right)", from the profile. `steers`: the roll stick steers (rovers, boats). */
export function stickHelp(t: TFunction, p: Profile, side: "left" | "right", roles: Roles, steers = false): string {
  const name = (axis: string) => {
    const u = stickAxisUse(p, axis, roles);
    if (!u) return t("vjoy.role.none");
    return u.startsWith("ch") ? t("vjoy.role.ch", { n: u.slice(2) }) : t(`vjoy.role.${steers && u === "roll" ? "steering" : u}`);
  };
  const [x, y] = side === "left" ? ["a0", "a1"] : ["a2", "a3"];
  const s = t("vjoy.stickHelp", { y: name(y), x: name(x) });
  return s.charAt(0).toUpperCase() + s.slice(1);
}

function SticksMenu({
  at,
  onClose,
  profile,
  setProfile,
  roles,
  sending,
  otherSending,
}: {
  at: { x: number; y: number };
  onClose: () => void;
  profile: Profile | null;
  setProfile: (p: Profile) => void;
  roles: Roles;
  sending: boolean;
  otherSending: boolean;
}) {
  const { t } = useTranslation();
  const s = useApp((st) => st.settings);
  const setSettings = useApp((st) => st.setSettings);
  const mode = profile ? stickMode(profile, roles) : null;
  // Moving roles between sticks, or a throttle that springs to centre, while
  // the sticks fly the vehicle would jump the throttle: release first.
  const locked = sending;
  const scale = s.virtualStickScale ?? 1;
  const opacity = s.virtualStickOpacity ?? 1;
  return (
    <MenuBox at={at} label={t("vjoy.menu")} onClose={onClose} returnFocus={() => {}}>
      <div className="px-3 pt-0.5 pb-1 text-[10.5px] text-dim truncate">{t("vjoy.title")}</div>
      <Heading>{t("vjoy.stickMode")}</Heading>
      <Seg
        label={t("vjoy.stickMode")}
        options={STICK_MODES.map((m) => ({ value: m, label: String(m), title: t(`vjoy.modeHelp.${m}`) }))}
        value={mode}
        disabled={locked || !profile}
        onPick={(m: StickMode) => profile && setProfile(withStickMode(profile, m, roles))}
      />
      {profile && mode === null && <p className="px-3 pb-1 text-[10.5px] text-dim">{t("vjoy.customMap")}</p>}
      <Heading>{t("vjoy.throttle")}</Heading>
      <Seg
        label={t("vjoy.throttle")}
        options={[
          { value: true, label: t("vjoy.throttleSpring"), title: t("vjoy.throttleCentre") },
          { value: false, label: t("vjoy.throttleHold"), title: t("vjoy.throttleHoldHelp") },
        ]}
        value={s.virtualThrottleCentre}
        disabled={locked}
        onPick={(v: boolean) => setSettings({ virtualThrottleCentre: v })}
      />
      {locked && <p className="px-3 pb-1 text-[10.5px] text-warn">{t("vjoy.releaseFirst")}</p>}
      <Heading>{t("vjoy.size")}</Heading>
      <Seg
        label={t("vjoy.size")}
        options={[
          { value: 0.8, label: t("vjoy.sizeS") },
          { value: 1, label: t("vjoy.sizeM") },
          { value: 1.25, label: t("vjoy.sizeL") },
        ]}
        value={scale}
        onPick={(v: number) => setSettings({ virtualStickScale: v })}
      />
      <Heading>{t("vjoy.opacity")}</Heading>
      <Seg
        label={t("vjoy.opacity")}
        options={[
          { value: 0.35, label: t("vjoy.opacityFaint") },
          { value: 0.65, label: t("vjoy.opacityHalf") },
          { value: 1, label: t("vjoy.opacityFull") },
        ]}
        value={opacity}
        onPick={(v: number) => setSettings({ virtualStickOpacity: v })}
      />
      <Sep />
      <Item
        icon={Gamepad2}
        disabled={sending}
        onClick={() => {
          onClose();
          // Picking the device stops a joystick that is sending, so only
          // pick it when nothing else is in control.
          const pick = otherSending ? Promise.resolve() : joy.select(VIRTUAL_KEY);
          void run(pick.then(() => openSetup("joystick")));
        }}
      >
        {t("vjoy.configure")}
      </Item>
      <Item
        icon={EyeOff}
        onClick={() => {
          onClose();
          setSettings({ virtualSticks: false });
        }}
      >
        {t("vjoy.hide")}
      </Item>
    </MenuBox>
  );
}

function Heading({ children }: { children: React.ReactNode }) {
  return <div className="px-3 pt-1.5 pb-1 text-[10px] font-semibold uppercase tracking-wider text-dim">{children}</div>;
}

function Seg<V extends string | number | boolean>({
  label,
  options,
  value,
  disabled,
  onPick,
}: {
  label: string;
  options: { value: V; label: string; title?: string }[];
  value: V | null;
  disabled?: boolean;
  onPick: (v: V) => void;
}) {
  return (
    <div className="px-2 pb-1">
      <div className="seg w-full" role="group" aria-label={label}>
        {options.map((o) => (
          <button
            key={String(o.value)}
            role="menuitemradio"
            aria-checked={value === o.value}
            className="flex-1 disabled:opacity-40"
            data-on={value === o.value}
            tabIndex={-1}
            disabled={disabled}
            title={o.title}
            onClick={() => value !== o.value && onPick(o.value)}
          >
            {o.label}
          </button>
        ))}
      </div>
    </div>
  );
}

function Stick({
  boxRef,
  style,
  size: SIZE,
  opacity,
  help,
  onMenu,
  active,
  holdY = false,
  onMove,
}: {
  boxRef: RefObject<HTMLDivElement | null>;
  style: React.CSSProperties;
  size: number;
  opacity: number;
  help: string;
  onMenu: (e: React.MouseEvent) => void;
  active: boolean;
  holdY?: boolean;
  onMove: (x: number, y: number) => void;
}) {
  const R = (SIZE - KNOB) / 2;
  const knob = useRef<HTMLDivElement>(null);
  const pointer = useRef<number | null>(null);
  const pos = useRef({ x: 0, y: 0 });

  const place = (x: number, y: number) => {
    pos.current = { x, y };
    if (knob.current) knob.current.style.transform = `translate(${x * R}px, ${-y * R}px)`;
    onMove(x, y);
  };

  const fromEvent = (e: React.PointerEvent<HTMLDivElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    let dx = (e.clientX - (r.left + r.width / 2)) / R;
    let dy = -(e.clientY - (r.top + r.height / 2)) / R;
    const d = Math.hypot(dx, dy);
    if (d > 1) {
      dx /= d;
      dy /= d;
    }
    place(dx, dy);
  };

  const release = () => {
    pointer.current = null;
    // Sticks spring back; a throttle that holds keeps its height.
    place(0, holdY ? pos.current.y : 0);
  };

  // A stick that stops being a held throttle (throttle set to spring back, or
  // moved to the other stick by a mode change) returns to centre at once, so
  // its old height never becomes a pitch or throttle command later.
  useEffect(() => {
    if (!holdY && pointer.current === null && (pos.current.x !== 0 || pos.current.y !== 0)) place(0, 0);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [holdY]);

  // Losing the window (alt-tab, a dialog) never leaves a stick deflected.
  useEffect(() => {
    const onBlur = () => pointer.current !== null && release();
    window.addEventListener("blur", onBlur);
    return () => window.removeEventListener("blur", onBlur);
  });

  return (
    <div
      ref={boxRef}
      data-action
      data-held
      className={`absolute pointer-events-auto transition-[left,top] duration-150 touch-none select-none rounded-full border-2 ${
        active ? "border-primary/80 bg-primary/10" : "border-white/55 bg-white/10"
      } backdrop-blur-[1.5px] shadow-[0_0_0_1px_rgba(0,0,0,.25)]`}
      style={{ width: SIZE, height: SIZE, opacity, ...style }}
      title={help}
      onContextMenu={onMenu}
      onPointerDown={(e) => {
        // Only the main button moves a stick; right-click opens the menu.
        if (pointer.current !== null || (e.pointerType === "mouse" && e.button !== 0)) return;
        pointer.current = e.pointerId;
        e.currentTarget.setPointerCapture(e.pointerId);
        fromEvent(e);
      }}
      onPointerMove={(e) => e.pointerId === pointer.current && fromEvent(e)}
      onPointerUp={(e) => e.pointerId === pointer.current && release()}
      onPointerCancel={(e) => e.pointerId === pointer.current && release()}
      onLostPointerCapture={(e) => e.pointerId === pointer.current && release()}
      onDoubleClick={() => holdY && place(pos.current.x, 0)}
    >
      <div className={`absolute inset-[22%] rounded-full border-2 pointer-events-none ${active ? "border-primary/60" : "border-white/45"}`} />
      {holdY && <div className="absolute start-[30%] end-[30%] top-1/2 h-px bg-white/40 pointer-events-none" />}
      <div
        ref={knob}
        className={`absolute rounded-full border pointer-events-none ${active ? "bg-primary border-white/80" : "bg-white/85 border-black/30"} shadow-md`}
        style={{ width: KNOB, height: KNOB, left: (SIZE - KNOB) / 2 - 2, top: (SIZE - KNOB) / 2 - 2 }}
      />
    </div>
  );
}
