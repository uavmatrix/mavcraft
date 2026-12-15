// The package marker every map draws for a delivery in the mission (2D Plan,
// Fly and pop-out maps, and the 3D view): the package in an orange-edged tile
// with the delivery's first row number, in place of the plain waypoint pins of
// its rows.
const BOX =
  '<path d="M11 21.73a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73z"/><path d="M12 22V12"/><path d="m3.3 7 8.7 5 8.7-5"/>';

/** Leaflet divIcon HTML: 24 px tile, number badge top right. */
export function deliveryMarkerHtml(n: number, selected: boolean): string {
  const ring = selected ? "box-shadow:0 0 0 3px #fff;" : "";
  return `<div class="mvx-delivery-h mvx-delivery-m" style="${ring}"><svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${BOX}</svg><span class="mvx-delivery-n">${n}</span></div>`;
}

/** The same marker as an SVG data URL, for Cesium billboards (32 px, room for the badge). */
export function deliveryPinUrl(n: number, selected: boolean): string {
  const label = String(n);
  const w = Math.max(12, 6 + label.length * 6);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 32 32"><rect x="3" y="7" width="22" height="22" rx="5" fill="#0a0a0a" stroke="${selected ? "#ffffff" : "#f97316"}" stroke-width="2"/><g transform="translate(7 11) scale(0.583)" fill="none" stroke="#f97316" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round">${BOX}</g><rect x="${31 - w}" y="1" width="${w}" height="12" rx="6" fill="#f97316"/><text x="${31 - w / 2}" y="10.5" text-anchor="middle" font-family="Inter, sans-serif" font-size="9" font-weight="800" fill="#0a0a0a">${label}</text></svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}
