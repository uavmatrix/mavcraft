// Rows of the map right-click menus (MapMenu, WaypointMenu).
import { useTranslation } from "react-i18next";
import { ChevronRight } from "lucide-react";

// Menu rows live at module level: declared inside MapMenu they were a new
// component type on every render, so telemetry updates remounted the buttons
// and swallowed clicks.
export function Item({ icon, label, hint, onClick, disabled, chevron, open, on }: { icon: React.ReactNode; label: string; hint?: string; onClick?: () => void; disabled?: boolean; chevron?: boolean; open?: boolean; on?: boolean }) {
  const { t } = useTranslation();
  return (
    <button className={`w-full text-start flex items-start gap-2.5 px-3 py-[4px] ${disabled ? "opacity-45 cursor-default" : "hover:bg-raised"}`} disabled={disabled} onClick={onClick}>
      <span className={`mt-[2px] w-[14px] shrink-0 ${on ? "text-primary" : "text-muted"}`}>{icon}</span>
      <span className="flex-1 min-w-0">
        <span className="block text-[12.5px]">{label}</span>
        {hint && <span className="block text-[10.5px] text-dim leading-tight truncate">{hint}</span>}
      </span>
      {on !== undefined && <span className={`mt-[3px] text-[10px] font-semibold ${on ? "text-primary" : "text-dim"}`}>{on ? t("common.on") : t("common.off")}</span>}
      {chevron && <ChevronRight size={13} className={`mt-[3px] text-dim transition-transform ${open ? "rotate-90" : ""}`} />}
    </button>
  );
}

export function SubItem({ label, hint, onClick, disabled, danger }: { label: string; hint?: string; onClick: () => void; disabled?: boolean; danger?: boolean }) {
  return (
    <button className={`w-full text-start px-1.5 py-[3px] rounded-sm text-[12px] ${disabled ? "opacity-45 cursor-default" : "hover:bg-raised"} ${danger ? "text-bad" : ""}`} disabled={disabled} onClick={onClick}>
      <span className="block">{label}</span>
      {hint && <span className="block text-[10.5px] text-dim leading-tight truncate">{hint}</span>}
    </button>
  );
}

export function Sep() {
  return <div className="my-1 border-t border-line/70" />;
}

export function Group({ children }: { children: React.ReactNode }) {
  return <div className="ps-8 pe-2 pb-1 max-h-[220px] overflow-y-auto">{children}</div>;
}

