// The demo's cameras: looping drone footage, rendered from a real drone survey
// (see public/demo/ATTRIBUTION.txt), so video features have something to show
// without a stream. Where the footage can't play (a webview without H.264),
// a synthetic view drawn from live telemetry stands in.
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { watchCanvasSize } from "../lib/canvasSize";
import { isIOS } from "../lib/platform";
import { live } from "../lib/store";
import { approachDeg360, wrapPi } from "../lib/angles";

const CELL = 50; // m
const RADIUS = 800; // m drawn around the camera
const HFOV = (70 * Math.PI) / 180;
const TILT = (22 * Math.PI) / 180; // camera looks this far below the horizon
const M_PER_DEG = 111_320;

/** A stable pseudo-random number in [0, 1) for a grid cell. */
function hash(i: number, j: number) {
  const x = Math.sin(i * 127.1 + j * 311.7) * 43758.5453;
  return x - Math.floor(x);
}

const FIELDS = ["#5f7d3a", "#6d8a40", "#4f6e34", "#86924a", "#9a8f55", "#3f5f30", "#738a48"];
const WATER = "#2f5d78";

/** The fjord lies south of home, with a wavy shore. */
const isWater = (n: number, e: number) => n < -420 + 90 * Math.sin(e / 260);

/** Footage for each demo camera: 1 orbits the village, 2 looks straight down from a gimbal. */
export const DEMO_CLIPS = { 1: "demo/camera-1.mp4", 2: "demo/camera-2.mp4" } as const;

/**
 * Where to play a clip from. An iPhone and iPad only play a video they can ask
 * for in pieces, and the app's own files don't come that way: they get it whole.
 */
function useClip(clip: 1 | 2, failed: () => void): string | undefined {
  const file = import.meta.env.BASE_URL + DEMO_CLIPS[clip];
  const [whole, setWhole] = useState<string>();
  useEffect(() => {
    if (!isIOS) return;
    let url = "";
    let gone = false;
    fetch(file)
      .then((r) => (r.ok ? r.blob() : Promise.reject(new Error(String(r.status)))))
      .then((b) => {
        if (gone) return;
        url = URL.createObjectURL(b.type === "video/mp4" ? b : new Blob([b], { type: "video/mp4" }));
        setWhole(url);
      })
      .catch(() => !gone && failed());
    return () => {
      gone = true;
      if (url) URL.revokeObjectURL(url);
    };
  }, [file]); // eslint-disable-line react-hooks/exhaustive-deps
  return isIOS ? whole : file;
}

/** `label`: name the view as a demo camera (when no HUD over it does). */
export function DemoCamera({ compact = false, label = true, clip = 1 }: { compact?: boolean; label?: boolean; clip?: 1 | 2 }) {
  const { t } = useTranslation();
  const [failed, setFailed] = useState(false);
  const src = useClip(clip, () => setFailed(true));
  return (
    <>
      {failed ? (
        <SyntheticCamera />
      ) : (
        <video
          className="absolute inset-0 w-full h-full object-cover"
          src={src}
          autoPlay
          loop
          muted
          playsInline
          disablePictureInPicture
          onError={() => setFailed(true)}
        />
      )}
      {label && (
        <div className={`absolute start-2 bottom-2 rounded-sm bg-black/50 px-1.5 py-0.5 num text-white/85 pointer-events-none ${compact ? "text-[9px]" : "text-[10.5px]"}`}>
          {t(failed ? "demo.cameraSimulated" : "demo.camera")}
        </div>
      )}
      {!failed && !compact && <div className="absolute end-1.5 bottom-1 text-[9px] text-white/45 pointer-events-none">{t("demo.footageCredit")}</div>}
    </>
  );
}

/** A simple view from a gimballed camera on the simulated vehicle, drawn from live telemetry. */
function SyntheticCamera() {
  const ref = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = ref.current!;
    const ctx = canvas.getContext("2d")!;
    let w = 0;
    let h = 0;
    const stopSize = watchCanvasSize(canvas, () => {
      const r = canvas.getBoundingClientRect();
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      w = r.width;
      h = r.height;
      canvas.width = Math.max(1, Math.round(w * dpr));
      canvas.height = Math.max(1, Math.round(h * dpr));
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    });
    let origin: [number, number] | null = null;
    const cam = { n: 0, e: 0, h: 1.5, yaw: 0, roll: 0 };
    let seeded = false;
    let raf = 0;
    let last = 0;
    const frame = (now: number) => {
      raf = requestAnimationFrame(frame);
      if (now - last < 33 || w < 10 || h < 10) return; // ~30 fps is plenty
      const dt = Math.min(0.1, (now - last) / 1000);
      last = now;
      const tel = live.t;
      if (tel && tel.has_position) {
        if (!origin) origin = tel.has_home ? [tel.home_lat, tel.home_lon] : [tel.lat, tel.lon];
        const n = (tel.lat - origin[0]) * M_PER_DEG;
        const e = (tel.lon - origin[1]) * M_PER_DEG * Math.cos((origin[0] * Math.PI) / 180);
        // Smooth between telemetry samples. The first sample is taken as is, so
        // the view does not swing in from north when the video (re)starts.
        const k = seeded ? 1 - Math.exp(-dt * 8) : 1;
        seeded = true;
        cam.n += (n - cam.n) * k;
        cam.e += (e - cam.e) * k;
        cam.h += (Math.max(1.5, tel.alt_rel + 1.2) - cam.h) * k;
        cam.yaw = approachDeg360(cam.yaw, tel.heading, k);
        cam.roll += (wrapPi(tel.roll) * 0.12 - cam.roll) * k; // the gimbal takes out most of it
      }
      draw(ctx, w, h, cam, origin != null);
    };
    raf = requestAnimationFrame(frame);
    return () => {
      cancelAnimationFrame(raf);
      stopSize();
    };
  }, []);

  return <canvas ref={ref} className="absolute inset-0 w-full h-full" />;
}

function draw(ctx: CanvasRenderingContext2D, w: number, h: number, cam: { n: number; e: number; h: number; yaw: number; roll: number }, ready: boolean) {
  const f = w / 2 / Math.tan(HFOV / 2);
  const psi = (cam.yaw * Math.PI) / 180;
  const [sp, cp] = [Math.sin(psi), Math.cos(psi)];
  const [st, ct] = [Math.sin(TILT), Math.cos(TILT)];
  const cx = w / 2;
  const cy = h / 2;
  // World (north, east) on the ground to screen, or null when behind the camera.
  const proj = (n: number, e: number): [number, number] | null => {
    const dn = n - cam.n;
    const de = e - cam.e;
    const fwd = dn * cp + de * sp;
    const right = -dn * sp + de * cp;
    const zc = fwd * ct + cam.h * st;
    if (zc < 0.3) return null;
    const yc = -fwd * st + cam.h * ct;
    return [cx + (f * right) / zc, cy + (f * yc) / zc];
  };
  const horizon = cy - f * Math.tan(TILT);

  ctx.save();
  ctx.translate(cx, cy);
  ctx.rotate(-cam.roll);
  ctx.translate(-cx, -cy);
  const pad = Math.max(w, h);
  // Sky and base ground.
  const sky = ctx.createLinearGradient(0, horizon - h, 0, horizon);
  sky.addColorStop(0, "#5d8fc4");
  sky.addColorStop(1, "#c9dbe9");
  ctx.fillStyle = sky;
  ctx.fillRect(-pad, -pad, w + 2 * pad, horizon + pad);
  ctx.fillStyle = "#5a7538";
  ctx.fillRect(-pad, horizon, w + 2 * pad, h + pad);

  if (ready) {
    // Fields, forest and water, cell by cell.
    const i0 = Math.floor((cam.n - RADIUS) / CELL);
    const j0 = Math.floor((cam.e - RADIUS) / CELL);
    const cells = Math.ceil((2 * RADIUS) / CELL);
    for (let i = i0; i < i0 + cells; i++) {
      for (let j = j0; j < j0 + cells; j++) {
        const n = i * CELL;
        const e = j * CELL;
        const a = proj(n, e);
        const b = proj(n, e + CELL);
        const c = proj(n + CELL, e + CELL);
        const d = proj(n + CELL, e);
        if (!a || !b || !c || !d) continue;
        ctx.fillStyle = isWater(n + CELL / 2, e + CELL / 2) ? WATER : FIELDS[Math.floor(hash(i, j) * FIELDS.length)];
        ctx.beginPath();
        ctx.moveTo(a[0], a[1]);
        ctx.lineTo(b[0], b[1]);
        ctx.lineTo(c[0], c[1]);
        ctx.lineTo(d[0], d[1]);
        ctx.closePath();
        ctx.fill();
      }
    }
    // Roads every 400 m, drawn in short pieces so the near part clips cleanly.
    ctx.strokeStyle = "#b9b3a4";
    ctx.lineWidth = 2;
    const road = (pts: [number, number][]) => {
      ctx.beginPath();
      let on = false;
      for (const [n, e] of pts) {
        const p = isWater(n, e) ? null : proj(n, e);
        if (!p) {
          on = false;
          continue;
        }
        if (on) ctx.lineTo(p[0], p[1]);
        else ctx.moveTo(p[0], p[1]);
        on = true;
      }
      ctx.stroke();
    };
    const step = 25;
    for (let k = Math.ceil((cam.n - RADIUS) / 400); k * 400 <= cam.n + RADIUS; k++) {
      const pts: [number, number][] = [];
      for (let e = cam.e - RADIUS; e <= cam.e + RADIUS; e += step) pts.push([k * 400, e]);
      road(pts);
    }
    for (let k = Math.ceil((cam.e - RADIUS) / 400); k * 400 <= cam.e + RADIUS; k++) {
      const pts: [number, number][] = [];
      for (let n = cam.n - RADIUS; n <= cam.n + RADIUS; n += step) pts.push([n, k * 400]);
      road(pts);
    }
    // The home pad: a circle with an H.
    const ring: [number, number][] = [];
    for (let a = 0; a <= 24; a++) ring.push([Math.cos((a / 24) * 2 * Math.PI) * 4, Math.sin((a / 24) * 2 * Math.PI) * 4]);
    const pr = ring.map(([n, e]) => proj(n, e));
    if (pr.every(Boolean)) {
      ctx.fillStyle = "#d9d4c7";
      ctx.beginPath();
      pr.forEach((p, i) => (i ? ctx.lineTo(p![0], p![1]) : ctx.moveTo(p![0], p![1])));
      ctx.fill();
      const hp = [proj(-2, -1.4), proj(2, -1.4), proj(0, -1.4), proj(0, 1.4), proj(-2, 1.4), proj(2, 1.4)];
      if (hp.every(Boolean)) {
        ctx.strokeStyle = "#c0392b";
        ctx.lineWidth = Math.max(1, Math.min(6, 40 / cam.h));
        ctx.beginPath();
        ctx.moveTo(hp[0]![0], hp[0]![1]);
        ctx.lineTo(hp[1]![0], hp[1]![1]);
        ctx.moveTo(hp[4]![0], hp[4]![1]);
        ctx.lineTo(hp[5]![0], hp[5]![1]);
        ctx.moveTo(hp[2]![0], hp[2]![1]);
        ctx.lineTo(hp[3]![0], hp[3]![1]);
        ctx.stroke();
      }
    }
  }
  // Haze towards the horizon.
  const haze = ctx.createLinearGradient(0, horizon, 0, horizon + h * 0.35);
  haze.addColorStop(0, "rgba(201,219,233,0.95)");
  haze.addColorStop(1, "rgba(201,219,233,0)");
  ctx.fillStyle = haze;
  ctx.fillRect(-pad, horizon - 1, w + 2 * pad, h * 0.35 + 1);
  ctx.restore();
}
