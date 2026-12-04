// Ground elevation under a point, from Terrain Tiles on AWS Open Data (Mapzen
// terrarium encoding: global, free, about 30 m in most places at zoom 12).
// Decoded tiles are kept in a small LRU, so moving the cursor around one area
// costs one download.

const Z = 12;
const URL_TEMPLATE = "https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png";
const decoded = new Map<string, Promise<Float32Array | null>>();

/** Height in metres from a terrarium pixel. */
export const terrarium = (r: number, g: number, b: number) => r * 256 + g + b / 256 - 32768;

async function tile(x: number, y: number): Promise<Float32Array | null> {
  const res = await fetch(URL_TEMPLATE.replace("{z}", String(Z)).replace("{x}", String(x)).replace("{y}", String(y)));
  if (!res.ok) return null;
  const bmp = await createImageBitmap(await res.blob());
  const c = new OffscreenCanvas(bmp.width, bmp.height);
  const ctx = c.getContext("2d", { willReadFrequently: true })!;
  ctx.drawImage(bmp, 0, 0);
  const px = ctx.getImageData(0, 0, bmp.width, bmp.height).data;
  const out = new Float32Array(bmp.width * bmp.height);
  for (let i = 0; i < out.length; i++) out[i] = terrarium(px[i * 4], px[i * 4 + 1], px[i * 4 + 2]);
  return out;
}

/** Ground height in metres above sea level, bilinear between pixels; null when unknown. */
export async function groundElevation(lat: number, lon: number): Promise<number | null> {
  const n = 2 ** Z;
  const fx = ((lon + 180) / 360) * n;
  const r = (lat * Math.PI) / 180;
  const fy = ((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * n;
  const tx = Math.floor(fx);
  const ty = Math.floor(fy);
  if (!(ty >= 0 && ty < n)) return null;
  const k = `${tx}/${ty}`;
  let p = decoded.get(k);
  if (!p) {
    p = tile(tx, ty).catch(() => null);
    decoded.set(k, p);
    // Keep about 16 decoded tiles (4 MB).
    if (decoded.size > 16) decoded.delete(decoded.keys().next().value!);
  }
  const d = await p;
  if (!d) {
    decoded.delete(k);
    return null;
  }
  const size = Math.sqrt(d.length);
  const px = Math.min(size - 1.001, Math.max(0, (fx - tx) * size - 0.5));
  const py = Math.min(size - 1.001, Math.max(0, (fy - ty) * size - 0.5));
  const x0 = Math.floor(px);
  const y0 = Math.floor(py);
  const ax = px - x0;
  const ay = py - y0;
  const at = (x: number, y: number) => d[y * size + x];
  return at(x0, y0) * (1 - ax) * (1 - ay) + at(x0 + 1, y0) * ax * (1 - ay) + at(x0, y0 + 1) * (1 - ax) * ay + at(x0 + 1, y0 + 1) * ax * ay;
}
