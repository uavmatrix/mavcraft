// Plays natural-voice clips one line at a time through Web Audio: urgent
// lines cut in, at most three wait. MP3 is decoded by the webview; where it
// can't (some Linux webviews lack the codec), the core decodes it.
import { invoke } from "@tauri-apps/api/core";
import type { VoicePack } from "./clips";

/** Silence between the clips of one line, seconds. */
const GAP = 0.06;
/** Decoded clips kept in memory. */
const CACHE = 300;

let ctx: AudioContext | null = null;
const cache = new Map<string, AudioBuffer>();

function context(): AudioContext | null {
  if (typeof AudioContext === "undefined") return null;
  ctx ??= new AudioContext();
  void ctx.resume();
  return ctx;
}

async function decodeInCore(c: AudioContext, bytes: ArrayBuffer): Promise<AudioBuffer> {
  // [u32 sample rate LE][i16 mono samples LE...]
  const out = await invoke<ArrayBuffer>("voice_decode", { bytes: Array.from(new Uint8Array(bytes)) });
  const view = new DataView(out);
  const rate = view.getUint32(0, true);
  const n = (out.byteLength - 4) >> 1;
  const buf = c.createBuffer(1, Math.max(1, n), rate);
  const ch = buf.getChannelData(0);
  for (let i = 0; i < n; i++) ch[i] = view.getInt16(4 + i * 2, true) / 32768;
  return buf;
}

async function clip(c: AudioContext, pack: VoicePack, file: string): Promise<AudioBuffer> {
  const key = `${pack.source}|${pack.index.lang}|${file}`;
  const hit = cache.get(key);
  if (hit) {
    cache.delete(key);
    cache.set(key, hit);
    return hit;
  }
  const bytes = await pack.read(file);
  let buf: AudioBuffer;
  try {
    buf = await c.decodeAudioData(bytes.slice(0));
  } catch {
    buf = await decodeInCore(c, bytes);
  }
  cache.set(key, buf);
  if (cache.size > CACHE) cache.delete(cache.keys().next().value as string);
  return buf;
}

interface Line {
  pack: VoicePack;
  files: string[];
  volume: number;
  done: (ok: boolean) => void;
}

const queue: Line[] = [];
let playing: { sources: AudioBufferSourceNode[]; line: Line } | null = null;
let gen = 0;

async function next() {
  if (playing || !queue.length) return;
  const line = queue.shift()!;
  const c = context();
  if (!c) return line.done(false);
  const my = gen;
  let bufs: AudioBuffer[];
  try {
    bufs = await Promise.all(line.files.map((f) => clip(c, line.pack, f)));
  } catch {
    line.done(false);
    return void next();
  }
  if (my !== gen) return line.done(true); // cut off by an urgent line while loading
  const gain = c.createGain();
  gain.gain.value = line.volume;
  gain.connect(c.destination);
  let at = c.currentTime + 0.02;
  const sources = bufs.map((b) => {
    const s = c.createBufferSource();
    s.buffer = b;
    s.connect(gain);
    s.start(at);
    at += b.duration + GAP;
    return s;
  });
  playing = { sources, line };
  sources[sources.length - 1].onended = () => {
    if (playing?.line !== line) return;
    playing = null;
    line.done(true);
    void next();
  };
}

/**
 * Plays a line made of clips. Resolves true when it was played (or cut off
 * by an urgent line), false when it couldn't be (no audio, a clip missing):
 * the caller then says it with the system voice.
 */
export function playLine(pack: VoicePack, files: string[], volume: number, urgent: boolean): Promise<boolean> {
  return new Promise((done) => {
    if (urgent) stopClips();
    else if (queue.length >= 3) return done(true); // don't build up stale announcements
    queue.push({ pack, files, volume, done });
    void next();
  });
}

/** Stops what is playing and drops what waits. */
export function stopClips() {
  gen++;
  for (const l of queue.splice(0)) l.done(true);
  if (playing) {
    const p = playing;
    playing = null;
    for (const s of p.sources) {
      s.onended = null;
      try {
        s.stop();
      } catch {
        // not started yet
      }
    }
    p.line.done(true);
  }
}

/** Whether a line is playing or waiting. */
export const clipsBusy = () => !!playing || queue.length > 0;
