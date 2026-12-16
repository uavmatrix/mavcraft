// Why the vehicle can't arm: a top bar chip, and the Autopilot checks list at
// the top of the Preflight drawer, grouped by part, with a link to the page that
// fixes each one. Same look for PX4 (health and arming events) and ArduPilot
// (PreArm texts). Logic in lib/autopilotChecks.ts.
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { ChevronRight, RefreshCw } from "lucide-react";
import { useApp } from "../lib/store";
import { core } from "../lib/core";
import { useAutopilotChecks, useHealth, type ChecksGroup, type ChecksItem } from "../lib/autopilotChecks";
import { openSetup } from "../views/SetupView";
import { Fold } from "./Fold";
import { setFold } from "../lib/folds";
import { usePreflight } from "../lib/preflight";

/** Red "Can't arm · N" chip while the vehicle is disarmed and refuses to arm; opens Preflight. */
export function ArmChecksChip() {
  const { t } = useTranslation();
  const v = useAutopilotChecks();
  const armed = useApp((s) => s.t?.armed ?? false);
  const showDrawer = useApp((s) => s.showDrawer);
  if (!v || armed || v.canArm !== false) return null;
  const first = v.groups[0]?.items[0]?.text;
  return (
    <button
      type="button"
      data-drawer-tabs
      className="inline-flex items-center gap-1.5 h-[22px] px-2 rounded-[5px] bg-bad/15 text-bad text-xs font-semibold whitespace-nowrap hover:bg-bad/25"
      title={`${t("checks.chipTitle")}${first ? `\n${first}` : ""}`}
      onClick={() => openAutopilotChecks(showDrawer)}
    >
      <i className="w-1.5 h-1.5 rounded-full bg-bad" />
      {v.errors ? t("checks.chip", { count: v.errors }) : t("checks.chipNoDetail")}
    </button>
  );
}

/** Opens the Preflight drawer with Autopilot checks expanded and scrolled into view. */
function openAutopilotChecks(showDrawer: (d: "preflight") => void) {
  const key = "preflight.autopilot";
  // The checklist editor hides the checks, so leave it first.
  usePreflight.getState().set({ editing: false });
  setFold(key, true);
  showDrawer("preflight");
  let tries = 0;
  const step = () => {
    const el = document.querySelector<HTMLElement>(`[data-fold="${key}"]`);
    if (el) el.scrollIntoView({ block: "start", behavior: "smooth" });
    else if (++tries < 40) setTimeout(step, 30);
  };
  setTimeout(step, 30);
}

/** The Autopilot checks section of the Preflight drawer. */
export function AutopilotChecksSection() {
  const { t } = useTranslation();
  const v = useAutopilotChecks();
  const fw = useApp((s) => (s.t ? s.t.firmware : null));
  const metadata = useHealth((h) => h.status?.metadata ?? "none");
  const [asked, setAsked] = useState(false);
  if (fw !== "px4" && fw !== "ardupilot") return null;
  const head =
    v?.canArm === true
      ? { cls: "text-ok", text: t("checks.canArm") }
      : v?.canArm === false
        ? { cls: "text-bad", text: t("checks.cantArm") }
        : { cls: "text-dim", text: t(fw === "px4" && (metadata === "loading" || metadata === "none") ? "checks.loading" : "checks.noReport") };
  return (
    <Fold
      id="autopilot"
      defaultOpen
      title={t("checks.title")}
      summary={<span className={`font-semibold ${head.cls}`}>{head.text}</span>}
      actions={
        fw === "px4" && (
          <button
            className="btn btn-ghost h-6 w-6 p-0"
            title={t("checks.rerun")}
            disabled={asked}
            onClick={() => {
              setAsked(true);
              void core
                .runPrearmChecks()
                .catch(() => {})
                .finally(() => window.setTimeout(() => setAsked(false), 1500));
            }}
          >
            <RefreshCw size={12} className={asked ? "animate-spin" : ""} />
          </button>
        )
      }
    >
      <p className={`px-3 pb-0.5 text-[11px] font-semibold ${head.cls}`}>{head.text}</p>
      {v && v.groups.length === 0 && v.canArm !== false && <p className="px-3 py-0.5 text-[11px] text-dim">{t("checks.allPass")}</p>}
      {v && v.groups.length === 0 && v.canArm === false && <p className="px-3 py-0.5 text-[11px] text-dim">{t("checks.noDetail")}</p>}
      {v?.groups.map((g) => <Group key={g.component} g={g} />)}
      {v && v.modes.length > 0 && (
        <div className="px-3 pt-2">
          <div className="text-[10px] text-dim mb-1">{t("checks.byMode")}</div>
          <div className="flex flex-wrap gap-1">
            {v.modes.map((m) => (
              <span
                key={m.label}
                title={t(m.canArm ? "checks.modeOk" : "checks.modeBlocked")}
                className={`inline-flex items-center gap-1 h-5 px-1.5 rounded-[4px] text-[10.5px] border ${m.current ? "border-fg/40" : "border-line"} ${m.canArm ? "text-muted" : "text-bad bg-bad/10"}`}
              >
                <i className={`w-1.5 h-1.5 rounded-full ${m.canArm ? "bg-ok" : "bg-bad"}`} />
                {t(`mode.${m.label}`, { defaultValue: m.label })}
              </span>
            ))}
          </div>
        </div>
      )}
      {fw === "px4" && metadata === "bundled" && <p className="px-3 pt-1.5 text-[10px] text-dim">{t("checks.bundled")}</p>}
    </Fold>
  );
}

function Group({ g }: { g: ChecksGroup }) {
  const { t } = useTranslation();
  return (
    <div className="px-3 pt-1.5">
      <div className="flex items-center gap-2 h-5">
        <span className="text-[11px] font-semibold text-muted truncate">{t(`checks.part.${g.component}`, { defaultValue: g.component })}</span>
        <span className="flex-1" />
        {g.fix && (
          <button className="inline-flex items-center text-[11px] text-primary hover:underline" onClick={() => openSetup(g.fix!)}>
            {t("checks.fix")}
            <ChevronRight size={11} />
          </button>
        )}
      </div>
      {g.items.map((it) => (
        <Item key={it.text} it={it} />
      ))}
    </div>
  );
}

function Item({ it }: { it: ChecksItem }) {
  const set = useApp((s) => s.set);
  return (
    <div className="flex items-start gap-2 py-0.5" title={it.detail}>
      <i className={`w-2 h-2 mt-[5px] rounded-full shrink-0 ${it.level === "error" ? "bg-bad" : "bg-warn"}`} />
      <div className="min-w-0 flex-1">
        <div className={`text-[12px] leading-snug ${it.level === "error" ? "text-bad" : "text-warn"}`}>{it.text}</div>
        {it.detail && <div className="text-[10.5px] text-dim leading-snug line-clamp-2">{it.detail}</div>}
        {it.params.length > 0 && (
          <div className="flex flex-wrap gap-1 mt-0.5">
            {it.params.map((p) => (
              <button key={p} className="num text-[10px] px-1 rounded-[3px] bg-raised text-muted hover:text-fg" onClick={() => set({ view: "params", paramFilter: p })}>
                {p}
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
