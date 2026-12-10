// Live stream stats for the video overlay: what the network delivered (from
// the core, `video.stats`) and what the decoder did (from the sink), merged
// into one sample a second, with a short history for the sparklines.
import type { DecodeStats, NetStats } from "./videoSink";

/** One second of a stream. */
export interface StatsSample {
  /** Frames drawn per second. */
  fps: number;
  /** Frames that arrived per second (before the decoder). */
  inFps: number;
  /** Received video, Mbit/s. */
  mbps: number;
  /** Packets lost, % of packets sent (UDP), or null where packets aren't counted. */
  lossPct: number | null;
  /** Packets lost this second. */
  lost: number;
  jitterMs: number | null;
  decodeMs: number | null;
  decodeMaxMs: number | null;
  skipped: number;
  errors: number;
}

export interface StreamStats {
  /** Newest last; at most HISTORY. */
  history: StatsSample[];
  codec: string | null;
  width: number;
  height: number;
  hardware: boolean | null;
  gop: number | null;
  transport: string | null;
  from: string | null;
  /** Packets lost since the overlay opened. */
  lostTotal: number;
  /** Seconds since stats began. */
  uptime: number;
  /** No network report for a while (sender quiet, or a source without reports such as MJPEG). */
  netStale: boolean;
}

/** Seconds of history kept for the sparklines. */
export const HISTORY = 60;
/** A network report older than this (s) no longer counts. */
const NET_STALE_S = 2.5;

export const emptyStreamStats = (): StreamStats => ({
  history: [],
  codec: null,
  width: 0,
  height: 0,
  hardware: null,
  gop: null,
  transport: null,
  from: null,
  lostTotal: 0,
  uptime: 0,
  netStale: true,
});

/**
 * Fold one second into the stats. `net` is the newest network report and
 * `netAge` how many seconds ago it came (Infinity for none); `dt` the seconds
 * the decoder numbers cover. Returns a new object (safe for React state).
 */
export function addSample(prev: StreamStats, dec: DecodeStats, net: NetStats | null, netAge: number, dt = 1): StreamStats {
  const fresh = !!net && netAge < NET_STALE_S;
  const per = (n: number) => (dt > 0 ? n / dt : 0);
  // Prefer the network's byte count (whole RTP payload, the real link load);
  // the decoder's covers frames that got through only.
  const mbps = fresh ? (net!.bytes * 8) / net!.secs / 1e6 : (per(dec.bytes) * 8) / 1e6;
  const sent = fresh && net!.packets !== undefined ? net!.packets + net!.lost : null;
  const sample: StatsSample = {
    fps: per(dec.drawn),
    inFps: per(dec.received),
    mbps,
    lossPct: sent ? (net!.lost / sent) * 100 : fresh && net!.packets !== undefined ? 0 : null,
    lost: fresh ? net!.lost : 0,
    jitterMs: fresh ? (net!.jitterMs ?? null) : null,
    decodeMs: dec.decodeMs,
    decodeMaxMs: dec.decodeMaxMs,
    skipped: dec.skipped,
    errors: dec.errors,
  };
  const history = [...prev.history, sample].slice(-HISTORY);
  return {
    history,
    codec: dec.codec ?? prev.codec,
    width: dec.width || prev.width,
    height: dec.height || prev.height,
    hardware: dec.hardware ?? prev.hardware,
    gop: dec.gop ?? prev.gop,
    transport: net?.transport ?? prev.transport,
    from: net?.from ?? prev.from,
    // A report counts once: only add it the second it arrives.
    lostTotal: prev.lostTotal + (fresh && netAge < 1 ? net!.lost : 0),
    uptime: prev.uptime + dt,
    netStale: !fresh,
  };
}

/** Mean of a field over the last `n` samples, skipping nulls. */
export function mean(h: StatsSample[], k: keyof StatsSample, n = 5): number | null {
  const v = h.slice(-n).map((s) => s[k]).filter((x): x is number => typeof x === "number");
  return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
}

export type Health = "good" | "fair" | "poor" | "idle";

/**
 * How well the stream is doing, from the last few seconds: loss, frames that
 * didn't make it to the screen, decoder errors and jitter.
 */
export function health(s: StreamStats): Health {
  const h = s.history.slice(-3);
  if (!h.length || h.every((x) => x.fps === 0 && x.inFps === 0)) return "idle";
  const loss = mean(h, "lossPct", 3) ?? 0;
  const fps = mean(h, "fps", 3) ?? 0;
  const inFps = mean(h, "inFps", 3) ?? 0;
  const jitter = mean(h, "jitterMs", 3) ?? 0;
  const errors = h.reduce((a, x) => a + x.errors, 0);
  const shown = inFps > 0 ? fps / inFps : 1;
  if (loss > 3 || errors > 0 || shown < 0.75 || fps < 5) return "poor";
  if (loss > 0.5 || shown < 0.95 || jitter > 30) return "fair";
  return "good";
}

/** "1080p", "720p", "4K", or "1280×800" for other sizes. */
export function resolutionLabel(w: number, h: number): string {
  if (!w || !h) return "–";
  if (w >= 3840 && h >= 2160 && h <= 2176) return "4K";
  const std: Record<number, number> = { 480: 854, 576: 1024, 720: 1280, 1080: 1920, 1440: 2560 };
  // 1088 is how many encoders store 1080 lines.
  const lines = h === 1088 ? 1080 : h;
  if (std[lines] && Math.abs(std[lines] - w) <= 16) return `${lines}p`;
  return `${w}×${h}`;
}

const H264_PROFILES: Record<number, string> = {
  66: "Baseline",
  77: "Main",
  88: "Extended",
  100: "High",
  110: "High 10",
  122: "High 4:2:2",
  244: "High 4:4:4",
};

/**
 * A WebCodecs codec string as people say it: "avc1.64001f" → "H.264 High 3.1",
 * "hvc1.1.6.L120.B0" → "H.265 Main 4".
 */
export function codecLabel(codec: string | null): string {
  if (!codec) return "–";
  const avc = /^(?:avc1|avc3)\.([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(codec);
  if (avc) {
    const profile = parseInt(avc[1], 16);
    const level = parseInt(avc[3], 16);
    const constrained = profile === 66 && (parseInt(avc[2], 16) & 0x40) !== 0;
    const name = constrained ? "Constrained Baseline" : (H264_PROFILES[profile] ?? `profile ${profile}`);
    return `H.264 ${name} ${(level / 10).toFixed(level % 10 ? 1 : 0)}`;
  }
  const hevc = /^(?:hvc1|hev1)\.[A-C]?(\d+)\.[0-9a-f]+\.([LH])(\d+)/i.exec(codec);
  if (hevc) {
    const profile = { 1: "Main", 2: "Main 10", 3: "Main Still", 4: "RExt" }[Number(hevc[1])] ?? `profile ${hevc[1]}`;
    const level = Number(hevc[3]) / 30;
    return `H.265 ${profile} ${Number.isInteger(level) ? level : level.toFixed(1)}`;
  }
  return codec;
}

/** Short codec name for the chip: "H.264" or "H.265". */
export function codecShort(codec: string | null): string | null {
  if (!codec) return null;
  if (/^avc/i.test(codec)) return "H.264";
  if (/^(hvc|hev)/i.test(codec)) return "H.265";
  return codec.split(".")[0];
}

/** "4.2" Mbit/s with one decimal below 10, whole numbers above; kbit/s under 1. */
export function rateLabel(mbps: number): { value: string; unit: "Mbit/s" | "kbit/s" } {
  if (mbps < 1) return { value: String(Math.round(mbps * 1000)), unit: "kbit/s" };
  return { value: mbps < 10 ? mbps.toFixed(1) : String(Math.round(mbps)), unit: "Mbit/s" };
}

/** "0:42", "12:05", "1:02:05". */
export function uptimeLabel(s: number): string {
  const t = Math.floor(s);
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const sec = String(t % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${sec}` : `${m}:${sec}`;
}

/** SVG path for a sparkline of `v` in a `w`×`h` box; nulls break the line. */
export function sparkPath(v: (number | null)[], w: number, h: number, max?: number): string {
  if (!v.length) return "";
  const top = Math.max(max ?? 0, ...v.map((x) => x ?? 0), 1e-9);
  const step = v.length > 1 ? w / (HISTORY - 1) : 0;
  const x0 = w - (v.length - 1) * step;
  let d = "";
  let pen = false;
  v.forEach((x, i) => {
    if (x === null) return void (pen = false);
    const px = (x0 + i * step).toFixed(1);
    const py = (h - 1 - (Math.min(x, top) / top) * (h - 2)).toFixed(1);
    d += `${pen ? "L" : "M"}${px} ${py}`;
    pen = true;
  });
  return d;
}
