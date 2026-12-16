// Speech and tones for alerts. Speech uses the system's voices through the
// Web Speech API; where the webview has none (some Linux builds), alerts
// fall back to tones.
import { useAlerts } from "./alerts";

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
  synth?.cancel();
  queued = 0;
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
