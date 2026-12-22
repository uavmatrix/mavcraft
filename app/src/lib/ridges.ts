// Mountain ridges for the Start screen's backdrop, made from a few waves so
// they need no picture. Pure (tested): the same seed gives the same ridge.

/** A ridge as an SVG path, `w` wide, filled down to `h`. `top`: how high its peaks reach (0 is the top edge). */
export function ridge(seed: number, o: { w: number; h: number; top: number; rough: number; step?: number }): string {
  // Midpoints moved by less and less, as real ridges look at any distance.
  let s = seed * 9301 + 49297;
  const rnd = () => ((s = (s * 9301 + 49297) % 233280) / 233280) * 2 - 1;
  let ys = [0.62 + rnd() * 0.2, 0.3 + rnd() * 0.3, 0.55 + rnd() * 0.25, 0.25 + rnd() * 0.25, 0.6 + rnd() * 0.2];
  let amp = 0.22;
  for (let i = 0; i < 6; i++) {
    const next: number[] = [];
    for (let k = 0; k < ys.length - 1; k++) next.push(ys[k], (ys[k] + ys[k + 1]) / 2 + rnd() * amp);
    next.push(ys[ys.length - 1]);
    ys = next;
    amp *= o.rough;
  }
  const y = (v: number) => o.top + Math.max(0, Math.min(1, v)) * (o.h - o.top);
  const dx = o.w / (ys.length - 1);
  return `M0,${o.h}${ys.map((v, i) => `L${(i * dx).toFixed(1)},${y(v).toFixed(1)}`).join("")}L${o.w},${o.h}Z`;
}
