// Board / compass orientation as pictures: each option shows the flight
// controller on the vehicle (arrow and top side), plus a live check that tilts
// with the vehicle's attitude. Replaces "Roll 180 Yaw 90" dropdowns.
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { core } from "../lib/core";
import { run } from "../lib/actions";
import { useApp, useVehicle } from "../lib/store";
import { useParam } from "./ParamControls";
import { usePx4Meta } from "../lib/px4";
import {
  boardPictureSvg,
  describeRotation,
  dirOf,
  eulerMatrix,
  levelMismatch,
  mul,
  ROTATION_GROUPS,
  rotationName,
  ROTATIONS,
  type BoardPictureOpts,
  type Dir,
} from "../lib/boardOrientation";
import { isolate } from "../lib/bidi";

type VehicleShape = NonNullable<BoardPictureOpts["vehicle"]>;

/** The picture as an inline SVG. Memoised: the string only changes with its inputs. */
function Picture({ opts }: { opts: BoardPictureOpts }) {
  const key = JSON.stringify(opts);
  const svg = useMemo(() => boardPictureSvg(opts), [key]);
  return <span className="block shrink-0" style={{ width: opts.size, height: opts.size }} dangerouslySetInnerHTML={{ __html: svg }} />;
}

function useShape(): VehicleShape {
  const cls = useVehicle((v) => v.class, null);
  if (cls === "plane") return "plane";
  if (cls === "rover" || cls === "boat") return "rover";
  return "copter";
}

function useWords() {
  const { t } = useTranslation();
  return (d: { arrow: Dir; top: Dir }, short = false) =>
    t(short ? "setup.boardOrient.summaryShort" : "setup.boardOrient.summary", {
      arrow: t(`setup.boardOrient.dir.${d.arrow}`),
      top: t(`setup.boardOrient.dir.${d.top}`),
    });
}

async function write(name: string, value: number) {
  await run(core.setParam(name, value), "params.saved", { name, value });
}

/**
 * A rotation-enum parameter (AHRS_ORIENTATION, COMPASS_ORIENTn, SENS_BOARD_ROT,
 * CAL_MAGn_ROT) as a picture picker. `ids` limits the choices to what this
 * firmware has; `extra` are values that are not rotations (PX4's -1 "internal").
 */
export function OrientationPicker({
  name,
  label,
  help,
  ids,
  px4Meta = false,
  extra = [],
  live = false,
  defaultOpen = false,
}: {
  name: string;
  label: string;
  help?: string;
  ids?: number[];
  /** Take the choices from PX4's parameter metadata for `name`. */
  px4Meta?: boolean;
  extra?: { v: number; label: string }[];
  /** Show the live attitude check (board orientation only: the attitude doesn't use the compass). */
  live?: boolean;
  defaultOpen?: boolean;
}) {
  const { t } = useTranslation();
  const value = useParam(name);
  const shape = useShape();
  const words = useWords();
  const [open, setOpen] = useState(defaultOpen);
  const metaValues = usePx4Meta((s) => (px4Meta ? s.params?.[name]?.v : undefined));
  const allowed = useMemo(() => {
    // PX4: offer only what its metadata lists; nothing until it has loaded.
    const list = px4Meta ? (metaValues ? Object.keys(metaValues).map(Number) : []) : (ids ?? Object.keys(ROTATIONS).map(Number));
    return new Set(list.filter((id) => ROTATIONS[id]));
  }, [ids, metaValues]);
  // Enum values without a picture (PX4's -1 Internal, 100 Custom Euler angle) stay as labelled choices.
  const extras = useMemo(() => {
    const out = [...extra];
    if (metaValues) {
      for (const [k, label] of Object.entries(metaValues)) {
        const v = Number(k);
        if (!ROTATIONS[v] && !out.some((x) => x.v === v)) out.push({ v, label });
      }
    }
    return out.sort((a, b) => a.v - b.v);
  }, [extra, metaValues]);
  const [busy, setBusy] = useState(false);
  const pick = async (v: number) => {
    if (busy || v === value) return;
    setBusy(true);
    try {
      await write(name, v);
    } finally {
      setBusy(false);
    }
  };
  const groups = ROTATION_GROUPS.map((g) => ({ ...g, ids: g.ids.filter((id) => allowed.has(id)) })).filter((g) => g.ids.length);
  const inGroup = (key: string) => groups.find((g) => g.key === key)?.ids.includes(value ?? NaN) ?? false;
  const [more, setMore] = useState(false);
  if (value === undefined) return null;
  const isRot = ROTATIONS[value] !== undefined;
  const extraHit = extras.find((x) => x.v === value);
  const showMore = more || inGroup("side") || inGroup("standing");
  return (
    <div className="px-3 py-2 border-b border-line/60" data-testid={`orient-${name}`}>
      <div className="flex items-center gap-3">
        {isRot ? <Picture opts={{ rotation: value, size: 56, vehicle: shape, accent: "var(--primary)" }} /> : <span className="w-14 h-14 rounded bg-raised" />}
        <div className="flex-1 min-w-0">
          <div className="text-sm" title={name}>
            {label}
          </div>
          <div className="text-[12px] font-semibold">{isRot ? rotationName(value) : (extraHit?.label ?? String(value))}</div>
          {isRot && <div className="text-[11px] text-muted">{words(describeRotation(value))}</div>}
          {help && <div className="text-[10.5px] text-dim">{help}</div>}
        </div>
        <button className="btn" onClick={() => setOpen(!open)} aria-expanded={open}>
          {open ? t("setup.boardOrient.done") : t("setup.boardOrient.change")}
        </button>
      </div>
      {open && (
        <div className="mt-2">
          {live && isRot && <LiveCheck rotation={value} shape={shape} />}
          <div>
            {extras.length > 0 && (
              <div className="flex gap-1.5 mb-1 flex-wrap">
                {extras.map((x) => (
                  <button key={x.v} className={`btn ${value === x.v ? "btn-primary" : ""}`} disabled={busy} data-on={value === x.v} onClick={() => void pick(x.v)}>
                    {x.label}
                  </button>
                ))}
              </div>
            )}
            {groups.map((g) =>
              (g.key === "flat" || g.key === "flipped" || showMore) ? (
                <div key={g.key}>
                  <div className="text-[10.5px] text-dim mt-2 mb-1">{t(`setup.boardOrient.group.${g.key}`)}</div>
                  <div className="grid grid-cols-[repeat(4,minmax(0,116px))] gap-1.5">
                    {g.ids.map((id) => (
                      <button
                        key={id}
                        className={`rounded-md border px-1 pt-0.5 pb-1.5 text-center ${id === value ? "border-primary bg-primary-soft" : "border-line bg-panel hover:border-dim"}`}
                        onClick={() => void pick(id)}
                        disabled={busy}
                        title={`${name} = ${id}`}
                        data-on={id === value}
                      >
                        <span className="flex justify-center">
                          <Picture opts={{ rotation: id, size: 72, vehicle: shape, accent: "var(--primary)" }} />
                        </span>
                        <span className="block text-[11px] font-semibold leading-tight">{rotationName(id)}</span>
                        <span className="block text-[10px] text-muted leading-tight">{words(describeRotation(id), true)}</span>
                      </button>
                    ))}
                  </div>
                </div>
              ) : null,
            )}
            {!showMore && groups.some((g) => g.key === "side" || g.key === "standing") && (
              <button className="btn btn-ghost mt-2 text-[11px]" onClick={() => setMore(true)}>
                {t("setup.boardOrient.more")}
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

/** ACFLY POfs_Fc_Dir: a yaw-only angle in degrees, counter-clockwise from the nose seen from above. */
export function AcflyDirPicker({ name, label, live = false, defaultOpen = true }: { name: string; label: string; live?: boolean; defaultOpen?: boolean }) {
  const { t } = useTranslation();
  const value = useParam(name);
  const shape = useShape();
  const [open, setOpen] = useState(defaultOpen);
  const [busy, setBusy] = useState(false);
  if (value === undefined) return null;
  // One write at a time: ACFLY writes are read back, and overlapping ones
  // for the same parameter would read each other's value.
  const pick = async (d: number) => {
    if (busy) return;
    setBusy(true);
    try {
      await write(name, d);
    } finally {
      setBusy(false);
    }
  };
  // ACFLY turns sensor x/y into body x/y (forward, left) by +angle, so a
  // positive angle puts the board's arrow to the left. In our NED pictures
  // that is a yaw of -angle.
  const dirWord = (deg: number) => t(`setup.boardOrient.dir.${dirOf(mul(eulerMatrix(0, 0, (-deg * Math.PI) / 180), [1, 0, 0]))}`);
  const choices = [0, 45, 90, 135, 180, 225, 270, 315];
  const near = (a: number, b: number) => Math.abs((((a - b) % 360) + 540) % 360 - 180) < 0.5;
  return (
    <div className="px-3 py-2 border-b border-line/60" data-testid={`orient-${name}`}>
      <div className="flex items-center gap-3">
        <Picture opts={{ rotation: { yawDeg: -value }, size: 56, vehicle: shape, accent: "var(--primary)" }} />
        <div className="flex-1">
          <div className="text-sm" title={name}>
            {label}
          </div>
          <div className="text-[12px] font-semibold">{isolate(`${Math.round(value)}°`)}</div>
          <div className="text-[11px] text-muted">{t("setup.boardOrient.arrowOnly", { arrow: dirWord(value) })}</div>
        </div>
        <button className="btn" onClick={() => setOpen(!open)} aria-expanded={open}>
          {open ? t("setup.boardOrient.done") : t("setup.boardOrient.change")}
        </button>
      </div>
      {open && (
        <div className="mt-2">
          {live && <LiveCheck rotation={{ yawDeg: -value }} shape={shape} />}
          <div className="grid grid-cols-[repeat(4,minmax(0,116px))] gap-1.5 mt-2">
            {choices.map((d) => (
              <button
                key={d}
                className={`rounded-md border px-1 pt-0.5 pb-1.5 text-center ${near(d, value) ? "border-primary bg-primary-soft" : "border-line bg-panel hover:border-dim"}`}
                onClick={() => !near(d, value) && void pick(d)}
                disabled={busy}
                data-on={near(d, value)}
              >
                <span className="flex justify-center">
                  <Picture opts={{ rotation: { yawDeg: -d }, size: 72, vehicle: shape, accent: "var(--primary)" }} />
                </span>
                <span className="block text-[11px] font-semibold">{isolate(`${d}°`)}</span>
                <span className="block text-[10px] text-muted">{t("setup.boardOrient.arrowOnly", { arrow: dirWord(d) })}</span>
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

/** The vehicle as the autopilot sees it now. Tilting the real one should tilt the picture the same way. */
function LiveCheck({ rotation, shape }: { rotation: BoardPictureOpts["rotation"]; shape: VehicleShape }) {
  const { t } = useTranslation();
  // Whole degrees: telemetry at 50 Hz shouldn't redraw for noise.
  const roll = useVehicle((v) => Math.round((v.roll * 180) / Math.PI), 0);
  const pitch = useVehicle((v) => Math.round((v.pitch * 180) / Math.PI), 0);
  const linked = useApp((s) => s.t !== null && s.t !== undefined);
  const tilted = linked ? levelMismatch((roll * Math.PI) / 180, (pitch * Math.PI) / 180, 45) : null;
  return (
    <div className="flex gap-3 items-center rounded-lg border border-line bg-panel p-2" data-testid="orient-live">
      <Picture
        opts={{
          rotation,
          size: 170,
          vehicle: shape,
          view: "side",
          label: t("setup.boardOrient.front"),
          accent: "var(--primary)",
          attitude: { roll: (roll * Math.PI) / 180, pitch: (pitch * Math.PI) / 180 },
        }}
      />
      <div className="flex-1 min-w-0">
        <div className="flex items-center gap-2 flex-wrap">
          <b className="text-[12px]">{t("setup.boardOrient.live.title")}</b>
          {tilted !== null && <span className="text-[10.5px] px-2 rounded-full bg-warn/15 text-warn">{t("setup.boardOrient.live.tilted", { deg: tilted })}</span>}
        </div>
        <p className="text-[11px] text-muted leading-snug my-1">{tilted !== null ? t("setup.boardOrient.live.wrongLevel") : t("setup.boardOrient.live.help")}</p>
        <p className="text-[11px] text-dim m-0">
          {t("setup.boardOrient.live.reading")} <span className="num text-fg">{roll}°</span> · <span className="num text-fg">{pitch}°</span>
        </p>
      </div>
    </div>
  );
}
