import { useTranslation } from "react-i18next";
import { Plane, Route, SlidersHorizontal, Wrench } from "lucide-react";
import branding from "../branding.json";
import { useApp, type View } from "../lib/store";

const ITEMS: { id: View; icon: typeof Plane; key: string }[] = [
  { id: "fly", icon: Plane, key: "nav.fly" },
  { id: "plan", icon: Route, key: "nav.plan" },
  { id: "setup", icon: Wrench, key: "nav.setup" },
  { id: "params", icon: SlidersHorizontal, key: "nav.params" },
];

export function Rail() {
  const { t } = useTranslation();
  const view = useApp((s) => s.view);
  const set = useApp((s) => s.set);
  return (
    <nav className="absolute left-0 top-0 bottom-0 w-[52px] bg-[color-mix(in_oklch,var(--panel),black_25%)] border-r border-line flex flex-col items-center pt-1 gap-1.5 z-30">
      <div className="w-[30px] h-[30px] rounded-lg bg-primary text-primary-fg font-extrabold grid place-items-center mb-2.5 text-sm" title={branding.name}>
        {branding.shortName.charAt(0)}
      </div>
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
  const set = useApp((s) => s.set);
  if (!v) return null;
  return (
    <button
      className="mb-2 text-[9.5px] text-dim hover:text-fg num"
      title={t("app.versionTitle", { version: v.version, git: v.git || "—" })}
      onClick={() => set({ drawer: "app" })}
    >
      v{v.version}
    </button>
  );
}
