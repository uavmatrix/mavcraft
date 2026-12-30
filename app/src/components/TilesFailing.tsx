// Said on the 2D and 3D maps alike when none of the map's tiles load
// (lib/tileHealth.ts), instead of leaving a blank map or globe to guess at.
import { WifiOff } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useApp } from "../lib/store";

/** Where the maps' notices stand: as wide as they need, clear of the buttons in the top right corner. */
export const NOTICES = "absolute left-1/2 -translate-x-1/2 w-max max-w-[max(50%,calc(100%-18rem))]";
/** One of them: it grows with a text of two lines. */
export const NOTICE = "btn h-auto min-h-7 py-1 leading-tight shadow-lg [&>svg]:shrink-0";

export function TilesFailing() {
  const { t } = useTranslation();
  return (
    <button className={`${NOTICE} text-xs`} onClick={() => useApp.getState().set({ drawer: "map" })} data-tiles-failing>
      <WifiOff size={13} className="text-warn" />
      {t("map.tilesFailing")}
    </button>
  );
}
