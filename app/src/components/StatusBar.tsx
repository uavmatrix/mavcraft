// Bottom status bar of every view but Fly (Plan, Setup, Params, Tools, Plugins).
// These pages have no right tab rail floating over them: the bar carries what the
// rail did there (every flight drawer, one click away, with its warning state) plus
// a few live values the top bar does not show. Only Fly keeps the rail.
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { TriangleAlert, OctagonAlert } from "lucide-react";
import { useApp, type View } from "../lib/store";
import { valuesOld } from "../lib/staleness";
import { fmtAlt, fmtDist, fmtUnit, useUnits } from "../lib/units";
import { FLIGHT_TABS, issueText, stateText, useTabStates } from "./Drawers";
import { isolate } from "../lib/bidi";

/** Height of the bar, in px. */
export const STATUS_BAR_H = 26;

/** Views that fill the window as a page: the status bar replaces the right tab rail there. */
export const isFullPage = (v: View) =>
  v === "plan" || v === "setup" || v === "params" || v === "tools" || v === "plugins";

/** Live values, read four times a second so telemetry never re-renders on every packet. */
function useLiveCells(): { k: string; v: string; title: string }[] | null {
  const { t } = useTranslation();
  const units = useUnits();
  const [cells, setCells] = useState<
    { k: string; v: string; title: string }[] | null
  >(null);
  useEffect(() => {
    const read = () => {
      const s = useApp.getState();
      const tel = s.connected && s.vehicleSeen ? s.t : null;
      const next = tel
        ? [
            {
              k: t("statusBar.alt"),
              v: fmtAlt(tel.alt_rel),
              title: t("statusBar.altTitle"),
            },
            {
              k: t("statusBar.speed"),
              v: fmtUnit("speed", tel.groundspeed),
              title: t("statusBar.speedTitle"),
            },
            {
              k: t("statusBar.climb"),
              v: fmtUnit("vspeed", tel.climb),
              title: t("statusBar.climbTitle"),
            },
            ...(tel.has_home
              ? [
                  {
                    k: t("hud.home"),
                    v: fmtDist(tel.dist_to_home),
                    title: t("statusBar.homeTitle"),
                  },
                ]
              : []),
            {
              k: t("statusBar.loss"),
              v: isolate(`${Math.round(tel.link_loss_pct)}%`),
              title: t("statusBar.lossTitle"),
            },
          ]
        : null;
      setCells((prev) =>
        JSON.stringify(prev) === JSON.stringify(next) ? prev : next,
      );
    };
    read();
    const id = window.setInterval(read, 250);
    return () => window.clearInterval(id);
  }, [t, units]);
  return cells;
}

/** On its own, so the values changing four times a second draw only themselves. */
function LiveCells() {
  const { t } = useTranslation();
  const cells = useLiveCells();
  const lost = useApp(valuesOld);
  if (!cells)
    return (
      <span className="px-2.5 text-dim whitespace-nowrap">
        {t("hud.noVehicle")}
      </span>
    );
  return (
    <span
      className={`flex items-center min-w-0 shrink overflow-hidden ${lost ? "opacity-60" : ""}`}
    >
      {cells.map((c) => (
        <span
          key={c.k}
          title={c.title}
          className="shrink-0 px-2.5 border-e border-line/70 whitespace-nowrap tabular-nums"
        >
          <span className="text-dim">{c.k}</span>{" "}
          <span className="text-fg" dir="auto">{c.v}</span>
        </span>
      ))}
    </span>
  );
}

export function StatusBar() {
  const { t } = useTranslation();
  const drawer = useApp((s) => s.drawer);
  const open = useApp((s) => s.openDrawer);
  const show = useApp((s) => s.showDrawer);
  const states = useTabStates();
  // Warnings first, worst first: errors before warnings, in rail order.
  const warned = FLIGHT_TABS.filter(({ id }) => {
    const l = states[id]?.level;
    return l === "warn" || l === "error";
  }).sort(
    (a, b) =>
      (states[b.id]!.level === "error" ? 1 : 0) -
      (states[a.id]!.level === "error" ? 1 : 0),
  );
  return (
    <div
      role="toolbar"
      aria-label={t("statusBar.label")}
      data-status-bar
      className="status-bar absolute start-[52px] end-0 bottom-0 z-30 flex items-center min-w-0 bg-panel border-t border-line text-[11.5px] text-muted select-none"
      style={{ height: STATUS_BAR_H }}
    >
      <LiveCells />
      {/* Each warning names its drawer and why; a click opens that drawer at its issue list. */}
      <span className="flex-1 flex items-stretch self-stretch min-w-0 overflow-hidden">
        {warned.map(({ id, key }) => {
          const st = states[id]!;
          const Icon = st.level === "error" ? OctagonAlert : TriangleAlert;
          return (
            <button
              key={id}
              type="button"
              data-drawer-tabs
              data-level={st.level}
              onClick={() => show(id)}
              title={st.issues.map((i) => issueText(t, i)).join("\n")}
              className="status-bar-warn shrink min-w-[90px] max-w-[420px] flex items-center gap-1.5 px-2.5 border-e border-line/70 whitespace-nowrap"
            >
              <Icon size={12} className="shrink-0" />
              <span className="truncate">
                {t(key)}: {stateText(t, st)}
              </span>
            </button>
          );
        })}
      </span>
      {/* data-drawer-tabs: these toggle the drawer instead of closing it and opening it again. */}
      <span
        data-drawer-tabs
        className="flex items-center shrink-0 pe-1.5 gap-px"
        aria-label={t("statusBar.drawers")}
      >
        {FLIGHT_TABS.map(({ id, icon: Icon, key }) => {
          const st = states[id];
          const on = drawer === id;
          const label = t(key);
          return (
            <button
              key={id}
              type="button"
              onClick={() => open(id)}
              aria-label={st ? `${label}: ${stateText(t, st)}` : label}
              aria-pressed={on}
              title={
                st && st.level !== "ok"
                  ? `${label}: ${stateText(t, st)}`
                  : label
              }
              data-active={on || undefined}
              data-level={st && st.level !== "ok" ? st.level : undefined}
              className="status-bar-icon relative w-[26px] h-[22px] flex items-center justify-center rounded-[4px]"
            >
              <Icon size={14} strokeWidth={1.8} />
              {st && st.level !== "ok" && (
                <i className="status-bar-dot" data-level={st.level} />
              )}
            </button>
          );
        })}
      </span>
    </div>
  );
}
