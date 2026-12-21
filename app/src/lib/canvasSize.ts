/**
 * Keep a canvas's pixels matched to its size on screen: `resize` runs at the
 * start, when its size changes, and when the screen's pixel density does (the
 * window moved to another monitor, or the interface scale changed). A
 * ResizeObserver alone misses the last one while the size in CSS pixels stays
 * the same, and the canvas was then drawn blurry or partly cut off.
 * Returns the stop.
 */
export function watchCanvasSize(canvas: HTMLElement, resize: () => void): () => void {
  const ro = new ResizeObserver(resize);
  ro.observe(canvas);
  let query: MediaQueryList | null = null;
  const onDensity = () => {
    watchDensity();
    resize();
  };
  // A resolution query matches one density only: a new one after each change.
  const watchDensity = () => {
    query?.removeEventListener("change", onDensity);
    query = window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
    query.addEventListener("change", onDensity);
  };
  watchDensity();
  return () => {
    ro.disconnect();
    query?.removeEventListener("change", onDensity);
  };
}
