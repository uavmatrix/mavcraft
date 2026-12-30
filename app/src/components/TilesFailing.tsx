// Said on the 2D and 3D maps alike when none of the map's tiles load
// (lib/tileHealth.ts), instead of leaving a blank map or globe to guess at.
import { WifiOff } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useApp } from "../lib/store";

export function TilesFailing() {
  const { t } = useTranslation();
  return (
    <button className="btn shadow-lg text-xs" onClick={() => useApp.getState().set({ drawer: "map" })} data-tiles-failing>
      <WifiOff size={13} className="text-warn" />
      {t("map.tilesFailing")}
    </button>
  );
}
