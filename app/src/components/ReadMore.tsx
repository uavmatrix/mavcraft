// "Read more >>" link to a guide page. Opens in the system browser.
import { useTranslation } from "react-i18next";
import { openExternal } from "../lib/help";

export function ReadMore({ url }: { url: string }) {
  const { t } = useTranslation();
  return (
    <button
      type="button"
      className="text-[11px] text-primary hover:underline self-start"
      onClick={() => void openExternal(url)}
      data-testid="read-more"
    >
      {t("common.readMore")} ››
    </button>
  );
}
