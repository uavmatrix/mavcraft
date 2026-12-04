// Shown on the Fly screen until a link is open.
import { useTranslation } from "react-i18next";
import branding from "../branding.json";
import { core } from "../lib/core";
import { run } from "../lib/actions";
import { useApp } from "../lib/store";
import { connectTo } from "./Drawers";

export function Welcome() {
  const { t } = useTranslation();
  const s = useApp();
  if (s.connected) return null;
  return (
    <div className="absolute inset-0 z-[900] grid place-items-center bg-bg/70 backdrop-blur-[2px]">
      <div className="panel w-[420px] p-5">
        <h1 className="text-[20px] font-semibold">{t("welcome.title", { name: branding.name })}</h1>
        <p className="text-sm text-muted mt-1">{t("welcome.subtitle")}</p>
        <div className="grid gap-2 mt-4">
          <button className="btn btn-primary h-9 justify-start px-3" onClick={() => connectTo("udpin:0.0.0.0:14550")}>
            {t("welcome.udp")}
            <span className="ml-auto text-xs opacity-80 num">UDP 14550</span>
          </button>
          <button className="btn h-9 justify-start px-3" onClick={() => connectTo("tcpout:127.0.0.1:5760")}>
            {t("welcome.tcp")}
            <span className="ml-auto text-xs text-dim num">TCP 5760</span>
          </button>
          <button className="btn h-9 justify-start px-3" onClick={() => s.set({ drawer: "link" })}>
            {t("welcome.other")}
          </button>
          <button className="btn h-9 justify-start px-3" onClick={() => run(core.startDemo(), "link.demoStarted")}>
            {t("welcome.demo")}
            <span className="ml-auto text-xs text-dim">{t("welcome.demoHint")}</span>
          </button>
        </div>
        <p className="text-[10.5px] text-dim mt-4">{t("welcome.palette")}</p>
      </div>
    </div>
  );
}
