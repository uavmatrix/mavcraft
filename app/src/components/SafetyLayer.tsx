// The protected safety layer: a thin strip MavCraft draws over everything
// while a plugin changes how the app looks or what a view shows (a plugin
// theme, a view shown by a plugin) or a plugin flies. It says whether a
// drone is armed, the newest critical alarm or failsafe, which plugin is
// flying (with Stop), offers "Use built-in view", and "All plugins off".
//
// A plugin style sheet can restyle every screen, so this layer is built to
// be out of its reach: it lives in a closed shadow root (page styles don't
// apply inside), its host carries every property it needs inline with
// !important (which beats any style sheet), it sits in the browser's top
// layer when the webview has one (above any z-index), and theme sheets may
// not name it (checkThemeCss). Its confirm is its own, not the app's dialog,
// which a theme could hide.
import { Fragment, useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { useApp } from "../lib/store";
import { useFleet } from "../lib/fleet";
import { isLive, stopJobs, useAgent, useAgentPrefs } from "../lib/agentControl";
import { MCP_ID, pluginManifest, pluginName, setAllOff, usePlugins } from "../lib/plugins";
import { pluginTheme } from "../lib/pluginContent";
import { readLook } from "../lib/themeBoot";
import { criticalAlarm, safetyLayerShown } from "../lib/safetyLayer";
import { setReplacement } from "../lib/pluginViews";
import { useReplacement } from "./PluginView";
import { flyingPlugins, stopPluginJobs, usePluginFlight } from "../lib/pluginFlight";

/** Everything the host needs, inline and !important: no style sheet can take it away. */
const HOST_STYLE = [
  "all: initial",
  "position: fixed",
  "inset: auto",
  "bottom: 8px",
  "inset-inline-start: 60px",
  "z-index: 2147483647",
  "display: block",
  "visibility: visible",
  "opacity: 1",
  "pointer-events: none",
  "margin: 0",
  "padding: 0",
  "border: 0",
  "background: transparent",
  "overflow: visible",
  "width: auto",
  "height: auto",
  "max-width: calc(100vw - 80px)",
  "color: #fafafa",
  "font: 600 11px/1.3 system-ui, sans-serif",
]
  .map((d) => `${d} !important`)
  .join("; ");

/** The layer's own look, inside the shadow root (generic font names can't be replaced by a plugin's @font-face). */
const SHEET = `
:host::before, :host::after { content: none !important; display: none !important; }
.bar { pointer-events: auto; display: flex; align-items: center; gap: 6px; flex-wrap: wrap; padding: 3px 4px; border-radius: 7px;
  background: #18181b; border: 1px solid #52525b; box-shadow: 0 4px 16px rgba(0,0,0,.55); font: 600 11px/1.3 system-ui, sans-serif; color: #fafafa; }
.chip { display: inline-flex; align-items: center; gap: 4px; height: 20px; padding: 0 7px; border-radius: 5px; white-space: nowrap; }
.armed { background: #dc2626; color: #fff; font-weight: 700; letter-spacing: .03em; }
.disarmed { border: 1px solid #52525b; color: #d4d4d8; }
.alarm { background: #7f1d1d; color: #fff; max-width: 340px; overflow: hidden; text-overflow: ellipsis; display: inline-block; line-height: 20px; }
.fly { background: #9a3412; color: #fff; }
.who { color: #a1a1aa; font-weight: 500; white-space: nowrap; }
button { all: unset; box-sizing: border-box; cursor: pointer; height: 20px; padding: 0 7px; border-radius: 5px; white-space: nowrap;
  font: 600 11px/20px system-ui, sans-serif; background: #3f3f46; color: #fafafa; }
button:hover { background: #52525b; }
button:focus-visible { outline: 2px solid #f97316; outline-offset: 1px; }
button.bad { background: #b91c1c; }
button.bad:hover { background: #dc2626; }
`;

/** Whether this webview has the top layer for popovers. */
const hasTopLayer = typeof HTMLElement !== "undefined" && "showPopover" in HTMLElement.prototype;

/** The shadow root the layer draws into, on a host after <body>. */
function useShadowRoot(): ShadowRoot | null {
  const [root, setRoot] = useState<ShadowRoot | null>(null);
  useEffect(() => {
    const host = document.createElement("mc-safety-layer");
    host.setAttribute("style", HOST_STYLE);
    host.setAttribute("data-mc-safety", "");
    const shadow = host.attachShadow({ mode: "closed" });
    const sheet = document.createElement("style");
    sheet.textContent = SHEET;
    shadow.appendChild(sheet);
    // After <body>: a rule on body can't take it with it.
    document.documentElement.appendChild(host);
    // The top layer, above anything with a z-index (and above a full-screen video, shown again after it).
    const top = () => {
      if (!hasTopLayer) return;
      try {
        if (host.matches(":popover-open")) host.hidePopover();
        host.showPopover();
      } catch {
        // No top layer here: the fixed position and highest z-index stay.
      }
    };
    if (hasTopLayer) {
      host.setAttribute("popover", "manual");
      top();
    }
    document.addEventListener("fullscreenchange", top);
    setRoot(shadow);
    return () => {
      document.removeEventListener("fullscreenchange", top);
      host.remove();
      setRoot(null);
    };
  }, []);
  return root;
}

export function SafetyLayer() {
  const root = useShadowRoot();
  const { t } = useTranslation();
  const view = useApp((s) => s.view);
  const key = useApp((s) => s.settings.pluginTheme);
  const st = usePlugins((s) => s.state);
  const toasts = useApp((s) => s.toasts);
  const tel = useApp((s) => s.t);
  const armedN = useFleet((s) => s.vehicles.filter((v) => v.armed).length);
  const fleetN = useFleet((s) => s.vehicles.length);
  const agentOn = useAgentPrefs((s) => s.enabled);
  const flying = useAgent((s) => s.jobs.filter(isLive).length);
  const pluginJobs = usePluginFlight((s) => s.jobs);
  const flyingBy = useMemo(() => [...flyingPlugins(pluginJobs).keys()], [pluginJobs]);
  const replaced = useReplacement(view);
  const [confirm, setConfirm] = useState(false);

  // Before the installed list loads, the look saved from the last start may already be on.
  const themed = !!pluginTheme(key, st) || (!st && !!readLook());
  const mcpRuns = !!st?.installed.find((p) => p.id === MCP_ID)?.runs;
  const flyingN = agentOn && mcpRuns ? flying : 0;
  const shown = safetyLayerShown({ themed, replaced: !!replaced, flying: flyingN + flyingBy.length });
  const alarm = useMemo(() => criticalAlarm(toasts), [toasts]);
  useEffect(() => {
    if (!shown) setConfirm(false);
  }, [shown]);
  if (!root || !shown) return null;

  const armed = fleetN ? armedN > 0 : !!tel?.armed;
  const hasVehicle = fleetN > 0 || !!tel;
  const anyOn = !!st && !st.allOff && st.installed.some((p) => p.runs);
  return createPortal(
    <div className="bar" role="region" aria-label={t("plugins.safety.title")} data-testid="safety-layer">
      {hasVehicle && <span className={`chip ${armed ? "armed" : "disarmed"}`}>{armed ? (armedN > 1 ? t("plugins.safety.armedN", { n: armedN }) : t("hud.armed")) : t("hud.disarmed")}</span>}
      {alarm && (
        <span className="chip alarm" role="alert" title={alarm}>
          {alarm}
        </span>
      )}
      {flyingN > 0 && (
        <>
          <span className="chip fly">{t("plugins.safety.flying", { name: pluginName(pluginManifest(MCP_ID)) })}</span>
          <button className="bad" onClick={() => void stopJobs().catch(() => {})}>
            {t("plugins.safety.stop")}
          </button>
        </>
      )}
      {flyingBy.map((id) => (
        <Fragment key={id}>
          <span className="chip fly" data-testid="safety-plugin-flying">
            {t("plugins.safety.flying", { name: pluginName(pluginManifest(id)) || id })}
          </span>
          <button className="bad" onClick={() => void stopPluginJobs(id).catch(() => {})}>
            {t("plugins.safety.stop")}
          </button>
        </Fragment>
      ))}
      {replaced && (
        <>
          <span className="who">{t("plugins.replace.shownBy", { name: pluginName(replaced.m) })}</span>
          <button onClick={() => setReplacement(replaced.view, null)}>{t("plugins.replace.useBuiltIn")}</button>
        </>
      )}
      {anyOn &&
        (confirm ? (
          <>
            <span className="who">{t("plugins.safety.allOffAsk")}</span>
            <button
              className="bad"
              onClick={() => {
                setConfirm(false);
                void setAllOff(true);
              }}
            >
              {t("plugins.safety.allOffYes")}
            </button>
            <button onClick={() => setConfirm(false)}>{t("plugins.safety.cancel")}</button>
          </>
        ) : (
          <button onClick={() => setConfirm(true)}>{t("plugins.allOff")}</button>
        ))}
    </div>,
    root,
  );
}
