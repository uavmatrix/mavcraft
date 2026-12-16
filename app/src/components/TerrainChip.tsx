// Terrain in the top bar: a small chip only while the vehicle is still
// loading ground data from us, or can't get it. Gone once its terrain is
// loaded, so a normal flight never shows it. Click: the Map drawer, where
// serving terrain is switched on and off.
import { useTranslation } from "react-i18next";
import { useApp } from "../lib/store";
import { terrainChip, useTerrain } from "../lib/terrain";

export function TerrainChip() {
  const { t } = useTranslation();
  const sysid = useApp((s) => s.t?.sysid);
  const openDrawer = useApp((s) => s.openDrawer);
  // Status changes once a second at most, and only while a vehicle is connected.
  const chip = terrainChip(useTerrain((s) => s.status), sysid);
  if (!chip.show) return null;
  const dot = chip.tone === "bad" ? "bg-bad" : "bg-warn animate-pulse";
  const ring = chip.tone === "bad" ? "ring-1 ring-bad/60 bg-bad/10" : "";
  const title = [t(`terrain.why.${chip.why}`), t("terrain.blocks", { pending: chip.pending, loaded: chip.loaded })].join("\n");
  return (
    <button
      type="button"
      title={title}
      aria-label={t("terrain.chipAria", { pending: chip.pending })}
      onClick={() => openDrawer("map")}
      className={`inline-flex items-center gap-1.5 h-[22px] px-2 rounded-[5px] bg-raised text-xs whitespace-nowrap num hover:bg-line focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-primary ${ring}`}
    >
      <i className={`w-1.5 h-1.5 rounded-full ${dot}`} />
      <span className="text-dim text-[10.5px] tracking-wide">{t("terrain.chip")}</span>
      <b className={`font-mono font-semibold ${chip.tone === "bad" ? "text-bad" : "text-fg"}`}>{chip.pending}</b>
    </button>
  );
}
