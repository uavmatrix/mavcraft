// Speech and tones for alerts. Lines the natural voice has clips for are
// played from its voice pack (lib/voice); the rest use the system's voices
// through the Web Speech API. Where the webview has neither (some Linux
// builds have no system voices), alerts fall back to tones.
import i18n from "../i18n";
import type { TFunction } from "i18next";
import { useAlerts } from "./alerts";
import { loadBuiltin, packFor, planAlert, planText, type VoicePack } from "./voice/clips";
import { clipsGen, playLine, stopClips } from "./voice/player";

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
  void playLine(pack, files, p.volume, urgent, p.rate).then((ok) => {
    if (!ok) say(text, urgent);
  });
}

/**
 * The language alerts are spoken in: with the natural voice on, the Ava
 * voice the pilot picked (else the app's language if Ava has it, else
 * English); with the system voice, the app's language.
 */
export function speakLang(): string {
  const p = useAlerts.getState();
  const app = i18n.language;
  if (!p.natural) return app;
  void loadBuiltin();
  for (const l of [p.voiceLang, app, "en"]) if (l && packFor(l)) return l;
  return app;
}

/**
 * Say alert `key` (under alerts.say) in the spoken language; `vars(t)` gives
 * its values in spoken form for that language. When the natural voice
 * can't say all of it, the system voice says the whole line.
 */
export function sayAlert(key: string, vars: (t: TFunction) => Record<string, string | number>, urgent = false) {
  const p = useAlerts.getState();
  if (!p.speech) return;
  const lang = speakLang();
  const t = i18n.getFixedT(lang);
  const v = vars(t);
  const text = t(`alerts.say.${key}`, v);
  if (!text) return;
  const pack = naturalPack(lang);
  const files = pack && planAlert(pack.index, lang, key, v, text);
  if (pack && files) return play(pack, files, text, urgent);
  say(text, urgent);
}

/**
 * Say a whole line as written (an autopilot message): the natural voice
 * when its pack for the spoken language, or else the English one (autopilot
 * messages are English), has this exact line.
 */
export function sayLine(text: string, urgent = false) {
  const p = useAlerts.getState();
  if (!p.speech || !text) return;
  for (const lang of [speakLang(), "en"]) {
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

/**
 * The Test button: the test line in the voice that speaks alerts, then, when
 * that is Ava, one line in the system voice that says what she hasn't recorded.
 */
export async function testVoices() {
  stopSpeaking();
  const p = useAlerts.getState();
  if (!p.speech) return;
  const lang = speakLang();
  const t = i18n.getFixedT(lang);
  const line = t("alerts.testLine");
  const pack = naturalPack(lang);
  const files = pack && planText(pack.index, line);
  if (!pack || !files) return say(line, true);
  const played = playLine(pack, files, p.volume, true, p.rate);
  const run = clipsGen(); // after playLine's own stop
  const ok = await played;
  if (clipsGen() !== run) return; // cut off by an urgent alert or another Test
  if (!ok) say(line, true);
  say(t("alerts.testFallbackLine"));
}
