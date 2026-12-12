import L from "leaflet";
import { WORLD_LAT, minZoomFor } from "../lib/mapZoom";

/**
 * Keeps a Leaflet map filled by the world: the minimum zoom follows the view size,
 * the view can't be panned past the poles, and it is re-clamped on every resize.
 * Call once right after L.map(); setView and fitBounds still work within the limit.
 */
export function limitZoom(map: L.Map): void {
  // Viscosity 1: the view stops dead at the bounds instead of rubber-banding past them.
  map.options.maxBoundsViscosity = 1;
  map.setMaxBounds(L.latLngBounds([-WORLD_LAT, -540], [WORLD_LAT, 540]));
  const apply = () => {
    const size = map.getSize();
    const min = minZoomFor(size.x, size.y);
    map.setMinZoom(min);
    if (map.getZoom() < min) map.setZoom(min, { animate: false });
  };
  map.on("resize", apply);
  apply();
}
