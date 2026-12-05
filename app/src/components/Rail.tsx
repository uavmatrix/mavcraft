import { useTranslation } from "react-i18next";
import { Hammer, Plane, Route, SlidersHorizontal, Wrench } from "lucide-react";
import { useApp, type View } from "../lib/store";
import { useUpdates } from "../lib/updates";
import { LogoMark } from "./Logo";
import branding from "../branding.json";

const ITEMS: { id: View; icon: typeof Plane; key: string }[] = [
  { id: "fly", icon: Plane, key: "nav.fly" },
  { id: "plan", icon: Route, key: "nav.plan" },
  { id: "setup", icon: Wrench, key: "nav.setup" },
  { id: "params", icon: SlidersHorizontal, key: "nav.params" },
  { id: "tools", icon: Hammer, key: "nav.tools" },
];

export function Rail() {
  const { t } = useTranslation();
  const view = useApp((s) => s.view);
  const set = useApp((s) => s.set);
  return (
    <nav className="absolute left-0 top-0 bottom-0 w-[52px] bg-[color-mix(in_oklch,var(--panel),black_25%)] border-r border-line flex flex-col items-center gap-1.5 z-30">
      <span className="h-[38px] grid place-items-center shrink-0" title={branding.name}>
        <LogoMark size={30} />
      </span>
      {ITEMS.map(({ id, icon: Icon, key }) => (
        <button
          key={id}
          onClick={() => set({ view: id })}
          className={`w-10 h-10 rounded-lg grid place-items-center text-[10px] leading-tight ${view === id ? "bg-raised text-primary" : "text-dim hover:text-fg"}`}
          title={t(key)}
        >
          <span className="flex flex-col items-center gap-0.5">
            <Icon size={17} strokeWidth={1.8} />
            {t(key)}
          </span>
        </button>
      ))}
      <span className="flex-1" />
      <VersionTag />
    </nav>
  );
}

function VersionTag() {
  const { t } = useTranslation();
  const v = useApp((s) => s.version);
  const showDrawer = useApp((s) => s.showDrawer);
  const phase = useUpdates((s) => s.phase);
  const next = useUpdates((s) => s.info?.version);
  if (!v) return null;
  // Deliberately small: a dim label under the version, never a popup.
  const label =
    phase === "available" || phase === "downloading"
      ? t("updates.railAvailable")
      : phase === "ready" || phase === "installing"
        ? t("updates.railReady")
        : null;
  return (
    <button
      className="mb-2 flex flex-col items-center gap-0.5 text-[9.5px] text-dim hover:text-fg num"
      title={
        label
          ? t("updates.railTitle", { version: next })
          : t("app.versionTitle", { version: v.version, git: v.git || "—" })
      }
      onClick={() => showDrawer("app")}
    >
      v{v.version}
      {label && (
        <span className="flex items-center gap-1 text-[8.5px] leading-none text-primary/80">
          <i className="w-[5px] h-[5px] rounded-full bg-primary/80" />
          {label}
        </span>
      )}
    </button>
  );
}
