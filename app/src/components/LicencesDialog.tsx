// Help > Licences: the GPL notice for the app and the third-party notices
// bundled with the installer.
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { invoke } from "@tauri-apps/api/core";
import { X } from "lucide-react";
import branding from "../branding.json";
import { inTauri } from "../lib/core";
import { openExternal } from "../lib/help";

export function LicencesDialog({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation();
  const [notices, setNotices] = useState<string | null | undefined>(undefined);

  useEffect(() => {
    if (!inTauri) return setNotices(null);
    invoke<string | null>("third_party_notices").then(setNotices, () => setNotices(null));
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <div className="fixed inset-0 z-[2500] bg-black/45 grid place-items-center p-4" onMouseDown={onClose}>
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="licences-title"
        className="panel bg-panel shadow-2xl flex flex-col w-full max-w-[760px] max-h-[86vh]"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-2 px-4 pt-3.5 pb-2.5 border-b border-line/70">
          <div id="licences-title" className="flex-1 text-[14px] font-semibold">
            {t("licences.title")}
          </div>
          <button className="text-dim hover:text-fg" onClick={onClose} aria-label={t("common.close")}>
            <X size={15} />
          </button>
        </div>
        <div className="px-4 py-3 text-xs text-muted leading-relaxed border-b border-line/70">
          <p>{t("licences.gpl", { name: branding.name, company: branding.company })}</p>
          <button className="mt-1.5 text-primary hover:underline" onClick={() => void openExternal("https://www.gnu.org/licenses/gpl-3.0.html")}>
            {t("licences.readGpl")}
          </button>
        </div>
        <div className="flex-1 min-h-0 overflow-auto px-4 py-3">
          {notices === undefined ? (
            <p className="text-xs text-dim">{t("licences.loading")}</p>
          ) : notices === null ? (
            <p className="text-xs text-dim">{t("licences.devBuild")}</p>
          ) : (
            <pre className="text-[10.5px] leading-snug whitespace-pre-wrap num text-muted">{notices}</pre>
          )}
        </div>
      </div>
    </div>
  );
}
