// Speech and tones for alerts. Lines the natural voice has clips for are
// played from its voice pack (lib/voice); the rest use the system's voices
// through the Web Speech API. Where the webview has neither (some Linux
// builds have no system voices), alerts fall back to tones.
import i18n from "../i18n";
import type { TFunction } from "i18next";
import { useAlerts } from "./alerts";
import { loadBuiltin, packFor, planAlert, planText, type VoicePack } from "./voice/clips";
import { loadMessages, planMessage } from "./voice/messages";
import { prepare, sendable, withOnline } from "./voice/online";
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

/**
 * The language a drone message is read in. ArduPilot and PX4 write English,
 * whatever language the app is in; without this the system reads it with the
 * app language's voice. Undefined (the app's language) for a pilot's own
 * warning and for a script's message in another alphabet.
 */
const messageLang = (text: string, fixed: boolean) => (fixed || /[^\x00-\x7f]/.test(text) ? undefined : "en");

/**
 * Speak a line. Urgent lines cut in front of whatever is being said. `lang` is
 * the text's language when it isn't the app's: it picks the system's voice
 * unless the pilot picked one.
 */
export function say(text: string, urgent = false, lang?: string) {
  const p = useAlerts.getState();
  if (!synth || !p.speech || !text) return;
  if (urgent) {
    stopClips();
    synth.cancel();
    queued = 0;
  } else if (queued >= 3) {
    return; // don't build up a backlog of stale announcements
  }
  speak(text, () => {}, lang);
}

/** Say a drone message with the system's voice, after the drone's name when there is one. */
function sayMessage(text: string, urgent: boolean, from: string | undefined, fixed: boolean) {
  const lang = messageLang(text, fixed);
  if (!from || !lang || lang === i18n.language) return say(from ? `${from}: ${text}` : text, urgent, lang);
  // The pilot named the drone, in any language: the name is read as the app's, the message as English.
  if (!synth || !useAlerts.getState().speech || (!urgent && queued >= 3)) return;
  say(from, urgent);
  speak(text, () => {}, lang);
}

function speak(text: string, after: () => void, lang?: string) {
  const p = useAlerts.getState();
  const u = new SpeechSynthesisUtterance(text);
  // Unset, it is read as the page's language: the app's.
  if (lang && lang !== i18n.language) u.lang = lang;
  u.volume = p.volume;
  u.rate = p.rate;
  const v = p.voice && synth!.getVoices().find((x) => x.name === p.voice);
  if (v) u.voice = v;
  queued++;
  u.onend = u.onerror = () => {
    queued = Math.max(0, queued - 1);
    after();
  };
  synth!.speak(u);
}

export function stopSpeaking() {
  cancelLines();
  stopClips();
  synth?.cancel();
  queued = 0;
}

/** The natural voice pack for `lang`, when the natural voice is on. */
function naturalPack(lang: string): VoicePack | null {
  if (!useAlerts.getState().natural) return null;
  void loadBuiltin();
  void loadMessages();
  return packFor(lang) ?? null;
}

/** Plays a planned line; resolves when it has been said (or cut off). `orElse` says it when the clips don't play. */
function play(pack: VoicePack, files: string[], urgent: boolean, orElse: () => void): Promise<void> {
  const p = useAlerts.getState();
  if (urgent) {
    synth?.cancel();
    queued = 0;
  }
  const played = playLine(pack, files, p.volume, urgent, p.rate);
  const run = clipsGen(); // after playLine's own stop
  return played.then((ok) => {
    // Not when it was cut off: by an urgent line, Stop or mute.
    if (!ok && clipsGen() === run) orElse();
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
  if (pack && files) return play(pack, files, urgent, () => say(text, urgent, lang));
  say(text, urgent, lang);
}

/**
 * Say a message: an autopilot's (STATUSTEXT) or a pilot's own warning. The
 * natural voice says it when its pack for the spoken language, or else the
 * English one (autopilot messages are English), can say all of it: a recorded
 * line, a known ArduPilot/PX4 message built from its pieces, or a clip
 * fetched before (lib/voice/online). Else the system voice says it, and its
 * clip is fetched for next time (`fixed` text, a pilot's own warning, even
 * with numbers in it). `from` is the drone's name when it isn't the drone in
 * view: said first, the same way.
 *
 * Nothing waits for the network: at most a clip kept on this computer is read.
 */
export function sayLine(text: string, urgent = false, from?: string, fixed = false) {
  const p = useAlerts.getState();
  if (!p.speech || !text) return;
  if (!p.natural) return sayMessage(text, urgent, from, fixed);
  if (urgent) {
    // Cuts in: lines waiting their turn are dropped, what is playing stops.
    cancelLines();
    stopClips();
    synth?.cancel();
    queued = 0;
  } else if (waiting >= 3) {
    return; // don't build up a backlog of stale announcements
  }
  // One after another (name and message together), so a line that needs a
  // disk read keeps its place and two drones' lines never overlap.
  const run = lineGen;
  waiting++;
  lines = lines
    .then(() => (run === lineGen ? sayNatural(run, text, urgent, from, fixed) : undefined))
    .catch(() => {})
    .finally(() => {
      waiting = Math.max(0, waiting - 1);
    });
}

let lines: Promise<void> = Promise.resolve();
let waiting = 0;
/** Bumped by Stop, mute and urgent lines: lines started before it are dropped. */
let lineGen = 0;
function cancelLines() {
  lineGen++;
}
/** Whether a line started at `run` should still be said. */
const live = (run: number) => run === lineGen && useAlerts.getState().speech;

function planBody(lang: string, text: string): { lang: string; pack: VoicePack; files: string[] } | null {
  for (const l of [lang, "en"]) {
    const base = naturalPack(l);
    const pack = base && withOnline(base, l);
    const files = pack && planMessage(pack.index, l, text);
    if (pack && files) return { lang: l, pack, files };
  }
  return null;
}

/**
 * Whether a line Ava can't say yet is worth recording: a pilot's own warning
 * (`fixed`) is; an autopilot or script message only without numbers in it
 * (numbers change, so each one would be new text every time).
 */
const worthFetching = (text: string, fixed: boolean) => sendable(text) && (fixed || !/\d/.test(text));

async function sayNatural(run: number, text: string, urgent: boolean, from: string | undefined, fixed: boolean) {
  const lang = speakLang();
  // The message formats ship with the app.
  await loadMessages().catch(() => {});
  if (!live(run)) return;
  let body = planBody(lang, text);
  if (!body && worthFetching(text, fixed)) {
    // Kept from an earlier time: ready now. Else fetched for next time.
    if (await prepare(fixed ? lang : "en", text)) body = planBody(lang, text);
    if (!live(run)) return;
  }
  if (!body) {
    sayMessage(text, urgent, from, fixed);
    return;
  }
  if (!from) return atMost(play(body.pack, body.files, urgent, () => sayMessage(text, urgent, undefined, fixed)), 30_000);
  // The name in the pack that says the message (English when the picked
  // language has no pattern for it): a kept clip is a disk read, else it is
  // fetched for next time in that language.
  if (await prepare(body.lang, from)) body = planBody(lang, text) ?? body;
  if (!live(run)) return;
  const name = planText(body.pack.index, from);
  if (name) return atMost(play(body.pack, [...name, ...body.files], urgent, () => sayMessage(text, urgent, from, fixed)), 30_000);
  // Name not recorded yet: the system voice says it, then Ava the rest.
  if (!synth) return atMost(play(body.pack, body.files, urgent, () => sayMessage(text, urgent, undefined, fixed)), 30_000);
  if (urgent) {
    stopClips();
    synth.cancel();
    queued = 0;
  }
  await atMost(new Promise<void>((done) => speak(from, done)), 10_000);
  if (!live(run)) return;
  await atMost(play(body.pack, body.files, urgent, () => sayMessage(text, urgent, undefined, fixed)), 30_000);
}

/** Waits for `p`, but never longer than `ms`: a webview that drops an
 * utterance's end event must not hold every later line. */
const atMost = (p: Promise<void>, ms: number) =>
  new Promise<void>((done) => {
    const t = setTimeout(done, ms);
    void p.finally(() => {
      clearTimeout(t);
      done();
    });
  });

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
  if (!pack || !files) return say(line, true, lang);
  const played = playLine(pack, files, p.volume, true, p.rate);
  const run = clipsGen(); // after playLine's own stop
  const ok = await played;
  if (clipsGen() !== run) return; // cut off by an urgent alert or another Test
  if (!ok) say(line, true, lang);
  say(t("alerts.testFallbackLine"), false, lang);
}
