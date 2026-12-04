import { useTranslation } from "react-i18next";
import { Command, Plug, Unplug } from "lucide-react";
import { useApp } from "../lib/store";
import { setRecording } from "../lib/video";

function Chip({ tone = "ok", children, title }: { tone?: "ok" | "warn" | "bad" | "off"; children: React.ReactNode; title?: string }) {
  const dot = { ok: "bg-ok", warn: "bg-warn", bad: "bg-bad", off: "bg-dim" }[tone];
  return (
    <span title={title} className="inline-flex items-center gap-1.5 h-[22px] px-2 rounded-[5px] bg-raised text-xs whitespace-nowrap num">
      <i className={`w-1.5 h-1.5 rounded-full ${dot}`} />
      {children}
    </span>
  );
}

export function TopBar() {
  const { t } = useTranslation();
  const s = useApp();
  const tel = s.t;
  const fixNames = t("gps.fix", { returnObjects: true }) as string[];
  const vehicle = s.connected && s.vehicleSeen && tel;
  const batTone = !tel || tel.battery_remaining < 0 ? "off" : tel.battery_remaining < 20 ? "bad" : tel.battery_remaining < 35 ? "warn" : "ok";
  const linkTone = !s.connected ? "off" : s.vehicleLost ? "bad" : tel && tel.link_loss_pct > 10 ? "warn" : "ok";
  return (
    <header className="h-[38px] flex items-center gap-2 px-2.5 pl-[62px] bg-panel border-b border-line relative z-20">
      {vehicle ? (
        <>
          <span className="font-semibold text-sm">
            {t(`vehicleClass.${tel.class ?? "other"}`)}
            <small className="text-muted font-normal ml-1.5">
              {t(`firmware.${tel.firmware ?? "generic"}`)} · {t("top.sysid", { id: tel.sysid })}
            </small>
          </span>
          {tel.armed ? (
            <span className="bg-bad text-white font-bold px-2 py-0.5 rounded-[5px] tracking-wide text-[11px]">{t("hud.armed")}</span>
          ) : (
            <span className="border border-line text-muted font-semibold px-2 py-0.5 rounded-[5px] text-[11px]">{t("hud.disarmed")}</span>
          )}
          <button className="border border-line px-2 py-0.5 rounded-[5px] font-semibold text-xs hover:bg-raised" onClick={() => s.openDrawer("vehicle")}>
            {tel.mode}
          </button>
          <Chip tone={tel.gps_fix >= 3 ? "ok" : "warn"}>
            {t("top.gps")} {fixNames[tel.gps_fix] ?? tel.gps_fix} · {tel.gps_sats}
          </Chip>
          <Chip tone={batTone}>
            {tel.battery_voltage.toFixed(1)} V{tel.battery_remaining >= 0 ? ` · ${tel.battery_remaining}%` : ""}
          </Chip>
        </>
      ) : (
        <span className="text-muted text-sm">{s.searching ? t("link.searching") : s.connected ? t("top.waitingVehicle") : t("top.notConnected")}</span>
      )}
      <span className="flex-1" />
      <RecChip />
      {s.paramProgress && (
        <Chip tone="warn">
          {t("params.loading", { received: s.paramProgress.received, total: s.paramProgress.total || "?" })}
        </Chip>
      )}
      {s.missionProgress && (
        <Chip tone="warn">
          {t(`plan.progress.${s.missionProgress.op}`, { done: s.missionProgress.done, total: s.missionProgress.total })}
        </Chip>
      )}
      <Chip tone={linkTone} title={s.linkUrl ?? ""}>
        {s.connected ? (s.demo ? t("link.demo") : s.linkUrl) : t("link.offline")}
        {s.connected && tel ? ` · ${tel.link_msgs_per_s.toFixed(0)}/s` : ""}
      </Chip>
      <button className="btn btn-ghost h-[24px] px-1.5" title={t("link.title")} onClick={() => s.openDrawer("link")}>
        {s.connected ? <Plug size={14} /> : <Unplug size={14} />}
      </button>
      <button className="btn h-[24px] px-2 text-muted" onClick={() => s.set({ paletteOpen: true })} title={t("palette.title")}>
        <Command size={12} /> <span className="text-xs">K</span>
      </button>
    </header>
  );
}

/** Shows while any stream records; click to stop them all. */
function RecChip() {
  const { t } = useTranslation();
  const rec = useApp((s) => s.recording);
  const urls = Object.keys(rec);
  if (!urls.length) return null;
  return (
    <button
      className="inline-flex items-center gap-1.5 h-[22px] px-2 rounded-[5px] bg-[#ef4444]/15 text-[#ef4444] text-xs font-semibold num hover:bg-[#ef4444]/25"
      title={`${t("video.stopAllRecording")}\n${urls.map((u) => rec[u].path).join("\n")}`}
      onClick={() => urls.forEach((u) => void setRecording(u, false))}
    >
      <i className="w-1.5 h-1.5 rounded-full bg-[#ef4444] animate-pulse" />
      {t("video.rec")}
      {urls.length > 1 ? ` ${urls.length}` : ""}
    </button>
  );
}
