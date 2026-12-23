// Startup notice that the app is alpha software, with the support address.
// A small centred dialog shown once per launch, never while a vehicle is
// armed (it waits until the vehicle is disarmed). "Do not show again" is
// saved in lib/betaNotice.ts. Not on iPhone and iPad: the App Store takes no
// app that calls itself unfinished.
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { FlaskConical } from "lucide-react";
import branding from "../branding.json";
import { openExternal } from "../lib/help";
import { useBeta, useBetaClosed } from "../lib/betaNotice";
import { isIOS } from "../lib/platform";
import { useVehicle } from "../lib/store";

export function BetaNotice() {
  const { t } = useTranslation();
  const hidden = useBeta((s) => s.hide);
  const setBeta = useBeta((s) => s.set);
  const armed = useVehicle((v) => v.armed, false);
  const closed = useBetaClosed((s) => s.closed);
  const [dontShow, setDontShow] = useState(false);

  if (isIOS || hidden || closed || armed) return null;

  const close = () => {
    if (dontShow) setBeta({ hide: true });
    useBetaClosed.setState({ closed: true });
  };
  const email = branding.links.supportEmail;

  return (
    <div
      className="fixed inset-0 z-2900 bg-black/45 grid place-items-center p-4"
      onKeyDown={(e) => e.key === "Escape" && close()}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="beta-title"
        aria-describedby="beta-body"
        className="panel bg-panel shadow-2xl w-full max-w-[420px]"
      >
        <div className="flex items-start gap-2.5 px-4 pt-3.5 pb-3">
          <FlaskConical size={16} className="mt-0.5 shrink-0 text-primary" aria-hidden />
          <div className="min-w-0">
            <div id="beta-title" className="text-[14px] font-semibold">
              {t("beta.title")}
            </div>
            <p id="beta-body" className="text-[12px] text-muted mt-1">
              {t("beta.body")}
            </p>
            <p className="text-[12px] text-muted mt-2">
              {t("beta.report")}{" "}
              <a
                href={`mailto:${email}`}
                className="text-primary underline underline-offset-2"
                onClick={(e) => {
                  e.preventDefault();
                  void openExternal(`mailto:${email}`);
                }}
              >
                {email}
              </a>
            </p>
          </div>
        </div>
        <div className="flex items-center justify-between gap-2 px-4 pb-3.5">
          <label className="flex items-center gap-2 text-[12px] text-muted cursor-pointer select-none">
            <input type="checkbox" checked={dontShow} onChange={(e) => setDontShow(e.target.checked)} />
            {t("beta.dontShow")}
          </label>
          <button autoFocus className="btn btn-primary" onClick={close}>
            {t("beta.ok")}
          </button>
        </div>
      </div>
    </div>
  );
}
