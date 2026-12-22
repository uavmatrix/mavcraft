// "Read more >>" link to a guide page (lib/docs.ts), in the reader's language
// where the docs site has it. Opens in the system browser.
import { useTranslation } from "react-i18next";
import { docUrl } from "../lib/docs";
import { openExternal } from "../lib/help";

export function ReadMore({ path, about, className = "" }: { path: string; /** What it is about, for screen readers: many links say the same. */ about?: React.ReactNode; className?: string }) {
  const { t, i18n } = useTranslation();
  const url = docUrl(path, i18n.language);
  const label = t("common.readMore");
  return (
    <button
      type="button"
      className={`text-[11px] font-normal normal-case tracking-normal text-primary hover:underline ${className}`}
      onClick={() => void openExternal(url)}
      title={url}
      aria-label={typeof about === "string" ? `${label}: ${about}` : undefined}
      data-testid="read-more"
      data-url={url}
    >
      {label} ››
    </button>
  );
}
