// Shown when Add vehicle opens with a vehicle already connected (swarm mode)
// and says the mode is alpha. Not shown in Demo mode, and never hides the safety
// text (on iPhone and iPad it is only the safety text). The backdrop is data-modal so the drawer under it stays open. "Do not show again" is saved in lib/swarmAlpha.ts.
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { FlaskConical } from "lucide-react";
import { isIOS } from "../lib/platform";
import { useSwarmAlpha } from "../lib/swarmAlpha";
import { useApp } from "../lib/store";

export function SwarmAlphaNotice() {
  const { t } = useTranslation();
  const hidden = useSwarmAlpha((s) => s.hide);
  const setAlpha = useSwarmAlpha((s) => s.set);
  const demo = useApp((s) => s.demo);
  const [closed, setClosed] = useState(false);
  const [dontShow, setDontShow] = useState(false);

  if (hidden || closed || demo) return null;

  const close = () => {
    if (dontShow) setAlpha({ hide: true });
    setClosed(true);
  };

  return (
    <div
      data-modal
      className="fixed inset-0 z-2950 bg-black/45 grid place-items-center p-4"
      onKeyDown={(e) => e.key === "Escape" && close()}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="alpha-title"
        aria-describedby="alpha-body"
        className="panel bg-panel shadow-2xl w-full max-w-[420px]"
      >
        <div className="flex items-start gap-2.5 px-4 pt-3.5 pb-3">
          <FlaskConical size={16} className="mt-0.5 shrink-0 text-warn" aria-hidden />
          <div className="min-w-0">
            <div id="alpha-title" className="text-[14px] font-semibold">
              {t(isIOS ? "alpha.titlePlain" : "alpha.title")}
            </div>
            <p id="alpha-body" className="text-[12px] text-muted mt-1">
              {t(isIOS ? "alpha.bodyPlain" : "alpha.body")}
            </p>
          </div>
        </div>
        <div className="flex items-center justify-between gap-2 px-4 pb-3.5">
          <label className="flex items-center gap-2 text-[12px] text-muted cursor-pointer select-none">
            <input type="checkbox" checked={dontShow} onChange={(e) => setDontShow(e.target.checked)} />
            {t("alpha.dontShow")}
          </label>
          <button autoFocus className="btn btn-primary" onClick={close}>
            {t("alpha.ok")}
          </button>
        </div>
      </div>
    </div>
  );
}
