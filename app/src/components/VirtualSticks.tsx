// On-screen joystick: two translucent thumbsticks over the Fly view (left:
// throttle and yaw, right: pitch and roll), for mouse and touch. They are a
// device in the core's joystick engine, so every safety rule applies: nothing
// is sent until "Take control", the throttle must be at centre or below, an
// armed vehicle needs a slide to confirm, and if the sticks stop being fed
// (hidden, window in the background, app frozen) output stops within half a
// second and control returns to the RC transmitter.
import { useEffect, useLayoutEffect, useReducer, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { X } from "lucide-react";
import { inTauri } from "../lib/core";
import { run } from "../lib/actions";
import { useApp } from "../lib/store";
import { joy, joyEnable, useJoy, VIRTUAL_KEY } from "../lib/joystick";
import { SlideToConfirm } from "./SlideToConfirm";
import { clearOf, useObstacles } from "../lib/obstacles";

type Vals = [number, number, number, number];

const SIZE = 148;
const KNOB = 26;
const R = (SIZE - KNOB) / 2;
const STICK_BOTTOM = 24;
const STICK_INSET_L = 24;
const STICK_INSET_R = 64; // clear of the map buttons on the right
const BAR_BOTTOM = 20;
const BAR_H = 29;

export function VirtualSticks({ bottom }: { bottom: number }) {
  const { t } = useTranslation();
  const throttleCentre = useApp((s) => s.settings.virtualThrottleCentre);
  const setSettings = useApp((s) => s.setSettings);
  const status = useJoy((s) => s.status);
  const confirm = useJoy((s) => s.confirmArmed === "virtual");
  const vals = useRef<Vals>([0, 0, 0, 0]);
  const sending = !!status?.enabled && status.device === VIRTUAL_KEY;
  const otherSending = !!status?.enabled && status.device !== VIRTUAL_KEY;

  // Step around the readouts at the bottom of the view (telemetry strip,
  // heading-line legend): anything that would cover one moves up to sit just
  // above it, so its values stay readable at every window size.
  const boxes = Object.values(useObstacles((s) => s.boxes));
  const wrap = useRef<HTMLDivElement>(null);
  const barRef = useRef<HTMLDivElement>(null);
  const [frame, setFrame] = useState({ left: 0, right: 0, floor: 0, barW: 0 });
  const [, relayout] = useReducer((n: number) => n + 1, 0);
  useLayoutEffect(() => {
    const r = wrap.current?.getBoundingClientRect();
    const next = { left: r?.left ?? 0, right: r?.right ?? 0, floor: r?.bottom ?? 0, barW: barRef.current?.offsetWidth ?? 0 };
    if ((Object.keys(next) as (keyof typeof next)[]).some((k) => Math.abs(next[k] - frame[k]) > 0.5)) setFrame(next);
  });
  useEffect(() => {
    window.addEventListener("resize", relayout);
    return () => window.removeEventListener("resize", relayout);
  }, []);
  const { left, right, floor, barW } = frame;
  const mid = (left + right) / 2;
  const barBottom = clearOf(boxes, floor, mid - barW / 2, mid + barW / 2, BAR_BOTTOM, BAR_H);
  const leftBottom = clearOf(boxes, floor, left + STICK_INSET_L, left + STICK_INSET_L + SIZE, STICK_BOTTOM, SIZE);
  const rightBottom = clearOf(boxes, floor, right - STICK_INSET_R - SIZE, right - STICK_INSET_R, STICK_BOTTOM, SIZE);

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
    <div ref={wrap} className="absolute inset-x-0 z-[650] pointer-events-none" style={{ bottom }}>
      <Stick
        side="left"
        bottom={leftBottom}
        active={sending}
        holdY={!throttleCentre}
        onMove={(x, y) => {
          vals.current[0] = x;
          vals.current[1] = y;
        }}
      />
      <Stick
        side="right"
        bottom={rightBottom}
        active={sending}
        onMove={(x, y) => {
          vals.current[2] = x;
          vals.current[3] = y;
        }}
      />
      <div className="absolute left-1/2 -translate-x-1/2 pointer-events-auto flex flex-col items-center gap-1.5 transition-[bottom] duration-150" style={{ bottom: barBottom }}>
        {confirm && !sending && (
          <div className="w-[250px] rounded-lg bg-black/55 backdrop-blur-sm p-1.5">
            <p className="text-[10.5px] text-warn px-1 pb-1">{t("vjoy.armedWarn")}</p>
            <SlideToConfirm
              label={t("joystick.slideTakeControl")}
              releaseLabel={t("joystick.releaseTakeControl")}
              tone="danger"
              onConfirm={() => void joyEnable(true, true)}
            />
          </div>
        )}
        <div ref={barRef} className="flex items-center gap-1 rounded-full bg-black/45 backdrop-blur-sm border border-white/15 p-0.5 pl-2.5">
          <span className={`text-[11px] font-semibold ${sending ? "text-primary" : "text-white/75"}`}>
            {sending ? t("vjoy.inControl") : otherSending ? t("vjoy.otherInUse") : t("vjoy.title")}
          </span>
          {sending ? (
            <button className="h-6 px-3 rounded-full bg-bad text-white text-[11px] font-semibold hover:brightness-110" onClick={() => void run(joy.disable())}>
              {t("vjoy.release")}
            </button>
          ) : (
            <button
              className="h-6 px-3 rounded-full bg-primary text-primary-fg text-[11px] font-semibold hover:brightness-110 disabled:opacity-40"
              disabled={otherSending}
              title={t("vjoy.takeHelp")}
              onClick={() => void joyEnable(false, true)}
            >
              {t("vjoy.take")}
            </button>
          )}
          <button className="h-6 w-6 grid place-items-center rounded-full text-white/70 hover:text-white" title={t("vjoy.hide")} onClick={() => setSettings({ virtualSticks: false })}>
            <X size={13} />
          </button>
        </div>
      </div>
    </div>
  );
}

function Stick({
  side,
  bottom,
  active,
  holdY = false,
  onMove,
}: {
  side: "left" | "right";
  bottom: number;
  active: boolean;
  holdY?: boolean;
  onMove: (x: number, y: number) => void;
}) {
  const { t } = useTranslation();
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

  // Losing the window (alt-tab, a dialog) never leaves a stick deflected.
  useEffect(() => {
    const onBlur = () => pointer.current !== null && release();
    window.addEventListener("blur", onBlur);
    return () => window.removeEventListener("blur", onBlur);
  });

  return (
    <div
      className={`absolute pointer-events-auto transition-[bottom] duration-150 touch-none select-none rounded-full border-2 ${
        active ? "border-primary/80 bg-primary/10" : "border-white/55 bg-white/10"
      } backdrop-blur-[1.5px] shadow-[0_0_0_1px_rgba(0,0,0,.25)]`}
      style={{ width: SIZE, height: SIZE, bottom, [side]: side === "left" ? STICK_INSET_L : STICK_INSET_R }}
      title={t(side === "left" ? "vjoy.leftHelp" : "vjoy.rightHelp")}
      onPointerDown={(e) => {
        if (pointer.current !== null) return;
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
      {holdY && <div className="absolute left-[30%] right-[30%] top-1/2 h-px bg-white/40 pointer-events-none" />}
      <div
        ref={knob}
        className={`absolute rounded-full border pointer-events-none ${active ? "bg-primary border-white/80" : "bg-white/85 border-black/30"} shadow-md`}
        style={{ width: KNOB, height: KNOB, left: (SIZE - KNOB) / 2 - 2, top: (SIZE - KNOB) / 2 - 2 }}
      />
    </div>
  );
}
