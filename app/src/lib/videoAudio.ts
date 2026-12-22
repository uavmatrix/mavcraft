// Plays a video stream's sound: the core's audio messages (see
// VideoEvent::to_wire, kinds 3 and 4) are decoded with WebCodecs'
// AudioDecoder (Opus, AAC) or here (G.711) and scheduled on a Web Audio
// context with a short buffer, so sound stays as live as the picture.

/** What a stream's sound is doing, for its sound button. */
export type AudioState =
  /** On, nothing heard yet. */
  | "waiting"
  | "playing"
  /** The web engine holds sound back until the user clicks in the app. */
  | "blocked"
  /** This computer's web engine can't decode the stream's sound (detail: codec). */
  | "unsupported"
  | "error";

export interface AudioPlayer {
  /** One audio message from the core (kind 3 or 4). */
  push(b: Uint8Array): void;
  /** Volume, 0..1. */
  setVolume(v: number): void;
  close(): void;
}

/** Seconds of sound queued ahead of the speaker when it (re)starts. */
export const LEAD_S = 0.08;
/** More than this queued and new sound is dropped to catch up (the sender's
 *  clock runs a little fast, or the app was busy). */
export const MAX_QUEUE_S = 0.4;

let shared: AudioContext | null = null;
const resumeWaiters = new Set<() => void>();

/** The window's audio context, made on first use. */
export function audioContext(): AudioContext | null {
  if (shared) return shared;
  if (typeof AudioContext === "undefined") return null;
  shared = new AudioContext({ latencyHint: "interactive" });
  // The engine may start it suspended until the user interacts with the
  // page: resume on the first click or key anywhere.
  const kick = () => {
    if (shared?.state === "suspended") void shared.resume();
  };
  window.addEventListener("pointerdown", kick, true);
  window.addEventListener("keydown", kick, true);
  shared.addEventListener("statechange", () => {
    for (const w of resumeWaiters) w();
  });
  return shared;
}

/** Ask the context to play: call from the click that turns sound on. */
export function resumeAudio() {
  const c = audioContext();
  if (c && c.state === "suspended") void c.resume();
}

/** G.711 µ-law byte to a sample in -1..1. */
export function ulaw(b: number): number {
  const u = ~b & 0xff;
  const t = (((u & 0x0f) << 3) + 0x84) << ((u & 0x70) >> 4);
  return (u & 0x80 ? 0x84 - t : t - 0x84) / 32768;
}

/** G.711 A-law byte to a sample in -1..1. */
export function alaw(b: number): number {
  const a = b ^ 0x55;
  const seg = (a & 0x70) >> 4;
  let t = (a & 0x0f) << 4;
  t = seg === 0 ? t + 8 : seg === 1 ? t + 0x108 : (t + 0x108) << (seg - 1);
  return (a & 0x80 ? t : -t) / 32768;
}

/** Samples of one AudioData as one Float32Array per channel. */
export function planes(ad: AudioData): Float32Array[] {
  const n = ad.numberOfChannels;
  const len = ad.numberOfFrames;
  const out: Float32Array[] = [];
  try {
    for (let c = 0; c < n; c++) {
      const d = new Float32Array(len);
      ad.copyTo(d, { planeIndex: c, format: "f32-planar" });
      out.push(d);
    }
    return out;
  } catch {
    /* engine can't convert: read the native format below */
  }
  const fmt = ad.format;
  out.length = 0;
  const planar = !!fmt && fmt.endsWith("-planar");
  const read = (plane: number) => {
    const size = ad.allocationSize({ planeIndex: plane });
    const buf = new ArrayBuffer(size);
    ad.copyTo(buf, { planeIndex: plane });
    return buf;
  };
  const toF32 = (buf: ArrayBuffer): Float32Array => {
    if (fmt?.startsWith("f32")) return new Float32Array(buf);
    if (fmt?.startsWith("s16")) return Float32Array.from(new Int16Array(buf), (v) => v / 32768);
    if (fmt?.startsWith("s32")) return Float32Array.from(new Int32Array(buf), (v) => v / 2147483648);
    return Float32Array.from(new Uint8Array(buf), (v) => (v - 128) / 128);
  };
  if (planar) {
    for (let c = 0; c < n; c++) out.push(toF32(read(c)));
  } else {
    const all = toF32(read(0));
    for (let c = 0; c < n; c++) {
      const d = new Float32Array(len);
      for (let i = 0; i < len; i++) d[i] = all[i * n + c];
      out.push(d);
    }
  }
  return out;
}

interface Config {
  codec: string;
  sampleRate: number;
  channels: number;
  description?: number[];
}

/**
 * When to start a chunk of `dur` seconds, given the end of what is queued
 * (`next`) and the context's time `now`; null drops the chunk. Sound that
 * ran dry starts again `LEAD_S` ahead; a queue past `MAX_QUEUE_S` drops
 * chunks until it is short again.
 */
export function slot(next: number, now: number, dur: number): number | null {
  if (next < now + 0.01) return now + LEAD_S;
  if (next + dur - now > MAX_QUEUE_S) return null;
  return next;
}

export function createAudioPlayer(onState: (s: AudioState, detail?: string) => void): AudioPlayer {
  const ctx = audioContext();
  const td = new TextDecoder();
  let closed = false;
  let decoder: AudioDecoder | null = null;
  let g711: ((b: number) => number) | null = null;
  let cfg: Config | null = null;
  let next = 0;
  let state: AudioState | null = null;
  const live = new Set<AudioBufferSourceNode>();
  const gain = ctx?.createGain() ?? null;
  if (ctx && gain) gain.connect(ctx.destination);

  const set = (s: AudioState, detail?: string) => {
    if (closed || (s === state && !detail)) return;
    state = s;
    onState(s, detail);
  };
  const ctxState = () => {
    if (!ctx) return;
    if (ctx.state === "running") {
      if (state === "blocked") set("waiting");
    } else if (state === "playing" || state === "waiting") set("blocked");
  };
  resumeWaiters.add(ctxState);
  if (!ctx) set("unsupported", "Web Audio");
  else {
    set("waiting");
    ctxState();
  }

  const play = (chans: Float32Array[], rate: number) => {
    if (closed || !ctx || !gain || !chans.length || !chans[0].length) return;
    if (ctx.state !== "running") {
      ctxState();
      return;
    }
    const len = chans[0].length;
    const at = slot(next, ctx.currentTime, len / rate);
    if (at === null) return;
    const buf = ctx.createBuffer(chans.length, len, rate);
    chans.forEach((c, i) => buf.copyToChannel(c as Float32Array<ArrayBuffer>, i));
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.connect(gain);
    src.onended = () => {
      live.delete(src);
      // Nothing left to play: back to waiting, so a quiet stream shows.
      if (!live.size && state === "playing") set("waiting");
    };
    live.add(src);
    src.start(at);
    next = at + len / rate;
    set("playing");
  };

  async function configure(c: Config) {
    cfg = c;
    next = 0;
    if (decoder && decoder.state !== "closed") decoder.close();
    decoder = null;
    g711 = c.codec === "ulaw" ? ulaw : c.codec === "alaw" ? alaw : null;
    if (g711) return;
    if (typeof AudioDecoder === "undefined") return set("unsupported", c.codec);
    const conf: AudioDecoderConfig = { codec: c.codec, sampleRate: c.sampleRate, numberOfChannels: c.channels };
    if (c.description?.length) conf.description = new Uint8Array(c.description);
    try {
      const r = await AudioDecoder.isConfigSupported(conf);
      if (!r.supported) return set("unsupported", c.codec);
    } catch {
      return set("unsupported", c.codec);
    }
    if (closed || cfg !== c) return;
    const d = new AudioDecoder({
      output: (ad) => {
        try {
          play(planes(ad), ad.sampleRate);
        } finally {
          ad.close();
        }
      },
      error: (e) => {
        set("error", e.message);
        // Set up again: a damaged packet must not silence the stream for good.
        if (!closed && cfg === c) void configure(c);
      },
    });
    try {
      d.configure(conf);
      decoder = d;
    } catch (e) {
      set("error", String(e));
    }
  }

  return {
    push(b) {
      if (closed) return;
      if (b[0] === 3) {
        try {
          void configure(JSON.parse(td.decode(b.subarray(1))));
        } catch {
          /* a config that isn't JSON: wait for the next */
        }
        return;
      }
      if (b[0] !== 4 || !cfg) return;
      const data = b.subarray(9);
      if (g711) {
        const s = new Float32Array(data.length);
        for (let i = 0; i < data.length; i++) s[i] = g711(data[i]);
        return play([s], cfg.sampleRate);
      }
      if (!decoder || decoder.state !== "configured") return;
      // Behind (a busy moment): skip rather than fall further behind.
      if (decoder.decodeQueueSize > 10) return;
      const ts = Number(new DataView(b.buffer, b.byteOffset).getBigInt64(1, true));
      try {
        decoder.decode(new EncodedAudioChunk({ type: "key", timestamp: ts, data }));
      } catch (e) {
        set("error", String(e));
      }
    },
    setVolume(v) {
      if (gain) gain.gain.value = Math.max(0, Math.min(1, v));
    },
    close() {
      closed = true;
      resumeWaiters.delete(ctxState);
      if (decoder && decoder.state !== "closed") decoder.close();
      decoder = null;
      for (const s of live) {
        try {
          s.stop();
        } catch {
          /* already ended */
        }
      }
      live.clear();
      gain?.disconnect();
    },
  };
}

/** Publish a view's sound info for the sound buttons (null when the view goes away). */
export function publishSound(url: string, info: SoundInfo | null, set: (m: { videoSound: Record<string, SoundInfo> }) => void, all: Record<string, SoundInfo>) {
  const { [url]: _, ...rest } = all;
  set({ videoSound: info ? { ...rest, [url]: info } : rest });
}

/** Whether a stream can carry sound MavCraft plays: RTSP and RTP/UDP
 *  (through the core) and capture devices with a microphone. */
export function canHaveSound(url: string): boolean {
  return /^(rtsps?|udp|rtp|capture):/i.test(url);
}

/** Plays a microphone track (a capture device's own sound) on the window's audio context. */
export function playMediaStream(stream: MediaStream, onState: (s: AudioState, detail?: string) => void): Pick<AudioPlayer, "setVolume" | "close"> {
  const ctx = audioContext();
  if (!ctx) {
    onState("unsupported", "Web Audio");
    return { setVolume() {}, close() {} };
  }
  const src = ctx.createMediaStreamSource(stream);
  const gain = ctx.createGain();
  src.connect(gain);
  gain.connect(ctx.destination);
  const report = () => onState(ctx.state === "running" ? "playing" : "blocked");
  resumeWaiters.add(report);
  report();
  return {
    setVolume(v) {
      gain.gain.value = Math.max(0, Math.min(1, v));
    },
    close() {
      resumeWaiters.delete(report);
      src.disconnect();
      gain.disconnect();
    },
  };
}

/**
 * The microphone that belongs to capture device `videoId` (same hardware
 * group), if it has one. The web engine lists microphones without their ids
 * and groups until the app may use a microphone (the capture device itself
 * only asked for the camera), so it asks once for that first.
 */
export async function micOf(videoId: string, md: Pick<MediaDevices, "enumerateDevices" | "getUserMedia"> = navigator.mediaDevices): Promise<string | null> {
  let devs = await md.enumerateDevices();
  const cam = devs.find((d) => d.kind === "videoinput" && d.deviceId === videoId);
  if (!cam?.groupId) return null;
  if (devs.some((d) => d.kind === "audioinput" && !d.deviceId)) {
    // Ask for microphone use, so the list names them; the stream itself isn't needed.
    const s = await md.getUserMedia({ audio: true });
    s.getTracks().forEach((tr) => tr.stop());
    devs = await md.enumerateDevices();
  }
  return devs.find((d) => d.kind === "audioinput" && d.groupId === cam.groupId && d.deviceId)?.deviceId ?? null;
}

/** What a view knows about its stream's sound. */
export interface SoundInfo {
  /** The stream has sound (true), has none (false: an RTSP stream without an audio track), or not known yet. */
  available: boolean | null;
  /** The player's state while sound is on. */
  state: AudioState | null;
  /** The codec, or why sound can't play. */
  detail?: string | null;
  /** The core couldn't listen for the stream's sound (a UDP port in use). */
  failed?: boolean;
}

export const NO_SOUND_INFO: SoundInfo = { available: null, state: null };

/** A view's sound info after an `audio.*` status from the core. */
export function soundStatus(o: SoundInfo, code: string, detail?: string | null): SoundInfo {
  if (code === "audio.available") return { ...o, available: true, detail };
  if (code === "audio.none") return { ...o, available: false, detail };
  if (code === "audio.failed" || code === "audio.portBusy") return { ...o, failed: true, detail };
  // A busy sound port came free: sound can play after all.
  if (code === "audio.listening") return o.failed ? { ...o, failed: false, detail: null } : o;
  return o;
}
