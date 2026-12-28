// An AI provider error: what happened in the user's language, and the
// provider's or system's own words under it.
import { useTranslation } from "react-i18next";
import type { AiError } from "../lib/ai/errors";

export function AiErrorBox({ error }: { error: AiError }) {
  const { t } = useTranslation();
  return (
    <div className="text-xs rounded-md border border-bad/40 bg-bad/10 text-bad px-2.5 py-1.5" data-ai-error>
      {t(error.key)}
      {error.detail && <small className="block text-[10.5px] text-dim mt-0.5 break-words">{error.detail}</small>}
    </div>
  );
}
