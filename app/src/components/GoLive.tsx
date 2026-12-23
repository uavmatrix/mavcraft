// Go live settings (Video drawer), the LIVE badge on the main video and the
// chip in the top bar.
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { ResetSection } from "./ResetSection";
import { Eye, EyeOff, Globe, X } from "lucide-react";
import { Fold } from "./Fold";
import { Seg } from "./HudOutput";
import { Row } from "./ParamControls";
import { NumField } from "./settings/NumField";
import { errorText } from "../lib/actions";
import { openExternal } from "../lib/help";
import { HUD_OUT_FPS, HUD_OUT_SIZES, type HudOutContent } from "../lib/hudOutput";
import {
  hasLiveSecret,
  LIVE_SERVICES,
  problemText,
  readSrt,
  saveLiveSecret,
  saveServer,
  setLiveSound,
  splitRtmp,
  startGoLive,
  stopGoLive,
  useGoLive,
  useGoLivePrefs,
  validRtmpUrl,
  validSrtHost,
  YOUTUBE_STUDIO,
  type LiveSecret,
} from "../lib/goLive";
import { useApp } from "../lib/store";

const CONTENTS: HudOutContent[] = ["videoHud", "hud", "video"];

/** A key or passphrase that goes to the keychain. A saved one is never shown again. */
function SecretRow({ id, label, help, disabled, version }: { id: LiveSecret; label: string; help?: string; disabled: boolean; version: number }) {
  const { t } = useTranslation();
  const [value, setValue] = useState("");
  const [show, setShow] = useState(false);
  const [stored, setStored] = useState<"keychain" | "session" | null>(null);
  useEffect(() => {
    let on = true;
    void hasLiveSecret(id)
      .then((h) => on && setStored(h))
      .catch(() => {});
    return () => {
      on = false;
    };
  }, [id, version]);
  const save = async (v: string) => {
    try {
      const where = await saveLiveSecret(id, v);
      setStored(v ? where : null);
      setValue("");
    } catch (e) {
      useApp.getState().toast("error", errorText(e));
    }
  };
  const commit = () => void (value.trim() && save(value.trim()));
  const where = stored === "keychain" ? t("goLive.saved") : stored === "session" ? t("goLive.savedSession") : undefined;
  return (
    <Row label={label} help={[help, where].filter(Boolean).join(" ") || undefined}>
      <input
        className="input w-40 num"
        type={show ? "text" : "password"}
        autoComplete="off"
        spellCheck={false}
        aria-label={label}
        data-testid={`live-${id}`}
        disabled={disabled}
        placeholder={stored ? "••••••••" : ""}
        value={value}
        onChange={(e) => setValue(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => e.key === "Enter" && commit()}
      />
      {/* Pressing a button must not take the focus first: that would save and empty the field. */}
      {value ? (
        <button className="btn btn-ghost h-7 w-7 p-0" title={t(show ? "goLive.hide" : "goLive.show")} aria-label={t(show ? "goLive.hide" : "goLive.show")} onMouseDown={(e) => e.preventDefault()} onClick={() => setShow(!show)}>
          {show ? <EyeOff size={13} /> : <Eye size={13} />}
        </button>
      ) : (
        <button className="btn btn-ghost h-7 w-7 p-0" title={t("goLive.forget")} aria-label={t("goLive.forget")} disabled={disabled || !stored} onClick={() => void save("")}>
          <X size={13} />
        </button>
      )}
    </Row>
  );
}

/** Text that is saved on Enter or when the field is left. `tidy` gives the part
 * that stays in the field: a pasted address can have a key in it. */
function TextField({ value, commit, tidy, ok, label, placeholder, disabled }: { value: string; commit: (v: string) => void; tidy: (v: string) => string; ok: (v: string) => boolean; label: string; placeholder: string; disabled: boolean }) {
  const [text, setText] = useState(value);
  useEffect(() => setText(value), [value]);
  const bad = !!text.trim() && !ok(tidy(text));
  const done = () => {
    if (text.trim() === value) return;
    commit(text.trim());
    setText(tidy(text));
  };
  return (
    <input
      className={`input w-[11.5rem] num ${bad ? "border-[#ef4444]" : ""}`}
      dir="ltr"
      autoComplete="off"
      spellCheck={false}
      aria-label={label}
      aria-invalid={bad}
      placeholder={placeholder}
      disabled={disabled}
      value={text}
      onChange={(e) => setText(e.target.value)}
      onBlur={done}
      onKeyDown={(e) => e.key === "Enter" && done()}
    />
  );
}

/** Video drawer section: where to stream, the key, what to send, and the button. */
export function GoLiveSection() {
  const { t } = useTranslation();
  const p = useGoLivePrefs();
  const rt = useGoLive();
  const busy = rt.running || rt.starting;
  // Bumped when something else than the field itself saved a secret.
  const [version, setVersion] = useState(0);
  const encodes = p.content !== "video";
  const setServer = (service: "rtmp" | "srt") => (text: string) =>
    void saveServer(service, text)
      .then((secrets) => secrets && setVersion((v) => v + 1))
      .catch((e) => useApp.getState().toast("error", errorText(e)));
  return (
    <Fold id="goLive" title={t("goLive.title")} testId="go-live" summary={rt.running ? t(`goLive.state.${rt.status?.state === "failed" ? "retrying" : (rt.status?.state ?? "connecting")}`) : t(`goLive.services.${p.service}`)}>
      <p className="px-3 pb-1 text-[10.5px] text-dim">{t("goLive.intro")}</p>
      <Row label={t("goLive.service")} help={t(`goLive.${p.service}Help`)}>
        <Seg value={p.service} options={LIVE_SERVICES} set={(service) => p.set({ service })} label={(s) => t(`goLive.services.${s}`)} disabled={busy} />
      </Row>
      {p.service === "youtube" && (
        <div className="px-3 py-1.5 border-b border-line/60">
          <button className="btn btn-ghost h-6 text-[11px] gap-1 inline-flex items-center" onClick={() => void openExternal(YOUTUBE_STUDIO)}>
            <Globe size={12} />
            {t("goLive.openStudio")}
          </button>
        </div>
      )}
      {p.service === "rtmp" && (
        <Row label={t("goLive.server")}>
          <TextField value={p.rtmpUrl} commit={setServer("rtmp")} tidy={(v) => splitRtmp(v)?.url ?? v.trim()} ok={validRtmpUrl} label={t("goLive.server")} placeholder="rtmps://live.example.com/app" disabled={busy} />
        </Row>
      )}
      {p.service !== "srt" && <SecretRow key={p.service} id={`${p.service}.key`} label={t("goLive.key")} disabled={busy} version={version} />}
      {p.service === "srt" && (
        <>
          <Row label={t("goLive.server")}>
            <TextField value={p.srtHost} commit={setServer("srt")} tidy={(v) => readSrt(v).host} ok={validSrtHost} label={t("goLive.server")} placeholder="203.0.113.5:9000" disabled={busy} />
          </Row>
          <SecretRow id="srt.streamId" label={t("goLive.streamId")} disabled={busy} version={version} />
          <SecretRow id="srt.passphrase" label={t("goLive.passphrase")} help={t("goLive.passphraseHelp")} disabled={busy} version={version} />
          <Row label={t("goLive.latency")} help={t("goLive.latencyHelp")}>
            <NumField value={p.srtLatencyMs} digits={0} min={20} max={8000} step={50} width="w-20" disabled={busy} onCommit={(v) => p.set({ srtLatencyMs: Math.round(v) })} />
            <span className="text-xs text-dim">ms</span>
          </Row>
        </>
      )}
      <Row label={t("hudOut.content")} help={t(`hudOut.contentHelp.${p.content}`)}>
        <Seg value={p.content} options={CONTENTS} set={(content) => p.set({ content })} label={(c) => t(`hudOut.contents.${c}`)} disabled={busy} />
      </Row>
      {encodes && (
        <>
          <Row label={t("hudOut.size")}>
            <Seg value={p.size} options={HUD_OUT_SIZES} set={(size) => p.set({ size })} label={(v) => `${v}p`} disabled={busy} />
          </Row>
          <Row label={t("hudOut.fps")}>
            <Seg value={p.fps} options={HUD_OUT_FPS} set={(fps) => p.set({ fps })} label={String} disabled={busy} />
          </Row>
          <Row label={t("hudOut.bitrate")}>
            <NumField value={p.kbps} digits={0} min={300} max={50000} step={500} width="w-20" disabled={busy} onCommit={(v) => p.set({ kbps: Math.round(v) })} />
            <span className="text-xs text-dim">kbit/s</span>
          </Row>
          <Row label={t("hudOut.hudStyle")}>
            <Seg value={p.hudMode} options={["full", "minimal"] as const} set={(hudMode) => p.set({ hudMode })} label={(m) => t(`video.hud.${m}`)} disabled={busy} />
          </Row>
        </>
      )}
      <Row label={t("goLive.sound")} help={t("goLive.soundHelp")}>
        <Seg value={p.sound} options={[true, false]} set={setLiveSound} label={(on) => t(on ? "common.on" : "common.off")} />
      </Row>
      {/* The server addresses stay: the user typed them in. */}
      <ResetSection prefs={useGoLivePrefs} keys={["service", "srtLatencyMs", "content", "size", "fps", "kbps", "hudMode", "sound"]} disabled={busy} />
      <div className="px-3 py-2 flex items-center gap-2">
        {busy ? (
          <button className="btn flex-1" onClick={stopGoLive}>
            {t("goLive.stop")}
          </button>
        ) : (
          <button className="btn btn-primary flex-1" onClick={() => void startGoLive()}>
            {t("goLive.start")}
          </button>
        )}
      </div>
      {rt.running && <LiveLine />}
      {!busy && rt.error && <p className="px-3 pb-2 text-[10.5px] text-[#f87171] break-words">{rt.error}</p>}
    </Fold>
  );
}

// The dots stay still: without working graphics one pulsing dot over the video
// takes the whole window to 3 frames a second.
const dot = (state: string | undefined) => (state === "live" ? "bg-[#ef4444]" : "bg-warn");

/** How the stream is doing. */
function LiveLine() {
  const { t } = useTranslation();
  const p = useGoLivePrefs();
  const rt = useGoLive();
  const st = rt.status;
  const state = st?.state ?? "connecting";
  const parts = [
    st?.width ? `${st.width}×${st.height}` : null,
    `${rt.fps} fps`,
    `${(rt.kbps / 1000).toFixed(1)} Mbit/s`,
    rt.encoder ? t(`hudOut.encoder.${rt.encoder}`) : t("hudOut.passthrough"),
    p.sound && st ? t(`goLive.soundState.${st.sound}`) : null,
    st?.rttMs ? `${st.rttMs} ms` : null,
    st?.resent ? t("goLive.resent", { count: st.resent }) : null,
    st?.dropped ? t("goLive.dropped", { count: st.dropped }) : null,
    st?.reconnects ? t("goLive.reconnects", { count: st.reconnects }) : null,
    rt.skipped > 0 ? t("hudOut.skipped", { count: rt.skipped }) : null,
  ].filter(Boolean);
  return (
    <div className="px-3 pb-2 text-[10.5px] num text-muted flex flex-wrap gap-x-2" data-testid="live-line" data-state={state}>
      <span className="flex items-center gap-1 font-semibold">
        <span className={`h-1.5 w-1.5 rounded-full ${dot(state)}`} />
        {t(`goLive.state.${state === "failed" ? "retrying" : state}`)}
      </span>
      {parts.map((s) => (
        <span key={s}>{s}</span>
      ))}
      {st?.error && <span className="basis-full text-warn">{problemText(st.error)}</span>}
      {st?.slow && <span className="basis-full text-warn">{t("goLive.slow")}</span>}
      {rt.choppy >= 3 && <span className="basis-full text-warn">{t("goLive.choppy")}</span>}
      {rt.noVideo && <span className="basis-full text-warn">{t(rt.content === "video" ? "goLive.noVideoOnly" : "goLive.noVideo")}</span>}
    </div>
  );
}

/** Time on air as h:mm:ss, updated every second; empty before it went live. */
function useOnAir(): string {
  const since = useGoLive((s) => s.since);
  const [, tick] = useState(0);
  useEffect(() => {
    if (!since) return;
    const id = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(id);
  }, [since]);
  if (!since) return "";
  const s = Math.max(0, Math.floor((Date.now() - since) / 1000));
  const two = (n: number) => String(n).padStart(2, "0");
  const h = Math.floor(s / 3600);
  return h ? `${h}:${two(Math.floor(s / 60) % 60)}:${two(s % 60)}` : `${Math.floor(s / 60)}:${two(s % 60)}`;
}

/** LIVE and time on air on the main video; amber while it isn't getting out. */
export function LiveBadge() {
  const { t } = useTranslation();
  const running = useGoLive((s) => s.running);
  const state = useGoLive((s) => s.status?.state);
  const time = useOnAir();
  if (!running) return null;
  return (
    <div className="flex items-center gap-1.5 rounded-sm bg-black/55 px-1.5 py-0.5 text-[10.5px] num font-semibold text-white whitespace-nowrap">
      <span className={`h-2 w-2 rounded-full ${dot(state)}`} />
      {state === "live" ? t("goLive.badge") : t(`goLive.state.${state === "failed" || !state ? "connecting" : state}`)} {time}
    </div>
  );
}

/** Top bar chip while streaming: on every page, so nobody forgets it is on. */
export function LiveChip() {
  const { t } = useTranslation();
  const running = useGoLive((s) => s.running);
  const live = useGoLive((s) => s.status?.state === "live");
  const retrying = useGoLive((s) => s.status?.state === "retrying");
  const time = useOnAir();
  if (!running) return null;
  return (
    <button
      data-drawer-tabs
      data-testid="live-chip"
      className={`shrink-0 inline-flex items-center gap-1.5 h-[22px] px-2 rounded-[5px] text-white text-xs font-bold hover:brightness-110 whitespace-nowrap ${live ? "bg-bad" : "bg-[#b45309]"}`}
      title={t(retrying ? "goLive.chipRetrying" : "goLive.chipHelp")}
      onClick={() => useApp.getState().showDrawer("video")}
    >
      <i className={`w-1.5 h-1.5 rounded-full bg-white ${live ? "" : "opacity-50"}`} />
      {t("goLive.badge")} <span className="num font-semibold">{time}</span>
    </button>
  );
}
