// HUD layout editor: the HUD drawn large over the window with a faint grid.
// Every element gets a frame to drag and corners to resize; clicking one opens
// its colour, opacity, background and size in the side panel. Values can be
// placed anywhere. Each vehicle type keeps its own layout; Reset, Copy to,
// Export and Import work on the type picked at the top. All HUDs (also in
// pop-out windows) follow the layout as it changes.
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import {
  Check,
  Copy,
  Download,
  Eye,
  EyeOff,
  Magnet,
  Plus,
  Redo2,
  RotateCcw,
  Trash2,
  Undo2,
  Upload,
  X,
} from "lucide-react";
import { core } from "../lib/core";
import { errorText } from "../lib/actions";
import { fieldLabel } from "../lib/fields";
import {
  ALPHA_RANGE,
  ARC_DEFAULT,
  ARC_RANGE,
  EL_PARTS,
  FONT_RANGE,
  FONT_WEIGHTS,
  LADDER_RANGE,
  LADDER_RANGE_DEFAULT,
  LADDER_STEP,
  LADDER_STEPS,
  LINE_RANGE,
  OUTLINE_DEFAULT,
  OUTLINE_RANGE,
  hasLines,
  hasText,
  type RollTicks,
  FIXED,
  GRID_X,
  GRID_Y,
  HUD_COLORS,
  HUD_ELEMENTS,
  HUD_VEHICLES,
  SIZE_RANGE,
  VALUE_PREFIX,
  addValue,
  clamp,
  currentHudVehicle,
  hasOwnLayout,
  hudBoxes,
  isValueEl,
  keepOn,
  layoutFor,
  layoutFromFile,
  layoutToFile,
  place,
  removeValue,
  saveLayout,
  setDraft,
  setHidden,
  snap,
  valueKey,
  withStyle,
  type HudElStyle,
  type HudElement,
  type HudLayout,
  type HudVehicle,
} from "../lib/hudLayout";
import { hudPrefs, live, useApp } from "../lib/store";
import { Hud } from "./Hud";
import { PickerPanel } from "./FieldPicker";
import { onEscape } from "../lib/onEscape";
import { isolate } from "../lib/bidi";
import { shortcutKey } from "../lib/windowKeys";

const PANEL_W = 300;

/**
 * Open the editor for the HUD under (x, y), or else the biggest HUD in this
 * window: the editor draws the HUD at that one's shape, and over video when it is.
 */
export function openHudEditor(x?: number, y?: number) {
  const huds = [...document.querySelectorAll<HTMLElement>("[data-hud]")]
    .map((el) => ({ el, r: el.getBoundingClientRect() }))
    .filter((h) => h.r.width > 20 && h.r.height > 20);
  const under =
    x !== undefined && y !== undefined
      ? huds.filter(
          (h) =>
            x >= h.r.left && x <= h.r.right && y >= h.r.top && y <= h.r.bottom,
        )
      : [];
  const pick = [...(under.length ? under : huds)].sort(
    (a, b) => a.r.width * a.r.height - b.r.width * b.r.height,
  )[under.length ? 0 : huds.length - 1];
  const aspect = pick ? clamp(pick.r.width / pick.r.height, 0.8, 3) : 16 / 9;
  useApp.getState().set({
    hudEdit: { aspect, transparent: pick?.el.dataset.hud === "video" },
  });
}

export function HudEditor() {
  const edit = useApp((s) => s.hudEdit);
  if (!edit) return null;
  return <Editor aspect={edit.aspect} transparent={edit.transparent} />;
}

type Drag =
  | {
      kind: "move";
      id: string;
      px: number;
      py: number;
      fx: number;
      fy: number;
      moved: boolean;
    }
  | {
      kind: "size";
      id: string;
      sx: number;
      sy: number;
      ax: number;
      ay: number;
      dw: number;
      dh: number;
    };

function Editor({
  aspect,
  transparent,
}: {
  aspect: number;
  transparent: boolean;
}) {
  const { t } = useTranslation();
  const settings = useApp((s) => s.settings);
  const [vehicle, setVehicle] = useState<HudVehicle>(() => currentHudVehicle());
  const [lay, setLay] = useState<HudLayout>(() =>
    layoutFor(useApp.getState().settings, vehicle),
  );
  const [sel, setSel] = useState<string | null>(null);
  const [snapOn, setSnapOn] = useState(true);
  const hist = useRef<{ back: HudLayout[]; fwd: HudLayout[] }>({
    back: [],
    fwd: [],
  });
  const [, bump] = useState(0);
  const area = useRef<HTMLDivElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  const drag = useRef<Drag | null>(null);
  const userCount = hudPrefs(settings).user.length;
  const connected = live.t ? currentHudVehicle() : null;

  // The stage: as big as the room beside the panel allows, at the HUD's shape.
  useLayoutEffect(() => {
    const el = area.current;
    if (!el) return;
    const fit = () => {
      const r = el.getBoundingClientRect();
      const aw = Math.max(200, r.width - 48);
      const ah = Math.max(150, r.height - 96);
      const w = Math.min(aw, ah * aspect);
      setSize({ w: Math.round(w), h: Math.round(w / aspect) });
    };
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(el);
    return () => ro.disconnect();
  }, [aspect]);

  /** Save a change (or the change previewed so far), with undo back to what was saved before. */
  const commit = useCallback(
    (next: HudLayout) => {
      setDraft(null);
      const before = layoutFor(useApp.getState().settings, vehicle);
      if (JSON.stringify(before) === JSON.stringify(next))
        return setLay(before);
      hist.current.back = [...hist.current.back.slice(-49), before];
      hist.current.fwd = [];
      setLay(next);
      saveLayout(vehicle, next);
    },
    [vehicle],
  );
  const undo = useCallback(() => {
    const prev = hist.current.back.pop();
    if (!prev) return;
    hist.current.fwd.push(lay);
    setLay(prev);
    saveLayout(vehicle, prev);
    bump((n) => n + 1);
  }, [lay, vehicle]);
  const redo = useCallback(() => {
    const next = hist.current.fwd.pop();
    if (!next) return;
    hist.current.back.push(lay);
    setLay(next);
    saveLayout(vehicle, next);
    bump((n) => n + 1);
  }, [lay, vehicle]);

  const pickVehicle = (v: HudVehicle) => {
    setDraft(null);
    setVehicle(v);
    setLay(layoutFor(useApp.getState().settings, v));
    setSel(null);
    hist.current = { back: [], fwd: [] };
  };

  // The layout as last previewed, so a pointer-up saves the final spot even
  // before React has rendered it.
  const latest = useRef(lay);
  latest.current = lay;
  const close = () => {
    // Closed with the colour picker still open: keep the colour it shows.
    if (!drag.current) commit(latest.current);
    setDraft(null);
    useApp.getState().set({ hudEdit: null });
  };
  /** Show a change while dragging: every HUD draws it, nothing is saved yet. */
  const preview = (next: HudLayout) => {
    latest.current = next;
    setDraft({ vehicle, layout: next });
    setLay(next);
  };

  const boxes = useMemo(
    () => (size.w ? hudBoxes(size.w, size.h, userCount, lay.values) : {}),
    [size, userCount, lay.values],
  );
  const placed = (id: string) =>
    boxes[id] ? place(boxes[id], lay.els[id], size.w, size.h) : null;

  // Escape lets go of the element, then closes.
  const escRef = useRef<() => void>(() => {});
  escRef.current = () => (sel ? setSel(null) : close());
  useEffect(() => onEscape(() => escRef.current()), []);

  // Keys: arrows move, Delete hides, Ctrl+Z undoes.
  const keyRef = useRef<(e: KeyboardEvent) => void>(() => {});
  keyRef.current = (e: KeyboardEvent) => {
    // Typed in the search for a value to add: not about the layout.
    if ((e.target as HTMLElement | null)?.closest?.("[data-field-picker]")) return;
    const inField = !!(e.target as HTMLElement | null)?.closest?.(
      "input, select, textarea",
    );
    const mod = e.ctrlKey || e.metaKey;
    if (mod && shortcutKey(e) === "z") {
      e.preventDefault();
      e.stopPropagation();
      return e.shiftKey ? redo() : undo();
    }
    if (mod && shortcutKey(e) === "y") {
      e.preventDefault();
      e.stopPropagation();
      return redo();
    }
    if (inField || !sel) return;
    if (e.key === "Delete" || e.key === "Backspace") {
      e.preventDefault();
      e.stopPropagation();
      commit(setHidden(lay, sel, true));
      return setSel(null);
    }
    const step = e.shiftKey ? 1 : 0.25;
    const d = {
      ArrowLeft: [-step / GRID_X, 0],
      ArrowRight: [step / GRID_X, 0],
      ArrowUp: [0, -step / GRID_Y],
      ArrowDown: [0, step / GRID_Y],
    }[e.key];
    const p = placed(sel);
    if (!d || !p || FIXED.includes(sel)) return;
    e.preventDefault();
    e.stopPropagation();
    const [fx, fy] = keepOn(
      (p.box.x + p.box.w / 2) / size.w + d[0],
      (p.box.y + p.box.h / 2) / size.h + d[1],
      p.box.w,
      p.box.h,
      size.w,
      size.h,
    );
    commit(withStyle(lay, sel, { x: +fx.toFixed(4), y: +fy.toFixed(4) }));
  };
  useEffect(() => {
    // The handler above sees this render's state; the listener stays the same.
    const onKey = (e: KeyboardEvent) => keyRef.current(e);
    // Capture: before the window's own shortcuts (V, H and so on).
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);

  // Never leave a half-done drag drawn on other HUDs.
  useEffect(() => () => setDraft(null), []);

  const local = (e: React.PointerEvent) => {
    const r = stage.current!.getBoundingClientRect();
    return [e.clientX - r.left, e.clientY - r.top] as const;
  };

  const startMove = (e: React.PointerEvent, id: string) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    setSel(id);
    const p = placed(id);
    if (!p || FIXED.includes(id)) return;
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    const [px, py] = local(e);
    drag.current = {
      kind: "move",
      id,
      px,
      py,
      fx: (p.box.x + p.box.w / 2) / size.w,
      fy: (p.box.y + p.box.h / 2) / size.h,
      moved: false,
    };
  };

  const startSize = (
    e: React.PointerEvent,
    id: string,
    sx: number,
    sy: number,
  ) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    const p = placed(id);
    const def = boxes[id];
    if (!p || !def) return;
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    // The opposite corner stays put.
    drag.current = {
      kind: "size",
      id,
      sx,
      sy,
      ax: sx > 0 ? p.box.x : p.box.x + p.box.w,
      ay: sy > 0 ? p.box.y : p.box.y + p.box.h,
      dw: def.w,
      dh: def.h,
    };
  };

  const onMove = (e: React.PointerEvent) => {
    const d = drag.current;
    if (!d) return;
    const [x, y] = local(e);
    if (d.kind === "move") {
      if (!d.moved && Math.hypot(x - d.px, y - d.py) < 3) return;
      d.moved = true;
      const p = placed(d.id)!;
      let fx = d.fx + (x - d.px) / size.w;
      let fy = d.fy + (y - d.py) / size.h;
      if (snapOn && !e.altKey)
        [fx, fy] = snap(fx, fy, p.box.w, p.box.h, size.w, size.h);
      [fx, fy] = keepOn(fx, fy, p.box.w, p.box.h, size.w, size.h);
      preview(withStyle(lay, d.id, { x: +fx.toFixed(4), y: +fy.toFixed(4) }));
    } else {
      let k = Math.max(Math.abs(x - d.ax) / d.dw, Math.abs(y - d.ay) / d.dh);
      if (snapOn && !e.altKey) k = Math.round(k * 20) / 20;
      k = clamp(k, ...SIZE_RANGE);
      const cx = d.ax + (d.sx * d.dw * k) / 2;
      const cy = d.ay + (d.sy * d.dh * k) / 2;
      preview(
        withStyle(lay, d.id, {
          k: +k.toFixed(3),
          x: +(cx / size.w).toFixed(4),
          y: +(cy / size.h).toFixed(4),
        }),
      );
    }
  };

  const onUp = () => {
    const d = drag.current;
    drag.current = null;
    if (d && (d.kind === "size" || d.moved)) commit(latest.current);
  };

  const els = [...HUD_ELEMENTS, ...lay.values.map((k) => VALUE_PREFIX + k)];
  const label = (id: string) =>
    isValueEl(id) ? fieldLabel(t, valueKey(id)) : t(`hudEdit.el.${id}`);

  return createPortal(
    <div
      data-full-screen
      className="fixed inset-0 z-1400 flex bg-black/75 backdrop-blur-[2px]"
      role="dialog"
      aria-label={t("hudEdit.title")}
      onContextMenu={(e) => e.preventDefault()}
    >
      <div
        ref={area}
        className="relative flex-1 min-w-0 flex flex-col items-center justify-center gap-3"
        onPointerDown={() => setSel(null)}
      >
        <div className="text-[11.5px] text-white/70 flex items-center gap-3">
          <span className="font-semibold text-white">
            {t("hudEdit.vehicleType." + vehicle)}
          </span>
          <span>{t("hudEdit.hint")}</span>
          {!live.t && <span className="text-warn">{t("hudEdit.sample")}</span>}
        </div>
        <div
          ref={stage}
          className="relative rounded-md overflow-hidden ring-1 ring-white/15 shadow-[0_20px_60px_rgba(0,0,0,.6)]"
          style={{
            width: size.w,
            height: size.h,
            background: transparent
              ? "linear-gradient(160deg,#3b4652,#1b2026 55%,#2a2f24)"
              : "#000",
          }}
          onPointerMove={onMove}
          onPointerUp={onUp}
          onPointerCancel={onUp}
          dir="ltr"
        >
          {size.w > 0 && (
            <Hud
              mode="full"
              transparent={transparent}
              vehicle={vehicle}
              sample
            />
          )}
          {/* The snap grid, faint. */}
          <div
            className="absolute inset-0 pointer-events-none"
            style={{
              opacity: snapOn ? 1 : 0.35,
              backgroundImage:
                "linear-gradient(rgba(255,255,255,.07) 1px, transparent 1px), linear-gradient(90deg, rgba(255,255,255,.07) 1px, transparent 1px)",
              backgroundSize: `${size.w / GRID_X}px ${size.h / GRID_Y}px`,
            }}
          />
          {els.map((id) => {
            if (FIXED.includes(id) || lay.hidden.includes(id)) return null;
            const p = placed(id);
            if (!p) return null;
            const on = sel === id;
            return (
              <div
                key={id}
                className={`absolute rounded-[3px] cursor-move ${on ? "border border-primary bg-primary/10 z-20" : "border border-dashed border-white/35 hover:border-white/80 hover:bg-white/5 z-10"}`}
                style={{
                  left: p.box.x,
                  top: p.box.y,
                  width: p.box.w,
                  height: p.box.h,
                }}
                onPointerDown={(e) => startMove(e, id)}
                title={label(id)}
              >
                {on && (
                  <>
                    <span className="absolute -top-[18px] left-0 px-1.5 h-4 leading-4 rounded-sm bg-primary text-[10px] font-semibold text-black whitespace-nowrap pointer-events-none">
                      {label(id)}{" "}
                      {p.k !== 1 && (
                        <span className="font-normal">
                          {Math.round(p.k * 100)}%
                        </span>
                      )}
                    </span>
                    {(
                      [
                        [-1, -1, "nwse"],
                        [1, -1, "nesw"],
                        [-1, 1, "nesw"],
                        [1, 1, "nwse"],
                      ] as const
                    ).map(([sx, sy, cur]) => (
                      <span
                        key={`${sx}${sy}`}
                        className="absolute w-2.5 h-2.5 rounded-[2px] bg-white border border-primary"
                        style={{
                          left: sx < 0 ? -5 : undefined,
                          right: sx > 0 ? -5 : undefined,
                          top: sy < 0 ? -5 : undefined,
                          bottom: sy > 0 ? -5 : undefined,
                          cursor: `${cur}-resize`,
                        }}
                        onPointerDown={(e) => startSize(e, id, sx, sy)}
                      />
                    ))}
                  </>
                )}
              </div>
            );
          })}
        </div>
      </div>
      <Side
        t={t}
        vehicle={vehicle}
        connected={connected}
        own={hasOwnLayout(settings, vehicle)}
        lay={lay}
        sel={sel}
        setSel={setSel}
        label={label}
        els={els}
        snapOn={snapOn}
        setSnap={setSnapOn}
        canUndo={hist.current.back.length > 0}
        canRedo={hist.current.fwd.length > 0}
        undo={undo}
        redo={redo}
        commit={commit}
        preview={preview}
        latest={latest}
        pickVehicle={pickVehicle}
        reset={() => {
          hist.current.back = [...hist.current.back.slice(-49), lay];
          hist.current.fwd = [];
          saveLayout(vehicle, null);
          setLay(layoutFor(useApp.getState().settings, vehicle));
          setSel(null);
        }}
        close={close}
      />
    </div>,
    document.body,
  );
}

interface SideProps {
  t: TFunction;
  vehicle: HudVehicle;
  connected: HudVehicle | null;
  own: boolean;
  lay: HudLayout;
  sel: string | null;
  setSel: (id: string | null) => void;
  label: (id: string) => string;
  els: string[];
  snapOn: boolean;
  setSnap: (on: boolean) => void;
  canUndo: boolean;
  canRedo: boolean;
  undo: () => void;
  redo: () => void;
  commit: (l: HudLayout) => void;
  /** Show a change without saving it (a slider being dragged); commit saves it. */
  preview: (l: HudLayout) => void;
  /** The last previewed layout (what a slider release saves). */
  latest: React.RefObject<HudLayout>;
  pickVehicle: (v: HudVehicle) => void;
  reset: () => void;
  close: () => void;
}

function Side(p: SideProps) {
  const { t, lay, sel, commit } = p;
  const addBtn = useRef<HTMLButtonElement>(null);
  const [adding, setAdding] = useState(false);
  // After a reset, offer Undo right where the reset link was (no two-click confirm).
  const [justReset, setJustReset] = useState(false);
  useEffect(() => {
    if (!justReset) return;
    const id = setTimeout(() => setJustReset(false), 10000);
    return () => clearTimeout(id);
  }, [justReset]);
  useEffect(() => {
    if (p.own) setJustReset(false);
  }, [p.own]);
  useEffect(() => setJustReset(false), [p.vehicle]);
  const vname = (v: HudVehicle) => t(`hudEdit.vehicleType.${v}`);

  return (
    <aside
      className="h-full shrink-0 panel rounded-none border-y-0 border-e-0 flex flex-col text-xs"
      style={{ width: PANEL_W }}
      onPointerDown={(e) => e.stopPropagation()}
    >
      <div className="flex items-center gap-2 px-3 h-10 border-b border-line shrink-0">
        <span className="font-semibold text-[13px]">{t("hudEdit.title")}</span>
        <button
          className="btn btn-primary h-6 px-2.5 ms-auto flex items-center gap-1"
          onClick={p.close}
        >
          <Check size={12} />
          {t("hudEdit.done")}
        </button>
      </div>

      <div className="flex-1 overflow-y-auto px-3 py-2 grid gap-1.5 content-start">
        <div className="grid gap-1">
          <label className="grid gap-1">
            <span className="text-[10px] font-semibold uppercase tracking-wider text-dim">
              {t("hudEdit.vehicle")}
            </span>
            <select
              className="input h-7 text-xs"
              value={p.vehicle}
              onChange={(e) => p.pickVehicle(e.target.value as HudVehicle)}
            >
              {HUD_VEHICLES.map((v) => (
                <option key={v} value={v}>
                  {v === p.connected
                    ? t("hudEdit.connected", { type: vname(v) })
                    : vname(v)}
                </option>
              ))}
            </select>
          </label>
          <span className="text-[10.5px] text-dim">
            {justReset
              ? t("hudEdit.resetDone")
              : p.own
                ? t("hudEdit.own")
                : t("hudEdit.default")}{" "}
            {justReset ? (
              <button
                className="text-primary hover:underline"
                onClick={() => {
                  p.undo();
                  setJustReset(false);
                }}
              >
                {t("hudEdit.undoShort")}
              </button>
            ) : (
              p.own && (
                <button
                  className="text-primary hover:underline"
                  title={t("hudEdit.resetHint")}
                  onClick={() => {
                    p.reset();
                    setJustReset(true);
                  }}
                >
                  <RotateCcw size={10} className="inline align-[-1px] me-0.5" />
                  {t("hudEdit.reset")}
                </button>
              )
            )}
          </span>
        </div>

        <div className="flex items-center gap-1 py-1">
          <IconBtn
            title={t("hudEdit.undo")}
            disabled={!p.canUndo}
            onClick={p.undo}
          >
            <Undo2 size={13} />
          </IconBtn>
          <IconBtn
            title={t("hudEdit.redo")}
            disabled={!p.canRedo}
            onClick={p.redo}
          >
            <Redo2 size={13} />
          </IconBtn>
          <IconBtn
            title={t("hudEdit.snap")}
            active={p.snapOn}
            onClick={() => p.setSnap(!p.snapOn)}
          >
            <Magnet size={13} />
          </IconBtn>
          <button
            ref={addBtn}
            className="btn h-7 px-2 flex items-center gap-1"
            onClick={() => setAdding(!adding)}
          >
            <Plus size={12} />
            {t("hudEdit.addValue")}
          </button>
          {adding && (
            <PickerPanel
              anchor={addBtn}
              value=""
              onClose={() => setAdding(false)}
              onPick={(k) => {
                setAdding(false);
                commit(addValue(lay, k));
                p.setSel(VALUE_PREFIX + k);
              }}
            />
          )}
        </div>

        {sel ? (
          <ElementPanel {...p} id={sel} />
        ) : (
          <p className="text-dim text-[11px] leading-snug py-1">
            {t("hudEdit.empty")}
          </p>
        )}

        <div className="pt-1.5 text-[10px] font-semibold uppercase tracking-wider text-dim">
          {t("hudEdit.elements")}
        </div>
        <div className="grid">
          {p.els.map((id) => {
            const hidden = lay.hidden.includes(id);
            return (
              <div
                key={id}
                className={`flex items-center gap-1.5 h-6 px-1 rounded-sm cursor-pointer ${sel === id ? "bg-primary/15 text-fg" : "hover:bg-line/60"}`}
                onClick={() => p.setSel(id)}
              >
                <button
                  className="text-dim hover:text-fg"
                  title={hidden ? t("hudEdit.show") : t("hudEdit.hide")}
                  aria-label={hidden ? t("hudEdit.show") : t("hudEdit.hide")}
                  onClick={(e) => {
                    e.stopPropagation();
                    commit(setHidden(lay, id, !hidden));
                  }}
                >
                  {hidden ? <EyeOff size={12} /> : <Eye size={12} />}
                </button>
                <span
                  className={`truncate ${hidden ? "text-dim line-through" : ""}`}
                >
                  {p.label(id)}
                </span>
                {lay.els[id] && (
                  <span
                    className="ms-auto w-1.5 h-1.5 rounded-full bg-primary shrink-0"
                    title={t("hudEdit.changed")}
                  />
                )}
              </div>
            );
          })}
        </div>
      </div>

      <Footer {...p} />
    </aside>
  );
}

function ElementPanel(p: SideProps & { id: string }) {
  const { t, lay, id, commit } = p;
  const st: HudElStyle = lay.els[id] ?? {};
  const fixed = FIXED.includes(id);
  const set = (q: Partial<HudElStyle>) => commit(withStyle(lay, id, q));
  const slide = (q: Partial<HudElStyle>) => p.preview(withStyle(lay, id, q));
  const done = () => commit(p.latest.current);
  const parts = EL_PARTS[id as HudElement] ?? [];
  const color = st.color;
  return (
    <div className="grid gap-1 rounded-md border border-line p-2 bg-bg/40">
      <div className="flex items-center gap-2">
        <span className="font-semibold truncate">{p.label(id)}</span>
        <button
          className="ms-auto text-dim hover:text-fg"
          title={t("common.close")}
          aria-label={t("common.close")}
          onClick={() => p.setSel(null)}
        >
          <X size={12} />
        </button>
      </div>
      {parts.length > 0 && (
        <div className="flex flex-wrap gap-x-3 py-0.5">
          {parts.map((part) => (
            <label
              key={part}
              className="flex items-center gap-1.5 h-6 cursor-pointer"
            >
              <input
                type="checkbox"
                className="accent-(--primary)"
                checked={!lay.hidden.includes(part)}
                onChange={(e) =>
                  commit(setHidden(lay, part, !e.target.checked))
                }
              />
              <span className="text-muted">{t(`hudMenu.item.${part}`)}</span>
            </label>
          ))}
        </div>
      )}
      <div className="text-[10px] font-semibold uppercase tracking-wider text-dim pt-1">
        {t("hudEdit.color")}
      </div>
      <div
        className="flex flex-wrap items-center gap-[5px] py-0.5"
        role="radiogroup"
        aria-label={t("hudEdit.color")}
      >
        <button
          role="radio"
          aria-checked={!color}
          title={t("hudEdit.colorDefault")}
          className={`h-[18px] px-1.5 rounded-full border text-[10px] ${!color ? "border-fg text-fg" : "border-line text-dim"}`}
          onClick={() => set({ color: undefined })}
        >
          {t("hudEdit.colorDefault")}
        </button>
        {HUD_COLORS.map((c) => (
          <button
            key={c}
            role="radio"
            aria-checked={color === c}
            aria-label={c}
            title={c}
            className={`w-[18px] h-[18px] rounded-full grid place-items-center border ${color === c ? "border-fg" : "border-line"} hover:scale-110 transition-transform`}
            style={{ background: c }}
            onClick={() => set({ color: c })}
          >
            {color === c && (
              <Check size={11} strokeWidth={3} className="text-black/70" />
            )}
          </button>
        ))}
        <ColorPick
          label={t("hudEdit.colorCustom")}
          value={color ?? "#ffffff"}
          onChange={(c) => slide({ color: c })}
          onDone={done}
        />
      </div>
      <Slider
        t={t}
        label={t("hudEdit.opacity")}
        value={st.alpha ?? 1}
        range={ALPHA_RANGE}
        onDone={done}
        onChange={(v) => slide({ alpha: v >= 0.999 ? undefined : v })}
      />
      {!fixed && (
        <Slider
          t={t}
          label={t("hudEdit.background")}
          value={st.bg ?? 0}
          range={[0, 1]}
          onDone={done}
          onChange={(v) => slide({ bg: v <= 0.005 ? undefined : v })}
        />
      )}
      {!fixed && (
        <Slider
          t={t}
          label={t("hudEdit.size")}
          value={st.k ?? 1}
          range={SIZE_RANGE}
          step={0.05}
          onDone={done}
          onChange={(v) =>
            slide({ k: Math.abs(v - 1) < 0.001 ? undefined : v })
          }
        />
      )}
      {hasLines(id) && (
        <>
          <Section>{t("hudEdit.lines")}</Section>
          <Slider
            t={t}
            label={t("hudEdit.thickness")}
            value={st.lw ?? 1}
            range={LINE_RANGE}
            step={0.05}
            fmt={times}
            onDone={done}
            onChange={(v) => slide({ lw: Math.abs(v - 1) < 0.001 ? undefined : v })}
          />
        </>
      )}
      <Slider
        t={t}
        label={t("hudEdit.outline")}
        hint={t("hudEdit.outlineHint")}
        value={st.outline ?? OUTLINE_DEFAULT}
        range={OUTLINE_RANGE}
        onDone={done}
        onChange={(v) => slide({ outline: Math.abs(v - OUTLINE_DEFAULT) < 0.005 ? undefined : v })}
      />
      {hasText(id) && (
        <>
          <Section>{t("hudEdit.text")}</Section>
          <Slider
            t={t}
            label={t("hudEdit.textSize")}
            value={st.fs ?? 1}
            range={FONT_RANGE}
            step={0.05}
            onDone={done}
            onChange={(v) => slide({ fs: Math.abs(v - 1) < 0.001 ? undefined : v })}
          />
          <Seg
            label={t("hudEdit.weight")}
            value={st.fw}
            options={[
              { v: undefined, label: t("hudEdit.colorDefault") },
              ...FONT_WEIGHTS.map((w) => ({ v: w, label: t(`hudEdit.weights.${w}`) })),
            ]}
            onChange={(v) => set({ fw: v })}
          />
        </>
      )}
      {id === "rollpitch" && (
        <>
          <Section>{t("hudEdit.ladder")}</Section>
          <Seg
            label={t("hudEdit.ladderStep")}
            value={st.step ?? LADDER_STEP}
            options={LADDER_STEPS.map((v) => ({ v, label: isolate(`${v}°`) }))}
            onChange={(v) => set({ step: v === LADDER_STEP ? undefined : v })}
          />
          <Slider
            t={t}
            label={t("hudEdit.ladderRange")}
            value={st.range ?? LADDER_RANGE_DEFAULT}
            range={LADDER_RANGE}
            step={1}
            fmt={(v) => isolate(`±${Math.round(v)}°`)}
            onDone={done}
            onChange={(v) => slide({ range: v === LADDER_RANGE_DEFAULT ? undefined : v })}
          />
          <Section>{t("hudEdit.rollArc")}</Section>
          <Slider
            t={t}
            label={t("hudEdit.arcWidth")}
            value={st.arc ?? ARC_DEFAULT}
            range={ARC_RANGE}
            step={5}
            fmt={(v) => isolate(`±${Math.round(v)}°`)}
            onDone={done}
            onChange={(v) => slide({ arc: v === ARC_DEFAULT ? undefined : v })}
          />
          <Seg<RollTicks | undefined>
            label={t("hudEdit.ticks")}
            value={st.ticks}
            options={[
              { v: "sparse", label: t("hudEdit.ticksSparse") },
              { v: undefined, label: t("hudEdit.ticksNormal") },
              { v: "dense", label: t("hudEdit.ticksDense") },
            ]}
            onChange={(v) => set({ ticks: v })}
          />
        </>
      )}
      <div className="flex gap-1.5 pt-1">
        <button
          className="btn h-6 px-2 flex items-center gap-1"
          disabled={!lay.els[id]}
          onClick={() =>
            // Everything back to the default: position, size, colour and every style option.
            set(Object.fromEntries(Object.keys(st).map((k) => [k, undefined])) as Partial<HudElStyle>)
          }
        >
          <RotateCcw size={11} />
          {t("hudEdit.resetEl")}
        </button>
        {isValueEl(id) && (
          <button
            className="btn h-6 px-2 flex items-center gap-1 ms-auto"
            onClick={() => {
              commit(removeValue(lay, valueKey(id)));
              p.setSel(null);
            }}
          >
            <Trash2 size={11} />
            {t("hudEdit.remove")}
          </button>
        )}
      </div>
    </div>
  );
}

function Footer(p: SideProps) {
  const { t, lay, vehicle } = p;
  const [copyOpen, setCopyOpen] = useState(false);
  const [targets, setTargets] = useState<HudVehicle[]>([]);
  const toast = useApp.getState().toast;
  const vname = (v: HudVehicle) => t(`hudEdit.vehicleType.${v}`);

  const doExport = async () => {
    try {
      const ok = await core.jsonSave(
        `hud-layout-${vehicle}.json`,
        layoutToFile(vehicle, lay),
      );
      if (ok) toast("ok", t("hudEdit.exported"));
    } catch (e) {
      toast("error", errorText(e));
    }
  };
  const doImport = async () => {
    try {
      const text = await core.jsonOpen();
      if (text == null) return;
      const f = layoutFromFile(text);
      p.commit(f.layout);
      p.setSel(null);
      toast(
        "ok",
        f.vehicle && f.vehicle !== vehicle
          ? t("hudEdit.importedFrom", {
              type: vname(f.vehicle),
              to: vname(vehicle),
            })
          : t("hudEdit.imported"),
      );
    } catch (e) {
      const m = e instanceof Error ? e.message : "";
      toast(
        "error",
        m === "notJson" || m === "notLayout" ? t(`hudEdit.${m}`) : errorText(e),
      );
    }
  };

  return (
    <div className="border-t border-line px-3 py-2 grid gap-1.5 shrink-0">
      {copyOpen && (
        <div className="grid gap-1 pb-1">
          <span className="text-[10.5px] text-dim">
            {t("hudEdit.copyHint", { type: vname(vehicle) })}
          </span>
          <div className="grid grid-cols-2 gap-x-2">
            {HUD_VEHICLES.filter((v) => v !== vehicle).map((v) => (
              <label
                key={v}
                className="flex items-center gap-1.5 h-6 cursor-pointer"
              >
                <input
                  type="checkbox"
                  className="accent-(--primary)"
                  checked={targets.includes(v)}
                  onChange={(e) =>
                    setTargets(
                      e.target.checked
                        ? [...targets, v]
                        : targets.filter((x) => x !== v),
                    )
                  }
                />
                <span className="text-muted truncate">{vname(v)}</span>
              </label>
            ))}
          </div>
          <button
            className="btn btn-primary h-6 px-2"
            disabled={!targets.length}
            onClick={() => {
              for (const v of targets) saveLayout(v, lay);
              toast(
                "ok",
                t("hudEdit.copied", { list: targets.map(vname).join(", ") }),
              );
              setTargets([]);
              setCopyOpen(false);
            }}
          >
            {targets.length
              ? t("hudEdit.copy", { count: targets.length })
              : t("hudEdit.copyTo")}
          </button>
        </div>
      )}
      <div className="flex gap-1">
        <button
          className={`btn h-7 px-2 flex items-center gap-1 ${copyOpen ? "text-primary" : ""}`}
          onClick={() => setCopyOpen(!copyOpen)}
        >
          <Copy size={12} />
          {t("hudEdit.copyTo")}
        </button>
        <button
          className="btn h-7 px-2 flex items-center gap-1 ms-auto"
          onClick={() => void doExport()}
          title={t("hudEdit.exportHint")}
        >
          <Download size={12} />
          {t("hudEdit.export")}
        </button>
        <button
          className="btn h-7 px-2 flex items-center gap-1"
          onClick={() => void doImport()}
          title={t("hudEdit.importHint")}
        >
          <Upload size={12} />
          {t("hudEdit.import")}
        </button>
      </div>
    </div>
  );
}

function IconBtn({
  children,
  title,
  onClick,
  disabled,
  active,
}: {
  children: React.ReactNode;
  title: string;
  onClick: () => void;
  disabled?: boolean;
  active?: boolean;
}) {
  return (
    <button
      className={`btn h-7 w-7 p-0 grid place-items-center ${active ? "text-primary border-primary/60" : ""}`}
      title={title}
      aria-label={title}
      aria-pressed={active}
      disabled={disabled}
      onClick={onClick}
    >
      {children}
    </button>
  );
}

function Slider({
  t,
  label,
  value,
  range,
  step = 0.01,
  fmt,
  hint,
  onChange,
  onDone,
}: {
  t: TFunction;
  label: string;
  value: number;
  range: readonly [number, number];
  step?: number;
  /** How the value reads beside the slider (default: a percentage). */
  fmt?: (v: number) => string;
  hint?: string;
  onChange: (v: number) => void;
  onDone: () => void;
}) {
  return (
    <label className="grid grid-cols-[80px_1fr_40px] items-center gap-2 h-6">
      <span className="text-muted truncate" title={hint ?? label}>
        {label}
      </span>
      <input
        type="range"
        className="w-full accent-(--primary)"
        min={range[0]}
        max={range[1]}
        step={step}
        value={value}
        aria-label={label}
        onChange={(e) => onChange(Number(e.target.value))}
        onPointerUp={onDone}
        onKeyUp={onDone}
        onBlur={onDone}
      />
      <span className="num text-end text-dim" aria-hidden>
        {fmt ? fmt(value) : t("hudEdit.pct", { v: Math.round(value * 100) })}
      </span>
    </label>
  );
}

/**
 * The system's colour picker. It reports every colour the pointer passes while
 * it is open (`onChange`) and the one picked when it closes (`onDone`), so a
 * drag through the colours is one step to undo.
 */
function ColorPick({
  label,
  value,
  onChange,
  onDone,
}: {
  label: string;
  value: string;
  onChange: (c: string) => void;
  onDone: () => void;
}) {
  const el = useRef<HTMLInputElement>(null);
  const done = useRef(onDone);
  done.current = onDone;
  // React's onChange is the browser's "input" event; its "change" comes once, when the picker closes.
  useEffect(() => {
    const input = el.current;
    const onPicked = () => done.current();
    input?.addEventListener("change", onPicked);
    return () => input?.removeEventListener("change", onPicked);
  }, []);
  return (
    <input
      ref={el}
      type="color"
      className="w-[22px] h-[20px] p-0 border-0 bg-transparent cursor-pointer"
      title={label}
      aria-label={label}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      onBlur={() => done.current()}
    />
  );
}

const times = (v: number) => isolate(`${(Math.round(v * 100) / 100).toString()}×`);

function Section({ children }: { children: React.ReactNode }) {
  return <div className="text-[10px] font-semibold uppercase tracking-wider text-dim pt-1.5">{children}</div>;
}

/** A row of small buttons for picking one of a few values. */
function Seg<V>({ label, value, options, onChange }: { label: string; value: V; options: { v: V; label: string }[]; onChange: (v: V) => void }) {
  return (
    <div className="grid grid-cols-[80px_1fr] items-center gap-2 min-h-6">
      <span className="text-muted truncate" title={label}>
        {label}
      </span>
      <div className="flex flex-wrap gap-1" role="radiogroup" aria-label={label}>
        {options.map((o) => (
          <button
            key={String(o.v)}
            role="radio"
            aria-checked={value === o.v}
            className={`h-[20px] px-1.5 rounded-sm border text-[10.5px] ${value === o.v ? "border-primary text-fg bg-primary/15" : "border-line text-dim hover:text-fg"}`}
            onClick={() => onChange(o.v)}
          >
            {o.label}
          </button>
        ))}
      </div>
    </div>
  );
}
