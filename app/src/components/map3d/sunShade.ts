// Sunlight on the hills of the 3D view: a see-through layer over the map,
// darker on slopes turned away from the sun and a little warmer on slopes
// facing it. It is worked out per pixel from the elevation tiles the terrain
// is made of, so it works with every map and needs no other source.
import { Credit, ImageryLayer, UrlTemplateImageryProvider } from "@cesium/engine";
import { ELEVATION_ATTRIBUTION, ELEVATION_LAYER } from "../../lib/maps";
import { elevationTile } from "./awsTerrain";
import { sunShade } from "./terrainMath";

export function sunShadeLayer(): ImageryLayer {
  const p = new UrlTemplateImageryProvider({
    url: ELEVATION_LAYER.url,
    maximumLevel: ELEVATION_LAYER.maxZoom,
    // Half the map's own resolution is plenty for shading, and a quarter of the elevation tiles.
    tileWidth: 512,
    tileHeight: 512,
    enablePickFeatures: false,
    // Written once with the terrain's own; Cesium's and Google's terrain don't name this source.
    credit: new Credit(ELEVATION_ATTRIBUTION),
  });
  // Tiles that can't be had (offline) leave the ground as it was.
  p.errorEvent.addEventListener(() => undefined);
  p.requestImage = async (x, y, z) => {
    const h = await elevationTile(z, x, y);
    if (!h) throw new Error("elevation tile unavailable");
    const size = Math.sqrt(h.length);
    const c = new OffscreenCanvas(size, size);
    c.getContext("2d")!.putImageData(new ImageData(sunShade(h, size, z, y), size, size), 0, 0);
    return c as unknown as HTMLCanvasElement;
  };
  return new ImageryLayer(p);
}
