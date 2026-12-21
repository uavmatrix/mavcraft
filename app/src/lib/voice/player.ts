// Plays natural-voice clips one line at a time: urgent lines cut in, at most
// three wait. Clips are decoded with Web Audio (MP3 by the webview; where it
// can't, some Linux webviews lack the codec, by the core) and joined into one
// WAV, which an <audio> element plays at the speaking rate without changing
// the voice's pitch.
import { invoke } from "../vehicleInvoke";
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
  const pcm = new Float32Array(n);
  for (let i = 0; i < n; i++) pcm[i] = view.getInt16(4 + i * 2, true) / 32768;
  // decodeAudioData gives the context's rate; do the same, or the joined WAV
  // (written at the context's rate) would play these clips too fast or slow.
  const samples = resample(pcm, rate, c.sampleRate);
  const buf = c.createBuffer(1, Math.max(1, samples.length), c.sampleRate);
  buf.getChannelData(0).set(samples);
  return buf;
}

/** `samples` at rate `from` as rate `to` (linear: plenty for speech). */
export function resample(samples: Float32Array, from: number, to: number): Float32Array {
  if (from === to || !from || !to) return samples;
  const out = new Float32Array(Math.max(1, Math.round((samples.length * to) / from)));
  const step = from / to;
  for (let i = 0; i < out.length; i++) {
    const x = i * step;
    const j = Math.floor(x);
    const a = samples[Math.min(j, samples.length - 1)] ?? 0;
    const b = samples[Math.min(j + 1, samples.length - 1)] ?? 0;
    out[i] = a + (b - a) * (x - j);
  }
  return out;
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
  rate: number;
  done: (ok: boolean) => void;
}

const queue: Line[] = [];
let playing: { audio: HTMLAudioElement; url: string; line: Line } | null = null;
let gen = 0;

/** The clips one after another with GAP seconds between them, as mono samples. */
export function joinClips(bufs: { getChannelData(i: number): Float32Array; length: number }[], rate: number): Float32Array {
  const gap = Math.round(GAP * rate);
  const total = bufs.reduce((n, b) => n + b.length, 0) + gap * Math.max(0, bufs.length - 1);
  const out = new Float32Array(total);
  let at = 0;
  for (const b of bufs) {
    out.set(b.getChannelData(0), at);
    at += b.length + gap;
  }
  return out;
}

/** 16-bit mono PCM WAV of `samples`. */
export function wav(samples: Float32Array, rate: number): ArrayBuffer {
  const b = new ArrayBuffer(44 + samples.length * 2);
  const v = new DataView(b);
  const text = (o: number, s: string) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  text(0, "RIFF");
  v.setUint32(4, 36 + samples.length * 2, true);
  text(8, "WAVEfmt ");
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, 1, true);
  v.setUint32(24, rate, true);
  v.setUint32(28, rate * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  text(36, "data");
  v.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) v.setInt16(44 + i * 2, Math.max(-1, Math.min(1, samples[i])) * 32767, true);
  return b;
}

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
  const url = URL.createObjectURL(new Blob([wav(joinClips(bufs, c.sampleRate), c.sampleRate)], { type: "audio/wav" }));
  const audio = new Audio(url);
  audio.volume = Math.max(0, Math.min(1, line.volume));
  audio.preservesPitch = true;
  audio.playbackRate = line.rate;
  playing = { audio, url, line };
  const finish = (ok: boolean) => {
    if (playing?.line !== line) return;
    playing = null;
    URL.revokeObjectURL(url);
    line.done(ok);
    void next();
  };
  audio.onended = () => finish(true);
  audio.onerror = () => finish(false);
  audio.play().catch(() => finish(false));
}

/**
 * Plays a line made of clips. Resolves true when it was played (or cut off
 * by an urgent line), false when it couldn't be (no audio, a clip missing):
 * the caller then says it with the system voice.
 */
export function playLine(pack: VoicePack, files: string[], volume: number, urgent: boolean, rate = 1): Promise<boolean> {
  return new Promise((done) => {
    if (urgent) stopClips();
    else if (queue.length >= 3) return done(true); // don't build up stale announcements
    queue.push({ pack, files, volume, rate: Math.max(0.5, Math.min(2, rate)), done });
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
    p.audio.onended = p.audio.onerror = null;
    p.audio.pause();
    URL.revokeObjectURL(p.url);
    p.line.done(true);
  }
}

/** Changes whenever playback is stopped (an urgent line, Stop, a new Test). */
export const clipsGen = () => gen;

/** Whether a line is playing or waiting. */
export const clipsBusy = () => !!playing || queue.length > 0;
