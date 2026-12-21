// Clips of text no voice pack has (a drone's name, a pilot's own warning, a
// message a script sends), made once by the UAVmatrix voice service and kept
// on this computer (core: voice_online_clip). Nothing ever waits for the
// network: the first time, the system voice says the text while its clip is
// fetched in the background; from then on Ava says it, offline too.
import { invoke } from "../vehicleInvoke";
import { useAlerts } from "../alerts";
import { norm, type VoicePack } from "./clips";

/** Clips in memory: lang -> normalised text -> MP3 bytes. */
const have = new Map<string, Map<string, ArrayBuffer>>();
/** lang|text -> no new request before this time (ms); a request is running while Infinity. */
const wait = new Map<string, number>();
/** Back off after a failure: the service is busy, over its budget, or we are offline. */
const RETRY_MS = 10 * 60_000;
const MAX_CHARS = 64;
let rev = 0;
const listeners = new Set<() => void>();

const k = (lang: string, n: string) => `${lang}|${n}`;

/** Whether text may be sent at all: short, and with letters in it. */
export function sendable(text: string): boolean {
  const t = text.replace(/\s+/g, " ").trim();
  return t.length > 0 && t.length <= MAX_CHARS && /\p{L}/u.test(t);
}

function keep(lang: string, n: string, bytes: ArrayBuffer) {
  if (!have.has(lang)) have.set(lang, new Map());
  have.get(lang)!.set(n, bytes);
  rev++;
  for (const l of listeners) l();
}

async function ask(lang: string, text: string, fetch: boolean): Promise<boolean> {
  const bytes = await invoke<ArrayBuffer>("voice_online_clip", { text, lang, fetch });
  if (!bytes || bytes.byteLength === 0) return false;
  keep(lang, norm(text), bytes);
  return true;
}

/**
 * Makes sure `text` is ready for next time: from this computer if it was
 * fetched before (returns true once it is in memory), else, when the pilot
 * allows it, from the service in the background (returns false at once).
 */
export async function prepare(lang: string, text: string): Promise<boolean> {
  const n = norm(text);
  if (!n || !sendable(text)) return false;
  if (have.get(lang)?.has(n)) return true;
  const key = k(lang, n);
  if ((wait.get(key) ?? 0) > Date.now()) return false;
  try {
    if (await ask(lang, text, false)) return true; // kept from before: a disk read, no network
  } catch {
    return false;
  }
  if (!useAlerts.getState().onlineVoice) return false;
  wait.set(key, Infinity);
  void ask(lang, text, true).then(
    (ok) => wait.set(key, ok ? 0 : Date.now() + RETRY_MS),
    () => wait.set(key, Date.now() + RETRY_MS),
  );
  return false;
}

/** The pack with the clips fetched for its language added (looked up last). */
export function withOnline(pack: VoicePack, lang: string): VoicePack {
  const mine = have.get(lang);
  if (!mine?.size) return pack;
  const clips: Record<string, string> = Object.create(pack.index.clips);
  for (const n of mine.keys()) if (!(n in pack.index.clips)) clips[n] = `online:${n}`;
  return {
    ...pack,
    index: { ...pack.index, clips },
    read: (f) => {
      const b = f.startsWith("online:") ? mine.get(f.slice(7)) : undefined;
      return b ? Promise.resolve(b.slice(0)) : pack.read(f);
    },
  };
}

export const onlineRev = () => rev;
export function onOnlineChanged(cb: () => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

/** For tests. */
export function resetOnline() {
  have.clear();
  wait.clear();
}
