// HUD output settings (Video drawer) and the "OUT" badge on the main video.
import { useEffect, useState } from "react";
import { Fold } from "./Fold";
import { useTranslation } from "react-i18next";
import { Check, Copy } from "lucide-react";
import { Row } from "./ParamControls";
import { HUD_OUT_FPS, HUD_OUT_SIZES, rtspUrls, startHudOutput, stopHudOutput, useHudOut, useHudOutPrefs, validTarget, type HudOutContent } from "../lib/hudOutput";

const CONTENTS: HudOutContent[] = ["videoHud", "hud", "video"];

function Seg<T extends string | number | boolean>({ value, options, set, label, disabled }: { value: T; options: readonly T[]; set: (v: T) => void; label: (v: T) => string; disabled?: boolean }) {
  return (
    <div className="seg">
      {options.map((o) => (
        <button key={String(o)} data-on={value === o} disabled={disabled} onClick={() => set(o)}>
          {label(o)}
        </button>
      ))}
    </div>
  );
}

function CopyButton({ text, title }: { text: string; title: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      className="btn h-6 w-6 p-0 grid place-items-center shrink-0"
      title={title}
      aria-label={title}
      onClick={() =>
        void navigator.clipboard?.writeText(text).then(() => {
          setDone(true);
          setTimeout(() => setDone(false), 1200);
        })
      }
    >
      {done ? <Check size={12} /> : <Copy size={12} />}
    </button>
  );
}

/** Video drawer section: what to send, where to, quality, and Start/Stop. */
export function HudOutputSection() {
  const { t } = useTranslation();
  const p = useHudOutPrefs();
  const rt = useHudOut();
  const busy = rt.running || rt.starting;
  const encodes = p.content !== "video";
  const onOff = (v: boolean) => (v ? t("common.on") : t("common.off"));
  const urls = rtspUrls(p.rtspPort, p.rtspPath, p.rtspLan, rt.addresses);
  const targetOk = validTarget(p.udpTarget);
  return (
    <Fold id="hudOut" title={t("hudOut.title")} summary={rt.running ? t("fold.running") : t(`hudOut.contents.${p.content}`)}>
      <p className="px-3 pb-1 text-[10.5px] text-dim">{t("hudOut.intro")}</p>
      <Row label={t("hudOut.content")} help={t(`hudOut.contentHelp.${p.content}`)}>
        <Seg value={p.content} options={CONTENTS} set={(content) => p.set({ content })} label={(c) => t(`hudOut.contents.${c}`)} disabled={busy} />
      </Row>
      <Row label={t("hudOut.rtsp")} help={p.rtsp ? t(p.rtspLan ? "hudOut.rtspLanHelp" : "hudOut.rtspLocalHelp") : undefined}>
        <Seg value={p.rtsp} options={[true, false]} set={(rtsp) => p.set({ rtsp })} label={onOff} disabled={busy} />
      </Row>
      {p.rtsp && (
        <>
          <Row label={t("hudOut.rtspPort")}>
            <input
              className="input w-20 num text-end"
              type="number"
              min={1}
              max={65535}
              disabled={busy}
              value={p.rtspPort}
              onChange={(e) => {
                const v = Math.round(Number(e.target.value));
                if (v > 0 && v < 65536) p.set({ rtspPort: v });
              }}
            />
          </Row>
          <Row label={t("hudOut.rtspLan")}>
            <Seg value={p.rtspLan} options={[false, true]} set={(rtspLan) => p.set({ rtspLan })} label={(v) => t(v ? "hudOut.lanAll" : "hudOut.lanThis")} disabled={busy} />
          </Row>
          <div className="px-3 py-1.5 border-b border-line/60 space-y-1">
            {urls.map((u) => (
              <div key={u} className="flex items-center gap-1.5">
                <span className="flex-1 num text-[11px] text-muted break-all select-text">{u}</span>
                <CopyButton text={u} title={t("hudOut.copyLink")} />
              </div>
            ))}
            {p.rtspLan && !rt.running && <p className="text-[10.5px] text-dim">{t("hudOut.lanAddressesLater")}</p>}
          </div>
        </>
      )}
      <Row label={t("hudOut.udp")} help={p.udp ? t("hudOut.udpHelp") : undefined}>
        <Seg value={p.udp} options={[true, false]} set={(udp) => p.set({ udp })} label={onOff} disabled={busy} />
      </Row>
      {p.udp && (
        <Row label={t("hudOut.udpTarget")}>
          <input
            className={`input w-40 num ${targetOk ? "" : "border-[#ef4444]"}`}
            disabled={busy}
            value={p.udpTarget}
            placeholder="127.0.0.1:5700"
            aria-invalid={!targetOk}
            onChange={(e) => p.set({ udpTarget: e.target.value })}
          />
          {rt.running && rt.status?.sdp && <CopyButton text={rt.status.sdp} title={t("hudOut.copySdp")} />}
        </Row>
      )}
      <Row label={t("hudOut.record")} help={p.record ? t("hudOut.recordHelp") : undefined}>
        <Seg value={p.record} options={[true, false]} set={(record) => p.set({ record })} label={onOff} disabled={busy} />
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
            <input
              className="input w-20 num text-end"
              type="number"
              min={300}
              max={50000}
              step={500}
              disabled={busy}
              value={p.kbps}
              onChange={(e) => {
                const v = Math.round(Number(e.target.value));
                if (v >= 300 && v <= 50000) p.set({ kbps: v });
              }}
            />
            <span className="text-xs text-dim">kbit/s</span>
          </Row>
          <Row label={t("hudOut.hudStyle")}>
            <Seg value={p.hudMode} options={["full", "minimal"] as const} set={(hudMode) => p.set({ hudMode })} label={(m) => t(`video.hud.${m}`)} disabled={busy} />
          </Row>
        </>
      )}
      <div className="px-3 py-2 flex items-center gap-2">
        {rt.running ? (
          <button className="btn flex-1" onClick={() => void stopHudOutput()}>
            {t("hudOut.stop")}
          </button>
        ) : (
          <button className="btn btn-primary flex-1" disabled={rt.starting} onClick={() => void startHudOutput()}>
            {rt.starting ? t("hudOut.starting") : t("hudOut.start")}
          </button>
        )}
      </div>
      {rt.running && <LiveLine />}
      {!rt.running && rt.error && <p className="px-3 pb-2 text-[10.5px] text-[#f87171] break-all">{rt.error}</p>}
    </Fold>
  );
}

/** What is going out right now. */
function LiveLine() {
  const { t } = useTranslation();
  const rt = useHudOut();
  const st = rt.status;
  const parts = [
    st && st.width ? `${st.width}×${st.height}` : null,
    `${rt.fps} fps`,
    `${(rt.kbps / 1000).toFixed(1)} Mbit/s`,
    rt.encoder ? t(`hudOut.encoder.${rt.encoder}`) : t("hudOut.passthrough"),
    st ? t("hudOut.clients", { count: st.rtspClients }) : null,
    rt.skipped > 0 ? t("hudOut.skipped", { count: rt.skipped }) : null,
  ].filter(Boolean);
  return (
    <div className="px-3 pb-2 text-[10.5px] num text-muted flex flex-wrap gap-x-2">
      <span className="flex items-center gap-1 font-semibold">
        <span className="h-1.5 w-1.5 rounded-full bg-[#ef4444] animate-pulse" />
        {t("hudOut.live")}
      </span>
      {parts.map((p) => (
        <span key={p}>{p}</span>
      ))}
      {rt.noVideo && <span className="basis-full text-warn">{t("hudOut.noVideo")}</span>}
      {st?.recording && (
        <span className="basis-full truncate text-dim" title={st.recording}>
          {t("hudOut.recordingTo", { path: st.recording })}
        </span>
      )}
    </div>
  );
}

/** "OUT" and running time on the main video while the HUD output sends. */
export function HudOutBadge() {
  const { t } = useTranslation();
  const running = useHudOut((s) => s.running);
  const since = useHudOut((s) => s.since);
  const clients = useHudOut((s) => s.status?.rtspClients ?? 0);
  const [, tick] = useState(0);
  useEffect(() => {
    if (!running) return;
    const id = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(id);
  }, [running]);
  if (!running) return null;
  const s = Math.floor((Date.now() - since) / 1000);
  const mmss = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
  return (
    <div
      className="absolute start-1/2 -translate-x-1/2 bottom-8 flex items-center gap-1.5 rounded-sm bg-black/55 px-1.5 py-0.5 text-[10.5px] num font-semibold text-white pointer-events-none"
      title={t("hudOut.badgeTitle", { count: clients })}
    >
      <span className="h-2 w-2 rounded-full bg-primary animate-pulse" />
      {t("hudOut.badge")} {mmss}
    </div>
  );
}
