// Setup > Optional hardware > RTK corrections. Works without a vehicle: the
// caster or base is set up on the ground station, and the corrections go to
// every vehicle that connects.
import { useTranslation } from "react-i18next";
import { SectionTitle } from "../../components/ParamControls";
import { RtkSection } from "../../components/RtkSection";
import { isMobile } from "../../lib/platform";
import { Lead } from "./common";

export function RtkPage() {
  const { t } = useTranslation();
  return (
    <div>
      <SectionTitle>{t("rtk.title")}</SectionTitle>
      <Lead>{t(isMobile ? "rtk.pageLeadMobile" : "rtk.pageLead")}</Lead>
      <RtkSection />
    </div>
  );
}
