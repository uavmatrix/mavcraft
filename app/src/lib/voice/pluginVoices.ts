// Recorded voices that plugins (voice packs) bring: each running plugin's
// [[voices]] become clip packs for the natural voice (lib/voice/clips.ts),
// and go away when the plugin stops. Files come from the core
// (plugin_voice_file: only voice.json, clips/<name>.mp3 and the sample).
import { invoke } from "../vehicleInvoke";
import { runningManifests, usePlugins, type Manifest, type VoiceDef } from "../plugins";
import { addPack, loadedPacks, removePacks, type PackIndex } from "./clips";
import { useAlerts } from "../alerts";

let synced = false;

const sourceOf = (m: Manifest, v: VoiceDef) => `plugin:${m.id}/${v.id}@${m.version}`;

/** The bytes of a file of plugin `m`'s voice `v`. */
export function voiceFile(m: Manifest, v: VoiceDef, file: string): Promise<ArrayBuffer> {
  return invoke<ArrayBuffer>("plugin_voice_file", { id: m.id, voice: v.id, file });
}

/** A voice.json as the app reads it, or null when it isn't one. */
export function readIndex(bytes: ArrayBuffer, lang: string): PackIndex | null {
  try {
    const j = JSON.parse(new TextDecoder().decode(bytes));
    if (j?.format !== 1 || typeof j.clips !== "object" || !j.clips) return null;
    const clips: Record<string, string> = {};
    for (const [k, f] of Object.entries(j.clips)) if (typeof f === "string" && /^clips\/[A-Za-z0-9_-]{1,64}\.mp3$/.test(f)) clips[k] = f;
    return { ...j, lang, clips } as PackIndex;
  } catch {
    return null;
  }
}

let busy: Promise<void> = Promise.resolve();

/** Bring the loaded plugin voices in line with the running plugins. */
export function syncPluginVoices(): Promise<void> {
  busy = busy.then(async () => {
    const want = new Map<string, { m: Manifest; v: VoiceDef }>();
    for (const m of runningManifests()) for (const v of m.voices ?? []) want.set(sourceOf(m, v), { m, v });
    const have = new Set(loadedPacks().map((p) => p.source).filter((s) => s.startsWith("plugin:")));
    // Same plugin + voice before an update (the source carries the version).
    const known = new Set([...have].map((s) => s.slice(0, s.lastIndexOf("@"))));
    let added: string | null = null;
    for (const s of have) if (!want.has(s)) removePacks(s);
    for (const [source, { m, v }] of want) {
      if (have.has(source)) continue;
      try {
        const index = readIndex(await voiceFile(m, v, "voice.json"), v.lang);
        if (index) {
          addPack({ index, source, read: (f) => voiceFile(m, v, f) });
          if (!known.has(source.slice(0, source.lastIndexOf("@")))) added = v.lang;
        }
      } catch {
        // Plugin stopped meanwhile, or its files are broken: no voice from it.
      }
    }
    // A voice pack the pilot installs becomes the one alerts are spoken in.
    // Not at start-up, nor on an update.
    if (synced && added) useAlerts.getState().set({ natural: true, voiceLang: added });
    synced = true;
  });
  return busy;
}

let started = false;
/** Follow the plugin list from now on. */
export function startPluginVoices() {
  if (started) return;
  started = true;
  let last: unknown = null;
  usePlugins.subscribe((s) => {
    if (s.state === last) return;
    last = s.state;
    void syncPluginVoices();
  });
  void syncPluginVoices();
}

let sample: { stop: () => void } | null = null;

/**
 * Play a voice's sample: from the installed plugin while it runs, else from
 * its sample_url (before install). Resolves when it starts; rejects when
 * there is nothing to play.
 */
export async function playSample(m: Manifest, v: VoiceDef, runs: boolean, volume = 1): Promise<void> {
  sample?.stop();
  let url: string;
  let revoke = false;
  if (runs) {
    url = URL.createObjectURL(new Blob([await voiceFile(m, v, v.sample.split("/").pop()!)], { type: "audio/mpeg" }));
    revoke = true;
  } else if (v.sample_url?.startsWith("https://")) {
    url = v.sample_url;
  } else throw new Error("no sample");
  const a = new Audio(url);
  a.volume = Math.max(0, Math.min(1, volume));
  const done = () => {
    if (revoke) URL.revokeObjectURL(url);
  };
  a.addEventListener("ended", done, { once: true });
  sample = {
    stop: () => {
      a.pause();
      done();
    },
  };
  await a.play();
}
