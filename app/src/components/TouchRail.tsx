// The navigation on phones and tablets: a slim rail of icons with the three
// views used in the field, and one More page with everything else (every
// drawer, Parameters, Tools, Plugins, Help, the version). It replaces the
// desktop's two rails and the status bar, which take the room a small screen
// needs for the map and the video.
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Gamepad2, Gauge, Hammer, LayoutGrid, Plane, Plug, Route, SlidersHorizontal, Wrench, type LucideIcon } from "lucide-react";
import branding from "../branding.json";
import { goView } from "../lib/calCancel";
import { OPEN_ADD_GADGET } from "../lib/gadgetGroups";
import { isPhone } from "../lib/platform";
import { useLogs } from "../lib/logs";
import { goHome, startPossible } from "../lib/startScreen";
import { drawerSide, useApp, type DrawerId, type View } from "../lib/store";
import type { TabState } from "../lib/tabState";
import { useUpdates } from "../lib/updates";
import { APP_TABS, FLIGHT_TABS, stateText, useTabStates } from "./Drawers";
import { LogoMark } from "./Logo";
import { MinimizedChips } from "./Rail";

const MAIN: { id: View; icon: LucideIcon; key: string }[] = [
  { id: "fly", icon: Plane, key: "nav.fly" },
  { id: "plan", icon: Route, key: "nav.plan" },
  { id: "setup", icon: Wrench, key: "nav.setup" },
];

/** The views on the More page. */
const MORE_VIEWS: typeof MAIN = [
  { id: "params", icon: SlidersHorizontal, key: "nav.params" },
  { id: "tools", icon: Hammer, key: "nav.tools" },
  { id: "plugins", icon: Plug, key: "nav.plugins" },
];

/** What a drone in the air needs first, then the view, then the app. */
const FIRST: DrawerId[] = ["vehicle", "preflight", "safety", "alerts", "status", "outputs"];

export function TouchRail() {
  const { t } = useTranslation();
  const view = useApp((s) => s.view);
  const [more, setMore] = useState(false);
  const states = useTabStates();
  // The worst warning of the drawers behind More shows on its button.
  const levels = Object.values(states).map((s) => s?.level);
  const level = levels.includes("error") ? "error" : levels.includes("warn") ? "warn" : undefined;
  const update = useUpdates((s) => s.phase !== "idle" && !!s.info);
  const replaying = useLogs((s) => !!s.replay);
  const toStart = useApp((s) => startPossible({ view: "fly", connected: s.connected, vehicleSeen: s.vehicleSeen, demo: s.demo, settings: s.settings }, replaying));
  const inMore = more || MORE_VIEWS.some((v) => v.id === view);
  return (
    <>
      <nav data-rail data-touch-rail className="absolute start-0 top-0 bottom-0 w-[52px] bg-[var(--nav-bg)] border-e border-line flex flex-col items-center gap-1 z-31">
        <button
          className="w-full h-[42px] pb-1 -mb-1 grid place-items-center shrink-0"
          title={t(toStart ? "start.open" : "nav.fly")}
          aria-label={t(toStart ? "start.open" : "nav.fly")}
          onClick={() => {
            setMore(false);
            void goHome();
          }}
          data-home
        >
          <LogoMark size={26} />
        </button>
        {MAIN.map(({ id, icon: Icon, key }) => (
          <RailButton
            key={id}
            on={view === id && !more}
            label={t(key)}
            onClick={() => {
              setMore(false);
              void goView(id);
            }}
          >
            <Icon size={21} strokeWidth={1.8} />
          </RailButton>
        ))}
        <MinimizedChips />
        <span className="flex-1" />
        <span data-more-button className="mb-1.5">
          <RailButton on={inMore} label={t("nav.more")} expanded={more} onClick={() => setMore(!more)}>
            <LayoutGrid size={21} strokeWidth={1.8} />
            {(level || update) && <i className="touch-dot" data-level={level ?? "info"} />}
          </RailButton>
        </span>
      </nav>
      {more && <MorePage states={states} close={() => setMore(false)} />}
    </>
  );
}

function RailButton({ on, label, expanded, onClick, children }: { on: boolean; label: string; expanded?: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button aria-label={label} title={label} aria-current={on ? "page" : undefined} aria-expanded={expanded} onClick={onClick} className={`relative w-11 h-11 shrink-0 rounded-xl grid place-items-center ${on ? "bg-raised text-primary" : "text-muted"}`}>
      {children}
    </button>
  );
}

/** Everything that isn't Fly, Plan or Setup, as icons with their names. It leaves the flight buttons at the other edge free. */
export function MorePage({ states, close }: { states: Partial<Record<DrawerId, TabState>>; close: () => void }) {
  const { t } = useTranslation();
  const box = useRef<HTMLDivElement>(null);
  const view = useApp((s) => s.view);
  const drawer = useApp((s) => s.drawer);
  const appDrawer = useApp((s) => s.appDrawer);
  const sticks = useApp((s) => s.settings.virtualSticks);
  const setSettings = useApp((s) => s.setSettings);
  useEffect(() => {
    const down = (e: PointerEvent) => {
      const el = e.target as Element;
      if (!box.current?.contains(el) && !el.closest?.("[data-more-button]")) close();
    };
    const key = (e: KeyboardEvent) => e.key === "Escape" && close();
    window.addEventListener("pointerdown", down);
    window.addEventListener("keydown", key);
    return () => {
      window.removeEventListener("pointerdown", down);
      window.removeEventListener("keydown", key);
    };
  }, [close]);
  const open = (id: DrawerId) => {
    close();
    // One drawer at a time: a small screen has no room for one on each side.
    useApp.getState().set(drawerSide(id) === "left" ? { drawer: null } : { appDrawer: null });
    useApp.getState().showDrawer(id);
  };
  const drawerTile = ({ id, icon, key }: (typeof FLIGHT_TABS)[number]) => {
    const st = states[id];
    const level = st && st.level !== "ok" ? st.level : undefined;
    return <Tile key={id} icon={icon} label={t(key)} on={drawer === id || appDrawer === id} level={level} hint={st && level ? stateText(t, st) : undefined} onClick={() => open(id)} />;
  };
  const first = FIRST.map((id) => FLIGHT_TABS.find((x) => x.id === id)!);
  const rest = FLIGHT_TABS.filter((x) => !FIRST.includes(x.id));
  return (
    <div ref={box} data-more-page role="dialog" aria-label={t("nav.more")} className="absolute start-[52px] bottom-0 z-46 max-h-[calc(100%-38px)] w-[min(600px,calc(100%-132px))] overflow-y-auto overscroll-contain rounded-se-2xl bg-panel border-e border-t border-line shadow-[12px_-8px_48px_rgba(0,0,0,.45)] flex flex-col">
      <div className="touch-tiles">{first.map(drawerTile)}</div>
      <div className="touch-tiles">
        {rest.map(drawerTile)}
        <Tile
          icon={Gamepad2}
          label={t("vjoy.title")}
          title={t(sticks ? "vjoy.hide" : "vjoy.show")}
          on={sticks}
          onClick={() => {
            close();
            setSettings({ virtualSticks: !sticks });
            if (!sticks) void goView("fly");
          }}
        />
        {/* A phone's Fly view has no gadgets. */}
        {!isPhone && (
          <Tile
            icon={Gauge}
            label={t("gadget.add")}
            title={t("gadget.addTitle")}
            onClick={() => {
              close();
              void goView("fly").then((ok) => ok && window.setTimeout(() => window.dispatchEvent(new Event(OPEN_ADD_GADGET)), 50));
            }}
          />
        )}
      </div>
      <div className="touch-tiles">
        {MORE_VIEWS.map(({ id, icon, key }) => (
          <Tile
            key={id}
            icon={icon}
            label={t(key)}
            on={view === id}
            onClick={() => {
              close();
              void goView(id);
            }}
          />
        ))}
        {APP_TABS.map(drawerTile)}
      </div>
      <Version />
    </div>
  );
}

function Tile({ icon: Icon, label, title, hint, on, level, onClick }: { icon: LucideIcon; label: string; title?: string; hint?: string; on?: boolean; level?: string; onClick: () => void }) {
  return (
    <button className="touch-tile" data-on={on || undefined} data-level={level} title={title ?? (hint ? `${label}: ${hint}` : label)} onClick={onClick}>
      <span className="relative">
        <Icon size={22} strokeWidth={1.7} />
        {level && <i className="touch-dot" data-level={level} />}
      </span>
      <span className="touch-tile-label">{label}</span>
    </button>
  );
}

/** The version, at the foot of More; opens the App drawer with the updates. */
function Version() {
  const { t } = useTranslation();
  const v = useApp((s) => s.version);
  const next = useUpdates((s) => (s.phase !== "idle" ? s.info?.version : undefined));
  if (!v) return null;
  return (
    <div className="mt-auto px-4 pb-2 pt-1 text-[11px] text-dim num">
      {branding.name} {v.version}
      {next && <span className="ms-2 text-primary">{t("updates.railTitle", { version: next })}</span>}
    </div>
  );
}
