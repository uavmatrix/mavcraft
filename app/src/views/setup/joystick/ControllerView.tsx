// Joystick page, controller view: a drawing of the device (gamepad, flight
// stick, RC transmitter, or a plain layout built from what it reports) with
// each input's job written beside it. Press a button or move a stick, or
// click it, to edit it in the bar below. Channels sit in a compact list on
// the right. Live values are drawn straight into the DOM, once per frame.
import { useMemo, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Crosshair, X } from "lucide-react";
import { actionLabel, CHANNELS, defaultHold, detectAxis, type ButtonBinding, type ChannelMap, type InputView, type Profile, type Source } from "../../../lib/joystick";
import { channelButtonUses, channelOfAxis, gimbalUse, inputOn, normalizeAxis, partsFor, setAxisTarget, shapeValue, type Drawing, type PartMap } from "../../../lib/joystickLayout";
import { STICKS, useStickName } from "../../../lib/stickName";
import { ActionParams, ActionSelect, ButtonsSource, NumInput, PctInput, uniq, useCalibration, useFrame, type LiveApi } from "./shared";

type Update = (fn: (p: Profile) => Profile) => void;
type In = Pick<InputView, "id" | "label">;
type Sel = { type: "input"; id: string } | { type: "channel"; ch: number };

interface Props {
  api: LiveApi;
  profile: Profile;
  update: Update;
  label: (id: string) => string;
  drawing: Drawing;
  axes: In[];
  buttons: In[];
}

const HAT = new Set(["DPadX", "DPadY", "HatX", "HatY"]);
const isAxisId = (id: string) => id.startsWith("a") && !/[+-]$/.test(id);

export function ControllerView({ api, profile, update, label, drawing, axes, buttons }: Props) {
  const { t } = useTranslation();
  const map = useMemo(() => partsFor(drawing, axes, buttons), [drawing, axes, buttons]);
  const [sel, setSel] = useState<Sel | null>(null);
  const cal = useCalibration(api, profile, update);
  const root = useRef<HTMLDivElement>(null);
  const prev = useRef<Record<string, number>>({});
  // Axes back near the middle since they last picked themselves; one picks itself on reaching an end.
  const armed = useRef(new Set<string>());
  const lastPick = useRef(0);
  const roles = api.snap?.roles ?? [0, 1, 2, 3];
  const hatIds = useMemo(() => new Set(axes.filter((a) => HAT.has(a.label)).map((a) => a.id)), [axes]);

  const stickName = useStickName();
  const roleName = (ch: number) => {
    const r = roles.indexOf(ch);
    return r >= 0 ? stickName(STICKS[r]) : "";
  };
  const chName = (ch: number) => (roleName(ch) ? `${roleName(ch)} · CH${ch + 1}` : `CH${ch + 1}`);

  /** What an input does, in a few words; null when it does nothing yet. */
  const job = (id: string): string | null => {
    if (isAxisId(id)) {
      const parts: string[] = [];
      const ch = channelOfAxis(profile, id);
      if (ch >= 0) parts.push(chName(ch) + (profile.channels[ch].reverse ? ` · ${t("joystick.map.rev")}` : ""));
      const g = gimbalUse(profile, id);
      if (g) parts.push(t(`joystick.map.gimbal.${g}`));
      // Actions and channel buttons on either end of the axis.
      for (const [end, sign] of [["+", "+"], ["−", "-"]] as const) {
        const j = job(`${id}${sign}`);
        if (j) parts.push(`${end} ${j}`);
      }
      return parts.length ? parts.join(" · ") : null;
    }
    const b = profile.buttons.find((x) => x.input === id);
    const parts: string[] = [];
    if (b && b.action.type !== "none") parts.push(actionLabel(b.action) + (b.hold_ms ? ` · ${t("joystick.map.hold", { s: b.hold_ms / 1000 })}` : ""));
    for (const u of channelButtonUses(profile, id)) parts.push(`CH${u.ch + 1} ${t(`joystick.map.${u.dir}`)}`);
    return parts.length ? parts.join(" · ") : null;
  };

  const select = (s: Sel) => {
    lastPick.current = performance.now();
    setSel(s);
  };
  const selId = sel?.type === "input" ? sel.id : null;
  const selCh = sel?.type === "channel" ? sel.ch : selId && isAxisId(selId) ? channelOfAxis(profile, selId) : -1;

  // Live: pressed buttons, stick and axis positions, channel bars, and
  // selecting whatever was just pressed or pushed.
  const nVisible = useRef(8);
  useFrame(api, (l) => {
    const el = root.current;
    if (!el) return;
    const v: Record<string, number> = {};
    for (const a of l.axes) v[a.id] = a.value;
    for (const b of l.buttons) v[b.id] = b.value;
    el.querySelectorAll<HTMLElement | SVGElement>("[data-btn]").forEach((n) => {
      n.dataset.on = String(inputOn(n.dataset.btn!, v));
    });
    el.querySelectorAll<SVGElement>("[data-stick]").forEach((n) => {
      const r = Number(n.dataset.r ?? 18);
      const x = v[n.dataset.x ?? ""] ?? 0;
      const y = v[n.dataset.y ?? ""] ?? 0;
      n.setAttribute("transform", `translate(${(x * r).toFixed(1)} ${(-y * r).toFixed(1)})`);
    });
    el.querySelectorAll<HTMLElement | SVGElement>("[data-axis]").forEach((n) => {
      const a = Math.max(-1, Math.min(1, v[n.dataset.axis!] ?? 0));
      const r = Number(n.dataset.r ?? 10);
      switch (n.dataset.kind) {
        case "slide":
          n.setAttribute("transform", `translate(0 ${(-a * r).toFixed(1)})`);
          break;
        case "knob":
          n.setAttribute("transform", `rotate(${(a * 135).toFixed(0)} ${n.dataset.cx} ${n.dataset.cy})`);
          break;
        case "twist":
          n.setAttribute("transform", `rotate(${(a * 25).toFixed(1)} ${n.dataset.cx} ${n.dataset.cy})`);
          break;
        case "fill":
          n.style.opacity = String(0.15 + 0.85 * ((a + 1) / 2));
          break;
        default:
          (n as HTMLElement).style.left = `${50 + Math.min(a, 0) * 50}%`;
          (n as HTMLElement).style.width = `${Math.abs(a) * 50}%`;
      }
    });
    el.querySelectorAll<HTMLElement>("[data-val]").forEach((n) => {
      n.textContent = (v[n.dataset.val!] ?? 0).toFixed(2);
    });
    for (let i = 0; i < nVisible.current; i++) {
      const bar = el.querySelector<HTMLElement>(`[data-chbar="${i}"]`);
      const nv = l.norm[i];
      if (bar) {
        bar.style.display = nv === null || nv === undefined ? "none" : "block";
        if (nv !== null && nv !== undefined) {
          bar.style.left = `${50 + Math.min(nv, 0) * 50}%`;
          bar.style.width = `${Math.abs(nv) * 50}%`;
        }
      }
      const pwm = el.querySelector<HTMLElement>(`[data-chpwm="${i}"]`);
      if (pwm) pwm.textContent = l.pwm[i] ? String(l.pwm[i]) : "–";
    }
    // The editor's curve dot follows its axis.
    const dot = el.querySelector<SVGElement>("[data-curve-dot]");
    if (dot) {
      const src = dot.dataset.curveDot!;
      const raw = v[src] ?? 0;
      const x = src.startsWith("a") ? normalizeAxis(raw, profile.cal[src]) : Math.max(0, Math.min(1, raw)) * 2 - 1;
      const y = shapeValue(x, Number(dot.dataset.expo), Number(dot.dataset.dz), dot.dataset.rev === "true");
      dot.setAttribute("cx", String((x + 1) * 0.5 * Number(dot.dataset.w)));
      dot.setAttribute("cy", String((1 - (y + 1) * 0.5) * Number(dot.dataset.h)));
    }
    // Pick what was just used, unless calibrating or something was picked a moment ago.
    if (cal.phase === "idle" && performance.now() - lastPick.current > 700) {
      let hit: string | null = null;
      for (const b of l.buttons) if (b.value > 0.5 && (prev.current[b.id] ?? 0) <= 0.5) hit = b.id;
      if (!hit)
        for (const a of l.axes) {
          const was = prev.current[a.id] ?? a.value;
          if (hatIds.has(a.id)) {
            if (Math.abs(was) < 0.5 && Math.abs(a.value) > 0.5) hit = `${a.id}${a.value > 0 ? "+" : "-"}`;
          } else if (Math.abs(a.value) < 0.5) armed.current.add(a.id);
          else if (Math.abs(a.value) > 0.85 && armed.current.has(a.id)) {
            armed.current.delete(a.id);
            hit = a.id;
          }
        }
      if (hit && !(sel?.type === "input" && sel.id === hit)) select({ type: "input", id: hit });
    }
    prev.current = v;
  });

  const ctx: DrawCtx = {
    map,
    sel: selId,
    select: (id) => select({ type: "input", id }),
    job,
    glyph: (id) => glyphFor(id, map, label),
    name: (id) => `${label(id)}: ${job(id) ?? t("joystick.map.bind")}`,
  };

  return (
    <div ref={root} className="flex flex-wrap gap-3 px-3 items-start">
      <div className="rounded-lg border border-line bg-panel flex-[1_1_820px] max-w-[1080px] min-w-0">
        <div className="px-3 pt-2 flex items-center gap-2">
          <h6 className="text-[10.5px] font-semibold uppercase tracking-wider text-dim flex-1">{t("joystick.map.controller")}</h6>
          {cal.phase !== "idle" && <span className="text-[11px] text-primary">{t(cal.phase === "travel" ? "joystick.cal.travelHelp" : "joystick.cal.centerHelp")}</span>}
          {cal.phase === "idle" && (
            <button className="btn h-6 px-2 text-[11px]" disabled={!axes.length || cal.sending} title={cal.sending ? t("joystick.cal.stopFirst") : undefined} onClick={cal.start}>
              {t("joystick.cal.start")}
            </button>
          )}
          {cal.phase === "travel" && (
            <button className="btn btn-primary h-6 px-2 text-[11px]" onClick={() => cal.setPhase("center")}>
              {t("joystick.cal.next")}
            </button>
          )}
          {cal.phase === "center" && (
            <button className="btn btn-primary h-6 px-2 text-[11px]" onClick={cal.finish}>
              {t("joystick.cal.finish")}
            </button>
          )}
          {cal.phase !== "idle" && (
            <button className="btn btn-ghost h-6 px-1.5" onClick={() => cal.setPhase("idle")} title={t("common.cancel")}>
              <X size={12} />
            </button>
          )}
        </div>
        {drawing === "plain" ? <PlainLayout axes={axes} buttons={buttons} ctx={ctx} label={label} /> : <DrawingSvg drawing={drawing} ctx={ctx} />}
        {drawing !== "plain" && map.extra.length > 0 && (
          <div className="px-3 pb-2 flex flex-wrap items-center gap-1.5">
            <span className="text-[10.5px] text-dim me-1">{t("joystick.map.other")}</span>
            {map.extra.map((id) => (
              <button
                key={id}
                data-btn={isAxisId(id) ? undefined : id}
                data-sel={selId === id}
                onClick={() => select({ type: "input", id })}
                className="joy-chip"
                title={label(id)}
              >
                <b>{label(id)}</b>
                <span>{job(id) ?? t("joystick.map.bind")}</span>
              </button>
            ))}
          </div>
        )}
        <Editor api={api} sel={sel} setSel={setSel} profile={profile} update={update} label={label} axes={axes} buttons={buttons} chName={chName} glyph={ctx.glyph} />
      </div>
      <ChannelList
        profile={profile}
        label={label}
        roleName={roleName}
        selCh={selCh}
        onPick={(ch) => select({ type: "channel", ch })}
        onCount={(n) => (nVisible.current = n)}
      />
    </div>
  );
}

// ---------------------------------------------------------------- drawings

interface DrawCtx {
  map: PartMap;
  sel: string | null;
  select: (id: string) => void;
  job: (id: string) => string | null;
  glyph: (id: string) => string;
  /** Accessible name: the input and what it does. */
  name: (id: string) => string;
}

/** Click, Enter or Space on a drawn part opens it in the editor. */
const pressable = (c: DrawCtx, id: string) => ({
  role: "button",
  tabIndex: 0,
  "aria-label": c.name(id),
  onClick: () => c.select(id),
  onKeyDown: (e: React.KeyboardEvent) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      c.select(id);
    }
  },
});

/** Short tag for an input in a callout: the part's name on the drawing, or its number. */
function glyphFor(id: string, map: PartMap, label: (id: string) => string): string {
  const part = Object.entries(map.parts).find(([, v]) => v === id)?.[0];
  if (part && GLYPH[part]) return GLYPH[part];
  const m = label(id).match(/(\d+)([+−]?)/);
  return m ? m[1] + m[2] : "•";
}

const GLYPH: Record<string, string> = {
  lsX: "↔", lsY: "↕", rsX: "↔", rsY: "↕", fx: "↔", fy: "↕", twist: "⟲", throttle: "⇕",
  lt: "LT", rt: "RT", lb: "LB", rb: "RB", a: "A", b: "B", x: "X", y: "Y",
  back: "◧", start: "☰", guide: "◉", lsb: "LS", rsb: "RS",
  du: "↑", dr: "→", dd: "↓", dl: "←", hu: "↑", hr: "→", hd: "↓", hl: "←",
  trigger: "1", b2: "2", b3: "3", b4: "4", b5: "5", b6: "6",
  k1: "K1", k2: "K2", sl1: "S1", sl2: "S2",
};

interface Callout {
  side: "L" | "R";
  y: number;
  at: [number, number];
  rows: { part: string; glyph?: string }[];
}

interface Spec {
  h: number;
  body: (c: DrawCtx) => ReactNode;
  callouts: Callout[];
}

const W = 1000;
const CW = 196;

/** Stack callouts on each side in order, never overlapping. */
function place(callouts: { side: "L" | "R"; y: number; h: number }[], minH: number): { ys: number[]; h: number } {
  const ys = callouts.map((c) => c.y);
  let bottom = minH;
  for (const side of ["L", "R"] as const) {
    const idx = callouts.map((c, i) => [c, i] as const).filter(([c]) => c.side === side).sort((a, b) => a[0].y - b[0].y);
    let next = 6;
    for (const [c, i] of idx) {
      ys[i] = Math.max(c.y, next);
      next = ys[i] + c.h + 6;
    }
    bottom = Math.max(bottom, next + 4);
  }
  return { ys, h: bottom };
}

function DrawingSvg({ drawing, ctx }: { drawing: Exclude<Drawing, "plain">; ctx: DrawCtx }) {
  const { t } = useTranslation();
  const spec = SPECS[drawing];
  const shown = spec.callouts
    .map((c) => ({ ...c, rows: c.rows.filter((r) => ctx.map.parts[r.part]) }))
    .filter((c) => c.rows.length > 0);
  const { ys, h } = place(
    shown.map((c) => ({ side: c.side, y: c.y, h: 20 * c.rows.length + 4 })),
    spec.h,
  );
  return (
    <svg className="joy-draw block w-full" viewBox={`0 0 ${W} ${h}`}>
      {shown.map((c, i) => {
        const hh = 20 * c.rows.length + 4;
        const edge = c.side === "L" ? 4 + CW : W - 4 - CW;
        const mid = c.side === "L" ? edge + 14 : edge - 14;
        const on = c.rows.some((r) => ctx.map.parts[r.part] === ctx.sel);
        return <path key={`l${i}`} className="joy-lead" data-sel={on} d={`M${edge} ${ys[i] + hh / 2} L${mid} ${ys[i] + hh / 2} L${c.at[0]} ${c.at[1]}`} />;
      })}
      {shown.map((c, i) => (
        <circle key={`d${i}`} className="joy-anchor" cx={c.at[0]} cy={c.at[1]} r={2.5} />
      ))}
      {spec.body(ctx)}
      {shown.map((c, i) => {
        const hh = 20 * c.rows.length + 4;
        const x = c.side === "L" ? 4 : W - 4 - CW;
        const on = c.rows.some((r) => ctx.map.parts[r.part] === ctx.sel);
        return (
          <foreignObject key={`c${i}`} x={x} y={ys[i]} width={CW} height={hh}>
            <div className="joy-callout" data-sel={on} data-side={c.side}>
              {c.rows.map((r) => {
                const id = ctx.map.parts[r.part];
                const job = ctx.job(id);
                return (
                  <button key={r.part} className="joy-row" data-sel={ctx.sel === id} onClick={() => ctx.select(id)} title={id}>
                    <span className="joy-key" data-btn={isAxisId(id) ? undefined : id}>
                      {r.glyph ?? ctx.glyph(id)}
                    </span>
                    <span className={job ? "" : "text-dim"}>{job ?? t("joystick.map.bind")}</span>
                  </button>
                );
              })}
            </div>
          </foreignObject>
        );
      })}
    </svg>
  );
}

// Helpers for drawing parts. A part only appears if the device has it.
const part = (c: DrawCtx, name: string, el: (id: string, sel: boolean) => ReactNode) => {
  const id = c.map.parts[name];
  return id ? (
    <g key={name} {...pressable(c, id)}>
      {el(id, c.sel === id)}
    </g>
  ) : null;
};
const roundBtn = (c: DrawCtx, name: string, x: number, y: number, text: string, r = 11) =>
  part(c, name, (id, sel) => (
    <>
      <circle className="joy-part" data-btn={id} data-sel={sel} cx={x} cy={y} r={r} />
      <text className="joy-text" x={x} y={y + 3.5} textAnchor="middle">
        {text}
      </text>
    </>
  ));
/** A stick: ring, and a cap that moves with its two axes. */
function stick(c: DrawCtx, xPart: string, yPart: string, cx: number, cy: number, r = 27, square = false) {
  const xi = c.map.parts[xPart];
  const yi = c.map.parts[yPart];
  if (!xi && !yi) return null;
  const sel = c.sel !== null && (c.sel === xi || c.sel === yi);
  return (
    <g key={`${xPart}${yPart}`} {...pressable(c, (yi ?? xi)!)}>
      {square ? (
        <rect className="joy-well" data-sel={sel} x={cx - r} y={cy - r} width={r * 2} height={r * 2} rx={8} />
      ) : (
        <circle className="joy-well" data-sel={sel} cx={cx} cy={cy} r={r} />
      )}
      <line className="joy-cross" x1={cx - r + 5} y1={cy} x2={cx + r - 5} y2={cy} />
      <line className="joy-cross" x1={cx} y1={cy - r + 5} x2={cx} y2={cy + r - 5} />
      <g data-stick="" data-x={xi} data-y={yi} data-r={r * 0.62}>
        <circle className="joy-cap" cx={cx} cy={cy} r={r * 0.45} />
      </g>
    </g>
  );
}

const GP_S = 1.3;
const GP = (x: number, y: number): [number, number] => [162 + x * GP_S, 40 + y * GP_S];

const SPECS: Record<Exclude<Drawing, "plain">, Spec> = {
  gamepad: {
    h: 520,
    body: (c) => (
      <g transform={`translate(162 40) scale(${GP_S})`}>
        {part(c, "lt", (id, sel) => (
          <>
            <rect className="joy-part" data-btn={isAxisId(id) ? undefined : id} data-sel={sel} x={120} y={-6} width={50} height={24} rx={8} />
            {isAxisId(id) && <rect className="joy-fill" data-axis={id} data-kind="fill" x={120} y={-6} width={50} height={24} rx={8} />}
            <text className="joy-text" x={145} y={10} textAnchor="middle">LT</text>
          </>
        ))}
        {part(c, "rt", (id, sel) => (
          <>
            <rect className="joy-part" data-btn={isAxisId(id) ? undefined : id} data-sel={sel} x={350} y={-6} width={50} height={24} rx={8} />
            {isAxisId(id) && <rect className="joy-fill" data-axis={id} data-kind="fill" x={350} y={-6} width={50} height={24} rx={8} />}
            <text className="joy-text" x={375} y={10} textAnchor="middle">RT</text>
          </>
        ))}
        {part(c, "lb", (id, sel) => (
          <>
            <path className="joy-part" data-btn={id} data-sel={sel} d="M100 52 Q102 34 125 32 L175 32 Q190 34 190 52 Z" />
            <text className="joy-text" x={145} y={48} textAnchor="middle">LB</text>
          </>
        ))}
        {part(c, "rb", (id, sel) => (
          <>
            <path className="joy-part" data-btn={id} data-sel={sel} d="M420 52 Q418 34 395 32 L345 32 Q330 34 330 52 Z" />
            <text className="joy-text" x={375} y={48} textAnchor="middle">RB</text>
          </>
        ))}
        <path className="joy-body" d="M130 62 C92 62 64 82 54 120 L24 262 C14 312 44 344 84 334 C114 326 134 296 164 266 L204 232 L316 232 L356 266 C386 296 406 326 436 334 C476 344 506 312 496 262 L466 120 C456 82 428 62 390 62 Z" />
        {stick(c, "lsX", "lsY", 150, 120)}
        {stick(c, "rsX", "rsY", 325, 190)}
        {part(c, "lsb", (id, sel) => <circle className="joy-ring" data-btn={id} data-sel={sel} cx={150} cy={120} r={30} />)}
        {part(c, "rsb", (id, sel) => <circle className="joy-ring" data-btn={id} data-sel={sel} cx={325} cy={190} r={30} />)}
        {(["du", "dr", "dd", "dl"] as const).map((p, i) =>
          part(c, p, (id, sel) => (
            <rect
              className="joy-part"
              data-btn={id}
              data-sel={sel}
              x={195 + [0, 12, 0, -12][i] - 8}
              y={190 + [-12, 0, 12, 0][i] - 8}
              width={16}
              height={16}
              rx={3}
            />
          )),
        )}
        {part(c, "back", (id, sel) => <rect className="joy-part" data-btn={id} data-sel={sel} x={214} y={113} width={22} height={13} rx={6} />)}
        {part(c, "start", (id, sel) => <rect className="joy-part" data-btn={id} data-sel={sel} x={284} y={113} width={22} height={13} rx={6} />)}
        {roundBtn(c, "guide", 260, 88, "", 10)}
        {roundBtn(c, "y", 380, 98, "Y")}
        {roundBtn(c, "x", 358, 120, "X")}
        {roundBtn(c, "b", 402, 120, "B")}
        {roundBtn(c, "a", 380, 142, "A")}
      </g>
    ),
    callouts: [
      { side: "L", y: 40, at: GP(120, 6), rows: [{ part: "lt", glyph: "LT" }] },
      { side: "L", y: 84, at: GP(104, 47), rows: [{ part: "lb", glyph: "LB" }] },
      { side: "L", y: 170, at: GP(150, 120), rows: [{ part: "lsY" }, { part: "lsX" }] },
      { side: "L", y: 226, at: GP(150, 150), rows: [{ part: "lsb", glyph: "LS" }] },
      { side: "L", y: 262, at: GP(225, 120), rows: [{ part: "back" }, { part: "guide" }] },
      { side: "L", y: 330, at: GP(195, 190), rows: [{ part: "du" }, { part: "dr" }, { part: "dd" }, { part: "dl" }] },
      { side: "R", y: 40, at: GP(400, 6), rows: [{ part: "rt", glyph: "RT" }] },
      { side: "R", y: 84, at: GP(416, 47), rows: [{ part: "rb", glyph: "RB" }] },
      { side: "R", y: 140, at: GP(380, 98), rows: [{ part: "y", glyph: "Y" }] },
      { side: "R", y: 170, at: GP(402, 120), rows: [{ part: "b", glyph: "B" }] },
      { side: "R", y: 200, at: GP(358, 120), rows: [{ part: "x", glyph: "X" }] },
      { side: "R", y: 230, at: GP(380, 142), rows: [{ part: "a", glyph: "A" }] },
      { side: "R", y: 262, at: GP(295, 120), rows: [{ part: "start" }] },
      { side: "R", y: 360, at: GP(325, 190), rows: [{ part: "rsY" }, { part: "rsX" }] },
      { side: "R", y: 420, at: GP(325, 220), rows: [{ part: "rsb", glyph: "RS" }] },
    ],
  },
  transmitter: {
    h: 450,
    body: (c) => {
      const sw = (n: number, x: number, y: number) =>
        part(c, `sw${n}`, (id, sel) => (
          <>
            <rect className="joy-part" data-sel={sel} x={x - 8} y={y - 4} width={16} height={11} rx={2} />
            <line className="joy-lever" data-btn={id} x1={x} y1={y} x2={x + 5} y2={y - 20} />
            <text className="joy-text" x={x} y={y + 20} textAnchor="middle">{n}</text>
          </>
        ));
      const knob = (name: string, x: number, y: number) =>
        part(c, name, (id, sel) => (
          <>
            <circle className="joy-part" data-sel={sel} cx={x} cy={y} r={12} />
            <line className="joy-needle" data-axis={id} data-kind="knob" data-cx={x} data-cy={y} x1={x} y1={y} x2={x} y2={y - 10} />
          </>
        ));
      const slider = (name: string, x: number) =>
        part(c, name, (id, sel) => (
          <>
            <rect className="joy-part" data-sel={sel} x={x - 5} y={170} width={10} height={70} rx={4} />
            <rect className="joy-cap" data-axis={id} data-kind="slide" data-r={28} x={x - 7} y={200} width={14} height={10} rx={2} />
          </>
        ));
      return (
        <g transform="translate(300 30)">
          <rect className="joy-part" x={175} y={0} width={50} height={22} rx={4} />
          <path className="joy-body" d="M40 60 Q40 30 80 30 L320 30 Q360 30 360 60 L380 330 Q382 380 330 390 L70 390 Q18 380 20 330 Z" />
          {sw(1, 70, 62)}
          {sw(2, 105, 62)}
          {sw(3, 295, 62)}
          {sw(4, 330, 62)}
          {sw(5, 62, 112)}
          {sw(6, 338, 112)}
          {sw(7, 100, 112)}
          {sw(8, 300, 112)}
          {knob("k1", 150, 80)}
          {knob("k2", 250, 80)}
          <rect className="joy-screen" x={140} y={118} width={120} height={80} rx={4} />
          {slider("sl1", 27)}
          {slider("sl2", 373)}
          {stick(c, "lsX", "lsY", 95, 260, 48, true)}
          {stick(c, "rsX", "rsY", 305, 260, 48, true)}
        </g>
      );
    },
    callouts: [
      { side: "L", y: 20, at: [370, 76], rows: [{ part: "sw1" }, { part: "sw2" }] },
      { side: "L", y: 76, at: [362, 126], rows: [{ part: "sw5" }, { part: "sw7" }] },
      { side: "L", y: 132, at: [450, 110], rows: [{ part: "k1" }] },
      { side: "L", y: 180, at: [327, 235], rows: [{ part: "sl1" }] },
      { side: "L", y: 270, at: [395, 290], rows: [{ part: "lsY" }, { part: "lsX" }] },
      { side: "R", y: 20, at: [630, 76], rows: [{ part: "sw3" }, { part: "sw4" }] },
      { side: "R", y: 76, at: [638, 126], rows: [{ part: "sw6" }, { part: "sw8" }] },
      { side: "R", y: 132, at: [550, 110], rows: [{ part: "k2" }] },
      { side: "R", y: 180, at: [673, 235], rows: [{ part: "sl2" }] },
      { side: "R", y: 270, at: [605, 290], rows: [{ part: "rsY" }, { part: "rsX" }] },
    ],
  },
  flightstick: {
    h: 450,
    body: (c) => (
      <g transform="translate(330 10)">
        <path className="joy-body" d="M30 360 L310 360 Q330 360 330 380 L330 420 L10 420 L10 380 Q10 360 30 360 Z" />
        {part(c, "throttle", (id, sel) => (
          <>
            <path className="joy-part" data-sel={sel} d="M262 362 L270 290 L300 290 L300 362 Z" />
            <rect className="joy-cap" data-axis={id} data-kind="slide" data-r={22} x={272} y={316} width={26} height={12} rx={3} />
          </>
        ))}
        {c.map.base.map((id, i) => (
          <g key={id} {...pressable(c, id)}>
            <circle className="joy-part" data-btn={id} data-sel={c.sel === id} cx={36 + (i % 6) * 24} cy={378 + Math.floor(i / 6) * 22} r={8} />
            <text className="joy-text" x={36 + (i % 6) * 24} y={381 + Math.floor(i / 6) * 22} textAnchor="middle" style={{ fontSize: 8 }}>
              {i + 7}
            </text>
          </g>
        ))}
        {part(c, "twist", (id, sel) => (
          <g data-axis={id} data-kind="twist" data-cx={170} data-cy={28}>
            <path className="joy-twist" data-sel={sel} d="M95 28 A80 22 0 0 1 245 28" />
            <path className="joy-twist-head" d="M245 28 l-9 -3 l4 9 z" />
          </g>
        ))}
        {(() => {
          // The whole grip, with its buttons, leans with the stick.
          const xi = c.map.parts.fx;
          const yi = c.map.parts.fy;
          const sel = c.sel !== null && (c.sel === xi || c.sel === yi);
          return (
            <g data-stick="" data-x={xi} data-y={yi} data-r={8}>
              <path className="joy-grip" data-sel={sel} {...((yi ?? xi) ? pressable(c, (yi ?? xi)!) : {})} d="M140 360 L150 250 Q110 240 112 190 L118 80 Q122 40 170 40 Q218 40 222 80 L222 190 Q222 230 190 250 L200 360 Z" />
              {part(c, "trigger", (id, sel) => <path className="joy-part" data-btn={id} data-sel={sel} d="M118 130 Q100 140 104 165 L118 165 Z" />)}
              {(["hu", "hr", "hd", "hl"] as const).map((p, i) =>
                part(c, p, (id, sel) => (
                  <rect className="joy-part" data-btn={id} data-sel={sel} x={150 + [0, 9, 0, -9][i] - 5} y={70 + [-9, 0, 9, 0][i] - 5} width={10} height={10} rx={2} />
                )),
              )}
              {roundBtn(c, "b2", 195, 66, "2", 9)}
              {roundBtn(c, "b3", 198, 96, "3", 8)}
              {roundBtn(c, "b4", 175, 112, "4", 8)}
              {roundBtn(c, "b5", 132, 108, "5", 8)}
              {roundBtn(c, "b6", 204, 128, "6", 8)}
            </g>
          );
        })()}
      </g>
    ),
    callouts: [
      { side: "L", y: 10, at: [425, 38], rows: [{ part: "twist" }] },
      { side: "L", y: 50, at: [480, 80], rows: [{ part: "hu" }, { part: "hr" }, { part: "hd" }, { part: "hl" }] },
      { side: "L", y: 150, at: [434, 160], rows: [{ part: "trigger" }, { part: "b5" }] },
      { side: "L", y: 230, at: [450, 210], rows: [{ part: "fy" }, { part: "fx" }] },
      { side: "R", y: 30, at: [525, 76], rows: [{ part: "b2" }] },
      { side: "R", y: 70, at: [528, 106], rows: [{ part: "b3" }] },
      { side: "R", y: 110, at: [505, 122], rows: [{ part: "b4" }] },
      { side: "R", y: 150, at: [534, 138], rows: [{ part: "b6" }] },
      { side: "R", y: 320, at: [615, 330], rows: [{ part: "throttle" }] },
    ],
  },
};

/** A device we don't know: its axes as bars, its buttons as numbered keys, its hats as pads. */
function PlainLayout({ axes, buttons, ctx, label }: { axes: In[]; buttons: In[]; ctx: DrawCtx; label: (id: string) => string }) {
  const { t } = useTranslation();
  const plain = axes.filter((a) => !HAT.has(a.label));
  const hatX = axes.filter((a) => a.label === "HatX" || a.label === "DPadX");
  const hatY = axes.filter((a) => a.label === "HatY" || a.label === "DPadY");
  const hats = hatX.map((x, i) => [x, hatY[i]] as const);
  const dir = (id: string | undefined, g: string) =>
    id ? (
      <button key={id} className="joy-row" data-sel={ctx.sel === id} onClick={() => ctx.select(id)}>
        <span className="joy-key" data-btn={id}>
          {g}
        </span>
        <span className={ctx.job(id) ? "" : "text-dim"}>{ctx.job(id) ?? t("joystick.map.bind")}</span>
      </button>
    ) : null;
  return (
    <div className="px-3 pb-2 pt-1">
      {plain.length > 0 && (
        <>
          <h6 className="text-[10px] font-semibold uppercase tracking-wider text-dim mb-1.5">{t("joystick.map.axesN", { n: plain.length })}</h6>
          <div className="grid grid-cols-[repeat(auto-fill,minmax(150px,1fr))] gap-2 mb-3">
            {plain.map((a) => (
              <button key={a.id} className="joy-tile" data-sel={ctx.sel === a.id} onClick={() => ctx.select(a.id)}>
                <span className="flex items-baseline gap-1.5 mb-1.5">
                  <b className="text-[11.5px] truncate">{label(a.id)}</b>
                  <span className="flex-1" />
                  <span data-val={a.id} className="num text-[10px] text-muted" />
                </span>
                <span className="relative block h-1.5 rounded-xs bg-raised">
                  <span className="absolute top-0 bottom-0 start-1/2 w-px bg-line" />
                  <span data-axis={a.id} className="absolute top-0 bottom-0 rounded-xs bg-primary" />
                </span>
                <span className={`block mt-1.5 text-[11px] truncate ${ctx.job(a.id) ? "" : "text-dim"}`}>{ctx.job(a.id) ?? t("joystick.map.bind")}</span>
              </button>
            ))}
          </div>
        </>
      )}
      <div className="flex gap-6">
        {buttons.length > 0 && (
          <div className="flex-1 min-w-0">
            <h6 className="text-[10px] font-semibold uppercase tracking-wider text-dim mb-1.5">{t("joystick.map.buttonsN", { n: buttons.length })}</h6>
            <div className="flex flex-wrap gap-x-1.5 gap-y-2">
              {buttons.map((b, i) => (
                <button key={b.id} className="joy-btn-tile" data-sel={ctx.sel === b.id} onClick={() => ctx.select(b.id)} title={label(b.id)}>
                  <span className="joy-round" data-btn={b.id}>
                    {i + 1}
                  </span>
                  <span className={`text-[10.5px] truncate max-w-full ${ctx.job(b.id) ? "" : "text-dim"}`}>{ctx.job(b.id) ?? t("joystick.map.bind")}</span>
                </button>
              ))}
            </div>
          </div>
        )}
        {hats.map(([x, y], i) => (
          <div key={x.id} className="w-[200px]">
            <h6 className="text-[10px] font-semibold uppercase tracking-wider text-dim mb-1.5">{t("joystick.map.hatN", { n: i + 1 })}</h6>
            <div className="joy-callout h-auto! py-1" data-side="R">
              {dir(y ? `${y.id}+` : undefined, "↑")}
              {dir(`${x.id}+`, "→")}
              {dir(y ? `${y.id}-` : undefined, "↓")}
              {dir(`${x.id}-`, "←")}
            </div>
          </div>
        ))}
      </div>
      {plain.length + buttons.length === 0 && <p className="text-[11px] text-dim py-4">{t("joystick.moveToFind")}</p>}
    </div>
  );
}

// ---------------------------------------------------------------- editor

function Curve({ ch, axis, w = 64, h = 38 }: { ch: ChannelMap; axis?: string; w?: number; h?: number }) {
  const pts: string[] = [];
  for (let i = 0; i <= 40; i++) {
    const x = -1 + i / 20;
    const y = shapeValue(x, ch.expo, ch.deadzone, ch.reverse);
    pts.push(`${((x + 1) * 0.5 * w).toFixed(1)},${((1 - (y + 1) * 0.5) * h).toFixed(1)}`);
  }
  const dz = Math.min(0.5, ch.deadzone) * w * 0.5;
  return (
    <svg width={w} height={h} className="joy-curve shrink-0">
      <rect x={0.5} y={0.5} width={w - 1} height={h - 1} rx={3} className="joy-curve-bg" />
      {dz > 0 && <rect x={w / 2 - dz} y={0} width={dz * 2} height={h} className="joy-curve-dz" />}
      <line x1={w / 2} y1={0} x2={w / 2} y2={h} className="joy-curve-axis" />
      <line x1={0} y1={h / 2} x2={w} y2={h / 2} className="joy-curve-axis" />
      <polyline points={pts.join(" ")} className="joy-curve-line" />
      {axis && <circle r={3} data-curve-dot={axis} data-expo={ch.expo} data-dz={ch.deadzone} data-rev={ch.reverse} data-w={w} data-h={h} cx={w / 2} cy={h / 2} className="joy-curve-dot" />}
    </svg>
  );
}

interface EditorProps {
  api: LiveApi;
  sel: Sel | null;
  setSel: (s: Sel | null) => void;
  profile: Profile;
  update: Update;
  label: (id: string) => string;
  axes: In[];
  buttons: In[];
  chName: (ch: number) => string;
  glyph: (id: string) => string;
}

function Editor({ api, sel, setSel, profile, update, label, axes, buttons, chName, glyph }: EditorProps) {
  const { t } = useTranslation();
  const setCh = (i: number, patch: Partial<ChannelMap>) => update((p) => ({ ...p, channels: p.channels.map((c, j) => (j === i ? { ...c, ...patch } : c)) }));
  const wrap = (head: ReactNode, body: ReactNode) => (
    <div className="relative mx-3 mb-3 mt-1 rounded-lg border border-primary bg-primary-soft ps-2.5 pe-9 py-2 flex flex-wrap items-center gap-x-3 gap-y-1.5 min-h-[46px]">
      {head}
      {body}
      <button className="btn btn-ghost h-6 px-1.5 absolute top-2 end-2" onClick={() => setSel(null)} title={t("common.close")}>
        <X size={12} />
      </button>
    </div>
  );
  const head = (g: string, title: string, sub?: string) => (
    <div className="flex items-center gap-2 min-w-[180px]">
      <span className="joy-key joy-key-on">{g}</span>
      <div className="min-w-0">
        <div className="text-[12px] font-semibold truncate">{title}</div>
        {sub && <div className="text-[10.5px] text-dim truncate">{sub}</div>}
      </div>
    </div>
  );
  const field = (name: string, el: ReactNode) => (
    <label className="flex items-center gap-1.5 text-[11px] text-muted">
      {name}
      {el}
    </label>
  );
  const shaping = (i: number, axis?: string) => {
    const c = profile.channels[i];
    return (
      <>
        <label className="flex items-center gap-1 text-[11px]">
          <input type="checkbox" checked={c.reverse} onChange={(e) => setCh(i, { reverse: e.target.checked })} />
          {t("joystick.reverse")}
        </label>
        {c.source.type === "axis" && (
          <>
            {field(t("joystick.col.expo"), <span className="w-[48px]"><PctInput value={c.expo} max={100} onChange={(v) => setCh(i, { expo: v })} /></span>)}
            {field(t("joystick.col.dz"), <span className="w-[48px]"><PctInput value={c.deadzone} max={50} onChange={(v) => setCh(i, { deadzone: v })} /></span>)}
            <Curve ch={c} axis={axis} />
          </>
        )}
        <label className="flex items-center gap-1 text-[11px] text-muted" title={t("joystick.vehicleRange")}>
          <input type="checkbox" checked={c.vehicle_range} onChange={(e) => setCh(i, { vehicle_range: e.target.checked })} />
          {t("joystick.map.vehicleRange")}
        </label>
        {!c.vehicle_range && (
          <span className="flex items-center gap-1 text-[11px] text-muted">
            <NumInput value={c.min} onChange={(v) => setCh(i, { min: v })} />–<NumInput value={c.max} onChange={(v) => setCh(i, { max: v })} />
          </span>
        )}
      </>
    );
  };

  if (!sel) return <p className="mx-3 mb-3 mt-1 px-2.5 py-2.5 rounded-lg border border-dashed border-line text-[11.5px] text-muted text-center">{t("joystick.map.hint")}</p>;

  if (sel.type === "channel") {
    const i = sel.ch;
    const c = profile.channels[i];
    const axisIds = axes.map((a) => a.id);
    const buttonIds = buttons.map((b) => b.id);
    const value = c.source.type === "axis" ? c.source.input : c.source.type === "buttons" ? "@buttons" : "";
    return wrap(
      head(`${i + 1}`, chName(i)),
      <>
        <select
          className="input h-[24px] text-[11px] py-0 w-[200px]"
          value={value}
          onChange={(e) => {
            const v = e.target.value;
            const source: Source = v === "" ? { type: "none" } : v === "@buttons" ? { type: "buttons", up: buttonIds[0] ?? null, down: null, latch: false } : { type: "axis", input: v };
            setCh(i, { source });
          }}
        >
          <option value="">—</option>
          {axisIds.map((id) => (
            <option key={id} value={id}>
              {label(id)}
            </option>
          ))}
          <option value="@buttons">{t("joystick.fromButtons")}</option>
        </select>
        <DetectButton api={api} onHit={(id) => setCh(i, { source: { type: "axis", input: id } })} />
        {c.source.type !== "none" && shaping(i, c.source.type === "axis" ? c.source.input : undefined)}
        {c.source.type === "buttons" && (
          <div className="basis-full">
            <ButtonsSource source={c.source} ids={[...buttonIds, ...axisIds.flatMap((a) => [`${a}+`, `${a}-`])]} label={label} onChange={(s) => setCh(i, { source: s })} />
          </div>
        )}
      </>,
    );
  }

  const id = sel.id;
  if (isAxisId(id)) {
    const ch = channelOfAxis(profile, id);
    const g = gimbalUse(profile, id);
    const target = ch >= 0 ? String(ch) : g ?? "";
    return wrap(
      head(glyph(id), label(id)),
      <>
        {field(
          t("joystick.map.drives"),
          <select
            className="input h-[24px] text-[11px] py-0 w-[150px]"
            value={target}
            onChange={(e) => {
              const v = e.target.value;
              update((p) => setAxisTarget(p, id, v === "" ? null : v === "pitch" || v === "yaw" ? v : Number(v)));
            }}
          >
            <option value="">—</option>
            {Array.from({ length: CHANNELS }, (_, i) => (
              <option key={i} value={i}>
                {chName(i)}
              </option>
            ))}
            <option value="pitch">{t("joystick.map.gimbal.pitch")}</option>
            <option value="yaw">{t("joystick.map.gimbal.yaw")}</option>
          </select>,
        )}
        {ch >= 0 && shaping(ch, id)}
        {g && (
          <label className="flex items-center gap-1 text-[11px]">
            <input
              type="checkbox"
              checked={g === "pitch" ? !!profile.gimbal?.reverse_pitch : !!profile.gimbal?.reverse_yaw}
              onChange={(e) => update((p) => ({ ...p, gimbal: { ...p.gimbal!, [g === "pitch" ? "reverse_pitch" : "reverse_yaw"]: e.target.checked } }))}
            />
            {t("joystick.reverse")}
          </label>
        )}
        {/* Either end of the axis can also act as a button. */}
        <span className="basis-full flex flex-wrap items-center gap-x-5 gap-y-1">
          <BindingFields id={`${id}+`} profile={profile} update={update} prefix={t("joystick.map.endPlus")} />
          <BindingFields id={`${id}-`} profile={profile} update={update} prefix={t("joystick.map.endMinus")} />
        </span>
      </>,
    );
  }

  return wrap(head(glyph(id), label(id)), <BindingFields id={id} profile={profile} update={update} />);
}

/** Action, its settings and hold time for a button or one end of an axis; and the channels it moves. */
function BindingFields({ id, profile, update, prefix }: { id: string; profile: Profile; update: Update; prefix?: string }) {
  const { t } = useTranslation();
  const b = profile.buttons.find((x) => x.input === id);
  const setBinding = (nb: ButtonBinding | null) =>
    update((p) => {
      const rest = p.buttons.filter((x) => x.input !== id);
      return { ...p, buttons: nb ? [...rest, nb] : rest };
    });
  const uses = channelButtonUses(profile, id);
  return (
    <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
      <label className="flex items-center gap-1.5 text-[11px] text-muted">
        {prefix ?? t("joystick.col.action")}
        <ActionSelect
          action={b?.action ?? { type: "none" }}
          onChange={(a) => setBinding(a.type === "none" ? null : { input: id, action: a, hold_ms: b && b.action.type === a.type ? b.hold_ms : defaultHold(a.type) })}
        />
      </label>
      <ActionParams action={b?.action ?? { type: "none" }} onChange={(a) => b && setBinding({ ...b, action: a })} />
      {b && (
        <label className="flex items-center gap-1.5 text-[11px] text-muted">
          {t("joystick.col.hold")}
          <NumInput value={b.hold_ms} min={0} max={5000} w="w-[56px]" onChange={(v) => setBinding({ ...b, hold_ms: v })} />
          ms
        </label>
      )}
      {uses.length > 0 && <span className="text-[11px] text-muted">{t("joystick.map.alsoMoves", { what: uses.map((u) => `CH${u.ch + 1} ${t(`joystick.map.${u.dir}`)}`).join(", ") })}</span>}
      {b && (
        <button className="btn btn-ghost h-6 px-2 text-[11px]" onClick={() => setBinding(null)}>
          {t("joystick.map.clear")}
        </button>
      )}
    </span>
  );
}

/** Detect for the channel editor: the next axis moved half its travel. */
function DetectButton({ api, onHit }: { api: LiveApi; onHit: (id: string) => void }) {
  const { t } = useTranslation();
  const [on, setOn] = useState(false);
  const base = useRef<Record<string, number> | null>(null);
  useFrame(api, (l) => {
    if (!on) return;
    if (!base.current) {
      base.current = Object.fromEntries(l.axes.map((a) => [a.id, a.value]));
      return;
    }
    const hit = detectAxis(base.current, l.axes);
    if (hit) {
      setOn(false);
      onHit(hit);
    }
  });
  return (
    <button
      className={`btn h-[24px] px-1.5 ${on ? "btn-primary" : ""}`}
      title={t("joystick.detectHelp")}
      onClick={() => {
        base.current = null;
        setOn(!on);
      }}
    >
      <Crosshair size={12} />
    </button>
  );
}


// ---------------------------------------------------------------- channel list

function ChannelList({
  profile,
  label,
  roleName,
  selCh,
  onPick,
  onCount,
}: {
  profile: Profile;
  label: (id: string) => string;
  roleName: (ch: number) => string;
  selCh: number;
  onPick: (ch: number) => void;
  onCount: (n: number) => void;
}) {
  const { t } = useTranslation();
  const [all, setAll] = useState(() => profile.channels.slice(8).some((c) => c.source.type !== "none"));
  const n = all ? CHANNELS : 8;
  onCount(n);
  const src = (c: ChannelMap) =>
    c.source.type === "axis"
      ? label(c.source.input)
      : c.source.type === "buttons"
        ? uniq([c.source.up, c.source.down].filter((x): x is string => !!x)).map(label).join(" / ") || t("joystick.fromButtons")
        : "—";
  return (
    <div className="rounded-lg border border-line bg-panel flex-[0_1_400px] min-w-[340px]">
      <h6 className="px-2.5 pt-2 pb-1 text-[10.5px] font-semibold uppercase tracking-wider text-dim">{t("joystick.channels")}</h6>
      {profile.channels.slice(0, n).map((c, i) => (
        <button
          key={i}
          onClick={() => onPick(i)}
          data-sel={selCh === i}
          className="w-full grid grid-cols-[30px_64px_1fr_44px] gap-2 items-center px-2.5 py-1 border-t border-line/60 text-start hover:bg-raised data-[sel=true]:bg-primary-soft"
        >
          <span className="text-[10.5px] text-dim num">CH{i + 1}</span>
          <span className="min-w-0">
            <span className="block text-[11.5px] font-semibold truncate">{roleName(i) || (c.source.type === "none" ? "" : t("joystick.map.aux"))}</span>
            <span data-chpwm={i} className="block text-[10.5px] num text-muted" />
          </span>
          <span className="min-w-0">
            <span className="flex items-center gap-1.5 mb-1">
              <span className={`text-[11px] truncate ${c.source.type === "none" ? "text-dim" : ""}`}>{src(c)}</span>
              {c.reverse && c.source.type !== "none" && <span className="text-[9.5px] font-semibold px-1 rounded-sm bg-primary-soft text-primary">{t("joystick.map.revShort")}</span>}
            </span>
            <span className="relative block h-1.5 rounded-xs bg-raised">
              <span className="absolute top-0 bottom-0 start-1/2 w-px bg-line" />
              <span data-chbar={i} className="absolute top-0 bottom-0 rounded-xs bg-primary" />
            </span>
          </span>
          {c.source.type === "axis" ? <Curve ch={c} w={44} h={28} /> : <span />}
        </button>
      ))}
      <button className="mx-2.5 my-1.5 text-[11px] text-muted hover:text-fg" onClick={() => setAll(!all)}>
        {all ? t("joystick.fewerChannels") : t("joystick.moreChannels")}
      </button>
    </div>
  );
}
