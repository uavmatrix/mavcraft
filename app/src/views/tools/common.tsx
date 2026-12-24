// Pieces shared by the tools pages.
import { useTranslation } from "react-i18next";
import { useApp } from "../../lib/store";

/** A thin progress bar with a label and percentage. */
export function Bar({ value, label, onCancel }: { value: number; label?: string; onCancel?: () => void }) {
  const { t } = useTranslation();
  return (
    <div className="flex items-center gap-2 text-[11px]">
      {label && <span className="text-muted truncate max-w-[50%]">{label}</span>}
      <div className="flex-1 h-1.5 rounded-full bg-raised overflow-hidden min-w-[80px]">
        <div className="h-full bg-primary transition-[width] duration-150" style={{ width: `${Math.round(value * 100)}%` }} />
      </div>
      <span className="num text-dim w-9 text-end">{Math.round(value * 100)}%</span>
      {onCancel && (
        <button className="btn btn-ghost h-5 px-1.5 text-[11px]" onClick={onCancel}>
          {t("common.cancel")}
        </button>
      )}
    </div>
  );
}

/** Page header: title on the left, actions on the right. */
/** A page's title and buttons; those that don't fit go on a second line. */
export function Header({ title, children }: { title: string; children?: React.ReactNode }) {
  return (
    <div className="flex flex-wrap justify-end items-center gap-x-2 gap-y-1.5 tools-header px-3 min-h-10 py-1 whitespace-nowrap border-b border-line sticky top-0 bg-bg z-10" data-toolbar>
      <h2 className="text-[13px] font-semibold me-auto whitespace-nowrap shrink-0">{title}</h2>
      {children}
    </div>
  );
}

/** Shown instead of a page that needs a vehicle, with the way to connect one. */
export function NeedVehicle({ text }: { text?: string }) {
  const { t } = useTranslation();
  return (
    <div className="p-4 flex flex-col items-start gap-3">
      <p className="text-sm text-dim">{text ?? t("tools.needVehicle")}</p>
      <button className="btn btn-primary" onClick={() => useApp.getState().showDrawer("link")}>
        {t("pageInfo.connect")}
      </button>
    </div>
  );
}

export function useHasVehicle() {
  return useApp((s) => s.vehicleSeen && !s.vehicleLost);
}

/** "2026-12-04 14:03" in local time, or "–". */
export function fmtTime(unix: number): string {
  if (!unix) return "–";
  const d = new Date(unix * 1000);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}
