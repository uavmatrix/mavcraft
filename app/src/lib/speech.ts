// Speech and tones for alerts. Lines the natural voice has clips for are
// played from its voice pack (lib/voice); the rest use the system's voices
// through the Web Speech API. Where the webview has neither (some Linux
// builds have no system voices), alerts fall back to tones.
import i18n from "../i18n";
import { useAlerts } from "./alerts";
import { loadBuiltin, packFor, planAlert, planText, type VoicePack } from "./voice/clips";
import { playLine, stopClips } from "./voice/player";

const synth: SpeechSynthesis | null = typeof speechSynthesis !== "undefined" ? speechSynthesis : null;

export const speechAvailable = () => !!synth;

/** The system's voices, best first: the UI language, then local voices. */
export function voices(): SpeechSynthesisVoice[] {
  if (!synth) return [];
  const lang = (typeof navigator !== "undefined" ? navigator.language : "en").slice(0, 2);
  return synth
    .getVoices()
    .slice()
    .sort((a, b) => Number(b.lang.startsWith(lang)) - Number(a.lang.startsWith(lang)) || Number(b.localService) - Number(a.localService) || a.name.localeCompare(b.name));
}

/** Calls back when the voice list arrives (it loads late on some systems). */
export function onVoicesChanged(cb: () => void): () => void {
  if (!synth) return () => {};
  synth.addEventListener("voiceschanged", cb);
  return () => synth.removeEventListener("voiceschanged", cb);
}

let queued = 0;

/** Speak a line. Urgent lines cut in front of whatever is being said. */
export function say(text: string, urgent = false) {
  const p = useAlerts.getState();
  if (!synth || !p.speech || !text) return;
  if (urgent) {
    stopClips();
    synth.cancel();
    queued = 0;
  } else if (queued >= 3) {
    return; // don't build up a backlog of stale announcements
  }
  const u = new SpeechSynthesisUtterance(text);
  u.volume = p.volume;
  u.rate = p.rate;
  const v = p.voice && synth.getVoices().find((x) => x.name === p.voice);
  if (v) u.voice = v;
  queued++;
  u.onend = u.onerror = () => {
    queued = Math.max(0, queued - 1);
  };
  synth.speak(u);
}

export function stopSpeaking() {
  stopClips();
  synth?.cancel();
  queued = 0;
}

/** The natural voice pack for `lang`, when the natural voice is on. */
function naturalPack(lang: string): VoicePack | null {
  if (!useAlerts.getState().natural) return null;
  void loadBuiltin();
  return packFor(lang) ?? null;
}

function play(pack: VoicePack, files: string[], text: string, urgent: boolean) {
  const p = useAlerts.getState();
  if (urgent) {
    synth?.cancel();
    queued = 0;
  }
  void playLine(pack, files, p.volume, urgent).then((ok) => {
    if (!ok) say(text, urgent);
  });
}

/**
 * Say alert `key` (under alerts.say) with `vars` in spoken form. `text` is
 * the whole line, said by the system voice when the natural voice can't say
 * all of it.
 */
export function sayAlert(key: string, vars: Record<string, string | number>, text: string, urgent = false) {
  const p = useAlerts.getState();
  if (!p.speech || !text) return;
  const lang = i18n.language;
  const pack = naturalPack(lang);
  const files = pack && planAlert(pack.index, lang, key, vars, text);
  if (pack && files) return play(pack, files, text, urgent);
  say(text, urgent);
}

/**
 * Say a whole line as written (an autopilot message, the test line): the
 * natural voice when its pack for the app language, or else the English
 * one (autopilot messages are English), has this exact line.
 */
export function sayLine(text: string, urgent = false) {
  const p = useAlerts.getState();
  if (!p.speech || !text) return;
  for (const lang of [i18n.language, "en"]) {
    const pack = naturalPack(lang);
    const files = pack && planText(pack.index, text);
    if (pack && files) return play(pack, files, text, urgent);
  }
  say(text, urgent);
}

let audio: AudioContext | null = null;

/** One tone for a warning, two for critical. */
export function beep(level: "warn" | "crit") {
  const p = useAlerts.getState();
  if (!p.beep || typeof AudioContext === "undefined") return;
  audio ??= new AudioContext();
  const ctx = audio;
  void ctx.resume();
  const tones = level === "crit" ? [0, 0.18] : [0];
  for (const at of tones) {
    const o = ctx.createOscillator();
    const g = ctx.createGain();
    o.type = "sine";
    o.frequency.value = level === "crit" ? 1046 : 784;
    const t0 = ctx.currentTime + at;
    g.gain.setValueAtTime(0, t0);
    g.gain.linearRampToValueAtTime(0.25 * p.volume, t0 + 0.01);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.14);
    o.connect(g).connect(ctx.destination);
    o.start(t0);
    o.stop(t0 + 0.15);
  }
}
